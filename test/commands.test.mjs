import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const windows = process.platform === 'win32';
const bin = windows ? path.join(process.env.ProgramFiles, 'Git', 'usr', 'bin') : '/bin';
const shell = path.join(bin, windows ? 'sh.exe' : 'sh');
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sshctl-commands-'));
process.env.SSHCTL_DATA_DIR = sandbox;
process.env.SSHCTL_CONFIG = path.join(sandbox, 'config');
fs.writeFileSync(process.env.SSHCTL_CONFIG, 'Host alpha bravo');
const spawn = childProcess.spawn;
const launches = [];
let frames = 0;
let disconnectProbe = false;
let failOpen = false;
let splitOutput = false;
let interruptWrite = false;
childProcess.spawn = (file, argv, options) => {
  assert.equal(file, 'ssh');
  launches.push(argv);
  const shared = argv.at(-1) === '-s';
  const args = shared ? ['-s'] : ['-c', argv.at(-1)];
  if (shared && failOpen) args.splice(0, 1, '-c', 'exit 255');
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH };
  const child = spawn(shell, args, { ...options, env, cwd: sandbox });
  const emit = child.stdout.emit.bind(child.stdout);
  child.stdout.emit = (event, ...args) => {
    if (event !== 'data' || !splitOutput) return emit(event, ...args);
    for (const char of args[0]) emit(event, char);
    return true;
  };
  const write = child.stdin.write.bind(child.stdin);
  child.stdin.write = (frame) => {
    frames++;
    if (interruptWrite) {
      interruptWrite = false;
      return write('exit 255\n');
    }
    if (disconnectProbe) {
      disconnectProbe = false;
      assert.match(frame, /^printf .*__SSHCTL_DONE_/);
      return write('exit 1\n');
    }
    return write(frame);
  };
  return child;
};
syncBuiltinESMExports();
const { callTool, toolDefinitions } = await import('../src/tools.mjs');
const call = (name, args) => callTool(`ssh_${name}`, { alias: 'alpha', ...args });
const closeAll = async () => {
  for (const { id } of (await call('session_list')).sessions) await call('session_close', { id });
};
const local = { skip: !fs.existsSync(shell) && 'requires sh and Bash (Git for Windows on Windows)' };
const secret = 'private-input-9081';
const limit = 1024 * 1024;

try {
  await test('MCP validates script and batch boundaries before SSH', async () => {
    for (const name of ['ssh_script', 'ssh_batch']) {
      assert.equal(toolDefinitions.find((tool) => tool.name === name).inputSchema.additionalProperties, false);
    }
    for (const script of [undefined, 0, '', '  ', 'a\0b', 'é'.repeat(limit / 2 + 1)]) {
      await assert.rejects(call('script', { script }), /script/);
    }
    for (const commands of [null, 'one', [], Array(33).fill('true'), ['ok', ' '], ['x\0'], [1], ['a'.repeat(limit), 'b']]) {
      await assert.rejects(call('batch', { commands }), /command/);
    }
    await assert.rejects(call('batch', { commands: ['true'], stopOnError: 0 }), /stopOnError/);
    for (const timeoutSec of [0, -1, null, '5', Infinity, 2147484]) {
      await assert.rejects(call('script', { script: secret, timeoutSec }), /timeoutSec/);
    }
    await assert.rejects(call('script', { script: secret, alias: 'ghost' }), /unknown alias/);
    await assert.rejects(call('script', { script: 'cat', stdin: secret }), /unsupported argument/);
    assert.equal(launches.length, 0);
  });

  await test('parallel cold calls queue on one connection and isolate Bash state and stdin', local, async () => {
    const script = [`export PRIVATE=${secret}`, 'cd /', 'read line || echo eof', "cat <<'EOF'", '$HOME', 'EOF', 'printf 你好 >&2', 'exit 17'].join('\r\n');
    const [first, next] = await Promise.all([
      call('script', { script }),
      call('script', { script: 'test -z "$PRIVATE" && test -f config && printf ok' }),
    ]);
    assert.equal(launches.length, 1);
    assert.equal(first.connectionReused, false);
    assert.equal(first.exitCode, 17);
    assert.equal(first.stdout, 'eof\n$HOME\n你好');
    assert.equal(first.stderr, '');
    assert.equal(next.stdout, 'ok');
    assert.equal(next.connectionReused, true);
    assert.ok(first.totalMs >= first.durationMs + first.connectMs);
    assert.equal(next.connectMs, 0);
    assert.ok(next.queueMs > 0 && next.totalMs >= next.durationMs + next.queueMs);
    const failed = await call('script', { script: 'false\nprintf wrong' });
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.stdout, '');
    const invalid = await call('script', { script: "echo '" });
    assert.notEqual(invalid.exitCode, 0);
    const full = await call('script', { script: 'printf yes\n#'.padEnd(limit, 'x') });
    assert.equal(full.stdout, 'yes');
    assert.equal(full.connectionReused, true);
  });

  await test('one frame per batch, stop or continue, independent output caps', local, async () => {
    const commands = [`export PRIVATE=${secret}; printf first`, 'printf fail >&2; exit 8', 'test -z "$PRIVATE" && printf last'];
    const before = frames;
    const stopped = await call('batch', { commands });
    assert.equal(frames, before + 1);
    assert.equal(stopped.exitCode, 8);
    assert.equal(stopped.results[2].skipped, true);
    const continued = await call('batch', { commands, stopOnError: false });
    assert.equal(frames, before + 2);
    assert.equal(continued.ok, false);
    assert.deepEqual(continued.results.map((entry) => entry.exitCode), [0, 8, 0]);
    assert.deepEqual(continued.results.map((entry) => entry.stdout), ['first', 'fail', 'last']);
    const huge = await call('batch', { commands: ['printf %0204800d 1', 'printf %0300000d 2', 'echo end'] });
    assert.equal(huge.truncated, true);
    assert.deepEqual(huge.results.map((entry) => entry.truncated), [false, true, false]);
    assert.equal(huge.results[1].stdout, '0'.repeat(204800));
    assert.equal(huge.results[2].stdout, 'end\n');
    const delayed = await call('batch', { commands: ['(sleep 0.1; printf late) &', 'printf next'] });
    assert.deepEqual(delayed.results.map((entry) => entry.stdout), ['late', 'next']);
    splitOutput = true;
    const split = await call('batch', { commands: ['printf 拆包; exit 127', 'true'], stopOnError: false });
    splitOutput = false;
    assert.equal(split.results[0].stdout, '拆包');
    assert.deepEqual(split.results.map((entry) => entry.exitCode), [127, 0]);
  });

  await test('shared files use original working directory, preserve bytes, audit only metadata', local, async () => {
    await call('exec', { command: 'cd /' });
    const name = "a' b";
    const content = `${secret}\n你好\n\n`;
    const written = await call('write', { path: name, content });
    assert.equal(written.ok, true);
    assert.equal(written.connectionReused, true);
    assert.equal(written.bytes, Buffer.byteLength(content));
    assert.equal(fs.readFileSync(path.join(sandbox, name), 'utf8'), content);
    const read = await call('read', { path: name, offset: 2, limit: 1 });
    assert.equal(read.content, '你好');
    assert.equal(read.lines, 3);
    assert.equal(read.truncated, true);
    assert.equal(read.connectionReused, true);
    const audit = (await call('audit', { limit: 1 })).entries[0];
    assert.equal(audit.ok, true);
    assert.equal(audit.totalMs, read.totalMs);
    assert.equal(audit.connectionReused, true);
    assert.ok((await call('read', { path: 'missing' })).error);
    assert.equal((await call('write', { path: name, content: '' })).bytes, 0);
    assert.equal(fs.statSync(path.join(sandbox, name)).size, 0);
    const large = secret.padEnd(limit, 'x');
    const direct = await call('write', { path: 'large', content: large });
    assert.equal(direct.connectionReused, false);
    assert.equal(fs.readFileSync(path.join(sandbox, 'large'), 'utf8'), large);
    assert.equal(JSON.stringify(launches).includes(secret), false);
    assert.equal(fs.readFileSync(path.join(sandbox, 'audit.jsonl'), 'utf8').includes(secret), false);
  });

  await test('failed idle probe reconnects before sending, unknown outcomes never replay', local, async () => {
    const now = Date.now;
    const before = launches.length;
    try {
      Date.now = () => now() + 31000;
      disconnectProbe = true;
      const reconnected = await call('exec', { command: 'echo ready' });
      assert.equal(reconnected.connectionReused, false);
      assert.equal(reconnected.exitCode, 0);
    } finally {
      Date.now = now;
    }
    assert.equal(launches.length, before + 1);
    const [lost, queued] = await Promise.all([
      call('exec', { command: 'echo once >> attempts; exit 0' }),
      call('script', { script: 'printf recovered' }),
    ]);
    assert.equal(lost.outcomeUnknown, true);
    assert.equal(lost.exitCode, null);
    assert.equal(queued.stdout, 'recovered');
    assert.equal(fs.readFileSync(path.join(sandbox, 'attempts'), 'utf8'), 'once\n');
    const direct = await call('exec', { command: 'echo once >> direct; echo ControlPath >&2; exit 255', stdin: '' });
    assert.equal(direct.outcomeUnknown, true);
    assert.equal(fs.readFileSync(path.join(sandbox, 'direct'), 'utf8'), 'once\n');
  });

  await test('batch timeout retains confirmed and partial output and drops session', local, async () => {
    const partial = await call('batch', { commands: ['echo ok', 'printf partial; sleep 2', 'true'], timeoutSec: 0.6 });
    assert.equal(partial.timedOut, true);
    assert.equal(partial.results[0].stdout, 'ok\n');
    assert.equal(partial.results[1].stdout, 'partial');
    assert.equal(partial.results[2].outcomeUnknown, true);
    assert.equal((await call('audit', { limit: 1 })).entries[0].outcomeUnknown, true);
    assert.deepEqual((await call('session_list')).sessions, []);
    const timed = await call('script', { script: 'printf partial; sleep 2', timeoutSec: 0.5 });
    assert.equal(timed.stdout, 'partial');
    assert.equal(timed.timedOut, true);
    assert.equal(timed.outcomeUnknown, true);
  });

  await test('file operations fall back only before dispatch', local, async () => {
    await call('exec', { command: 'true' });
    const before = launches.length;
    interruptWrite = true;
    const lost = await call('write', { path: 'interrupted', content: secret });
    assert.equal(lost.ok, false);
    assert.equal(lost.outcomeUnknown, true);
    assert.equal(launches.length, before);
    assert.equal(fs.existsSync(path.join(sandbox, 'interrupted')), false);
    failOpen = true;
    const written = await call('write', { path: 'fallback', content: 'hello\n' });
    assert.equal(written.ok, true);
    assert.equal(written.connectionReused, false);
    const read = await call('read', { path: 'fallback' });
    assert.equal(read.content, 'hello');
    assert.equal(read.connectionReused, false);
  });
} finally {
  await closeAll();
  childProcess.spawn = spawn;
  syncBuiltinESMExports();
  fs.rmSync(sandbox, { recursive: true, force: true });
}

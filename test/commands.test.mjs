import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const windows = process.platform === 'win32';
const bin = windows ? path.join(process.env.ProgramFiles, 'Git', 'usr', 'bin') : '/bin';
const shell = path.join(bin, windows ? 'sh.exe' : 'sh');
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sshctl-commands-'));
process.env.SSHCTL_DATA_DIR = sandbox;
process.env.SSHCTL_CONFIG = path.join(sandbox, 'config');
process.env.SSHCTL_MAX_AUTO_SESSIONS = '2';
process.env.SSHCTL_SESSION_IDLE_SEC = '1';
fs.writeFileSync(process.env.SSHCTL_CONFIG, 'Host alpha bravo charlie manual');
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
    const huge = await call('batch', { commands: ['printf %0204800d 1', 'printf %0300000d 2', 'echo end'], compact: true });
    assert.equal(huge.truncated, true);
    assert.ok(huge.totalMs >= huge.durationMs);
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
    await call('exec', { command: 'true' });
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

  await test('overnight idle bursts probe once, recover once and reopen after expiry', local, async () => {
    await closeAll();
    await call('exec', { command: 'true' });
    const now = Date.now;
    const before = launches.length;
    try {
      for (const hours of [12, 24]) {
        Date.now = () => now() + hours * 3600000;
        disconnectProbe = hours === 24;
        const sent = frames;
        const replies = await Promise.all(Array.from({ length: 16 }, (_, index) => call('exec', { command: 'echo ' + index })));
        assert.equal(frames - sent, replies.length + (hours === 12 ? 1 : 2));
        assert.ok(replies.every((reply, index) => reply.exitCode === 0 && reply.stdout.trim() === String(index)));
        assert.equal(replies.filter((reply) => !reply.connectionReused).length, hours === 12 ? 0 : 1);
      }
    } finally {
      Date.now = now;
      disconnectProbe = false;
    }
    assert.equal(launches.length, before + 1);
    await delay(1100);
    assert.deepEqual((await call('session_list')).sessions, []);
    const fresh = await call('exec', { command: 'echo back' });
    assert.equal(fresh.connectionReused, false);
    assert.equal(fresh.stdout.trim(), 'back');
    await closeAll();
  });

  await test('a stalled command is not replayed and its queue recovers in order', local, async () => {
    await closeAll();
    const before = launches.length;
    const stalled = call('exec', { command: 'echo once >> stalled; echo partial; sleep 2', timeoutSec: 0.4, compact: true });
    const queued = Array.from({ length: 16 }, (_, index) => call('exec', { command: 'echo ' + index + ' >> resumed; echo ready' }));
    const [lost, ...replies] = await Promise.all([stalled, ...queued]);
    assert.equal(lost.timedOut, true);
    assert.equal(lost.outcomeUnknown, true);
    assert.equal(lost.stdout.trim(), 'partial');
    assert.ok(lost.totalMs >= lost.durationMs);
    assert.equal(launches.length, before + 2);
    assert.ok(replies.every((reply) => reply.exitCode === 0 && reply.stdout.trim() === 'ready'));
    assert.equal(fs.readFileSync(path.join(sandbox, 'stalled'), 'utf8'), 'once\n');
    assert.equal(fs.readFileSync(path.join(sandbox, 'resumed'), 'utf8'), replies.map((_, index) => index + '\n').join(''));
    await closeAll();
  });

  await test('batch timeout retains confirmed and partial output and drops session', local, async () => {
    const partial = await call('batch', { commands: ['echo ok', 'printf partial; sleep 2', 'true'], timeoutSec: 0.6 });
    assert.equal(partial.timedOut, true);
    assert.equal(partial.results[0].stdout, 'ok\n');
    assert.equal(partial.results[1].stdout, 'partial');
    assert.equal(partial.results[2].outcomeUnknown, true);
    assert.equal((await call('audit', { limit: 1 })).entries[0].outcomeUnknown, true);
    assert.deepEqual((await call('session_list')).sessions, []);
    const timed = await call('script', { script: 'printf partial; printf %0204792d 0; printf 😀; sleep 2', timeoutSec: 0.5, compact: true });
    assert.equal(timed.stdout, 'partial' + '0'.repeat(204792));
    assert.equal(timed.truncated, true);
    assert.equal(timed.via, 'session');
    assert.ok(timed.totalMs >= timed.durationMs);
    assert.equal(timed.timedOut, true);
    assert.equal(timed.outcomeUnknown, true);
  });

  await test('saveOutputTo checks the local destination before dispatch', async () => {
    const before = launches.length;
    const saveOutputTo = path.join(sandbox, 'absent', 'out.txt');
    await assert.rejects(call('exec', { command: 'true', saveOutputTo }), /saveOutputTo/);
    assert.equal(launches.length, before);
  });

  await test('saved output is replaced only for confirmed commands, including nonzero exits', local, async () => {
    const saveOutputTo = path.join(sandbox, 'saved.txt');
    fs.writeFileSync(saveOutputTo, 'previous');
    const lost = await call('exec', { command: 'printf partial; exit 255', saveOutputTo });
    assert.equal(lost.outcomeUnknown, true);
    assert.equal(lost.fullSaved, false);
    assert.equal(lost.stdout, 'partial');
    assert.equal(fs.readFileSync(saveOutputTo, 'utf8'), 'previous');
    const timed = await call('exec', { command: 'sleep 2 & wait', timeoutSec: 0.2, saveOutputTo });
    assert.equal(timed.timedOut, true);
    assert.equal(timed.outcomeUnknown, true);
    assert.ok(timed.totalMs < 1500, `waited ${timed.totalMs} ms for inherited pipes`);
    assert.equal(timed.fullSaved, false);
    assert.equal(fs.readFileSync(saveOutputTo, 'utf8'), 'previous');
    const complete = await call('exec', { command: 'printf 你好; printf err >&2; exit 7', saveOutputTo });
    assert.equal(complete.exitCode, 7);
    assert.equal(complete.fullSaved, true);
    assert.equal(complete.stderr, 'err');
    assert.equal(fs.readFileSync(saveOutputTo, 'utf8'), '你好');
    const empty = await call('exec', { command: 'true', saveOutputTo });
    assert.equal(empty.fullSaved, true);
    assert.equal(fs.statSync(saveOutputTo).size, 0);
  });

  await test('local save failure preserves the remote result and does not replay the command', local, async () => {
    const destination = fs.mkdtempSync(path.join(sandbox, 'save-'));
    const saveOutputTo = path.join(destination, 'blocked.txt');
    fs.writeFileSync(saveOutputTo, 'previous');
    const before = launches.length;
    const files = fs.readdirSync(destination);
    const rename = fs.promises.rename;
    fs.promises.rename = async (from, to) => {
      if (to === saveOutputTo) throw Object.assign(new Error('destination busy'), { code: 'EBUSY' });
      return rename(from, to);
    };
    try {
      const reply = await call('exec', { command: 'printf done', saveOutputTo, compact: true });
      assert.equal(reply.exitCode, 0);
      assert.equal(reply.stdout, 'done');
      assert.equal(reply.stderr, '');
      assert.equal(reply.fullSaved, false);
      assert.equal(reply.saveError, 'EBUSY');
      assert.equal(launches.length, before + 1);
      assert.equal(fs.readFileSync(saveOutputTo, 'utf8'), 'previous');
      assert.deepEqual(fs.readdirSync(destination), files);
      const audit = (await call('audit', { limit: 1 })).entries[0];
      assert.equal(audit.exitCode, 0);
      assert.equal(audit.ok, false);
      assert.equal(audit.saveError, 'EBUSY');
    } finally {
      fs.promises.rename = rename;
    }
  });

  await test('pool evicts the least recently used automatic shell, never a manual shell', local, async () => {
    await closeAll();
    const manual = await call('session_open', { alias: 'manual' });
    await call('exec', { command: 'true' });
    await call('exec', { alias: 'bravo', command: 'true' });
    await delay(10);
    const hot = await call('exec', { command: 'true' });
    assert.equal(hot.connectionReused, true);
    await call('script', { alias: 'charlie', script: 'true' });
    const open = (await call('session_list')).sessions;
    assert.deepEqual(open.map((entry) => entry.alias), ['manual', 'alpha', 'charlie']);
    assert.deepEqual(open.map((entry) => entry.automatic), [false, true, true]);
    assert.equal(open[0].id, manual.id);
    assert.equal(open[1].busy, false);
    assert.ok(open[1].idleMs >= 0);
    await delay(1100);
    assert.deepEqual((await call('session_list')).sessions.map((entry) => entry.id), [manual.id]);
    await closeAll();
  });

  await test('command output options reject invalid values before opening SSH', async () => {
    const before = launches.length;
    for (const name of ['exec', 'script', 'batch', 'cluster', 'session_exec', 'logs']) {
      const { properties } = toolDefinitions.find((tool) => tool.name === 'ssh_' + name).inputSchema;
      assert.equal(properties.compact.type, 'boolean');
      assert.equal(properties.maxOutputChars.minimum, 0);
      assert.equal(properties.maxOutputChars.default, 4096);
      await assert.rejects(call(name, { compact: 'false' }), /compact/);
      await assert.rejects(call(name, { cacheOutput: 'false' }), /cacheOutput/);
      for (const maxOutputChars of [null, -1, false, 2.5, '0', '5', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        await assert.rejects(call(name, { maxOutputChars }), /maxOutputChars/);
      }
    }
    assert.equal(launches.length, before);
  });

  await test('compact batch and cluster share an output budget without losing failures or order', local, async () => {
    const batch = await call('batch', {
      commands: ['printf ok', 'printf 123456789; exit 7', 'true'], compact: true, maxOutputChars: 7,
    });
    assert.deepEqual(batch.results[0], { index: 0, exitCode: 0, exitCodeName: 'ok', stdout: 'ok', stderr: '', truncated: false });
    assert.deepEqual(batch.results[1], { index: 1, exitCode: 7, exitCodeName: 'exit 7', stdout: '12…89', stderr: '', truncated: true });
    assert.deepEqual(batch.results[2], { index: 2, exitCode: null, skipped: true });
    assert.equal(batch.ok, false);
    assert.equal(batch.truncated, true);
    assert.ok(batch.totalMs >= batch.durationMs);
    assert.equal(batch.via, 'session');
    const cluster = await call('cluster', { aliases: ['bravo', 'alpha'], command: 'echo testing', compact: true, maxOutputChars: 1 });
    assert.deepEqual(cluster.results.map((row) => row.alias), ['bravo', 'alpha']);
    assert.deepEqual(cluster.results.map((row) => row.stdout), ['…', '']);
    assert.ok(cluster.results.every((row) => row.truncated && row.exitCode === 0));
    assert.ok(cluster.results.every((row) => row.durationMs === undefined));
    await call('exec', { command: 'export FAIL_THIS_HOST=yes' });
    const mixed = await call('cluster', { aliases: ['bravo', 'alpha'], command: 'test -z "$FAIL_THIS_HOST"', compact: true });
    assert.deepEqual(mixed.results.map((row) => row.exitCode), [0, 1]);
    assert.ok(mixed.results.every((row) => row.totalMs >= row.durationMs && row.via === 'session'));
    await closeAll();
  });

  await test('compact output is independent from saved text, audit and unconfirmed outcomes', local, async () => {
    const saveOutputTo = path.join(sandbox, 'full.txt');
    const reply = await call('exec', { command: 'printf 123456789; printf err >&2', saveOutputTo, compact: true, maxOutputChars: 8 });
    assert.equal(reply.stdout, '12…89');
    assert.equal(reply.stderr, 'err');
    assert.ok(reply.totalMs >= reply.durationMs);
    assert.equal(reply.fullSaved, true);
    assert.equal(reply.truncated, true);
    assert.equal(fs.readFileSync(saveOutputTo, 'utf8'), '123456789');
    const audit = (await call('audit', { limit: 1 })).entries[0];
    assert.equal(audit.truncated, false);
    assert.equal(audit.fullSaved, true);
    assert.ok(audit.totalMs >= audit.durationMs);
    const unicode = await call('script', { script: 'printf 😀abc😀', compact: true, maxOutputChars: 4 });
    const { outputRefs, ...preview } = unicode;
    assert.deepEqual(preview, { stdout: '😀…', exitCode: 0, truncated: true });
    assert.equal((await callTool('ssh_output', { id: outputRefs[0].id })).text, 'abc😀');
    const session = (await call('session_list')).sessions[0];
    const limited = await call('session_exec', { id: session.id, command: 'echo testing', compact: true, maxOutputChars: 3 });
    assert.equal(limited.id, session.id);
    assert.equal(limited.output.length, 3);
    assert.equal(limited.truncated, true);
    const lost = await call('exec', { command: 'exit 0', compact: true });
    assert.equal(lost.exitCode, null);
    assert.equal(lost.outcomeUnknown, true);
    assert.match(lost.stderr, /unknown/);
    assert.equal(lost.via, 'session');
    assert.ok(lost.totalMs >= lost.durationMs);
  });

  await test('log sources, targets, ranges and options are validated before dispatch', async () => {
    const before = launches.length;
    const sent = frames;
    for (const options of [
      { source: 'unknown' }, { source: 'docker', target: '--help' }, { target: 'x;echo wrong' }, { target: '*' },
      { source: 'file', target: 'bad\0path' }, { lines: 0 }, { lines: 2001 }, { context: -1 }, { context: 11 },
      { level: 'invalid' }, { lines: '1' }, { context: null }, { timeoutSec: 0 }, { command: 'echo wrong' },
      { dedupe: 'false' }, { dedupe: null }, { dedupe: 0 },
      { incremental: 1 }, { cursor: null }, { cursor: '' }, { cursor: 'unknown' },
    ]) {
      await assert.rejects(call('logs', { source: 'systemd', target: 'demo.service', ...options }), /log|path|timeoutSec|unsupported/);
    }
    assert.equal(launches.length, before);
    assert.equal(frames, sent);
  });

  await test('file logs merge overlapping windows, bound input and page without rereading', local, async () => {
    await closeAll();
    const target = "app's $(echo wrong).log";
    const file = path.join(sandbox, target);
    const logs = (options) => call('logs', { source: 'file', target, compact: true, ...options });
    fs.writeFileSync(file, 'skip\nbefore\nWARN first\nmiddle\nERROR failed\nafter\nskip\ncontext\n异常结束\n');
    await call('exec', { command: 'cd /' });
    const first = await logs({ context: 1, compact: false });
    assert.equal(first.connectionReused, true);
    assert.equal(first.scanned, 9);
    assert.equal(first.matched, 3);
    assert.equal(first.stdout, 'before\nWARN first\nmiddle\nERROR failed\nafter\n…\ncontext\n异常结束');
    assert.equal((await logs({ level: 'error', context: 0 })).stdout, 'ERROR failed\n…\n异常结束');
    assert.equal((await logs({ lines: 2, level: 'all' })).stdout, 'context\n异常结束');
    const limited = await logs({ context: 1, maxOutputChars: 9 });
    fs.writeFileSync(file, 'nothing here');
    const page = await callTool('ssh_output', { id: limited.outputRefs[0].id });
    assert.equal(limited.stdout.replace('…', page.text), first.stdout);
    const quiet = await logs();
    assert.deepEqual(quiet, { exitCode: 0, matched: 0, scanned: 1, stdout: '' });
    const diagnostics = await logs({ compact: false });
    assert.equal(diagnostics.contextUsed, 2);
    assert.equal(diagnostics.deduplicated, 0);
    fs.writeFileSync(file, 'x'.repeat(220000) + '\nERROR recent\n');
    const recent = await logs();
    assert.equal(recent.truncated, true);
    assert.equal(recent.stdout, 'ERROR recent');
    assert.equal(recent.outputRefs, undefined);
    fs.writeFileSync(file, 'x'.repeat(220000) + ' end');
    const single = await logs({ level: 'all' });
    assert.equal(single.truncated, true);
    assert.equal(single.stdout.length, 192 * 1024);
    assert.ok(single.stdout.endsWith(' end'));
    const missing = await logs({ target: 'absent.log' });
    assert.notEqual(missing.exitCode, 0);
    assert.match(missing.stdout, /regular log file/);
    assert.ok(missing.totalMs >= missing.durationMs);
    const audit = fs.readFileSync(path.join(sandbox, 'audit.jsonl'), 'utf8');
    assert.ok(audit.includes('ssh_logs') && !audit.includes(target) && !audit.includes('异常结束'));
    await closeAll();
  });

  await test('incremental file logs checkpoint complete bytes before filtering and page without skipping', local, async () => {
    await closeAll();
    const target = "cursor's log";
    const file = path.join(sandbox, target);
    const logs = (options) => call('logs', { source: 'file', target, compact: true, ...options });
    fs.writeFileSync(file, 'old\nWARN start\nquiet\nERROR 未');
    const first = await logs({ incremental: true, lines: 2, context: 0 });
    assert.equal(first.scanned, 2);
    assert.equal(first.stdout, 'WARN start');
    assert.ok(first.nextCursor);
    const cursor = first.nextCursor;
    const before = frames;
    for (const options of [{ alias: 'bravo' }, { target: 'other' }, { source: 'docker', target: 'demo' }, { incremental: false }]) {
      await assert.rejects(logs({ cursor, ...options }), /cursor/i);
    }
    assert.equal(frames, before);
    const idle = await logs({ cursor });
    assert.equal(idle.nextCursor, cursor);
    assert.equal(idle.scanned, 0);
    fs.appendFileSync(file, '完成😀\r\nnormal\nWARN last\n');
    const next = await logs({ cursor, lines: 1, maxOutputChars: 5 });
    assert.equal(next.hasMore, true);
    assert.notEqual(next.nextCursor, cursor);
    const page = await callTool('ssh_output', { id: next.outputRefs[0].id });
    assert.equal(next.stdout.replace('…', page.text), 'ERROR 未完成😀');
    const quiet = await logs({ cursor: next.nextCursor, lines: 1 });
    assert.equal(quiet.matched, 0);
    assert.equal(quiet.scanned, 1);
    assert.equal(quiet.hasMore, true);
    const last = await logs({ cursor: quiet.nextCursor });
    assert.equal(last.stdout, 'WARN last');
    assert.ok(!last.hasMore);
    assert.equal((await logs({ cursor, level: 'all' })).stdout, 'ERROR 未完成😀\nnormal\nWARN last');
    assert.equal((await logs({ cursor: last.nextCursor })).scanned, 0);
    fs.writeFileSync(file, 'replacement'.repeat(20) + '\n');
    await assert.rejects(logs({ cursor: last.nextCursor }), /cursor/i);
    fs.renameSync(file, file + '.old');
    const missing = await logs({ cursor });
    assert.notEqual(missing.exitCode, 0);
    assert.equal(missing.nextCursor, undefined);
    fs.writeFileSync(file, 'new\n');
    await assert.rejects(logs({ cursor }), /cursor/i);
    assert.equal(fs.readFileSync(path.join(sandbox, 'audit.jsonl'), 'utf8').includes(cursor), false);
    await closeAll();
  });

  await test('incremental tails distinguish a complete line at the capture boundary from a fragment', local, async () => {
    const target = 'aligned.log';
    const file = path.join(sandbox, target);
    const bytes = (192 * 1024 - 128) / 4 * 3 - 64;
    const tail = 'WARN boundary\n' + 'ok'.padEnd(bytes - 15, '.') + '\n';
    assert.equal(Buffer.byteLength(tail), bytes);
    const logs = () => call('logs', { source: 'file', target, lines: 2, incremental: true, context: 0 });
    fs.writeFileSync(file, 'earlier\n' + tail);
    const aligned = await logs();
    assert.equal(aligned.stdout, 'WARN boundary');
    assert.equal(aligned.scanned, 2);
    assert.equal(aligned.truncated, false);
    fs.writeFileSync(file, 'earlier ' + tail);
    const partial = await logs();
    assert.equal(partial.stdout, '');
    assert.equal(partial.scanned, 1);
    assert.equal(partial.truncated, true);
    await closeAll();
  });

  await test('empty file cursors survive split UTF-8 and bounded reads, expire before SSH', local, async () => {
    const target = 'empty.log';
    const file = path.join(sandbox, target);
    const logs = (cursor) => call('logs', { source: 'file', target, incremental: true, cursor, level: 'all' });
    fs.writeFileSync(file, '');
    const first = await logs();
    assert.equal(first.scanned, 0);
    const bytes = Buffer.from('😀\n');
    fs.appendFileSync(file, bytes.subarray(0, 2));
    assert.equal((await logs(first.nextCursor)).scanned, 0);
    fs.appendFileSync(file, bytes.subarray(2));
    const unicode = await logs(first.nextCursor);
    assert.equal(unicode.stdout, '😀');
    fs.appendFileSync(file, Buffer.from([255, 10]));
    await assert.rejects(logs(unicode.nextCursor), /utf-8/i);
    fs.truncateSync(file, bytes.length);
    const rows = ['前'.repeat(36000), '后'.repeat(36000)];
    fs.appendFileSync(file, rows.join('\n') + '\n');
    const part = await logs(unicode.nextCursor);
    assert.equal(part.hasMore, true);
    assert.equal(part.stdout === rows[0], true);
    const last = await logs(part.nextCursor);
    assert.equal(last.stdout === rows[1], true);
    assert.ok(!last.hasMore);
    fs.appendFileSync(file, 'x'.repeat(200000) + '\n');
    await assert.rejects(logs(last.nextCursor), /capture limit/);
    const now = Date.now;
    const sent = frames;
    try {
      Date.now = () => now() + 1800001;
      await assert.rejects(logs(first.nextCursor), /expired/);
      assert.equal(frames, sent);
    } finally {
      Date.now = now;
      await closeAll();
    }
  });

  await test('journal and Docker cursors validate the boundary and drain same-time events in order', local, async () => {
    await closeAll();
    const mock = path.join(sandbox, 'cursor-bin');
    fs.mkdirSync(mock);
    const stamp = '2027-01-02T00:00:00.000000001Z';
    fs.writeFileSync(path.join(mock, 'docker'), [
      '#!/bin/sh',
      'case "$*" in',
      '  "logs --timestamps --tail 2 -- worker") tail -n 2 docker.rows ;;',
      '  "logs --timestamps --since ' + stamp + ' -- worker") cat docker.rows >&2 ;;',
      '  *) exit 12 ;;',
      'esac',
    ].join('\n'), { mode: 0o700 });
    fs.writeFileSync(path.join(mock, 'journalctl'), [
      '#!/bin/sh',
      'case "$*" in',
      '  *"-n 1 -u "*worker) tail -n 1 systemd.rows ;;',
      '  *"-n 3 -u worker") tail -n 3 systemd.rows ;;',
      '  *"-n 3 -u worker --cursor=one") head -n 3 systemd.rows ;;',
      '  *"-n 3 -u worker --cursor=two") sed -n "2,4p" systemd.rows ;;',
      '  *"-n 3 -u worker --cursor=three") sed -n "3,5p" systemd.rows ;;',
      '  *) exit 12 ;;',
      'esac',
    ].join('\n'), { mode: 0o700 });
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = mock + path.delimiter + originalPath;
      for (const source of ['systemd', 'docker']) {
        const file = path.join(sandbox, source + '.rows');
        const row = (name) => source === 'docker' ? stamp + ' WARN ' + name + '\n' :
          JSON.stringify({ __CURSOR: name, PRIORITY: '4', MESSAGE: 'WARN ' + name }) + '\n';
        const logs = (cursor) => call('logs', { source, target: 'worker', lines: 1, incremental: true, cursor });
        fs.writeFileSync(file, '');
        const empty = await logs();
        assert.equal(empty.scanned, 0);
        assert.ok(empty.nextCursor);
        fs.writeFileSync(file, row('one') + row('two') + row('three'));
        await assert.rejects(logs(empty.nextCursor), /cursor boundary/);
        fs.writeFileSync(file, row('one'));
        const first = await logs(empty.nextCursor);
        assert.equal(first.stdout, 'WARN one');
        assert.equal(first.matched, 1);
        fs.appendFileSync(file, row('two') + row('three'));
        const second = await logs(first.nextCursor);
        assert.equal(second.stdout, 'WARN two');
        assert.equal(second.hasMore, true);
        const third = await logs(second.nextCursor);
        assert.equal(third.stdout, 'WARN three');
        assert.ok(!third.hasMore);
        const idle = await logs(third.nextCursor);
        assert.equal(idle.scanned, 0);
        assert.equal(idle.nextCursor, third.nextCursor);
        fs.writeFileSync(file, row('replacement'));
        await assert.rejects(logs(first.nextCursor), /cursor boundary/);
        fs.writeFileSync(file, 'private malformed data\n');
        await assert.rejects(logs(), (error) => !error.message.includes('private') && /journal|Docker/.test(error.message));
      }
    } finally {
      process.env.PATH = originalPath;
      await closeAll();
    }
  });

  await test('log duplicates retain counts and explicit context overrides density adaptation', local, async () => {
    await closeAll();
    const target = 'adaptive.log';
    fs.writeFileSync(path.join(sandbox, target), [
      'before',
      '2026-01-01T00:00:00Z WARN pool full',
      '2026-01-01T00:00:01Z WARN pool full',
      'between',
      'ERROR request failed',
      'after',
    ].join('\n'));
    const adaptive = await call('logs', { source: 'file', target });
    assert.equal(adaptive.scanned, 6);
    assert.equal(adaptive.matched, 3);
    assert.equal(adaptive.deduplicated, 1);
    assert.equal(adaptive.contextUsed, 0);
    assert.equal(adaptive.stdout, '2026-01-01T00:00:00Z WARN pool full [2 identical entries; last at 2026-01-01T00:00:01Z]\n…\nERROR request failed');
    const explicit = await call('logs', { source: 'file', target, context: 1 });
    assert.equal(explicit.contextUsed, 1);
    assert.equal(explicit.stdout, 'before\n2026-01-01T00:00:00Z WARN pool full [2 identical entries; last at 2026-01-01T00:00:01Z]\nbetween\nERROR request failed\nafter');
    await closeAll();
  });

  await test('context uses raw positions and counts only visible repeats before paging', local, async () => {
    const target = 'boundaries.log';
    const file = path.join(sandbox, target);
    const logs = (options) => call('logs', { source: 'file', target, ...options });
    for (const [lines, radius] of [[11, 2], [10, 1], [5, 1], [4, 0]]) {
      fs.writeFileSync(file, 'ok\n'.repeat(lines - 1) + 'WARN retry\n');
      const reply = await logs();
      assert.equal(reply.contextUsed, radius);
      assert.equal(reply.deduplicated, Math.max(0, radius - 1));
      assert.equal(reply.stdout, ['WARN retry', 'ok\nWARN retry', 'ok [2 identical entries]\nWARN retry'][radius]);
    }
    const raw = 'ok\nok\nWARN retry\nWARN retry\nok\nok\nWARN retry';
    fs.writeFileSync(file, raw);
    const ungrouped = await logs({ context: 10, dedupe: false });
    assert.equal(ungrouped.stdout, raw);
    assert.equal(ungrouped.deduplicated, 0);
    const preview = await logs({ context: 0, maxOutputChars: 5 });
    assert.equal(preview.matched, 3);
    assert.equal(preview.deduplicated, 1);
    const page = await callTool('ssh_output', { id: preview.outputRefs[0].id });
    assert.equal(preview.stdout.replace('…', page.text), 'WARN retry [2 identical entries]\n…\nWARN retry');
    const distinct = '2026-01-01T00:00:00Z WARN 1\nWARN 1\nWARN 2\nWARN 1';
    fs.writeFileSync(file, distinct);
    assert.equal((await logs()).stdout, distinct);
    await closeAll();
  });

  await test('log budgets sample distinct failures in order and page every gap without replay', local, async () => {
    const target = 'samples.log';
    const file = path.join(sandbox, target);
    const logs = (options) => call('logs', { source: 'file', target, compact: true, ...options });
    const noise = Array.from({ length: 45 }, (_, index) => 'WARN retry request=' + index + ' 😀').join('\n');
    const events = [noise, 'ERROR disk full', noise, '数据库超时', noise, 'ERROR upstream offline', noise];
    const raw = events.join('\n');
    fs.writeFileSync(file, raw);
    const full = await logs({ maxOutputChars: 0 });
    assert.equal(full.stdout, raw);
    assert.equal(full.outputRefs, undefined);
    const preview = await logs({ maxOutputChars: 160 });
    assert.equal(preview.truncated, true);
    assert.ok(!('previewGaps' in preview));
    assert.equal(preview.matched, full.matched);
    assert.ok(preview.stdout.length <= 160);
    assert.match(preview.stdout, /ERROR disk full.*数据库超时.*ERROR upstream offline.*WARN retry request=44/s);
    assert.equal(Buffer.from(preview.stdout).toString(), preview.stdout);
    const uncached = await logs({ maxOutputChars: 160, cacheOutput: false });
    assert.equal(uncached.stdout, preview.stdout);
    assert.equal(uncached.outputRefs, undefined);
    fs.writeFileSync(file, 'changed');
    const sent = frames;
    let restored = preview.stdout;
    assert.ok(preview.outputRefs.length > 1);
    for (const { id, at, chars } of [...preview.outputRefs].reverse()) {
      assert.equal(restored[at], '…');
      const page = await callTool('ssh_output', { id });
      assert.equal(page.text.length, chars);
      restored = restored.slice(0, at) + page.text + restored.slice(at + 1);
    }
    assert.equal(restored, raw);
    assert.equal(frames, sent);
    await closeAll();
  });

  await test('log previews preserve the head and tail when sampling cannot improve coverage', local, async () => {
    const target = 'fallback.log';
    const logs = (maxOutputChars) => call('logs', { source: 'file', target, level: 'all', maxOutputChars });
    const raw = 'WARN first\n' + '😀'.repeat(80) + '\nERROR last';
    fs.writeFileSync(path.join(sandbox, target), raw);
    for (const budget of [1, 2, 3, 25, 31, raw.length - 1]) {
      const reply = await logs(budget);
      assert.ok(reply.stdout.length <= budget);
      assert.equal(Buffer.from(reply.stdout).toString(), reply.stdout);
      assert.equal(reply.outputRefs.length, 1);
      const [{ id, at }] = reply.outputRefs;
      const page = await callTool('ssh_output', { id });
      assert.equal(reply.stdout.slice(0, at) + page.text + reply.stdout.slice(at + 1), raw);
      if (budget >= 25) assert.match(reply.stdout, /^WARN first.*ERROR last$/s);
    }
    assert.equal((await logs(raw.length)).stdout, raw);
    await closeAll();
  });

  await test('journal priority and Docker stderr are handled without masking source failures', local, async () => {
    await closeAll();
    const mock = path.join(sandbox, 'log-bin');
    fs.mkdirSync(mock);
    fs.writeFileSync(path.join(mock, 'journalctl'), [
      '#!/bin/sh',
      'case "$*" in',
      '  *"-n 6 -u app@1.service") ;;',
      '  *"-n 2 -u binary.service")',
      '    echo \'{"PRIORITY":"3","MESSAGE":[255,0]}\'',
      '    echo \'{"PRIORITY":"4","MESSAGE":null}\'',
      '    exit 0 ;;',
      '  *) exit 12 ;;',
      'esac',
      'echo \'{"PRIORITY":"6","MESSAGE":"started"}\'',
      'echo \'{"PRIORITY":"4","MESSAGE":"low space","SYSLOG_IDENTIFIER":"app","__REALTIME_TIMESTAMP":"1000000"}\'',
      'echo \'{"PRIORITY":"4","MESSAGE":"low space","SYSLOG_IDENTIFIER":"app","__REALTIME_TIMESTAMP":"2000000"}\'',
      'echo \'{"PRIORITY":"3","MESSAGE":"disk full","SYSLOG_IDENTIFIER":"app","__REALTIME_TIMESTAMP":"3000000"}\'',
      'echo \'{"PRIORITY":"4","MESSAGE":"disk full","SYSLOG_IDENTIFIER":"app"}\'',
      'echo \'{"PRIORITY":"4","MESSAGE":"disk full","SYSLOG_IDENTIFIER":"other"}\'',
    ].join('\n') + '\n', { mode: 0o700 });
    fs.writeFileSync(path.join(mock, 'docker'), [
      '#!/bin/sh',
      'if [ "$*" != "logs --tail 200 -- worker-1" ]; then echo unavailable >&2; exit 9; fi',
      'echo ready; echo "warning busy" >&2; echo end',
    ].join('\n') + '\n', { mode: 0o700 });
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = mock + path.delimiter + originalPath;
      const unit = { source: 'systemd', target: 'app@1.service', lines: 6, context: 0 };
      const journal = await call('logs', unit);
      assert.equal(journal.stdout, [
        '1970-01-01T00:00:01.000Z app: low space [2 identical entries; last at 1970-01-01T00:00:02.000Z]',
        '1970-01-01T00:00:03.000Z app: disk full', 'app: disk full', 'other: disk full',
      ].join('\n'));
      assert.equal(journal.matched, 5);
      assert.equal(journal.deduplicated, 1);
      assert.equal((await call('logs', { ...unit, level: 'error' })).matched, 1);
      const sampled = await call('logs', { ...unit, maxOutputChars: 48 });
      assert.equal(sampled.stdout, '…\n1970-01-01T00:00:03.000Z app: disk full\n…');
      assert.equal(sampled.matched, journal.matched);
      assert.equal(sampled.deduplicated, journal.deduplicated);
      const binary = { ...unit, lines: 2, target: 'binary.service' };
      assert.equal((await call('logs', binary)).matched, 2);
      assert.equal((await call('logs', { ...binary, level: 'error' })).matched, 1);
      const docker = await call('logs', { source: 'docker', target: 'worker-1', context: 2 });
      assert.equal(docker.stdout, 'ready\nwarning busy\nend');
      assert.equal(docker.matched, 1);
      const failure = await call('logs', { source: 'docker', target: 'missing', compact: true });
      assert.equal(failure.exitCode, 9);
      assert.equal(failure.stdout.trim(), 'unavailable');
      assert.equal(failure.matched, undefined);
    } finally {
      process.env.PATH = originalPath;
      await closeAll();
    }
  });

  await test('output pages restore only the missing middle without a second dispatch or audit leak', local, async () => {
    const source = 'ABa😀b😀cYZ';
    const reply = await call('script', { script: 'echo once >> paged; printf ' + source, compact: true, maxOutputChars: 5 });
    assert.equal(reply.stdout, 'AB…YZ');
    const [{ id, stream, at, chars }] = reply.outputRefs;
    assert.equal(stream, 'stdout');
    assert.equal(chars, source.length - 4);
    const sent = frames;
    let offset = 0;
    let middle = '';
    do {
      const page = await callTool('ssh_output', { id, offset, limit: 2 });
      assert.ok(page.text.length > 0 && page.text.length <= 2);
      assert.equal(Buffer.from(page.text).toString(), page.text);
      middle += page.text;
      offset = page.nextOffset;
    } while (offset !== null);
    assert.equal(reply.stdout.slice(0, at) + middle + reply.stdout.slice(at + 1), source);
    assert.deepEqual(await callTool('ssh_output', { id, offset: chars }), { text: '', nextOffset: null });
    for (const bad of [{ offset: 2 }, { offset: -1 }, { offset: chars + 1 }, { limit: 1 }, { limit: 65537 }]) {
      await assert.rejects(callTool('ssh_output', { id, ...bad }), /offset|limit/);
    }
    assert.equal(frames, sent);
    assert.equal(fs.readFileSync(path.join(sandbox, 'paged'), 'utf8'), 'once\n');
    const audit = fs.readFileSync(path.join(sandbox, 'audit.jsonl'), 'utf8');
    assert.ok(!audit.includes(id) && !audit.includes(source));
    const now = Date.now;
    try {
      Date.now = () => now() + 300001;
      await assert.rejects(callTool('ssh_output', { id }), /expired/);
    } finally {
      Date.now = now;
    }
    await assert.rejects(callTool('ssh_output', { id }), /unavailable/);
    const privateReply = await call('script', { script: 'echo private', maxOutputChars: 1, cacheOutput: false });
    assert.equal(privateReply.truncated, true);
    assert.equal(privateReply.outputRefs, undefined);
  });

  await test('output references identify omitted batch rows and independent streams', local, async () => {
    const batch = await call('batch', { commands: ['printf first', 'printf second; exit 7'], maxOutputChars: 1 });
    assert.equal(batch.exitCode, 7);
    assert.deepEqual(batch.outputRefs.map((ref) => ref.index), [0, 1]);
    assert.equal(batch.results[1].stdout, '');
    const saved = await call('exec', { command: 'printf main; printf warn >&2', stdin: '', maxOutputChars: 2 });
    const refs = [...batch.outputRefs, ...saved.outputRefs];
    const pages = await Promise.all(refs.map(({ id }) => callTool('ssh_output', { id })));
    assert.deepEqual(refs.map((ref) => ref.stream), ['stdout', 'stdout', 'stderr', 'stdout']);
    assert.deepEqual(pages.map((page) => page.text), ['first', 'second', 'warn', 'main']);
  });

  await test('output cache evicts oldest references without invalidating new pages', async () => {
    const { formatOutput } = await import('../src/output.mjs');
    const cache = (stdout) => formatOutput({ stdout }, { maxOutputChars: 1 }).outputRefs[0].id;
    const first = cache('old');
    const ids = Array.from({ length: 256 }, () => cache('new'));
    await assert.rejects(callTool('ssh_output', { id: first }), /unavailable/);
    assert.equal((await callTool('ssh_output', { id: ids[0] })).text, 'new');
    const large = Array.from({ length: 42 }, () => cache('a'.repeat(204800)));
    await assert.rejects(callTool('ssh_output', { id: large[0] }), /unavailable/);
    assert.equal((await callTool('ssh_output', { id: large.at(-1), offset: 204798 })).text, 'aa');
  });

  await test('32 large outputs share one reply budget and preserve failure diagnostics', local, async () => {
    const commands = Array.from({ length: 32 }, (_, index) => 'printf start-' + index + '; printf %0262144d 0; exit ' + (index === 15 ? 7 : 0));
    const reply = await call('batch', { commands, stopOnError: false, compact: true, maxOutputChars: 4096 });
    assert.equal(reply.exitCode, 7);
    assert.equal(reply.truncated, true);
    assert.ok(reply.totalMs >= reply.durationMs);
    assert.equal(reply.results.length, 32);
    assert.equal(reply.outputRefs.length, 32);
    assert.equal((await callTool('ssh_output', { id: reply.outputRefs[0].id })).text.length, 4096);
    for (const [index, row] of reply.results.entries()) {
      assert.equal(row.index, index);
      assert.equal(row.exitCode, index === 15 ? 7 : 0);
      assert.equal(row.truncated, true);
      assert.equal(row.stdout.length, 128);
      assert.ok(row.stdout.startsWith('start-' + index));
      assert.ok(row.stdout.endsWith('…' + '0'.repeat(63)));
    }
    const next = await call('exec', { command: 'echo clear', compact: true });
    assert.equal(next.stdout.trim(), 'clear');
    assert.equal(next.durationMs, undefined);
  });

  await test('capture caps never split Unicode characters even before reply budgeting', local, async () => {
    const command = 'printf %0204799d 0; printf 😀后';
    const replies = await Promise.all([
      call('exec', { command, compact: true }),
      call('exec', { command, stdin: '', compact: true }),
      call('script', { script: command, compact: true, maxOutputChars: 0 }),
      call('batch', { commands: [command], maxOutputChars: 31, compact: true }),
    ]);
    for (const reply of replies) {
      assert.equal(reply.exitCode, 0);
      assert.equal(reply.truncated, true);
      assert.ok(reply.totalMs >= reply.durationMs);
      const text = reply.stdout ?? reply.results[0].stdout;
      assert.equal(text, reply.results ? '0'.repeat(15) + '…' + '0'.repeat(15) : '0'.repeat(204799));
    }
    const exact = await call('script', { script: 'printf %0204798d 0; printf 😀', compact: true });
    assert.deepEqual(exact, { exitCode: 0, stdout: '0'.repeat(204798) + '😀' });
  });

  await test('cold opens count toward capacity and queued work survives the idle limit', local, async () => {
    await closeAll();
    const before = launches.length;
    const slow = call('exec', { command: 'sleep 1.2; echo first' });
    const next = call('exec', { command: 'echo second' });
    const other = call('exec', { alias: 'bravo', command: 'sleep 1.2; echo bravo' });
    const waiting = call('exec', { alias: 'charlie', command: 'echo third' });
    assert.equal(launches.length, before + 2);
    await delay(350);
    const open = (await call('session_list')).sessions;
    assert.equal(open.length, 2);
    assert.equal(open[0].busy, true);
    assert.equal(open[0].queued, 1);
    const replies = await Promise.all([slow, next, other, waiting]);
    assert.deepEqual(replies.map((reply) => reply.stdout.trim()), ['first', 'second', 'bravo', 'third']);
    assert.equal(replies[1].connectionReused, true);
    assert.ok(replies[3].queueMs >= 1000);
    assert.equal(launches.length, before + 3);
    await closeAll();
  });

  await test('128 concurrent calls share two slots without losing or reordering work', { ...local, timeout: 15000 }, async () => {
    await closeAll();
    const aliases = ['alpha', 'bravo', 'charlie', 'manual'];
    const before = launches.length;
    const requests = Array.from({ length: 128 }, (_, index) => {
      const alias = aliases[index % aliases.length];
      const command = 'echo ' + index + ' >> order-' + alias + '; echo ' + index;
      return call('exec', { alias, command });
    });
    assert.equal(launches.length - before, 2);
    const replies = await Promise.all(requests);
    assert.equal(launches.length - before, aliases.length);
    assert.equal(replies.filter((reply) => !reply.connectionReused).length, aliases.length);
    assert.ok(replies.every((reply, index) => reply.via === 'session' && reply.exitCode === 0 && reply.stdout.trim() === String(index)));
    for (const [offset, alias] of aliases.entries()) {
      const expected = Array.from({ length: 32 }, (_, index) => offset + index * aliases.length);
      assert.equal(fs.readFileSync(path.join(sandbox, 'order-' + alias), 'utf8'), expected.join('\n') + '\n');
    }
    const open = (await call('session_list')).sessions;
    assert.equal(open.length, 2);
    assert.ok(open.every((session) => !session.busy && !session.queued));
    await closeAll();
  });

  function runMcp(requests, setting) {
    const entry = new URL('../src/mcp.mjs', import.meta.url).href;
    const bootstrap = `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const spawn = childProcess.spawn;
      childProcess.spawn = () => spawn(${JSON.stringify(shell)}, ['-s'], { windowsHide: true });
      syncBuiltinESMExports();
      const { startMcpServer } = await import(${JSON.stringify(entry)});
      startMcpServer();
    `;
    const input = requests.map(({ name = 'ssh_exec', ...options }, index) => JSON.stringify({
      jsonrpc: '2.0', id: index, method: 'tools/call',
      params: { name, arguments: { alias: 'alpha', ...options } },
    })).join('\n') + '\n';
    const child = childProcess.spawnSync(process.execPath, ['--input-type=module', '-e', bootstrap], {
      input, cwd: sandbox, encoding: 'utf8', timeout: 5000, windowsHide: true,
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, SSHCTL_SESSION_IDLE_SEC: '0', SSHCTL_MCP_COMPACT: setting },
    });
    assert.equal(child.status, 0, child.error?.message ?? child.stderr);
    const replies = child.stdout.trim().split('\n').map((line) => JSON.parse(line)).sort((left, right) => left.id - right.id);
    assert.equal(replies.length, requests.length);
    return replies.map((reply) => JSON.parse(reply.result.content[0].text));
  }

  await test('MCP reply budget is shared, overridable per call and independent of diagnostics', local, () => {
    const command = 'printf %06000d 1';
    const [limited, larger, smaller, unlimited, failed, batch] = runMcp([
      { command, compact: false },
      { command, maxOutputChars: 5000 },
      { command, maxOutputChars: 12 },
      { command, maxOutputChars: 0 },
      { command: command + '; false' },
      { name: 'ssh_batch', commands: [command, command] },
    ]);
    assert.equal(limited.stdout.length, 4096);
    assert.equal(limited.outputRefs[0].chars, unlimited.stdout.length - 4095);
    assert.equal(unlimited.outputRefs, undefined);
    assert.equal(limited.truncated, true);
    assert.ok(limited.totalMs >= limited.durationMs);
    assert.equal(larger.stdout.length, 5000);
    assert.equal(smaller.stdout.length, 12);
    assert.equal(unlimited.stdout.trim(), '0'.repeat(5999) + '1');
    assert.equal(unlimited.truncated, undefined);
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.stdout, limited.stdout);
    assert.equal(failed.truncated, true);
    assert.ok(failed.totalMs >= failed.durationMs);
    assert.equal(batch.truncated, true);
    assert.deepEqual(batch.results.map((row) => row.stdout.length), [2048, 2048]);
    assert.ok(batch.results.every((row) => row.truncated && row.stdout.endsWith('1')));
  });

  await test('MCP drains queued calls on EOF, supports compact defaults and closes shells', local, () => {
    for (const setting of [undefined, '0', '1']) {
      const command = 'echo ok';
      const [implicit, full, compact, failed] = runMcp([
        { command }, { command, compact: false }, { command, compact: true }, { command: 'false' },
      ], setting);
      assert.equal(full.stdout.trim(), 'ok');
      assert.deepEqual(compact, { stdout: full.stdout, exitCode: 0 });
      if (setting === '0') assert.equal(implicit.connectionReused, false);
      else assert.deepEqual(implicit, compact);
      assert.equal(full.connectionReused, true);
      assert.equal(full.exitCodeName, 'ok');
      assert.equal(failed.exitCode, 1);
      assert.equal(failed.connectionReused, true);
      assert.ok(failed.totalMs >= failed.durationMs);
    }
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

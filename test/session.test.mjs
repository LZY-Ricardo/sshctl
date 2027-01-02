import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendCapped, findOpenForAlias, frameCommand, MAX_OUTPUT_CHARS, parseSessionOutput, shouldUseSession, toExecResult } from '../src/session.mjs';

// frameCommand: a plain one-line command is framed inline on a single line: the group's stdout+stderr merged,
// its exit code saved, then the sentinel printing that code.
assert.equal(
  frameCommand('echo hello', 'n1'),
  `{ echo hello; } 2>&1; __sshctl_rc=$?; printf '\\n__SSHCTL_DONE_n1__ %d\\n' "$__sshctl_rc"`,
);
assert.equal(
  frameCommand('cd /tmp && pwd', 'abc'),
  `{ cd /tmp && pwd; } 2>&1; __sshctl_rc=$?; printf '\\n__SSHCTL_DONE_abc__ %d\\n' "$__sshctl_rc"`,
);
// an empty command (the readiness probe) is only the sentinel, exit code 0
assert.equal(frameCommand('', 'n1'), `printf '\\n__SSHCTL_DONE_n1__ %d\\n' 0`);
assert.equal(frameCommand('   ', 'n1'), `printf '\\n__SSHCTL_DONE_n1__ %d\\n' 0`);
// a command the interactive shell's reader cannot see through (quotes, `#`, newline) goes through base64 + sh:
// the outer line has no backticks, `#` or newlines, and no double quotes around `$__sshctl_rc`; the script is the
// command in a stderr-merged group
const quoted = frameCommand('echo "a`b" \'c\'', 'n9');
assert.equal(/[`#\n\r]/.test(quoted), false, 'base64 frame line has no backticks, # or newlines');
assert.equal(quoted.includes('"'), false, 'base64 frame line has no double quotes ($__sshctl_rc must not expand early)');
const b64 = /printf %s (\S+) \| base64 -d \| sh;/.exec(quoted);
assert.ok(b64, 'base64 frame line shape');
assert.equal(Buffer.from(b64[1], 'base64').toString('utf8'), '{ echo "a`b" \'c\'\n} 2>&1');
assert.ok(quoted.endsWith(`printf '\\n__SSHCTL_DONE_n9__ %d\\n' $__sshctl_rc`));

// The sentinel line a real sh prints: `printf '\n__SSHCTL_DONE_<nonce>__ <code>\n'` after the command output.
// It starts with a newline (so it ends whatever line the command's output ended with or left open) and is a
// whole line of its own. Output is everything before the sentinel line.
const tail = (nonce, code) => `\n__SSHCTL_DONE_${nonce}__ ${code}\n`;
// `echo hello` leaves "hello\n" in the buffer; the sentinel's leading \n makes the blank line "hello\n\n".
assert.deepEqual(parseSessionOutput(`hello\n${tail('n1', 0)}`, 'n1'), { output: 'hello\n\n', exitCode: 0 });
// empty output: just the sentinel's leading newline
assert.deepEqual(parseSessionOutput(tail('n0', 0), 'n0'), { output: '\n', exitCode: 0 });
// output without a trailing newline (`printf hi`) still gets the sentinel's leading newline
assert.deepEqual(parseSessionOutput(`hi${tail('n1', 0)}`, 'n1'), { output: 'hi\n', exitCode: 0 });
// `tail` starts with \n: parseSessionOutput(text, n) equals the text before a sentinel line found at the end
// exit codes 1 and 127 (the sentinel prints the code it was given, any digits)
assert.deepEqual(parseSessionOutput(tail('n1', 1), 'n1'), { output: '\n', exitCode: 1 });
assert.deepEqual(parseSessionOutput(`\n${tail('n1', 1)}`, 'n1'), { output: '\n\n', exitCode: 1 });
assert.deepEqual(parseSessionOutput(`sh: 1: nope: not found\n${tail('n1', 127)}`, 'n1'), { output: 'sh: 1: nope: not found\n\n', exitCode: 127 });
assert.deepEqual(parseSessionOutput(`x\n${tail('n1', 0)}`, 'n1'), { output: 'x\n\n', exitCode: 0 });
// no sentinel yet -> null
assert.equal(parseSessionOutput('hello\n', 'n1'), null);
assert.equal(parseSessionOutput('', 'n1'), null);
// a similar but different nonce must not match
assert.equal(parseSessionOutput(`x\n${tail('n2', 0)}`, 'n1'), null);
assert.equal(parseSessionOutput(`x\n${tail('n10', 0)}`, 'n1'), null);
assert.equal(parseSessionOutput(`x\n__SSHCTL_DONE_n1__ 0 extra\n`, 'n1'), null);
assert.equal(parseSessionOutput(`x\nx__SSHCTL_DONE_n1__ 0\n`, 'n1'), null);
// a partial sentinel line (no code yet, or no closing newline while still arriving) -> null; once complete, it matches
assert.equal(parseSessionOutput(`hello\n__SSHCTL_DONE_n1__ `, 'n1'), null);
assert.equal(parseSessionOutput(`hello\n__SSHCTL_DONE_n1__`, 'n1'), null);
assert.deepEqual(parseSessionOutput(`hello\n__SSHCTL_DONE_n1__ 0`, 'n1'), { output: 'hello\n', exitCode: 0 });
// CRLF is tolerated
assert.deepEqual(parseSessionOutput(`a\r\n__SSHCTL_DONE_n1__ 0\r\n`, 'n1'), { output: 'a\r\n', exitCode: 0 });
// output containing a previous-completed sentinel-shaped line is still output of this exec: only the LAST line counts
assert.equal(parseSessionOutput(`__SSHCTL_DONE_n1__ 0\nmore`, 'n1'), null);


// appendCapped: under the cap keeps everything; over the cap cuts to exactly the cap
assert.equal(appendCapped('ab', 'cd', 10), 'abcd');
assert.equal(appendCapped('abc', 'def', 4), 'abcd');
assert.equal(MAX_OUTPUT_CHARS, 200 * 1024);
// auto-reuse decision: stdin / saveOutputTo need a fresh ssh; anything else may reuse the alias's session
assert.equal(shouldUseSession({}), true);
assert.equal(shouldUseSession({ stdin: 'x' }), false);
assert.equal(shouldUseSession({ stdin: '' }), false);
assert.equal(shouldUseSession({ saveOutputTo: 'out.txt' }), false);
assert.equal(shouldUseSession({ stdin: 'x', saveOutputTo: 'out.txt' }), false);
assert.equal(shouldUseSession({ stdin: undefined, saveOutputTo: undefined }), true);

// alias lookup over a session list: first open session for the alias, undefined otherwise
const fakeSessions = [
  { id: 's-1', alias: 'alpha', state: 'closed' },
  { id: 's-2', alias: 'beta', state: 'open' },
  { id: 's-3', alias: 'alpha', state: 'open' },
  { id: 's-4', alias: 'alpha', state: 'open' },
];
assert.equal(findOpenForAlias(fakeSessions, 'alpha'), 's-3');
assert.equal(findOpenForAlias(fakeSessions, 'beta'), 's-2');
assert.equal(findOpenForAlias(fakeSessions, 'gamma'), undefined);
assert.equal(findOpenForAlias([], 'alpha'), undefined);
assert.equal(findOpenForAlias([{ id: 's-9', alias: 'alpha', state: 'closed' }], 'alpha'), undefined);

// session result -> ssh_exec shape: stderr is merged into stdout, via marks the session path
assert.deepEqual(
  toExecResult({ id: 's-3', output: 'hi\n\n', exitCode: 0, durationMs: 12, timedOut: false }),
  { exitCode: 0, stdout: 'hi\n\n', stderr: '', durationMs: 12, timedOut: false, truncated: false, via: 'session' },
);
// a truncated session result keeps the flag through the mapping
assert.deepEqual(
  toExecResult({ id: 's-3', output: 'cut', exitCode: 0, durationMs: 12, timedOut: false, truncated: true }),
  { exitCode: 0, stdout: 'cut', stderr: '', durationMs: 12, timedOut: false, truncated: true, via: 'session' },
);
assert.deepEqual(
  toExecResult({ id: 's-3', output: 'partial', timedOut: true, durationMs: 900, error: 'timeout' }),
  { exitCode: null, stdout: 'partial', stderr: '', durationMs: 900, timedOut: true, truncated: false, via: 'session' },
);

// tool layer: validation before ssh, and an unknown session id is a plain error object
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshctl-session-'));
const configFile = path.join(dir, 'config');
fs.writeFileSync(configFile, 'Host alpha\n  HostName 10.0.0.1\n');
process.env.SSHCTL_CONFIG = configFile;
process.env.SSHCTL_DATA_DIR = path.join(dir, 'data');
const { callTool, toolDefinitions } = await import('../src/tools.mjs');

// ssh_exec description mentions the session reuse
assert.match(toolDefinitions.find((t) => t.name === 'ssh_exec').description, /Reuses an open ssh session.*via:'session'/);
assert.equal(toolDefinitions.length, 26);

for (const name of ['ssh_session_open', 'ssh_session_exec', 'ssh_session_list', 'ssh_session_close', 'ssh_session_input', 'ssh_logs', 'ssh_output']) {
  assert.ok(toolDefinitions.some((t) => t.name === name), `${name} is defined`);
}
await assert.rejects(callTool('ssh_session_open', { alias: 'ghost' }), /unknown alias: ghost/);
await assert.rejects(callTool('ssh_session_open', { alias: 'alpha', timeoutSec: 0 }), /timeoutSec/);
await assert.rejects(callTool('ssh_session_exec', { id: 5, command: 'uptime' }), /id must be/);
await assert.rejects(callTool('ssh_session_exec', { id: 's-00000000', command: '  ' }), /command/);
await assert.rejects(callTool('ssh_session_exec', { id: 's-00000000', command: 'uptime', timeoutSec: -1 }), /timeoutSec/);
await assert.rejects(callTool('ssh_session_close', { id: null }), /id must be/);
assert.deepEqual(await callTool('ssh_session_exec', { id: 's-00000000', command: 'uptime' }), { id: 's-00000000', error: 'session closed' });
assert.deepEqual(await callTool('ssh_session_close', { id: 's-00000000' }), { closed: false });
assert.deepEqual(await callTool('ssh_session_list', {}), { sessions: [] });
await assert.rejects(callTool('ssh_session_open', { alias: 'alpha', mode: 'tty' }), /mode must be 'sh' or 'pty'/);

// PTY frames: one line, base64 so the interactive reader cannot misread quotes; the decoded script runs the
// command on the terminal and prints the marker line. parsePtyOutput: the echoed frame line is not output.
const { parsePtyOutput, ptyFrame } = await import('../src/session.mjs');
const pty = ptyFrame('echo hi', 'p1');
assert.equal(/\n/.test(pty.trimEnd()), false, 'a PTY frame is one line');
const ptyB64 = /^stty -echo; printf %s (\S+) > \/tmp\/\.sshctl_rc_p1\.in;/.exec(pty);
assert.ok(ptyB64, 'PTY frame base64 payload shape');
const ptyScript = Buffer.from(ptyB64[1], 'base64').toString('utf8');
assert.ok(ptyScript.includes('</dev/tty >/dev/tty 2>&1'), 'command runs on the terminal');
assert.ok(ptyScript.includes('__SSHCTL_PTY_p1__ %s'), 'marker line printed');
assert.ok(ptyScript.includes('echo $? > /tmp/.sshctl_rc_p1'), 'exit code captured');
assert.deepEqual(parsePtyOutput('junkframe\r\nhello\r\n\r\n__SSHCTL_PTY_p1__ 0\r\nprompt# ', 'p1'), { output: 'hello\r\n\r', exitCode: 0 });
assert.equal(parsePtyOutput('junkframe\r\nhello\r\n', 'p1'), null);
assert.equal(parsePtyOutput('junkframe\r\n__SSHCTL_PTY_p1__ ', 'p1'), null);
assert.deepEqual(parsePtyOutput('junkframe\r\nx\r\n__SSHCTL_PTY_p1__ 127\r\n', 'p1'), { output: 'x\r', exitCode: 127 });
assert.equal(parsePtyOutput('junkframe\r\nx\r\n__SSHCTL_PTY_p2__ 0\r\n', 'p1'), null);

// ssh_session_input: a PTY session accepts text; a sh session and unknown ids are refused (never throw)
assert.deepEqual(await callTool('ssh_session_input', { id: 's-00000000', data: 'x' }), { id: 's-00000000', error: 'session closed', written: false });
await assert.rejects(callTool('ssh_session_input', { id: 's-00000000', data: '' }), /data/);
await assert.rejects(callTool('ssh_session_input', { id: 1, data: 'x' }), /id must be/);

// execOnHost auto-open: with ssh unavailable (empty PATH), openSession fails, so it falls back to runSsh;
// the result still has the ssh_exec shape (no via) and adds exitCodeName.
const { spawnSync } = await import('node:child_process');
const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const handshake = spawnSync(process.execPath, [path.join(import.meta.dirname, '..', manifest.bin.sshctl), 'mcp'], {
  env: { ...process.env, SSHCTL_COLLECT_SEC: '' },
  input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n', encoding: 'utf8', timeout: 5000,
});
assert.equal(handshake.status, 0, handshake.stderr);
assert.deepEqual(JSON.parse(handshake.stdout).result.serverInfo, { name: 'sshctl', version: manifest.version });
const { pathToFileURL } = await import('node:url');
const toolsUrl = pathToFileURL(path.join(import.meta.dirname, '..', 'src', 'tools.mjs')).href;
const childConfig = configFile.replace(/\\/g, '/');
const childData = path.join(dir, 'data-child').replace(/\\/g, '/');
const childCode = `
  const { execOnHost } = await import(${JSON.stringify(toolsUrl)});
  const shape = (r) => ({ exitCode: r.exitCode, via: r.via ?? 'none', exitCodeName: r.exitCodeName, stdout: r.stdout });
  const a = await execOnHost({ alias: 'alpha', command: 'echo 1' });
  const b = await execOnHost({ alias: 'alpha', command: 'echo 2' });
  const c = await Promise.all([execOnHost({ alias: 'alpha', command: 'echo 3' }), execOnHost({ alias: 'alpha', command: 'echo 4' })]);
  const d = await execOnHost({ alias: 'alpha', command: 'echo 5', stdin: 'x' });
  process.stdout.write(JSON.stringify([shape(a), shape(b), ...c.map(shape), shape(d)]));
`;
const fallbackChild = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
  env: { ...process.env, PATH: '', SSHCTL_CONFIG: childConfig, SSHCTL_DATA_DIR: childData },
  encoding: 'utf8',
});
assert.equal(fallbackChild.status, 0, fallbackChild.stderr);
for (const [r, tag] of JSON.parse(fallbackChild.stdout).map((r, i) => [r, 'call ' + i])) {
  assert.equal(r.exitCode, null, tag + ': fallback to runSsh when the session cannot open');
  assert.equal(r.via, 'none', tag + ': plain runSsh result has no via');
  assert.equal(r.exitCodeName, 'spawn failed', tag);
  assert.equal(r.stdout, '', tag);
}
const auditEntries = fs.readFileSync(path.join(childData, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
assert.equal(auditEntries.length, 5, 'one ssh_exec audit line per call');
assert.ok(auditEntries.every((e) => e.tool === 'ssh_exec' && e.exitCode === null), 'audited as ssh_exec, exitCode null');
const saveOutputTo = path.join(dir, 'saved.txt');
fs.writeFileSync(saveOutputTo, 'previous');
const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ssh_exec', arguments: { alias: 'alpha', command: 'true', saveOutputTo } } };
const failedSpawn = spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'bin', 'sshctl.mjs'), 'mcp'], {
  env: { ...process.env, PATH: '', SSHCTL_CONFIG: childConfig, SSHCTL_DATA_DIR: childData, SSHCTL_COLLECT_SEC: '' },
  input: JSON.stringify(request) + '\n', encoding: 'utf8', timeout: 5000,
});
assert.equal(failedSpawn.status, 0, failedSpawn.stderr);
const saved = JSON.parse(JSON.parse(failedSpawn.stdout).result.content[0].text);
assert.equal(saved.exitCode, null);
assert.equal(saved.fullSaved, false);
assert.equal(fs.readFileSync(saveOutputTo, 'utf8'), 'previous');
fs.rmSync(dir, { recursive: true, force: true });

console.log('ok');

// feedStdout: the cap keeps the stream HEAD (first 200 KiB); the rolling buffer keeps only a tail for the
// sentinel, so a single long line (no newline) cannot lose the sentinel and the returned output is the head.
import { feedStdout } from '../src/session.mjs';
{
  let done = null;
  const s = { buffer: '', kept: 0, keptHead: '', dropped: 0, exec: { absorb: (b) => parseSessionOutput(b, 'nz'), done: (r) => { done = r; } } };
  for (let i = 0; i < 15; i++) feedStdout(s, String(i % 10).repeat(20000));
  feedStdout(s, '\n__SSHCTL_DONE_nz__ 0\n');
  assert.ok(done, 'sentinel found after a 300 KB single-line stream');
  assert.equal(done.exitCode, 0);
  assert.equal(done.truncated, true);
  assert.equal(done.output.length, 200 * 1024, 'output is the first 200 KiB');
  assert.equal(done.output.slice(0, 3), '000', 'output starts at the stream head');
}
{
  let done = null;
  const s = { buffer: '', kept: 0, keptHead: '', dropped: 0, exec: { absorb: (b) => parseSessionOutput(b, 'nz'), done: (r) => { done = r; } } };
  feedStdout(s, 'short\n');
  feedStdout(s, '\n__SSHCTL_DONE_nz__ 0\n');
  assert.deepEqual({ out: done.output, trunc: done.truncated, code: done.exitCode }, { out: 'short\n\n', trunc: false, code: 0 });
}

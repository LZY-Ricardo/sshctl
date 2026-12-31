import assert from 'node:assert/strict';
import { appendCapped, exitCodeName, isMuxUnsupported, MAX_STREAM_CHARS, sshOptions } from '../src/runner.mjs';

assert.equal(MAX_STREAM_CHARS, 204800);

// under the limit: accumulated, not truncated
assert.deepEqual(appendCapped('abc', 'de', 5), { text: 'abcde', truncated: false });
// exactly at the limit: still not truncated
assert.deepEqual(appendCapped('', 'x'.repeat(5), 5), { text: 'xxxxx', truncated: false });
// over the limit: cut to max, truncated
assert.deepEqual(appendCapped('abc', 'def', 5), { text: 'abcde', truncated: true });
// already at the limit with more data: stays at max, truncated
assert.deepEqual(appendCapped('abcde', 'f', 5), { text: 'abcde', truncated: true });
// empty chunk: nothing cut
assert.deepEqual(appendCapped('', '', 5), { text: '', truncated: false });

// a real-size stream: first MAX_STREAM_CHARS kept, the rest dropped
let stream = { value: '', truncated: false };
for (const chunk of ['a'.repeat(100000), 'b'.repeat(100000), 'c'.repeat(4800), 'd'.repeat(50)]) {
  const next = appendCapped(stream.value, chunk, MAX_STREAM_CHARS);
  stream = { value: next.text, truncated: stream.truncated || next.truncated };
}
assert.equal(stream.value.length, MAX_STREAM_CHARS);
assert.ok(stream.value.startsWith('a'));
assert.ok(stream.value.endsWith('c'));
assert.equal(stream.truncated, true);

// exitCodeName: every named code, unknown codes, null, timeout wins
assert.equal(exitCodeName(0, false), 'ok');
assert.equal(exitCodeName(1, false), 'error');
assert.equal(exitCodeName(2, false), 'misuse');
assert.equal(exitCodeName(126, false), 'not executable');
assert.equal(exitCodeName(127, false), 'command not found');
assert.equal(exitCodeName(130, false), 'interrupted');
assert.equal(exitCodeName(255, false), 'ssh error');
assert.equal(exitCodeName(42, false), 'exit 42');
assert.equal(exitCodeName(null, false), 'spawn failed');
assert.equal(exitCodeName(undefined, false), 'spawn failed');
assert.equal(exitCodeName(null, true), 'timeout');
assert.equal(exitCodeName(0, true), 'timeout');

// sshOptions: ControlMaster with %C ControlPath by default; plain options when SSHCTL_NO_MUX=1
const withMux = sshOptions({});
assert.ok(withMux.includes('ControlMaster=auto'));
assert.ok(withMux.includes('ControlPersist=600'));
const controlPath = withMux.find((a) => a.startsWith('ControlPath='));
assert.ok(controlPath && controlPath.endsWith('sshctl-cm-%C'), controlPath);
const plain = sshOptions({ SSHCTL_NO_MUX: '1' });
assert.ok(!plain.some((a) => /Control|sshctl-cm/.test(a)));
assert.deepEqual(plain, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10']);

// mux rejection detection (OpenSSH on Windows)
assert.ok(isMuxUnsupported('getsockname failed: Not a socket\nRead from remote host 1.2.3.4: Unknown error\n'));
assert.ok(isMuxUnsupported('ControlPath too long'));
assert.ok(!isMuxUnsupported('Permission denied (publickey).'));

// runChild option validation rejects bad timeout and bad stdin/saveOutputTo before spawning ssh
const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const dir = mkdtempSync(join(tmpdir(), 'sshctl-runner-'));
const configFile = join(dir, 'config');
writeFileSync(configFile, 'Host alpha\n  HostName 10.0.0.1\n');
process.env.SSHCTL_CONFIG = configFile;
const { runSsh, runScp } = await import('../src/runner.mjs');
for (const timeoutSec of [0, -1, NaN, '5']) {
  await assert.rejects(runSsh('alpha', 'true', timeoutSec), /timeoutSec/);
}
await assert.rejects(runSsh('alpha', 'true', 5, { stdin: 42 }), /stdin/);
await assert.rejects(runSsh('alpha', 'true', 5, { stdin: 'x'.repeat(1024 * 1024 + 1) }), /stdin/);
await assert.rejects(runSsh('alpha', 'true', 5, { saveOutputTo: '' }), /saveOutputTo/);
await assert.rejects(runSsh('alpha', 'true', 5, { saveOutputTo: dir }), /directory/);
await assert.rejects(runSsh('ghost', 'true', 5), /unknown alias: ghost/);
await assert.rejects(runSsh('alpha', '  '), /command must be a non-empty string/);
await assert.rejects(runScp(['-oProxyCommand=x', 'a:b']), /must not start with "-"/);
rmSync(dir, { recursive: true, force: true });

console.log('ok');

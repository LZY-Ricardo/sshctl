import assert from 'node:assert/strict';
import { parseReadOutput, readCommand, shellQuote, validateRemotePath, writeCommand } from '../src/files.mjs';

// shellQuote: one single-quoted word, ' becomes '\''
assert.equal(shellQuote('a b'), "'a b'");
assert.equal(shellQuote("it's"), "'it'\\''s'");
assert.equal(shellQuote('$HOME'), "'$HOME'");
assert.equal(shellQuote('`id`'), "'`id`'");
assert.equal(shellQuote('a\nb'), "'a\nb'");
assert.equal(shellQuote("'"), "''\\'''");
assert.equal(shellQuote('/tmp/x y/$(rm)'), "'/tmp/x y/$(rm)'");

// validateRemotePath: accepts absolute and relative, rejects leading -, empty, NUL, > 4096, non-strings
assert.equal(validateRemotePath('/etc/hostname'), '/etc/hostname');
assert.equal(validateRemotePath('logs/app.log'), 'logs/app.log');
assert.equal(validateRemotePath('a'.repeat(4096)).length, 4096);
for (const bad of ['-x', '--help', '', null, undefined, 7, '/tmp/a\0b', 'a'.repeat(4097)]) {
  assert.throws(() => validateRemotePath(bad), /path/, `rejects ${JSON.stringify(bad)}`);
}

// parseReadOutput: awk lines + wc total
const awkSample = '     1\talpha\n     2\t\n     4\tbeta\n10\n';
assert.deepEqual(parseReadOutput(awkSample, 1, 3), { content: 'alpha\n\nbeta', lines: 10, truncated: true });
// the whole file fit: not truncated
assert.deepEqual(parseReadOutput('     1\tonly\n', 1, 5), { content: 'only', lines: 1, truncated: false });
// offset beyond EOF: empty content, false truncation
assert.deepEqual(parseReadOutput('3\n', 5, 5), { content: '', lines: 3, truncated: false });
// empty file: wc prints 0, awk nothing
assert.deepEqual(parseReadOutput('0\n', 1, 10), { content: '', lines: 0, truncated: false });
// last page ending exactly at the total: not truncated
assert.deepEqual(parseReadOutput('     9\tx\n', 9, 1), { content: 'x', lines: 9, truncated: false });
// CRLF from the remote is tolerated
assert.deepEqual(parseReadOutput('     1\ta\r\n     2\tb\r\n2\r\n', 1, 2), { content: 'a\nb', lines: 2, truncated: false });

// readCommand: one awk + wc on the quoted path
assert.equal(readCommand("/tmp/it's file", 1, 200), "awk 'NR>=1 && NR<=200 { printf \"%6d\\t%s\\n\", NR, $0 }' '/tmp/it'\\''s file' && wc -l < '/tmp/it'\\''s file'");
assert.equal(readCommand('/etc/hostname', 5, 10), "awk 'NR>=5 && NR<=14 { printf \"%6d\\t%s\\n\", NR, $0 }' '/etc/hostname' && wc -l < '/etc/hostname'");

// writeCommand: base64 of utf8 content, tmp under remote $$ pid, then mv
const sampleWrite = writeCommand('/tmp/a', 'hi');
assert.ok(sampleWrite.includes("tmp='/tmp/a'.sshctl.tmp.$$"));
assert.ok(sampleWrite.includes("printf %s 'aGk=' | base64 -d"));
assert.ok(sampleWrite.includes(`mv "$tmp" '/tmp/a'`));
assert.ok(writeCommand('/tmp/a b', '').includes("printf %s '' | base64 -d"));
assert.ok(writeCommand('/x', 'héllo').includes(Buffer.from('héllo').toString('base64')));
assert.throws(() => writeCommand('/tmp/a', 42), /content must be a string/);
assert.throws(() => writeCommand('/tmp/a', 'x'.repeat(1024 * 1024 + 1)), /at most 1048576/);
assert.ok(writeCommand('/tmp/a', 'x'.repeat(1024 * 1024)).length > 1024 * 1024);

// writeRemote returns { alias, path, ok, bytes }; a remote failure gives ok:false, never throws
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshctl-files-'));
fs.writeFileSync(path.join(dir, 'config'), 'Host alpha\n  HostName 10.0.0.1\n');
process.env.SSHCTL_CONFIG = path.join(dir, 'config');
const { readRemote, writeRemote } = await import('../src/files.mjs');
await assert.rejects(readRemote({ alias: 'ghost', path: '/x' }), /unknown alias: ghost/);
await assert.rejects(readRemote({ alias: 'alpha', path: '-x' }), /must not start/);
await assert.rejects(writeRemote({ alias: 'alpha', path: '/x', content: 5 }), /content must be a string/);
// empty PATH in a child makes spawn('ssh') fail with ENOENT → read gives { error }, write gives ok:false
const { spawnSync } = await import('node:child_process');
const src = new URL('../src/', import.meta.url).href;
const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
  const { readRemote, writeRemote } = await import(${JSON.stringify(src + 'files.mjs')});
  console.log(JSON.stringify([await readRemote({ alias: 'alpha', path: '/x' }), await writeRemote({ alias: 'alpha', path: '/x', content: 'hi' })]));
`], { env: { ...process.env, PATH: '', SSHCTL_CONFIG: process.env.SSHCTL_CONFIG, SSHCTL_NO_MUX: '1' }, encoding: 'utf8' });
assert.equal(probe.status, 0, probe.stderr);
const [unreachableRead, unreachableWrite] = JSON.parse(probe.stdout);
assert.equal(unreachableRead.exitCode, null);
assert.match(unreachableRead.error, /ENOENT/);
assert.equal(unreachableRead.durationMs >= 0, true);
assert.equal(unreachableWrite.ok, false);
assert.equal(unreachableWrite.bytes, 2);
assert.equal(unreachableWrite.exitCode, null);
assert.equal(unreachableWrite.alias, 'alpha');
fs.rmSync(dir, { recursive: true, force: true });

console.log('ok');

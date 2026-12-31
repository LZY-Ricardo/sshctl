import assert from 'node:assert/strict';
import { parseCrontab, validateCommand, validateSchedule } from '../src/cron.mjs';
import { shellQuote } from '../src/files.mjs';

// parseCrontab: comments, blanks, env assignments and short lines are skipped
const text = [
  '# m h dom mon dow command',
  'SHELL=/bin/bash',
  'MAILTO=""',
  '',
  '   ',
  '0 3 * * * /usr/local/bin/backup.sh --quiet',
  '*/5 * * * * echo hi > /tmp/hi',
  '1,2,3 4-5 MON-FRI 1 1 /bin/multi field   command',
  '15 4 * * 1-5 root',
].join('\r\n');
assert.deepEqual(parseCrontab(text), [
  { line: '0 3 * * * /usr/local/bin/backup.sh --quiet', schedule: '0 3 * * *', command: '/usr/local/bin/backup.sh --quiet' },
  { line: '*/5 * * * * echo hi > /tmp/hi', schedule: '*/5 * * * *', command: 'echo hi > /tmp/hi' },
  { line: '1,2,3 4-5 MON-FRI 1 1 /bin/multi field   command', schedule: '1,2,3 4-5 MON-FRI 1 1', command: '/bin/multi field command' },
  { line: '15 4 * * 1-5 root', schedule: '15 4 * * 1-5', command: 'root' },
]);
assert.deepEqual(parseCrontab(''), []);
assert.deepEqual(parseCrontab('SHELL=/bin/bash\n'), []);
assert.deepEqual(parseCrontab('0 * * * onlyfour\n'), []);

// validateSchedule: 5 fields from the allowed alphabet
for (const good of ['* * * * *', '*/5 * * * *', '1,2,3 4-5 1-5 MON-FRI 0', '0 3 * * *', '0 0 1 JAN-MAR 7']) {
  assert.equal(validateSchedule(good), good);
}
assert.equal(validateSchedule('  0   3 * * *  '), '0 3 * * *');
for (const bad of ['* * * *', '* * * * * *', '*/x * * * *', '0 3 * * MON-', 'a * * * *', '', null, '0 3 * * *; rm -rf /']) {
  assert.throws(() => validateSchedule(bad), /schedule/, `rejects ${JSON.stringify(bad)}`);
}

// validateCommand: non-empty, single line
assert.equal(validateCommand('echo hi'), 'echo hi');
for (const bad of ['', '  ', null, 'a\nb', 'a\rb']) {
  assert.throws(() => validateCommand(bad), /command/, `rejects ${JSON.stringify(bad)}`);
}

// the quoted line used by cron add/remove wraps a command with ' correctly
const line = `${validateSchedule('0 3 * * *')} ${validateCommand("echo 'it' >> /tmp/x")}`;
assert.equal(line, "0 3 * * * echo 'it' >> /tmp/x");
assert.equal(shellQuote(line), "'0 3 * * * echo '\\''it'\\'' >> /tmp/x'");

// Tool layer wiring: unknown alias is audited (ok:false, exitCode null) and rethrown before ssh is spawned.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshctl-cron-'));
const configFile = path.join(dir, 'config');
fs.writeFileSync(configFile, 'Host alpha\n  HostName 10.0.0.1\n');
process.env.SSHCTL_CONFIG = configFile;
process.env.SSHCTL_DATA_DIR = path.join(dir, 'data');
const { callTool } = await import('../src/tools.mjs');
const { listAudit } = await import('../src/audit.mjs');
for (const [tool, args] of [
  ['ssh_cron_list', { alias: 'ghost' }],
  ['ssh_cron_add', { alias: 'ghost', schedule: '0 3 * * *', command: 'echo hi' }],
  ['ssh_cron_remove', { alias: 'ghost', line: '0 3 * * * echo hi' }],
]) {
  await assert.rejects(callTool(tool, args), /unknown alias: ghost/);
  const entry = listAudit({ limit: 1 }).entries[0];
  assert.equal(entry.tool, tool);
  assert.equal(entry.ok, false);
  assert.equal(entry.exitCode, null);
  assert.equal(entry.durationMs, 0);
}
assert.equal(listAudit({ limit: 1 }).entries[0].command, '0 3 * * * echo hi', 'cron add/remove audit keeps the command line');
// invalid schedule is caught before ssh
await assert.rejects(callTool('ssh_cron_add', { alias: 'alpha', schedule: '0 3 * *', command: 'echo hi' }), /schedule/);
fs.rmSync(dir, { recursive: true, force: true });

console.log('ok');

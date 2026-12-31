import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshctl-audit-'));
const configFile = path.join(dir, 'config');
fs.writeFileSync(configFile, 'Host alpha bravo\n  HostName 10.0.0.1\n');
process.env.SSHCTL_CONFIG = configFile;
process.env.SSHCTL_DATA_DIR = path.join(dir, 'data');

const { auditFile, auditLog, listAudit, withAudit } = await import('../src/audit.mjs');
const { toolDefinitions } = await import('../src/tools.mjs');

assert.equal(auditFile(), path.join(dir, 'data', 'audit.jsonl'));
assert.deepEqual(listAudit(), { entries: [], count: 0 });

const longCommand = 'x'.repeat(600);
auditLog({ tool: 'ssh_exec', alias: 'alpha', ok: true, exitCode: 0, durationMs: 12, command: longCommand });
auditLog({ tool: 'ssh_cluster', alias: 'bravo', ok: false, exitCode: 255, durationMs: 30, command: 'uptime' });
auditLog({ tool: 'ssh_upload', alias: 'alpha', ok: true, exitCode: 0, durationMs: 5, localPath: 'C:/a.txt', remotePath: '/tmp/a.txt' });

const all = listAudit();
assert.equal(all.count, 3);
assert.equal(all.entries[0].tool, 'ssh_exec');
assert.equal(all.entries[0].command.length, 500);
assert.equal(all.entries[0].ok, true);
assert.ok(!Number.isNaN(Date.parse(all.entries[0].ts)));
assert.deepEqual(Object.keys(all.entries[0]), ['ts', 'tool', 'alias', 'ok', 'exitCode', 'durationMs', 'command']);
assert.equal(all.entries[1].ok, false);
assert.equal(all.entries[1].exitCode, 255);
assert.deepEqual(Object.keys(all.entries[2]), ['ts', 'tool', 'alias', 'ok', 'exitCode', 'durationMs', 'localPath', 'remotePath']);
assert.equal(all.entries[2].localPath, 'C:/a.txt');

assert.deepEqual(listAudit({ alias: 'bravo' }).entries.map((e) => e.tool), ['ssh_cluster']);
assert.equal(listAudit({ alias: 'alpha', limit: 1 }).entries[0].tool, 'ssh_upload');
assert.throws(() => listAudit({ alias: 'ghost' }), /unknown alias: ghost/);
assert.throws(() => listAudit({ alias: '../x' }), /invalid alias/);

// limit: default 50, max 500
for (let i = 0; i < 60; i++) auditLog({ tool: 'ssh_exec', alias: 'alpha', ok: true, exitCode: 0, durationMs: i, command: `c${i}` });
assert.equal(listAudit().count, 50);
assert.equal(listAudit().entries.at(-1).command, 'c59');
assert.equal(listAudit({ limit: 9999 }).count, 63);

// a failing audit write warns on stderr and does not throw
const blocked = path.join(dir, 'blocked');
fs.writeFileSync(blocked, 'not a dir');
process.env.SSHCTL_DATA_DIR = blocked;
let warning = '';
const write = process.stderr.write.bind(process.stderr);
process.stderr.write = (text) => { warning += text; return true; };
auditLog({ tool: 'ssh_exec', alias: 'alpha', ok: true, exitCode: 0, durationMs: 1, command: 'x' });
process.stderr.write = write;
assert.match(warning, /audit log write failed/);
process.env.SSHCTL_DATA_DIR = path.join(dir, 'data');

// withAudit: resolves -> one line from the result; throws -> one ok:false line with exitCode null, error rethrown
const withResult = await withAudit({ tool: 'ssh_exec', alias: 'alpha', extra: { command: 'echo hi' } }, async () => ({ exitCode: 0, durationMs: 7, timedOut: false }));
assert.equal(withResult.durationMs, 7);
let after = listAudit({ limit: 2 }).entries;
assert.equal(after.at(-1).ok, true);
assert.equal(after.at(-1).exitCode, 0);
assert.equal(after.at(-1).durationMs, 7);
assert.equal(after.at(-1).command, 'echo hi');
assert.equal(after.at(-1).tool, 'ssh_exec');

const spawnError = new Error('spawn ssh ENOENT');
await assert.rejects(
  withAudit({ tool: 'ssh_upload', alias: 'alpha', extra: { localPath: 'C:/a.txt', remotePath: '/tmp/a.txt' } }, async () => { throw spawnError; }),
  (err) => err === spawnError,
);
after = listAudit({ limit: 1 }).entries[0];
assert.deepEqual(Object.keys(after), ['ts', 'tool', 'alias', 'ok', 'exitCode', 'durationMs', 'localPath', 'remotePath']);
assert.equal(after.tool, 'ssh_upload');
assert.equal(after.ok, false);
assert.equal(after.exitCode, null);
assert.equal(after.durationMs, 0);

// withAudit: nonzero exit and timeout are ok:false with the real exitCode
await withAudit({ tool: 'ssh_exec', alias: 'alpha', extra: {} }, async () => ({ exitCode: 255, durationMs: 3, timedOut: false }));
assert.equal(listAudit({ limit: 1 }).entries[0].ok, false);
assert.equal(listAudit({ limit: 1 }).entries[0].exitCode, 255);
await withAudit({ tool: 'ssh_exec', alias: 'alpha', extra: {} }, async () => ({ exitCode: null, durationMs: 60000, timedOut: true }));
const timedOutEntry = listAudit({ limit: 1 }).entries[0];
assert.equal(timedOutEntry.ok, false);
assert.equal(timedOutEntry.exitCode, null);

// the tool layer wires withAudit: exec on a bad alias throws before spawning and is still audited, then rethrown
const { callTool } = await import('../src/tools.mjs');
const beforeToolCalls = listAudit({ limit: 9999 }).count;
await assert.rejects(callTool('ssh_exec', { alias: 'ghost', command: 'uptime' }), /unknown alias: ghost/);
const afterToolCalls = listAudit({ limit: 9999 }).count;
assert.equal(afterToolCalls, beforeToolCalls + 1, 'exactly one audit line for the failed exec');
const ghostEntry = listAudit({ limit: 1 }).entries[0];
assert.deepEqual(Object.keys(ghostEntry), ['ts', 'tool', 'alias', 'ok', 'exitCode', 'durationMs', 'command']);
assert.equal(ghostEntry.tool, 'ssh_exec');
assert.equal(ghostEntry.alias, 'ghost');
assert.equal(ghostEntry.ok, false);
assert.equal(ghostEntry.exitCode, null);
assert.equal(ghostEntry.command, 'uptime');

const auditTool = toolDefinitions.find((t) => t.name === 'ssh_audit');
assert.ok(auditTool);
assert.deepEqual(auditTool.inputSchema.required, undefined);
assert.deepEqual(Object.keys(auditTool.inputSchema.properties).sort(), ['alias', 'limit']);

fs.rmSync(dir, { recursive: true, force: true });
console.log('ok');

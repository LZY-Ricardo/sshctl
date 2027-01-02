import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Temp ssh config so the test does not depend on the user's ~/.ssh/config.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshctl-cluster-'));
const configFile = path.join(dir, 'config');
fs.writeFileSync(configFile, 'Host alpha bravo charlie\n  HostName 10.0.0.1\n');
process.env.SSHCTL_CONFIG = configFile;

const { cluster, runPool, validateClusterArgs } = await import('../src/cluster.mjs');

assert.throws(() => validateClusterArgs({ aliases: ['alpha', 'ghost'], command: 'hostname' }), /unknown alias: ghost/);
assert.throws(() => validateClusterArgs({ aliases: [], command: 'hostname' }), /non-empty array/);
assert.throws(() => validateClusterArgs({ aliases: 'alpha', command: 'hostname' }), /non-empty array/);
assert.throws(() => validateClusterArgs({ aliases: ['alpha'], command: ' ' }), /command/);
assert.throws(() => validateClusterArgs({ aliases: ['alpha'], command: 'x', concurrency: 0 }), /concurrency/);

assert.equal(validateClusterArgs({ aliases: ['alpha'], command: 'x' }).limit, 4);
assert.equal(validateClusterArgs({ aliases: ['alpha'], command: 'x', concurrency: 3 }).limit, 3);
assert.equal(validateClusterArgs({ aliases: ['alpha'], command: 'x', concurrency: 99 }).limit, 16);

// pool: bounded parallelism, input order kept, a throwing host becomes { alias, error }
let inFlight = 0;
let peak = 0;
const aliases = ['a', 'b', 'c', 'd', 'e'];
const results = await runPool(aliases, 2, async (alias) => {
  peak = Math.max(peak, ++inFlight);
  await new Promise((resolve) => setTimeout(resolve, 5));
  inFlight--;
  if (alias === 'c') throw new Error('boom');
  return { exitCode: 0 };
});
assert.equal(peak, 2);
assert.deepEqual(results.map((r) => r.alias), aliases);
assert.deepEqual(results[2], { alias: 'c', error: 'boom' });

const out = await cluster({ aliases: ['charlie', 'alpha'], command: 'hostname', concurrency: 1 }, async (args) => ({ exitCode: 0, stdout: args.alias }));
assert.deepEqual(out.results.map((r) => r.stdout), ['charlie', 'alpha']);

// tool layer composition: ssh_cluster's execOne is execOnHostAudited('ssh_cluster', ...). In a child process
// with an empty PATH, spawn('ssh') fails with ENOENT; each host still gets an audit line (ok:false,
// exitCode null) and runPool keeps per-host results in input order.
const { spawnSync } = await import('node:child_process');
const childEnv = { ...process.env, PATH: '', SSHCTL_CONFIG: configFile, SSHCTL_DATA_DIR: path.join(dir, 'auditdata') };
const { pathToFileURL } = await import('node:url');
const srcDir = path.join(import.meta.dirname, '..', 'src');
const childCode = `
  const { callTool } = await import(${JSON.stringify(pathToFileURL(path.join(srcDir, 'tools.mjs')).href)});
  const out = await callTool('ssh_cluster', { aliases: ['bravo', 'alpha'], command: 'hostname' });
  process.stdout.write(JSON.stringify(out));
`;
const child = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], { env: childEnv, encoding: 'utf8' });
assert.equal(child.status, 0, child.stderr);
const childOut = JSON.parse(child.stdout);
assert.deepEqual(childOut.results.map((r) => r.alias), ['bravo', 'alpha']);
for (const r of childOut.results) {
  assert.equal(r.exitCode, null, 'spawn failure reports exitCode null');
  assert.match(r.stderr, /ENOENT|spawn ssh/i, 'spawn error text lands in stderr');
}
const auditLines = fs.readFileSync(path.join(dir, 'auditdata', 'audit.jsonl'), 'utf8').trim().split('\n');
assert.deepEqual(auditLines.map((line) => JSON.parse(line).alias), ['bravo', 'alpha'], 'one audit line per host, input order');
const audit = JSON.parse(auditLines[0]);
assert.deepEqual(Object.keys(audit), ['ts', 'tool', 'alias', 'ok', 'exitCode', 'durationMs', 'connectionReused', 'connectMs', 'queueMs', 'totalMs', 'timedOut', 'truncated', 'command']);
assert.equal(audit.connectionReused, false);
assert.ok(audit.totalMs >= audit.durationMs);
assert.equal(audit.tool, 'ssh_cluster');
assert.equal(audit.ok, false);
assert.equal(audit.exitCode, null);
assert.equal(audit.command, 'hostname');

fs.rmSync(dir, { recursive: true, force: true });
console.log('ok');

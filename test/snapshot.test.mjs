import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshctl-snap-'));
const configFile = path.join(dir, 'config');
fs.writeFileSync(configFile, 'Host alpha bravo\n  HostName 10.0.0.1\n');
process.env.SSHCTL_CONFIG = configFile;
process.env.SSHCTL_DATA_DIR = path.join(dir, 'data');

const { latestSnapshots, listSnapshots, saveSnapshot, snapshotsDir } = await import('../src/snapshot.mjs');

assert.equal(snapshotsDir(), path.join(dir, 'data', 'snapshots'));
assert.deepEqual(listSnapshots({ alias: 'alpha' }), { alias: 'alpha', count: 0, snapshots: [] });

saveSnapshot('alpha', { hostname: 'a', uptimeSec: 1 });
saveSnapshot('alpha', { hostname: 'a', uptimeSec: 2 });
saveSnapshot('alpha', { hostname: 'a', uptimeSec: 3 });
saveSnapshot('bravo', { hostname: 'b', uptimeSec: 9 });

assert.ok(fs.existsSync(path.join(dir, 'data', 'snapshots', 'alpha.jsonl')));
const two = listSnapshots({ alias: 'alpha', limit: 2 });
assert.equal(two.count, 2);
assert.deepEqual(two.snapshots.map((s) => s.uptimeSec), [2, 3]);
assert.equal(two.snapshots[0].alias, 'alpha');
assert.ok(!Number.isNaN(Date.parse(two.snapshots[0].ts)));

assert.equal(listSnapshots({ alias: 'alpha', limit: 999 }).count, 3);
assert.equal(listSnapshots({ alias: 'alpha' }).count, 3);
assert.throws(() => listSnapshots({ alias: 'ghost' }), /unknown alias: ghost/);

const latest = latestSnapshots();
assert.deepEqual(Object.keys(latest.snapshots).sort(), ['alpha', 'bravo']);
assert.equal(latest.snapshots.alpha.uptimeSec, 3);
assert.equal(latest.snapshots.bravo.uptimeSec, 9);

fs.rmSync(dir, { recursive: true, force: true });
console.log('ok');

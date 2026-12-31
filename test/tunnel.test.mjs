import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshctl-tunnel-'));
const configFile = path.join(dir, 'config');
fs.writeFileSync(configFile, 'Host alpha\n  HostName 10.0.0.1\n');
process.env.SSHCTL_CONFIG = configFile;

const dataDir = path.join(dir, 'data');
process.env.SSHCTL_DATA_DIR = dataDir;
const { closeTunnel, listTunnels, pickFreePort, pruneTunnels, readTunnels, tunnelAliveFromTasklistOutput, tunnelsFile, validateTunnelArgs } = await import('../src/tunnel.mjs');
const ok = { alias: 'alpha', remoteHost: '127.0.0.1', remotePort: 22 };

assert.deepEqual(validateTunnelArgs(ok), { ...ok, localPort: undefined });
assert.deepEqual(validateTunnelArgs({ ...ok, localPort: 8080 }).localPort, 8080);

for (const remoteHost of ['a b', 'a;rm', 'a|b', '', 'a$b', 'a/b']) {
  assert.throws(() => validateTunnelArgs({ ...ok, remoteHost }), /remoteHost/, `rejects ${JSON.stringify(remoteHost)}`);
}
assert.throws(() => validateTunnelArgs({ ...ok, alias: 'ghost' }), /unknown alias: ghost/);
for (const remotePort of [0, 65536, -1, 22.5, '22', NaN]) {
  assert.throws(() => validateTunnelArgs({ ...ok, remotePort }), /remotePort/, `rejects ${remotePort}`);
}
for (const localPort of [0, 65536, 1.5, '80']) {
  assert.throws(() => validateTunnelArgs({ ...ok, localPort }), /localPort/, `rejects ${localPort}`);
}

const port = await pickFreePort();
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
// the port is really free: binding it again works
await new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => server.close(resolve));
});

// tunnels.json round-trip: dead pid -> exited once then pruned. (On win32 a live pid only counts as a tunnel
// when tasklist reports its image as ssh.exe, which the test process never is; the image check is tested below.)
assert.equal(tunnelsFile(), path.join(dataDir, 'tunnels.json'));
assert.deepEqual(readTunnels(), []);
const now = new Date().toISOString();
const stored = [
  { id: 'alpha:1001', alias: 'alpha', localPort: 1001, remoteHost: '127.0.0.1', remotePort: 22, pid: 999999, startedAt: now },
  { id: 'alpha:1002', alias: 'alpha', localPort: 1002, remoteHost: '127.0.0.1', remotePort: 22, pid: 999998, startedAt: now },
];
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(tunnelsFile(), JSON.stringify(stored));
assert.deepEqual(readTunnels(), stored);
const pruned = pruneTunnels();
assert.equal(pruned.exited.length, 2);
assert.deepEqual(pruned.running, []);
assert.deepEqual(readTunnels(), [], 'dead entries are removed from tunnels.json');
assert.deepEqual(listTunnels().map((t) => [t.id, t.state]), []);
assert.equal(closeTunnel('ghost'), false);
if (process.platform === 'win32') {
  // our own pid is alive but its image is node.exe, not ssh.exe: reported exited, not running
  fs.writeFileSync(tunnelsFile(), JSON.stringify([{ id: 'alpha:1003', alias: 'alpha', localPort: 1003, remoteHost: '127.0.0.1', remotePort: 22, pid: process.pid, startedAt: now }]));
  const reused = pruneTunnels();
  assert.equal(reused.exited.length, 1);
  assert.deepEqual(reused.running, []);
  assert.deepEqual(readTunnels(), []);
}

// win32 image check: a live pid is our tunnel only if its image is ssh.exe (pid reuse gives another image)
assert.equal(tunnelAliveFromTasklistOutput('"ssh.exe","4321","Console","1","18,000 K"\r\n', 4321), true);
assert.equal(tunnelAliveFromTasklistOutput('"SSH.EXE","4321","Console","1","18,000 K"\r\n', 4321), true);
assert.equal(tunnelAliveFromTasklistOutput('"notepad.exe","4321","Console","1","18,000 K"\r\n', 4321), false);
assert.equal(tunnelAliveFromTasklistOutput('INFO: No tasks are running which match the specified criteria.\r\n', 4321), false);
assert.equal(tunnelAliveFromTasklistOutput('', 4321), false);
// a different ssh.exe pid is not this tunnel
assert.equal(tunnelAliveFromTasklistOutput('"ssh.exe","999","Console","1","18,000 K"\r\n', 4321), false);
// other rows alongside it do not hide our ssh.exe row
assert.equal(tunnelAliveFromTasklistOutput('"notepad.exe","1","Console","1","18,000 K"\r\n"ssh.exe","4321","Console","1","18,000 K"\r\n', 4321), true);

fs.rmSync(dir, { recursive: true, force: true });
console.log('ok');

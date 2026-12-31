import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { dataDir } from './audit.mjs';
import { resolveAlias } from './config.mjs';

const REMOTE_HOST_PATTERN = /^[A-Za-z0-9.:-]+$/;
const WAIT_MS = 5000;

const isPort = (value) => Number.isInteger(value) && value >= 1 && value <= 65535;

/** Pure validation for tunnel arguments; alias must resolve in ~/.ssh/config. */
export function validateTunnelArgs({ alias, localPort, remoteHost, remotePort }) {
  resolveAlias(alias);
  if (typeof remoteHost !== 'string' || !REMOTE_HOST_PATTERN.test(remoteHost)) {
    throw new Error('remoteHost must match /^[A-Za-z0-9.:-]+$/');
  }
  if (!isPort(remotePort)) throw new Error('remotePort must be an integer 1-65535');
  if (localPort !== undefined && !isPort(localPort)) throw new Error('localPort must be an integer 1-65535');
  return { alias, localPort, remoteHost, remotePort };
}

function sshTunnelArgs({ alias, localPort, remoteHost, remotePort }) {
  return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ExitOnForwardFailure=yes',
    '-N', '-L', `127.0.0.1:${localPort}:${remoteHost}:${remotePort}`, alias];
}

/** Binds 127.0.0.1:0 to ask the OS for an unused port, then closes the probe server. */
export function pickFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function portAccepts(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function tunnelsFile() {
  return path.join(dataDir(), 'tunnels.json');
}

function tasklistRows(pid) {
  return execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], { timeout: 5000, encoding: 'utf8' });
}

/**
 * Pure: true only when tasklist output has a row for `pid` whose image is ssh.exe. A reused pid belongs to
 * some other image, so it is not our tunnel. tasklist prints "INFO: No tasks are running..." when nothing matches.
 */
export function tunnelAliveFromTasklistOutput(text, pid) {
  const images = String(text).split(/\r?\n/)
    .map((line) => /^"([^"]*)","(\d+)"/.exec(line.trim()))
    .filter((fields) => fields && Number(fields[2]) === pid)
    .map((fields) => fields[1].toLowerCase());
  return images.includes('ssh.exe');
}

// A pid is our tunnel only when it is alive AND (on Windows) its image is ssh.exe. If tasklist cannot run
// (timeout, missing) the pid is assumed alive: pruning or killing on a guess is worse than leaving it listed.
function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== 'win32') return true;
  try {
    return tunnelAliveFromTasklistOutput(tasklistRows(pid), pid);
  } catch (err) {
    process.stderr.write(`sshctl: tasklist check for pid ${pid} failed (${err.message}); assuming tunnel alive\n`);
    return true;
  }
}

/** Reads tunnels.json; missing file → []. */
export function readTunnels() {
  let text;
  try {
    text = fs.readFileSync(tunnelsFile(), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error(`${tunnelsFile()} is not a JSON array`);
  return parsed;
}

function writeTunnels(tunnels) {
  fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  const tmp = `${tunnelsFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(tunnels, null, 2) + '\n');
  fs.renameSync(tmp, tunnelsFile());
}

/** Splits stored tunnels into alive and dead; dead ones are removed from tunnels.json. */
export function pruneTunnels(tunnels = readTunnels()) {
  const running = tunnels.filter((t) => isAlive(t.pid));
  const exited = tunnels.filter((t) => !isAlive(t.pid));
  if (exited.length) writeTunnels(running);
  return { running, exited };
}

export function listTunnels() {
  const { running, exited } = pruneTunnels();
  return [...running.map((t) => ({ ...t, state: 'running' })), ...exited.map((t) => ({ ...t, state: 'exited' }))];
}

/** Kills the tunnel process (if alive) and removes it from tunnels.json. */
export function closeTunnel(id) {
  const tunnels = readTunnels();
  const tunnel = tunnels.find((t) => t.id === id);
  if (!tunnel) return false;
  if (isAlive(tunnel.pid)) process.kill(tunnel.pid);
  writeTunnels(tunnels.filter((t) => t.id !== id));
  return true;
}

function killQuietly(pid) {
  try {
    process.kill(pid);
  } catch {
    // already gone
  }
}

/** Starts a detached `ssh -N -L`, records it in tunnels.json, and waits up to 5s for the local port. */
export async function startTunnel({ alias, localPort, remoteHost, remotePort }) {
  const args = validateTunnelArgs({ alias, localPort, remoteHost, remotePort });
  args.localPort ??= await pickFreePort();
  const child = spawn('ssh', sshTunnelArgs(args), { shell: false, detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let state = 'starting';
  let exitCode = null;
  let spawnError;
  let stderr = '';
  child.once('error', (err) => { spawnError = err; state = 'exited'; });
  child.once('close', (code) => { state = 'exited'; exitCode = code; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const spawned = await new Promise((resolve) => {
    child.once('spawn', () => resolve(true));
    child.once('error', () => resolve(false));
  });
  if (!spawned) return { error: `tunnel failed: ${spawnError.message}` };

  const id = `${alias}:${args.localPort}`;
  const record = { id, alias, localPort: args.localPort, remoteHost, remotePort, pid: child.pid, startedAt: new Date().toISOString() };
  child.unref();
  child.stderr.unref();
  writeTunnels([...readTunnels().filter((t) => t.id !== id), record]);

  const deadline = Date.now() + WAIT_MS;
  let open = false;
  while (Date.now() < deadline && state !== 'exited') {
    if (await portAccepts(args.localPort)) { open = true; break; }
    await sleep(100);
  }
  if (open) return { id, alias, localPort: args.localPort, remoteHost, remotePort, state: 'running' };
  const reason = state === 'exited'
    ? stderr.trim() || `ssh exited (${exitCode})`
    : stderr.trim() || `local port ${args.localPort} did not open within 5s`;
  killQuietly(child.pid);
  writeTunnels(readTunnels().filter((t) => t.id !== id));
  return { error: `tunnel failed: ${reason}` };
}

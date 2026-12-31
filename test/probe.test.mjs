import assert from 'node:assert/strict';
import { parseProbeOutput, probeResult, PROBE_COMMAND } from '../src/probe.mjs';

// Realistic captured output of PROBE_COMMAND on zgocloud (Debian 12, one container, degraded, 1 failed unit),
// plus an ssh MOTD line before the first marker, an overlay mount (must be dropped), a /dev/sda2 mount
// and an efivarfs line (must be dropped).
const stdout = [
  '',
  '## Welcome to server.api18.com ##',
  '@@HOSTNAME',
  'server.api18.com',
  '@@OS',
  'Debian GNU/Linux 12 (bookworm)',
  '@@KERNEL',
  '6.1.0-42-amd64',
  '@@UPTIME',
  '6178764.77',
  '@@LOAD',
  '0.16 0.08 0.02',
  '@@CORES',
  '1',
  '@@MEMINFO',
  'MemTotal:         947524 kB',
  'MemFree:           51200 kB',
  'MemAvailable:     312260 kB',
  'Buffers:           20480 kB',
  'Cached:           250000 kB',
  '@@DISKS',
  'Filesystem     1024-blocks     Used Available Capacity Mounted on',
  'overlay         26021868  7936128  18085740      31% /',
  '/dev/sda2       26021868  7936128  18085740      31% /',
  'efivarfs             128        2       126       2% /sys/firmware/efi/efivars',
  '@@SYSTEMD degraded',
  '@@FAILED',
  '1',
  '@@CONTAINERS',
  '',
].join('\n');

const parsed = parseProbeOutput(stdout, 'zgocloud');
assert.deepEqual(parsed, {
  alias: 'zgocloud',
  hostname: 'server.api18.com',
  os: 'Debian GNU/Linux 12 (bookworm)',
  kernel: '6.1.0-42-amd64',
  uptimeSec: 6178764.77,
  load: [0.16, 0.08, 0.02],
  cpuCores: 1,
  memTotalKb: 947524,
  memAvailableKb: 312260,
  disks: [{ mount: '/', sizeKb: 26021868, usedKb: 7936128, availKb: 18085740, usePct: 31 }],
  systemdState: 'degraded',
  failedUnits: 1,
  containers: [],
  partial: false,
});
assert.equal('durationMs' in parsed, false, 'parseProbeOutput has no durationMs; probeResult adds it');
assert.ok(!parsed.disks.some((d) => d.mount.startsWith('/sys/')), 'efivarfs must be filtered');
assert.equal(parsed.disks.length, 1, 'overlay line must be filtered, /dev/sda2 kept');

// boot mount + container lines + "Up 16 hours" status with a tab separator
const more = stdout
  .replace('@@SYSTEMD degraded', '/dev/sda3       1048576    51200    997376       5% /boot\n/dev/sda4 26021868 7936128 18085740 31% /boot/efi\n@@SYSTEMD running')
  .replace('@@CONTAINERS\n', '@@CONTAINERS\nsharev\tUp 16 hours\n');
const booted = parseProbeOutput(more, 'zgocloud');
assert.equal(booted.partial, false);
assert.deepEqual(booted.containers, [{ name: 'sharev', status: 'Up 16 hours' }]);
assert.deepEqual(booted.disks.map((d) => d.mount), ['/', '/boot', '/boot/efi']);

// garbage / missing fields -> null + partial:true
const noUptime = parseProbeOutput(stdout.replace('6178764.77', 'not-a-number'), 'zgocloud');
assert.equal(noUptime.uptimeSec, null);
assert.equal(noUptime.partial, true);
assert.equal(noUptime.kernel, '6.1.0-42-amd64');

const noLoad = parseProbeOutput(stdout.replace('0.16 0.08 0.02', '0.16 0.08'), 'zgocloud');
assert.equal(noLoad.load, null);
assert.equal(noLoad.partial, true);

const noFailed = parseProbeOutput(stdout.replace('@@FAILED\n1', '@@FAILED'), 'zgocloud');
assert.equal(noFailed.failedUnits, null);
assert.equal(noFailed.partial, true);

const noSystemd = parseProbeOutput(stdout.replace('@@SYSTEMD degraded', '@@SYSTEMD'), 'zgocloud');
assert.equal(noSystemd.systemdState, null);
assert.equal(noSystemd.partial, true);

const noDisks = parseProbeOutput(stdout.replace(/@@DISKS[\s\S]*?@@SYSTEMD/, '@@SYSTEMD'), 'zgocloud');
assert.deepEqual(noDisks.disks, []);
assert.equal(noDisks.partial, true);

const empty = parseProbeOutput('', 'zgocloud');
assert.equal(empty.partial, true);
assert.equal(empty.hostname, null);
assert.deepEqual(empty.load, null);

// remote failure: ssh's own stderr is kept, ssh failure falls back to 'ssh failed'
const failed = probeResult('zgocloud', { exitCode: 255, stdout: '', stderr: 'ssh: connect to host x port 22: Connection timed out\n', durationMs: 1042, timedOut: false });
assert.deepEqual(failed, { alias: 'zgocloud', error: 'ssh: connect to host x port 22: Connection timed out', exitCode: 255, durationMs: 1042 });

const timedOut = probeResult('zgocloud', { exitCode: null, stdout: stdout.slice(0, 40), stderr: '', durationMs: 60000, timedOut: true });
assert.deepEqual(timedOut, { alias: 'zgocloud', error: 'ssh failed', exitCode: null, durationMs: 60000 });

const ok = probeResult('zgocloud', { exitCode: 0, stdout, stderr: 'warning', durationMs: 9, timedOut: false });
assert.equal(ok.partial, false);
assert.equal(ok.durationMs, 9);

// the remote command is ONE line and reads only what the spec allows
assert.equal(PROBE_COMMAND.includes('\n'), false);
for (const piece of ['/proc/uptime', '/proc/loadavg', '/proc/meminfo', 'df -P -x tmpfs -x devtmpfs -x overlay', 'systemctl is-system-running', 'list-units --failed --no-legend --no-pager', 'docker ps --format', 'nproc', 'uname -r', '/etc/os-release', 'hostname']) {
  assert.ok(PROBE_COMMAND.includes(piece), `PROBE_COMMAND should include ${JSON.stringify(piece)}`);
}

console.log('ok');

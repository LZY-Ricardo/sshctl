import { runSsh } from './runner.mjs';

/**
 * ONE remote line for `ssh <alias> <command>`. Each section starts with a
 * `@@KEY` marker on its own line (or `@@KEY value`), and runs to the next
 * marker or EOF, so the parser never depends on locale, column widths, or
 * ssh MOTD noise. Disks are pre-filtered for size; the parser applies the
 * keep-list.
 */
export const PROBE_COMMAND = [
  'echo @@HOSTNAME; hostname 2>/dev/null || cat /etc/hostname',
  'echo @@OS; sed -n \'s/^PRETTY_NAME=//p\' /etc/os-release | head -1 | tr -d \'"\'',
  'echo @@KERNEL; uname -r',
  'echo @@UPTIME; cut -d" " -f1 /proc/uptime',
  'echo @@LOAD; cut -d" " -f1-3 /proc/loadavg',
  'echo @@CORES; nproc',
  'echo @@MEMINFO; head -5 /proc/meminfo',
  'echo @@DISKS; df -P -x tmpfs -x devtmpfs -x overlay 2>/dev/null',
  'printf "@@SYSTEMD %s\\n" "$(systemctl is-system-running 2>/dev/null || true)"',
  'echo @@FAILED; systemctl list-units --failed --no-legend --no-pager 2>/dev/null | wc -l',
  'echo @@CONTAINERS; docker ps --format \'{{.Names}}\\t{{.Status}}\' 2>/dev/null | head -30',
].join('; ');

// `systemctl is-system-running` prints one of these words; anything else is unusable. (Mocks are not states here.)
const SYSTEMD_STATES = new Set(['running', 'degraded', 'starting', 'initializing', 'stopping', 'maintenance']);

/** Non-empty decimal text -> finite number, else null (non-numeric/missing -> null -> partial). */
function toNumber(text) {
  const trimmed = String(text ?? '').trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) return null;
  return Number(trimmed);
}
const toInt = (text) => {
  const value = toNumber(text);
  return value === null ? null : Math.trunc(value);
};

/** Splits stdout into `{ KEY: [lines...] }`; text before the first `@@` marker (e.g. MOTD) is dropped. */
function splitSections(stdout) {
  const sections = {};
  let current = null;
  for (const rawLine of String(stdout).split(/\r?\n/)) {
    const marker = /^@@([A-Z]+)(?:\s+(.*))?$/.exec(rawLine.trimEnd());
    if (marker) {
      current = marker[1];
      sections[current] = marker[2] === undefined ? [] : [marker[2]];
    } else if (current) {
      sections[current].push(rawLine);
    }
  }
  return sections;
}

const firstLine = (sections, key) => (sections[key] ?? []).find((line) => line.trim())?.trim() ?? '';

// `df -P` columns: 1K-blocks, Used, Available, Capacity, Mounted on; the mount may contain spaces.
function parseDiskLine(line) {
  const cols = line.trim().split(/\s+/);
  if (cols.length < 6 || cols[0] === 'Filesystem') return null;
  return {
    source: cols[0],
    mount: cols.slice(5).join(' '),
    sizeKb: toInt(cols[1]),
    usedKb: toInt(cols[2]),
    availKb: toInt(cols[3]),
    usePct: /^\d+%$/.test(cols[4]) ? Number(cols[4].slice(0, -1)) : null,
  };
}

// Overlay/efivarfs flood df output on these hosts; keep root-ish mounts and real block devices only.
function isKeptDisk(disk) {
  if (!disk || disk.source === 'efivarfs' || disk.source === 'overlay' || disk.source === 'shm') return false;
  return ['/', '/boot', '/boot/efi'].includes(disk.mount) || disk.source.startsWith('/dev/');
}

function parseDisks(sections) {
  const disks = [];
  for (const line of sections.DISKS ?? []) {
    const disk = parseDiskLine(line);
    if (!isKeptDisk(disk)) continue;
    const { source, ...fields } = disk;
    disks.push(fields);
  }
  return disks;
}

function parseMeminfo(sections) {
  const mem = { memTotalKb: null, memAvailableKb: null };
  for (const line of sections.MEMINFO ?? []) {
    const match = /^(MemTotal|MemAvailable):\s+(\d+)/.exec(line);
    if (match) mem[match[1] === 'MemTotal' ? 'memTotalKb' : 'memAvailableKb'] = Number(match[2]);
  }
  return mem;
}

function parseLoad(sections) {
  const load = firstLine(sections, 'LOAD').split(/\s+/).slice(0, 3).map(toNumber);
  return load.length === 3 && load.every((n) => n !== null) ? load : null;
}

function parseContainers(sections) {
  return (sections.CONTAINERS ?? [])
    .filter((line) => line.trim())
    .map((line) => {
      const tab = line.indexOf('\t');
      return tab === -1 ? { name: line.trim(), status: '' } : { name: line.slice(0, tab), status: line.slice(tab + 1) };
    });
}

/** Pure: turns the remote command's stdout into the dashboard status object. `partial` is true when any field is missing or unparseable. */
export function parseProbeOutput(stdout, alias) {
  const sections = splitSections(stdout);
  const hostname = firstLine(sections, 'HOSTNAME') || null;
  const os = firstLine(sections, 'OS') || null;
  const kernel = firstLine(sections, 'KERNEL') || null;
  const uptimeSec = toNumber(firstLine(sections, 'UPTIME'));
  const load = parseLoad(sections);
  const cpuCores = toInt(firstLine(sections, 'CORES'));
  const { memTotalKb, memAvailableKb } = parseMeminfo(sections);
  const disks = parseDisks(sections);
  const systemdState = firstLine(sections, 'SYSTEMD') || null;
  const failedUnits = toInt(firstLine(sections, 'FAILED'));
  const containers = parseContainers(sections);
  const fields = [hostname, os, kernel, uptimeSec, load, cpuCores, memTotalKb, memAvailableKb, failedUnits];
  const partial = fields.some((field) => field === null)
    || !SYSTEMD_STATES.has(systemdState)
    || disks.length === 0;
  return { alias, hostname, os, kernel, uptimeSec, load, cpuCores, memTotalKb, memAvailableKb, disks, systemdState, failedUnits, containers, partial };
}

/** ssh failure maps to the `error` shape; never throws for remote failure. */
export function probeResult(alias, { exitCode, stdout, stderr, durationMs, timedOut }) {
  if (timedOut || exitCode !== 0 || !String(stdout).trim()) {
    return { alias, error: String(stderr ?? '').trim() || 'ssh failed', exitCode, durationMs };
  }
  return { ...parseProbeOutput(stdout, alias), durationMs };
}

/** Handler for the `ssh_probe` tool. `runSsh` validates the alias before spawning. */
export async function probe({ alias, timeoutSec }) {
  return probeResult(alias, await runSsh(alias, PROBE_COMMAND, timeoutSec));
}

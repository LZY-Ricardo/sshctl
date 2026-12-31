import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAlias } from './config.mjs';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

export function snapshotsDir() {
  return path.join(process.env.SSHCTL_DATA_DIR || path.join(os.homedir(), '.sshctl'), 'snapshots');
}

function aliasFile(alias) {
  return path.join(snapshotsDir(), `${alias}.jsonl`);
}

function snapshotFiles() {
  try {
    return fs.readdirSync(snapshotsDir()).filter((name) => name.endsWith('.jsonl')).sort();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return [];
  }
}

/** Appends one snapshot line for a resolved alias. */
export function saveSnapshot(alias, result) {
  const dir = snapshotsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const entry = { ts: new Date().toISOString(), ...result, alias };
  fs.appendFileSync(aliasFile(alias), JSON.stringify(entry) + '\n');
}

function readEntries(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch (err) {
      process.stderr.write(`sshctl: skipping corrupt snapshot line in ${filePath}: ${err.message}\n`);
    }
  }
  return entries;
}

/** Last `limit` snapshots (oldest -> newest) for an alias; default 20, max 200. */
/** Last N snapshots (oldest -> newest) for an alias; default 20, max 200. */
export function listSnapshots({ alias, limit } = {}) {
  resolveAlias(alias);
  const count = Math.min(Math.max(Math.trunc(limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
  const snapshots = readEntries(aliasFile(alias)).slice(-count);
  return { alias, count: snapshots.length, snapshots };
}

/** Latest snapshot per alias that has one. */
export function latestSnapshots() {
  const snapshots = {};
  for (const name of snapshotFiles()) {
    const alias = name.slice(0, -'.jsonl'.length);
    const entries = readEntries(path.join(snapshotsDir(), name));
    if (entries.length) snapshots[alias] = entries[entries.length - 1];
  }
  return { snapshots };
}

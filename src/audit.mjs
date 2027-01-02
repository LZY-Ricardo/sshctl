import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAlias } from './config.mjs';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const MAX_COMMAND_CHARS = 500;
const timingKeys = ['via', 'connectionReused', 'connectMs', 'queueMs', 'totalMs', 'outcomeUnknown', 'timedOut', 'truncated', 'fullSaved', 'saveError'];

export function dataDir() {
  return process.env.SSHCTL_DATA_DIR || path.join(os.homedir(), '.sshctl');
}

export function auditFile() {
  return path.join(dataDir(), 'audit.jsonl');
}

/** Appends one JSON line; a failed audit write warns on stderr and never fails the tool call. */
export function auditLog(entry) {
  const command = typeof entry.command === 'string' ? entry.command.slice(0, MAX_COMMAND_CHARS) : undefined;
  const record = { ts: new Date().toISOString(), tool: entry.tool, alias: entry.alias, ok: entry.ok, exitCode: entry.exitCode, durationMs: entry.durationMs };
  for (const key of timingKeys) {
    if (entry[key] !== undefined) record[key] = entry[key];
  }
  if (command !== undefined) record.command = command;
  if (entry.localPath !== undefined) record.localPath = entry.localPath;
  if (entry.remotePath !== undefined) record.remotePath = entry.remotePath;
  if (entry.path !== undefined) record.path = entry.path;
  try {
    fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
    fs.appendFileSync(auditFile(), JSON.stringify(record) + '\n');
  } catch (err) {
    process.stderr.write(`sshctl: audit log write failed: ${err.message}\n`);
  }
}

/** Runs `fn` and writes one audit line for its result; a throw is audited (ok:false, exitCode:null) and rethrown. */
export async function withAudit({ tool, alias, extra = {}, ok = (result) => result.exitCode === 0 && !result.timedOut }, fn) {
  const startedAt = Date.now();
  let result;
  try {
    result = await fn();
  } catch (err) {
    auditLog({ tool, alias, ok: false, exitCode: null, durationMs: 0, ...extra });
    throw err;
  }
  if (result.totalMs !== undefined) result = { ...result, totalMs: Date.now() - startedAt };
  const timing = Object.fromEntries(timingKeys.map((key) => [key, result[key]]));
  auditLog({ tool, alias, ok: ok(result), exitCode: result.exitCode ?? null, durationMs: result.durationMs ?? 0, ...timing, ...extra });
  return result;
}

function readAuditEntries(filePath) {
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
      process.stderr.write(`sshctl: skipping corrupt audit line in ${filePath}: ${err.message}\n`);
    }
  }
  return entries;
}

/** Last `limit` audit entries (oldest -> newest), optionally filtered by alias; default 50, max 500. */
export function listAudit({ alias, limit } = {}) {
  if (alias !== undefined) resolveAlias(alias);
  const count = Math.min(Math.max(Math.trunc(limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
  const matching = readAuditEntries(auditFile()).filter((entry) => alias === undefined || entry.alias === alias);
  const entries = matching.slice(-count);
  return { entries, count: entries.length };
}

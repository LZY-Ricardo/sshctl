import { resolveAlias } from './config.mjs';
import { runSsh } from './runner.mjs';

const MAX_PATH_CHARS = 4096;
const MAX_CONTENT_BYTES = 1024 * 1024;
const DEFAULT_LIMIT = 200;
const DEFAULT_TIMEOUT_SEC = 60;

/** Pure: single-quotes `s` for a POSIX remote shell; `'` becomes `'\''`. */
export function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** Pure: rejects empty/NUL/over-4096 paths and leading `-` (an ssh option). */
export function validateRemotePath(remotePath) {
  if (typeof remotePath !== 'string' || !remotePath) throw new Error('path must be a non-empty string');
  if (remotePath.includes('\0')) throw new Error('path must not contain NUL');
  if (remotePath.startsWith('-')) throw new Error('path must not start with "-"');
  if (remotePath.length > MAX_PATH_CHARS) throw new Error(`path must be at most ${MAX_PATH_CHARS} chars`);
  return remotePath;
}

// Boundary cases: first line only, full file, last line, offset past EOF, empty file, empty lines, CRLF.
/** Pure: splits `awk` (`%6d\t%s`) output plus trailing `wc -l` count into content and truncation flags. */
export function parseReadOutput(stdout, start, limit) {
  const lines = String(stdout).split(/\r?\n/);
  const ending = lines.at(-1) === '' ? lines.at(-2) : lines.at(-1);
  const total = /^\s*(\d+)\s*$/.exec(ending ?? '');
  const body = total ? lines.slice(0, -1) : lines;
  const numbered = body.filter((line) => /^\s*\d+\t/.test(line));
  const content = numbered.map((line) => line.slice(line.indexOf('\t') + 1)).join('\n');
  const used = numbered.length || (content ? 1 : 0);
  return { content, lines: total ? Number(total[1]) : numbered.length ? start - 1 + used : 0, truncated: Boolean(total) && start - 1 + used < Number(total[1]) };
}

/** Pure: one remote command printing lines [start, end] numbered, then the file's total line count. */
export function readCommand(remotePath, start, limit) {
  const end = start + limit - 1;
  const quoted = shellQuote(remotePath);
  return `awk 'NR>=${start} && NR<=${end} { printf "%6d\\t%s\\n", NR, $0 }' ${quoted} && wc -l < ${quoted}`;
}

/** Pure: base64-encodes `content` (≤ 1 MiB) into an atomic tmp+mv remote write command. */
export function writeCommand(remotePath, content) {
  if (typeof content !== 'string') throw new Error('content must be a string');
  if (Buffer.byteLength(content) > MAX_CONTENT_BYTES) throw new Error(`content must be at most ${MAX_CONTENT_BYTES} bytes`);
  const b64 = Buffer.from(content, 'utf8').toString('base64');
  const path = shellQuote(remotePath);
  const tmp = shellQuote(`${remotePath}.sshctl.tmp.$$`);
  return `echo ${b64} | base64 -d > ${tmp} && mv ${tmp} ${path}`;
}

const positiveInt = (value, label) => {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
  return value;
};

/** Reads up to `limit` lines starting at `offset` (1-based) from a remote file; remote failure returns `{ error }`. */
export async function readRemote({ alias, path, offset, limit, timeoutSec }) {
  resolveAlias(alias);
  validateRemotePath(path);
  const start = positiveInt(offset ?? 1, 'offset');
  const count = positiveInt(limit ?? DEFAULT_LIMIT, 'limit');
  const result = await runSsh(alias, readCommand(path, start, count), timeoutSec ?? DEFAULT_TIMEOUT_SEC);
  if (result.exitCode !== 0) return { alias, path, exitCode: result.exitCode, error: result.timedOut ? 'timeout' : result.stderr.trim() || 'ssh failed', durationMs: result.durationMs };
  const { content, lines, truncated } = parseReadOutput(result.stdout, start, count);
  return { alias, path, content, lines, truncated };
}

/** Writes `content` to a remote file atomically (tmp+mv over base64); remote failure returns ok:false. */
export async function writeRemote({ alias, path, content }) {
  resolveAlias(alias);
  validateRemotePath(path);
  const command = writeCommand(path, content);
  const { exitCode, timedOut, durationMs } = await runSsh(alias, command);
  return { alias, path, ok: exitCode === 0 && !timedOut, bytes: Buffer.byteLength(content), exitCode, durationMs, ...(timedOut ? { error: 'timeout' } : {}) };
}

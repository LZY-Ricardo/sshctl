import { runIsolated } from './commands.mjs';
import { resolveAlias } from './config.mjs';
import { MAX_STDIN_BYTES, runSsh } from './runner.mjs';

const MAX_PATH_CHARS = 4096;
const SESSION_WRITE_BYTES = 64 * 1024;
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

function atomicWrite(remotePath, bytes, input) {
  const target = shellQuote(remotePath);
  return [
    `tmp=${target}.sshctl.tmp.$$`,
    'set -C',
    'exec 4>"$tmp" || exit 1',
    `trap 'rm -f "$tmp"' EXIT`,
    `${input} >&4 && [ "$(wc -c < "$tmp")" -eq ${bytes} ] && mv "$tmp" ${target}`,
  ].join('; ');
}

function contentBytes(content) {
  if (typeof content !== 'string') throw new Error('content must be a string');
  const bytes = Buffer.byteLength(content);
  if (bytes > MAX_STDIN_BYTES) throw new Error(`content must be at most ${MAX_STDIN_BYTES} bytes`);
  return bytes;
}

export function writeCommand(remotePath, content) {
  const bytes = contentBytes(content);
  const encoded = Buffer.from(content).toString('base64');
  return atomicWrite(remotePath, bytes, `printf %s '${encoded}' | base64 -d`);
}

function sharedFile(alias, source, timeoutSec, fallback) {
  const reader = 'CDPATH= cd "$__sshctl_pwd" && /bin/sh /dev/fd/3';
  return runIsolated({ alias, source, reader, timeoutSec, fallback });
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
  const command = readCommand(path, start, count);
  const fallback = () => runSsh(alias, command, timeoutSec ?? DEFAULT_TIMEOUT_SEC);
  const { stdout, stderr, ...reply } = await sharedFile(alias, command, timeoutSec, fallback);
  if (reply.exitCode !== 0 || reply.timedOut) {
    const error = reply.error || stderr.trim() || stdout.trim() || 'ssh failed';
    return { alias, path, ...reply, error: reply.timedOut ? 'timeout' : error };
  }
  const { content, lines, truncated } = parseReadOutput(stdout, start, count);
  return { alias, path, ...reply, content, lines, truncated: reply.truncated || truncated };
}

/** Writes `content` to a remote file atomically (tmp+mv over base64); remote failure returns ok:false. */
export async function writeRemote({ alias, path, content, timeoutSec }) {
  resolveAlias(alias);
  validateRemotePath(path);
  const bytes = contentBytes(content);
  const fallback = () => runSsh(alias, atomicWrite(path, bytes, 'cat'), timeoutSec, { stdin: content });
  const { stdout, stderr, ...reply } = bytes <= SESSION_WRITE_BYTES
    ? await sharedFile(alias, writeCommand(path, content), timeoutSec, fallback)
    : await fallback();
  const ok = reply.exitCode === 0 && !reply.timedOut;
  return { alias, path, ...reply, ok, bytes, ...(reply.timedOut ? { error: 'timeout' } : {}) };
}

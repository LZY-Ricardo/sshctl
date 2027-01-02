import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { resolveAlias } from './config.mjs';
import { checkTimeout, completePrefix, MAX_STREAM_CHARS } from './runner.mjs';

const DEFAULT_TIMEOUT_SEC = 60;
const DEFAULT_OPEN_TIMEOUT_SEC = 15;

function poolSetting(name, fallback, minimum, maximum) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= minimum && value <= maximum ? value : fallback;
}

const maxAutoSessions = poolSetting('SSHCTL_MAX_AUTO_SESSIONS', 16, 1, 1024);
const idleSeconds = poolSetting('SSHCTL_SESSION_IDLE_SEC', 600, 0, 2147483);
const capacityWaiters = new Set();
const idleSessions = new Set();

function capacityChanged() {
  for (const resume of capacityWaiters) resume();
  capacityWaiters.clear();
}

// One ssh -T child per session; sessions live in this process only and die with it.
const sessions = new Map();

function checkSessionId(id) {
  if (typeof id !== 'string' || !id) throw new Error('id must be a non-empty string');
  return id;
}

const markerFor = (nonce) => `__SSHCTL_DONE_${nonce}__`;

export function frameCommand(command, nonce) {
  const sentinel = (code) => `printf '\\n__SSHCTL_DONE_${nonce}__ %d\\n' ${code}`;
  if (!command.trim()) return sentinel(0);
  if (/^[A-Za-z0-9 _./=+:,;|&<>-]+$/.test(command)) return `{ ${command}; } 2>&1; __sshctl_rc=$?; ${sentinel('"$__sshctl_rc"')}`;
  const b64 = Buffer.from(`{ ${command}\n} 2>&1`, 'utf8').toString('base64');
  return `printf %s ${b64} | base64 -d | sh; __sshctl_rc=$?; ${sentinel('$__sshctl_rc')}`;
}

/**
 * Pure: parses the end of `buffer` for `nonce`. Returns `{ output, exitCode }` once the sentinel line
 * `__SSHCTL_DONE_<nonce>__ <code>` is present, or null while it is absent or still partial.
 */
export function parseSessionOutput(buffer, nonce) {
  const text = String(buffer);
  const end = text.endsWith('\n') ? text.length - 1 : text.length;
  const stop = text.lastIndexOf('\n', end - 1) + 1;
  // A partial last line (the sentinel still arriving) stays in the buffer until the newline.
  const match = new RegExp(`^${markerFor(nonce)} (\\d+)\\r?$`).exec(text.slice(stop, end));
  if (!match) return null;
  return { output: text.slice(0, stop), exitCode: Number(match[1]) };
}

// The child is gone but a pipe may still be open (Windows remote sh): end it so 'close' fires.
function drain(streams) {
  for (const stream of streams) stream?.destroy?.();
}

function recordExit(session) {
  if (session.state === 'closed') return;
  clearTimeout(session.idleTimer);
  idleSessions.delete(session);
  sessions.delete(session.id);
  session.state = 'closed';
  session.onExit?.();
  if (session.automatic) capacityChanged();
}

// Same cap as runSsh (runner.js): a session command's output is cut to the first 200 KiB and flagged `truncated`.
export const MAX_OUTPUT_CHARS = MAX_STREAM_CHARS;
// Headroom so the sentinel line is still found after the cap has started dropping output.
const SENTINEL_SLACK = 4096;

export function appendCapped(text, chunk, max) {
  const next = text + chunk;
  return next.length <= max ? next : next.slice(0, max);
}

/** Child stderr (separate pipe: interactive-sh prompts and echo, ssh errors) goes to the ssh error tail only. */
/**
 * Pure: feeds one stdout chunk into a session's buffer and returns what the pipe needs to know.
 * `session` needs `buffer` (string) and, when present, `exec.absorb(buffer)` / `exec.done(parsed)`.
 * Keeps the stream head (first MAX_OUTPUT_CHARS bytes) untouched for the result, but retains only a tail
 * (MAX_OUTPUT_CHARS + SENTINEL_SLACK) once past the cap so the sentinel line (which may be split across
 * chunks) is always still in the buffer. Counts every dropped byte in `dropped`; the count turns the final
 * result's `truncated` true and is reset when the sentinel completes the exec.
 */
export function feedStdout(session, chunk) {
  session.buffer += chunk;
  const parsed = session.exec?.absorb(session.buffer);
  if (parsed) {
    session.buffer = '';
    const dropped = session.dropped ?? 0;
    // The kept head is the source of truth once the stream was capped: the rolling buffer only kept a tail.
    const head = session.keptHead ?? '';
    const capped = head.length === MAX_OUTPUT_CHARS && dropped > 0;
    const over = capped || parsed.output.length > MAX_OUTPUT_CHARS;
    // PTY: `keptHead` starts with the echoed frame line; `ptyEcho` is where the output begins in the stream.
    const echo = session.mode === 'pty' ? session.ptyEcho ?? 0 : 0;
    const output = (capped ? head.slice(echo) : parsed.output).slice(0, MAX_OUTPUT_CHARS);
    session.dropped = 0;
    session.kept = 0;
    session.keptHead = '';
    session.exec.done({ ...parsed, output: completePrefix(output), truncated: over });
    return;
  }
  // Head bytes (first MAX_OUTPUT_CHARS of the stream) are kept verbatim in `keptHead`; the rolling buffer only
  // holds a tail long enough to still contain the sentinel line (which may be split across chunks).
  if (session.kept === undefined) { session.kept = 0; session.keptHead = ''; }
  if (session.mode === 'pty' && session.ptyEcho === undefined) {
    const at = session.buffer.indexOf('\n');
    if (at !== -1) session.ptyEcho = at + 1;
  }
  if (session.kept < MAX_OUTPUT_CHARS) {
    const take = Math.min(chunk.length, MAX_OUTPUT_CHARS - session.kept);
    session.keptHead += chunk.slice(0, take);
    session.kept += take;
  }
  if (session.buffer.length > MAX_OUTPUT_CHARS + SENTINEL_SLACK) {
    const start = session.buffer.length - MAX_OUTPUT_CHARS - SENTINEL_SLACK;
    session.dropped = (session.dropped ?? 0) + start;
    session.buffer = session.buffer.slice(start);
  }
}

function attachPipes(session, child) {
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    if (!session.ready) session.stderrTail = appendCapped(session.stderrTail, chunk, 4096);
  });
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    if (session.exec?.consume) session.exec.consume(chunk);
    else if (session.exec) feedStdout(session, chunk);
  });
  child.stdin.on('error', () => closeById(session.id));
}

function spawnShell(alias, mode) {
  const flags = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2'];
  const argv = mode === 'pty' ? ['-tt', ...flags, alias] : ['-T', ...flags, alias, 'sh', '-s'];
  return spawn('ssh', argv, { shell: false, windowsHide: true });
}

const PTY_MARKER_PREFIX = '__SSHCTL_PTY_';

/**
 * Pure: the input line for a PTY session. The remote shell is a real terminal (ssh -tt): it echoes input,
 * turns '\n' into '\r\n', and a program that wants stdin (vim, top, sudo's prompt) reads the same stream. So the
 * frame is a small sh script sent through `stty -echo` + base64: run the command in a child shell, store its
 * exit code in a temp file, and print the marker line `__SSHCTL_PTY_<nonce>__ <code>` once it is done.
 * The echoed frame head and everything from the marker on are cut by splitPtyOutput.
 */
export function ptyFrame(command, nonce) {
  const rcFile = `/tmp/.sshctl_rc_${nonce}`;
  // `{ ... } </dev/tty >/dev/tty 2>&1` hooks the command's stdio to the remote terminal: a pipeline into `sh`
  // would otherwise leave stdout/stderr as pipes, and `tty`/isatty()/full-screen apps would say "not a tty".
  const inner = `{ ${command}\n} </dev/tty >/dev/tty 2>&1`;
  // The frame is written to a temp file first and the file is run with `sh < file`: a pipeline (`| sh`) on an
  // interactive terminal makes the shell stop (SIGTTIN) because the pipeline's stdin is the terminal.
  const script = [
    `printf %s ${Buffer.from(inner, 'utf8').toString('base64')} | base64 -d > ${rcFile}.sh`,
    `sh ${rcFile}.sh </dev/tty >/dev/tty 2>&1; echo $? > ${rcFile}`,
    `rm -f ${rcFile}.sh`,
    `printf '\\n${PTY_MARKER_PREFIX}${nonce}__ %s\\n' "$(cat ${rcFile})"`,
    `rm -f ${rcFile}`,
  ].join('\n');
  // A PTY session has no sentinel framing (the terminal echo would mix into the stream), so a long command's
  // output is not cut: the caller gets it raw from the exec timeout/cap path (feedStdout).
  return `stty -echo; printf %s ${Buffer.from(script + '\n', 'utf8').toString('base64')} > ${rcFile}.in; base64 -d ${rcFile}.in | tr -d '\\r' > ${rcFile}.run; rm -f ${rcFile}.in; sh ${rcFile}.run </dev/tty >/dev/tty 2>&1\n`;
}

/** Pure: parses a PTY session's stdout buffer (echoed frame line included); null until the marker line is complete. */
export function parsePtyOutput(buffer, nonce) {
  const text = String(buffer);
  const token = `\n${PTY_MARKER_PREFIX}${nonce}__ `;
  const at = text.indexOf(token);
  if (at === -1) return null;
  const match = /^(\d+)\r?\n/.exec(text.slice(at + token.length));
  if (!match) return null;
  const firstBreak = text.indexOf('\n');
  return { output: firstBreak === -1 ? '' : text.slice(firstBreak + 1, at), exitCode: Number(match[1]) };
}

function partialOutput(session) {
  const partial = session.keptHead || session.buffer;
  const echo = session.mode === 'pty' ? session.ptyEcho ?? 0 : 0;
  const truncated = session.dropped > 0 || session.buffer.length > MAX_OUTPUT_CHARS;
  return { output: completePrefix(partial.slice(echo, echo + MAX_OUTPUT_CHARS)), truncated };
}

function sessionFrame(session, command) {
  if (typeof command !== 'string') return command;
  const nonce = crypto.randomBytes(12).toString('hex');
  const pty = session.mode === 'pty';
  const frame = pty ? ptyFrame(command, nonce) : frameCommand(command, nonce) + '\n';
  const absorb = pty ? (text) => parsePtyOutput(text, nonce) : (text) => text.endsWith('\n') && parseSessionOutput(text, nonce);
  return { frame, absorb };
}

function writable(session) {
  return session.state === 'open' && session.child.exitCode === null && !session.child.killed && session.child.stdin.writable;
}

function runExec(session, command, timeoutSec) {
  if (!writable(session)) return Promise.resolve({ id: session.id, error: 'session closed', sent: false });
  const request = sessionFrame(session, command);
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const finish = (reply) => {
      clearTimeout(timer);
      session.exec = null;
      session.onExit = null;
      session.lastUsed = Date.now();
      resolve({ id: session.id, durationMs: session.lastUsed - startedAt, ...reply });
    };
    const interrupt = (error) => {
      const partial = request.partial ? request.partial() : partialOutput(session);
      finish({ ...partial, error, exitCode: null, timedOut: error === 'timeout', outcomeUnknown: true });
    };
    const timer = setTimeout(() => {
      interrupt('timeout');
      closeById(session.id);
    }, timeoutSec * 1000);
    const done = (reply) => finish({ timedOut: false, ...reply });
    session.exec = request.consume ? { consume: (chunk) => request.consume(chunk, done) } : { absorb: request.absorb, done };
    session.onExit = () => interrupt('session closed');
    session.ptyEcho = undefined;
    session.child.stdin.write(request.frame);
  });
}

export function openSession(options) {
  return startSession(options, 'manual');
}

async function startSession({ alias, timeoutSec, mode = 'sh' } = {}, origin) {
  if (mode !== 'pty' && mode !== 'sh') throw new Error("mode must be 'sh' or 'pty'");
  resolveAlias(alias);
  const waitSec = checkTimeout(timeoutSec, DEFAULT_OPEN_TIMEOUT_SEC);
  const startedAt = Date.now();
  const child = spawnShell(alias, mode);
  const id = `s-${crypto.randomBytes(4).toString('hex')}`;
  const session = {
    id, alias, mode, child, state: 'open', startedAt: new Date().toISOString(), buffer: '', stderrTail: '', kept: 0, keptHead: '', dropped: 0,
    queue: Promise.resolve(), ready: false, automatic: origin === 'auto', pending: 0,
  };
  sessions.set(id, session);
  attachPipes(session, child);
  child.on('error', (err) => {
    session.spawnError = err;
    recordExit(session);
  });
  child.on('close', () => recordExit(session));
  const probe = sessionFrame(session, '');
  if (mode === 'sh') probe.frame = 'readonly __sshctl_pwd="$PWD"; ' + probe.frame;
  const ready = await runExec(session, probe, waitSec);
  const connectMs = Date.now() - startedAt;
  const timing = { connectionReused: false, connectMs, queueMs: 0, totalMs: connectMs };
  if (ready.error || ready.exitCode !== 0 || !writable(session)) {
    closeById(id);
    const error = session.spawnError?.message ?? (completePrefix(session.stderrTail).trim() || ready.error || 'ssh failed');
    return { error, ...timing };
  }
  session.ready = true;
  session.stderrTail = '';
  return { id, alias, state: 'open', ...timing };
}

/** Pure: id of the first open session for `alias` in `sessionList`, or undefined. */
export function findOpenForAlias(sessionList, alias) {
  return sessionList.find((s) => s.alias === alias && s.state === 'open')?.id;
}

/** Pure: a session cannot carry stdin or save full output, so those calls use a fresh ssh. */
export function shouldUseSession({ stdin, saveOutputTo }) {
  return stdin === undefined && saveOutputTo === undefined;
}

const pendingOpens = new Map();

function reserve(session) {
  clearTimeout(session.idleTimer);
  idleSessions.delete(session);
  session.pending++;
  return session;
}

function release(session) {
  session.pending--;
  if (!session.automatic || session.pending || session.state === 'closed') return;
  if (!writable(session)) return closeById(session.id);
  idleSessions.add(session);
  if (idleSeconds) session.idleTimer = setTimeout(() => closeById(session.id), idleSeconds * 1000).unref();
  capacityChanged();
}

function makeRoom() {
  const automatic = [...sessions.values()].filter((session) => session.automatic);
  if (automatic.length < maxAutoSessions) return true;
  const oldest = idleSessions.values().next().value;
  return oldest ? closeById(oldest.id) : false;
}

async function acquire(alias) {
  const startedAt = Date.now();
  let waiting;
  while (true) {
    const existing = [...sessions.values()].find((session) => session.alias === alias && session.ready && session.mode === 'sh' && writable(session));
    if (existing) return { session: reserve(existing), connectionReused: true, connectMs: 0, queueMs: Date.now() - startedAt };
    waiting = pendingOpens.get(alias);
    if (waiting || makeRoom()) break;
    await new Promise((resume) => capacityWaiters.add(resume));
  }
  const queueMs = Date.now() - startedAt;
  const opening = waiting ?? startSession({ alias }, 'auto').finally(() => pendingOpens.delete(alias));
  if (!waiting) pendingOpens.set(alias, opening);
  const opened = await opening;
  const session = sessions.get(opened.id);
  return {
    session: session && reserve(session), error: opened.error, connectionReused: Boolean(waiting && opened.id),
    connectMs: waiting ? 0 : opened.connectMs, queueMs: waiting ? Date.now() - startedAt : queueMs,
  };
}

function enqueue(session, task) {
  const queuedAt = Date.now();
  const run = () => task(Date.now() - queuedAt);
  const reply = session.queue.then(run);
  const complete = () => release(session);
  session.queue = reply.then(complete, complete);
  return reply;
}

async function healthy(session) {
  if (!writable(session)) return false;
  if (session.mode === 'pty' || Date.now() - session.lastUsed < 30000) return true;
  const probe = await runExec(session, '', 5);
  return !probe.error && probe.exitCode === 0 && writable(session);
}

async function dispatch(session, command, limit) {
  if (await healthy(session)) return runExec(session, command, limit);
  closeById(session.id);
  return { id: session.id, error: 'session closed', sent: false };
}

export async function runShared({ alias, command, timeoutSec, fallback }) {
  const startedAt = Date.now();
  const limit = checkTimeout(timeoutSec, DEFAULT_TIMEOUT_SEC);
  resolveAlias(alias);
  let connectMs = 0;
  let queueMs = 0;
  let error = 'session unavailable';
  for (let attempt = 0; attempt < 2; attempt++) {
    const acquired = await acquire(alias);
    const { session, connectionReused } = acquired;
    connectMs += acquired.connectMs;
    queueMs += acquired.queueMs;
    if (!session) {
      error = acquired.error ?? error;
      if (fallback) break;
      continue;
    }
    const reply = await enqueue(session, (waitMs) => {
      queueMs += waitMs;
      return dispatch(session, command, limit);
    });
    if (reply.sent === false) continue;
    return { ...toExecResult(reply), connectionReused, connectMs, queueMs, totalMs: Date.now() - startedAt };
  }
  const direct = fallback ? await fallback() : {
    error, stdout: '', stderr: error, exitCode: null, timedOut: false, truncated: false, durationMs: 0,
  };
  return { ...direct, connectionReused: false, connectMs: fallback ? null : connectMs, queueMs, totalMs: Date.now() - startedAt };
}

/** Maps a session exec result to the ssh_exec result shape; stderr is merged into stdout. */
export function toExecResult({ id, output = '', exitCode, durationMs, timedOut = false, truncated = false, error, ...details }) {
  const failure = details.outcomeUnknown ? { error, stderr: `${error}: remote outcome unknown\n` } : {};
  return { exitCode: exitCode ?? null, stdout: output, stderr: '', durationMs: durationMs ?? 0, timedOut, truncated: Boolean(truncated), via: 'session', ...failure, ...details };
}

export function execInSession({ id, command, timeoutSec } = {}) {
  checkSessionId(id);
  if (typeof command !== 'string' || !command.trim()) throw new Error('command must be a non-empty string');
  const limitSec = checkTimeout(timeoutSec, DEFAULT_TIMEOUT_SEC);
  const session = sessions.get(id);
  if (!session?.ready || !writable(session)) return Promise.resolve({ id, error: 'session closed' });
  const startedAt = Date.now();
  return enqueue(reserve(session), async (queueMs) => {
    const reply = await dispatch(session, command, limitSec);
    return { ...reply, connectionReused: true, connectMs: 0, queueMs, totalMs: Date.now() - startedAt };
  });
}

/**
 * Writes raw text to a PTY session's terminal (keys for a program the last exec left running: vim, less,
 * sudo's password prompt). Only `mode: 'pty'`; in a sh session stdin is the command stream, so it is refused.
 * Returns immediately: the bytes go to the ssh child's stdin as given (no newline is added).
 */
export function writeToSession({ id, data } = {}) {
  checkSessionId(id);
  if (typeof data !== 'string' || !data) throw new Error('data must be a non-empty string');
  const session = sessions.get(id);
  if (!session?.ready || !writable(session)) return { id, error: 'session closed', written: false };
  if (session.mode !== 'pty') {
    return { id, error: 'only pty sessions accept input; in a sh session stdin is the command stream', written: false };
  }
  session.child.stdin.write(data);
  return { id, written: data.length };
}

export function listSessions() {
  const open = [...sessions.values()].filter((session) => session.ready && writable(session));
  return { sessions: open.map(({ id, alias, mode, state, startedAt, automatic, pending, lastUsed }) => ({
    id, alias, mode, state, startedAt, automatic, busy: pending > 0,
    queued: Math.max(0, pending - 1), idleMs: pending ? 0 : Math.max(0, Date.now() - lastUsed),
  })) };
}

export function closeAllSessions() {
  for (const id of sessions.keys()) closeById(id);
}

function closeById(id) {
  const session = sessions.get(id);
  if (!session) return false;
  recordExit(session);
  session.child.kill();
  drain(session.child.stdio);
  return true;
}

/** Kills the child and drops the session; false when `id` is unknown or already closed. */
export function closeSession({ id } = {}) {
  checkSessionId(id);
  return { closed: closeById(id) };
}

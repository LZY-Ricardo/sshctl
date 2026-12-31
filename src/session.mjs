import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { resolveAlias } from './config.mjs';

const DEFAULT_TIMEOUT_SEC = 60;
const DEFAULT_OPEN_TIMEOUT_SEC = 15;

// One ssh -T child per session; sessions live in this process only and die with it.
const sessions = new Map();

const isPositive = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0;

function checkTimeout(timeoutSec, fallback) {
  if (timeoutSec !== undefined && !isPositive(timeoutSec)) throw new Error('timeoutSec must be a positive number');
  return timeoutSec ?? fallback;
}

function checkSessionId(id) {
  if (typeof id !== 'string' || !id) throw new Error('id must be a non-empty string');
  return id;
}

const markerFor = (nonce) => `__SSHCTL_DONE_${nonce}__`;

/**
 * Pure: the stdin line for the session shell (an interactive `sh -i`, see spawnShell), and the parser below.
 *
 * Every line sent must be valid on its own: dash's interactive reader treats a newline inside an open `{ ... }`
 * group, an unclosed quote, or a `#` comment as "more input follows" and pulls the next stdin line into the
 * same command (the sentinel would never print). So the command runs at top level (its `cd`/`export` persist),
 * `2>&1` merges stderr, the group's exit code is saved, and the sentinel is printed on a line of its own.
 * Commands whose characters dash's reader could choke on (quotes, `#`, backslash, parens) are base64-wrapped
 * and piped to `sh`: that wrapper has no quotes and never breaks the session, but it is a child shell, so
 * `cd`/`export` inside such a command do not persist. Plain commands cover `cd`/`export`/pipes/redirections.
 * The next frame is only sent after the sentinel: `sh -i` reads ahead the next stdin line while a command runs
 * and hands it to that command as input. Input lines are echoed on stderr (never stdout), so not in `output`.
 */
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

function recordExit(session, exitCode) {
  session.exitCode = exitCode;
  session.state = 'closed';
  session.onExit?.({ exitCode });
}

// Same cap as runSsh (runner.js): a session command's output is cut to the first 200 KiB and flagged `truncated`.
export const MAX_OUTPUT_CHARS = 200 * 1024;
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
    const output = capped ? head : parsed.output.slice(0, MAX_OUTPUT_CHARS);
    session.dropped = 0;
    session.kept = 0;
    session.keptHead = '';
    session.exec.done({ ...parsed, output, truncated: over });
    return;
  }
  // Head bytes (first MAX_OUTPUT_CHARS of the stream) are kept verbatim in `keptHead`; the rolling buffer only
  // holds a tail long enough to still contain the sentinel line (which may be split across chunks).
  if (session.kept === undefined) { session.kept = 0; session.keptHead = ''; }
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
  child.stderr.on('data', (chunk) => {
    session.stderrTail = appendCapped(session.stderrTail, chunk, 4096);
  });
  // The output is everything before this exec's sentinel line. The buffer is cleared at the sentinel so the
  // bytes of a command that came back late (after its timeout) do not leak into the next exec's output.
  child.stdout.on('data', (chunk) => feedStdout(session, chunk));
}

function spawnShell(alias) {
  // Interactive sh (`-i`): a top-level `cd`/`export` stays in its own process and stdin is read line by line.
  // dash prints `# ` prompts and the "can't access tty" warning on stderr, so stderr stays out of `output`.
  const child = spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', alias, 'sh', '-i'], {
    shell: false,
    windowsHide: true,
  });
  child.stdin.on('error', () => {}); // a child that exits before reading stdin must not crash us
  child.on('error', (err) => {
    child.spawnError = err;
    child.on('close', () => drain(child.stdio));
  });
  return child;
}

/** One exec on an open session: writes the frame, waits for its sentinel line, kills the session on timeout. */
function runExec(session, command, timeoutSec) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const nonce = crypto.randomBytes(8).toString('hex');
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.exec = null;
      resolve(result);
    };
    const timer = setTimeout(() => {
      closeById(session.id);
      const dropped = session.dropped ?? 0;
      const head = session.keptHead ?? '';
      const partial = head.length === MAX_OUTPUT_CHARS ? head : String(session.buffer);
      const output = partial.length > MAX_OUTPUT_CHARS ? partial.slice(0, MAX_OUTPUT_CHARS) : partial;
      session.dropped = 0;
      session.kept = 0;
      session.keptHead = '';
      finish({ id: session.id, error: 'timeout', output, timedOut: true, truncated: dropped > 0 || partial.length > MAX_OUTPUT_CHARS, durationMs: Date.now() - startedAt });
    }, timeoutSec * 1000);
    const current = {
      absorb: (text) => parseSessionOutput(text, nonce),
      done: ({ output, exitCode, truncated }) => finish({
        id: session.id, output, exitCode, durationMs: Date.now() - startedAt, timedOut: false,
        ...(truncated ? { truncated: true } : { truncated: false }),
      }),
    };
    session.exec = current;
    session.onExit = ({ exitCode }) => {
      session.dropped = 0;
      session.kept = 0;
      session.keptHead = '';
      finish({
        id: session.id,
        error: 'session closed',
        exitCode,
        output: session.buffer.replace(/\n$/, ''),
        durationMs: Date.now() - startedAt,
        ...(session.stderrTail.trim() ? { stderr: session.stderrTail.trim() } : {}),
      });
    };
    if (session.state === 'closed') {
      session.onExit({ exitCode: session.exitCode });
      return;
    }
    session.child.stdin.write(`${frameCommand(command, nonce)}\n`);
  });
}

/** Starts `ssh -T <alias> sh -i`, waits for the first sentinel, keeps the session in the Map. */
export async function openSession({ alias, timeoutSec } = {}) {
  resolveAlias(alias);
  const waitSec = checkTimeout(timeoutSec, DEFAULT_OPEN_TIMEOUT_SEC);
  const child = spawnShell(alias);
  const id = `s-${crypto.randomBytes(4).toString('hex')}`;
  const session = {
    id, alias, child, state: 'open', startedAt: new Date().toISOString(), buffer: '', stderrTail: '', kept: 0, keptHead: '', dropped: 0,
    exitCode: null, queue: Promise.resolve(), exec: null, onExit: null, childExited: false,
  };
  sessions.set(id, session);
  attachPipes(session, child);
  child.on('error', () => recordExit(session, null));
  child.on('close', (code) => {
    session.childExited = true;
    recordExit(session, code);
  });
  // Ready gate: no other exec may write to the session before the readiness probe's sentinel has been parsed.
  const probe = runExec(session, '', waitSec);
  session.queue = probe.then(() => {});
  const ready = await probe;
  if (ready.error) {
    if (ready.error !== 'session closed' || session.exitCode === null) closeById(id);
    return { error: ready.output?.trim() || session.stderrTail.trim() || (child.spawnError?.message ?? `ssh exited (${session.exitCode})`) };
  }
  return { id, alias, state: 'open' };
}

/** Pure: id of the first open session for `alias` in `sessionList`, or undefined. */
export function findOpenForAlias(sessionList, alias) {
  return sessionList.find((s) => s.alias === alias && s.state === 'open')?.id;
}

/** Pure: a session cannot carry stdin or save full output, so those calls use a fresh ssh. */
export function shouldUseSession({ stdin, saveOutputTo }) {
  return stdin === undefined && saveOutputTo === undefined;
}

/** Id of an open session for `alias`, or undefined. */
export function sessionFor(alias) {
  return findOpenForAlias([...sessions.values()], alias);
}

/** Makes a new session the alias's current one: older sessions for the alias are dropped from the Map. */
export function claimSession(alias, id) {
  for (const session of sessions.values()) {
    if (session.alias === alias && session.id !== id) sessions.delete(session.id);
  }
}

/** Drops a closed or dead session from the Map; its ssh child is killed elsewhere (timeout) or already gone. */
export function dropSession(id) {
  sessions.delete(id);
}

/** Maps a session exec result to the ssh_exec result shape; stderr is merged into stdout. */
export function toExecResult({ output = '', exitCode, durationMs, timedOut = false, truncated = false }) {
  return { exitCode: exitCode ?? null, stdout: output, stderr: '', durationMs: durationMs ?? 0, timedOut, truncated: Boolean(truncated), via: 'session' };
}

/** Queued exec on an open session: one remote command at a time, in call order. */
export function execInSession({ id, command, timeoutSec } = {}) {
  checkSessionId(id);
  if (typeof command !== 'string' || !command.trim()) throw new Error('command must be a non-empty string');
  const limitSec = checkTimeout(timeoutSec, DEFAULT_TIMEOUT_SEC);
  const session = sessions.get(id);
  if (!session || session.state !== 'open') {
    const lastCode = session?.exitCode;
    return Promise.resolve({ id, error: 'session closed', ...(session ? { exitCode: lastCode } : {}) });
  }
  const run = () => runExec(session, command, limitSec);
  const result = session.queue.then(run, run);
  session.queue = result.catch(() => {});
  return result;
}

/** `{ sessions: [{ id, alias, state, startedAt }] }` in open order. */
export function listSessions() {
  return { sessions: [...sessions.values()].map(({ id, alias, state, startedAt }) => ({ id, alias, state, startedAt })) };
}

function closeById(id) {
  const session = sessions.get(id);
  if (!session) return false;
  sessions.delete(id);
  if (session.state === 'open') {
    session.state = 'closed';
    session.child.kill();
    if (!session.childExited) drain(session.child.stdio);
  }
  return true;
}

/** Kills the child and drops the session; false when `id` is unknown or already closed. */
export function closeSession({ id } = {}) {
  checkSessionId(id);
  return { closed: closeById(id) };
}

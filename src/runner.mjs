import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAlias } from './config.mjs';

const BASE_SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];
const DEFAULT_TIMEOUT_SEC = 60;
export const MAX_STREAM_CHARS = 200 * 1024;
export const MAX_STDIN_BYTES = 1024 * 1024;
export const MAX_SAVED_OUTPUT_BYTES = 20 * 1024 * 1024;

let muxSupported = process.platform !== 'win32';

export function checkTimeout(timeoutSec, fallback) {
  if (timeoutSec === undefined) return fallback;
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0 || timeoutSec * 1000 > 2147483647) {
    throw new Error('timeoutSec must be a positive number up to 2147483.647');
  }
  return timeoutSec;
}

/** Pure: ssh argv options for a session. ControlMaster is dropped when SSHCTL_NO_MUX=1 (or mux unsupported). */
export function sshOptions(env = process.env) {
  if (env.SSHCTL_NO_MUX === '1') return [...BASE_SSH_OPTIONS];
  // `%C` is OpenSSH's hash of host+port+user (single shared connection per alias).
  const controlPath = path.join(os.tmpdir(), 'sshctl-cm-%C').replace(/\\/g, '/');
  return [...BASE_SSH_OPTIONS, '-o', 'ControlMaster=auto', '-o', 'ControlPersist=600', '-o', `ControlPath=${controlPath}`];
}

/** Pure: names the exit of a child process; timedOut wins, null exitCode means spawn failed. */
export function exitCodeName(exitCode, timedOut, outcomeUnknown) {
  if (timedOut) return 'timeout';
  if (outcomeUnknown && exitCode === null) return 'outcome unknown';
  if (exitCode === null || exitCode === undefined) return 'spawn failed';
  return { 0: 'ok', 1: 'error', 2: 'misuse', 126: 'not executable', 127: 'command not found', 130: 'interrupted', 255: 'ssh error' }[exitCode] ?? `exit ${exitCode}`;
}

/** Pure: stderr text that means this ssh build cannot do connection multiplexing (ControlPath). */
export function isMuxUnsupported(stderr) {
  return /getsockname failed|not a socket|ControlPath|multiplexing|ControlMaster/i.test(String(stderr));
}

/** Pure: appends `chunk` to `current`, keeping at most `max` chars; `truncated` is true when anything past `max` was cut. */
export function appendCapped(current, chunk, max) {
  const text = current + chunk;
  return text.length <= max ? { text, truncated: false } : { text: text.slice(0, max), truncated: true };
}

export function completePrefix(text) {
  return /[\uD800-\uDBFF]$/.test(text) ? text.slice(0, -1) : text;
}

/** Validates `stdin` (optional string ≤ 1 MiB) and `saveOutputTo` (optional non-empty non-directory path) for runChild. */
function checkChildOptions({ stdin, saveOutputTo }) {
  if (stdin !== undefined && (typeof stdin !== 'string' || Buffer.byteLength(stdin) > MAX_STDIN_BYTES)) {
    throw new Error(`stdin must be a string of at most ${MAX_STDIN_BYTES} bytes`);
  }
  if (saveOutputTo !== undefined) {
    if (typeof saveOutputTo !== 'string' || !saveOutputTo.trim()) throw new Error('saveOutputTo must be a non-empty string');
    const target = fs.lstatSync(saveOutputTo, { throwIfNoEntry: false });
    if (target?.isDirectory()) throw new Error(`saveOutputTo is a directory: ${saveOutputTo}`);
    if (target && !target.isFile()) throw new Error('saveOutputTo must be a regular file');
    const parent = path.dirname(saveOutputTo);
    if (!fs.statSync(parent, { throwIfNoEntry: false })?.isDirectory()) throw new Error('saveOutputTo requires an existing parent directory');
    fs.accessSync(parent, fs.constants.W_OK);
    if (target) fs.accessSync(saveOutputTo, fs.constants.W_OK);
  }
}

async function saveOutput(destination, text) {
  const temporary = path.join(path.dirname(destination), `.sshctl-${randomUUID()}.tmp`);
  const file = await fs.promises.open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(text);
    } finally {
      await file.close();
    }
    await fs.promises.rename(temporary, destination);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true });
    throw error;
  }
}

/** Spawns ssh/scp without a shell. Non-zero exit resolves normally; spawn failure resolves with exitCode null. */
async function runChild(cmd, argv, timeoutSec, options = {}) {
  checkTimeout(timeoutSec);
  const { stdin, saveOutputTo } = options;
  checkChildOptions(options);
  const startedAt = Date.now();
  let full = saveOutputTo === undefined ? null : '';
  let fullCapped = false;
  const reply = await new Promise((resolve) => {
    let timer;
    let timedOut = false;
    let settled = false;
    const child = spawn(cmd, argv, { shell: false, windowsHide: true });
    let truncated = false;
    // Past the cap a stream keeps draining so the child can finish; the excess is dropped.
    const collect = (stream, chunk) => {
      const next = appendCapped(stream.value, chunk, MAX_STREAM_CHARS);
      stream.value = next.text;
      truncated = truncated || next.truncated;
    };
    const out = { value: '' };
    const err = { value: '' };
    const finish = (exitCode, error, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout: completePrefix(out.value),
        stderr: completePrefix(err.value) + (error ? error.message + '\n' : ''),
        durationMs: Date.now() - startedAt,
        timedOut,
        truncated,
        ...(signal || timedOut || exitCode === 255 ? { outcomeUnknown: true } : {}),
      });
    };
    child.on('error', (problem) => finish(null, problem));
    child.on('close', (code, signal) => finish(code, undefined, signal));
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      collect(out, chunk);
      if (full !== null && !fullCapped) {
        full += chunk;
        if (full.length > MAX_SAVED_OUTPUT_BYTES) {
          full = completePrefix(full.slice(0, MAX_SAVED_OUTPUT_BYTES));
          fullCapped = true;
        }
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => collect(err, chunk));
    if (stdin !== undefined) {
      child.stdin.on('error', () => {}); // a child that exits before reading stdin must not crash us
      child.stdin.end(stdin);
    }
    timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      for (const stream of child.stdio) stream?.destroy();
      finish(null);
    }, timeoutSec * 1000);
  });
  if (full === null) return reply;
  if (reply.exitCode === null || reply.outcomeUnknown) return { ...reply, fullSaved: false };
  try {
    await saveOutput(saveOutputTo, full);
    return { ...reply, fullSaved: !fullCapped };
  } catch (error) {
    if (!error.code) throw error;
    return { ...reply, fullSaved: false, saveError: error.code };
  }
}

async function transfer(program, args, timeoutSec, options) {
  const startedAt = Date.now();
  const flags = muxSupported ? sshOptions() : BASE_SSH_OPTIONS;
  const reply = await runChild(program, [...flags, ...args], timeoutSec, options);
  if (reply.exitCode === 255 && isMuxUnsupported(reply.stderr)) muxSupported = false;
  return { ...reply, connectionReused: false, connectMs: null, queueMs: 0, totalMs: Date.now() - startedAt };
}

/**
 * Runs one ssh command. stdin `{ stdin }` and `{ saveOutputTo }` (write full stdout there up to 20 MiB)
 * are optional.
 */
export async function runSsh(alias, command, timeoutSec = DEFAULT_TIMEOUT_SEC, options = {}) {
  resolveAlias(alias);
  if (typeof command !== 'string' || !command.trim()) throw new Error('command must be a non-empty string');
  return transfer('ssh', [alias, command], timeoutSec, options);
}

/** `args` is exactly the two scp path operands; remote ones look like `<alias>:<remotePath>`. */
export async function runScp(args) {
  if (!Array.isArray(args) || args.length !== 2) throw new Error('scp needs exactly two path arguments');
  for (const arg of args) {
    if (typeof arg !== 'string' || !arg) throw new Error('path arguments must be non-empty strings');
    if (arg.startsWith('-')) throw new Error('path arguments must not start with "-"');
  }
  return transfer('scp', ['--', ...args], DEFAULT_TIMEOUT_SEC);
}

export function remoteSpec(alias, remotePath) {
  resolveAlias(alias);
  if (typeof remotePath !== 'string' || !remotePath) throw new Error('remotePath must be a non-empty string');
  return `${alias}:${remotePath}`;
}

export function localSpec(localPath) {
  if (typeof localPath !== 'string' || !localPath) throw new Error('localPath must be a non-empty string');
  return localPath;
}

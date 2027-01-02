import { randomBytes } from 'node:crypto';
import { completePrefix, exitCodeName, MAX_STDIN_BYTES, MAX_STREAM_CHARS } from './runner.mjs';
import { runShared } from './session.mjs';

export const MAX_COMMANDS = 32;

function validateSource(source, label) {
  if (typeof source !== 'string' || !source.trim()) throw new Error(`${label} must be a non-empty string`);
  if (source.includes('\0')) throw new Error(`${label} must not contain NUL`);
  return source.replace(/\r\n/g, '\n');
}

function bashReader(flags) {
  return `/bin/bash -c '/bin/bash ${flags} /dev/fd/3 2>&1 | /bin/cat; exit "\${PIPESTATUS[0]}"'`;
}

function buildFrame(sources, { reader, stopOnError }, token) {
  const delimiter = `SSHCTL_INPUT_${token}`;
  const lines = ['('];
  for (const [index, source] of sources.entries()) {
    lines.push(
      `${reader} 3<<'${delimiter}' </dev/null 2>&1`,
      source.endsWith('\n') ? source.slice(0, -1) : source,
      delimiter,
      '__sshctl_rc=$?',
      `printf '\\n__SSHCTL_${token}_${index}__ %d\\n' "$__sshctl_rc"`,
    );
    if (stopOnError) lines.push('[ "$__sshctl_rc" -eq 0 ] || exit "$__sshctl_rc"');
  }
  lines.push(')', '');
  return lines.join('\n');
}

function streamRequest(sources, options) {
  const token = randomBytes(16).toString('hex');
  const frame = buildFrame(sources, options, token);
  const results = [];
  let pending = '';
  let stdout = '';
  let truncated = false;

  function collect(text) {
    const remaining = MAX_STREAM_CHARS - stdout.length;
    if (text.length > remaining) truncated = true;
    stdout += text.slice(0, remaining);
  }

  function partial() {
    collect(pending);
    return { output: completePrefix(stdout), truncated, results };
  }

  function nextExit(index) {
    const marker = `\n__SSHCTL_${token}_${index}__ `;
    const start = pending.indexOf(marker);
    if (start < 0) {
      const split = Math.max(0, pending.length - marker.length + 1);
      collect(pending.slice(0, split));
      pending = pending.slice(split);
      return null;
    }
    const end = pending.indexOf('\n', start + marker.length);
    if (end < 0) return null;
    const exitCode = Number(pending.slice(start + marker.length, end));
    collect(pending.slice(0, start));
    pending = pending.slice(end + 1);
    return exitCode;
  }

  function consume(chunk, done) {
    pending += chunk;
    while (results.length < sources.length) {
      const index = results.length;
      const exitCode = nextExit(index);
      if (exitCode === null) return;
      results.push({ index, stdout: completePrefix(stdout), stderr: '', exitCode, exitCodeName: exitCodeName(exitCode, false), truncated });
      stdout = '';
      truncated = false;
      if (results.length === sources.length || (options.stopOnError && exitCode !== 0)) {
        const failed = results.find((entry) => entry.exitCode !== 0);
        done({ results, exitCode: failed?.exitCode ?? 0, truncated: results.some((entry) => entry.truncated) });
        return;
      }
    }
  }
  return { frame, partial, consume };
}

export async function runIsolated({ alias, source, reader, timeoutSec, fallback }) {
  const command = streamRequest([source], { reader });
  const { results, ...reply } = await runShared({ alias, command, timeoutSec, fallback });
  const name = exitCodeName(reply.exitCode, reply.timedOut, reply.outcomeUnknown);
  return { ...reply, stdout: results?.[0]?.stdout ?? reply.stdout, exitCodeName: name };
}

export function runScript({ alias, script, timeoutSec }) {
  const source = validateSource(script, 'script');
  if (Buffer.byteLength(script) > MAX_STDIN_BYTES) throw new Error(`script must be at most ${MAX_STDIN_BYTES} bytes`);
  return runIsolated({ alias, source, reader: bashReader('-e'), timeoutSec });
}

export async function runBatch({ alias, commands, stopOnError = true, timeoutSec }) {
  if (!Array.isArray(commands) || !commands.length || commands.length > MAX_COMMANDS) {
    throw new Error(`commands must contain 1 to ${MAX_COMMANDS} strings`);
  }
  if (typeof stopOnError !== 'boolean') throw new Error('stopOnError must be a boolean');
  const sources = commands.map((source) => validateSource(source, 'command'));
  const bytes = commands.reduce((total, source) => total + Buffer.byteLength(source), 0);
  if (bytes > MAX_STDIN_BYTES) throw new Error(`commands must total at most ${MAX_STDIN_BYTES} bytes`);
  const command = streamRequest(sources, { reader: bashReader(''), stopOnError });
  const { results = [], stdout, stderr, ...reply } = await runShared({ alias, command, timeoutSec });
  if (reply.outcomeUnknown) {
    results.push({ index: results.length, stdout, stderr, exitCode: null, outcomeUnknown: true, timedOut: reply.timedOut, truncated: reply.truncated });
  }
  while (results.length < sources.length) {
    const status = reply.outcomeUnknown ? { outcomeUnknown: true } : { skipped: true };
    results.push({ index: results.length, exitCode: null, ...status });
  }
  return { ...reply, results, ok: reply.exitCode === 0, truncated: results.some((entry) => entry.truncated) };
}

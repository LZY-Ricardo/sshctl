import { resolveAlias } from './config.mjs';
import { shellQuote } from './files.mjs';
import { runSsh } from './runner.mjs';

// `*`, `*/5`, `1,2,3`, `1-5`, `MON-FRI`, `JAN`
const SCHEDULE_FIELD = /^(\*|\d+([,-]\d+)*|\*\/\d+|[A-Za-z]{3}(-[A-Za-z]{3})?)$/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\s*=/;

/** Pure: validates a 5-field cron schedule. */
export function validateSchedule(schedule) {
  const fields = typeof schedule === 'string' ? schedule.trim().split(/\s+/) : [];
  if (fields.length !== 5 || !fields.every((field) => SCHEDULE_FIELD.test(field))) {
    throw new Error(`schedule must be 5 cron fields: ${JSON.stringify(schedule)}`);
  }
  return fields.join(' ');
}

/** Pure: cron command must be non-empty and one line. */
export function validateCommand(command) {
  if (typeof command !== 'string' || !command.trim()) throw new Error('command must be a non-empty string');
  if (/[\r\n]/.test(command)) throw new Error('command must not contain a newline');
  return command;
}

/** Pure: parses `crontab -l` text; skips blank, comment and env-assignment lines. */
export function parseCrontab(text) {
  const entries = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || ENV_ASSIGNMENT.test(line)) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 6) continue;
    entries.push({ line, schedule: fields.slice(0, 5).join(' '), command: fields.slice(5).join(' ') });
  }
  return entries;
}

const failure = (result) => {
  if (result.timedOut) return 'timeout';
  return result.stderr.trim() || `ssh exited ${result.exitCode}`;
};

/** Lists cron entries via `crontab -l`; remote failure returns `{ error }`. */
export async function cronList({ alias }) {
  resolveAlias(alias);
  const result = await runSsh(alias, 'crontab -l 2>/dev/null || true');
  if (result.exitCode !== 0 || result.timedOut) return { alias, error: failure(result) };
  return { alias, entries: parseCrontab(result.stdout) };
}

/** Appends one cron line; an identical existing line is reported as duplicate without adding. */
export async function cronAdd({ alias, schedule, command }) {
  resolveAlias(alias);
  const line = `${validateSchedule(schedule)} ${validateCommand(command)}`;
  const listed = await cronList({ alias });
  if ('error' in listed) return { alias, ok: false, line, error: listed.error };
  if (listed.entries.some((entry) => entry.line === line)) return { alias, ok: true, duplicate: true, line, exitCode: 0 };
  const result = await runSsh(alias, `(crontab -l 2>/dev/null; echo ${shellQuote(line)}) | crontab -`);
  const ok = result.exitCode === 0 && !result.timedOut;
  return { alias, ok, line, ...(ok ? {} : { error: failure(result) }), exitCode: result.exitCode, durationMs: result.durationMs };
}

/** Removes every exact (whole-line) match of `line`; `removed` says whether it was there before. */
export async function cronRemove({ alias, line }) {
  resolveAlias(alias);
  const exact = typeof line === 'string' ? line.trim() : '';
  if (!exact || /[\r\n]/.test(exact)) throw new Error('line must be a non-empty single-line string');
  const listed = await cronList({ alias });
  if ('error' in listed) return { alias, ok: false, removed: false, error: listed.error };
  if (!listed.entries.some((entry) => entry.line === exact)) return { alias, ok: true, removed: false, exitCode: 0 };
  const result = await runSsh(alias, `crontab -l | grep -vxF ${shellQuote(exact)} | crontab -`);
  const ok = result.exitCode === 0 && !result.timedOut;
  return { alias, ok, removed: ok, ...(ok ? {} : { error: failure(result) }), exitCode: result.exitCode, durationMs: result.durationMs };
}

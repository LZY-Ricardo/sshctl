import { runIsolated } from './commands.mjs';
import { shellQuote, validateRemotePath } from './files.mjs';
import { cursorPage, cursorRequest } from './log-cursor.mjs';
import { shorten } from './output.mjs';

const maxBytes = 192 * 1024;
export const logOptions = {
  source: { type: 'string', enum: ['systemd', 'docker', 'file'] },
  target: { type: 'string', description: 'Unit, container or regular file path' },
  lines: { type: 'integer', minimum: 1, maximum: 2000, default: 200 },
  level: { type: 'string', enum: ['warn', 'error', 'all'], default: 'warn', description: 'warn includes errors' },
  context: { type: 'integer', minimum: 0, maximum: 10, description: 'Neighboring entries per side; adaptive (0-2) when omitted' },
  dedupe: { type: 'boolean', default: true, description: 'Summarize adjacent repeats after selection. Disable for individual entries.' },
  incremental: { type: 'boolean', description: 'Start a tail with nextCursor. Use cursor for subsequent calls.' },
  cursor: { type: 'string', description: 'Previous nextCursor for this alias, source and target in this MCP process.' },
};

function logCommand(source, target, lines) {
  if (source === 'file') {
    const file = shellQuote(validateRemotePath(target));
    return '[ -f ' + file + ' ] || { echo "Expected a regular log file"; exit 1; }\ntail -n ' + lines + ' -- ' + file;
  }
  const pattern = source === 'docker' ? /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/ : /^[a-zA-Z0-9_@.:][a-zA-Z0-9_@.:-]*$/;
  if (typeof target !== 'string' || target.length > 255 || !pattern.test(target)) throw new Error('Invalid log target');
  if (source === 'docker') return 'docker logs --tail ' + lines + ' -- ' + shellQuote(target);
  return 'journalctl --quiet --no-pager -o json --output-fields=MESSAGE,PRIORITY,SYSLOG_IDENTIFIER -n ' + lines + ' -u ' + shellQuote(target);
}

function journalLine(line) {
  if (!line.startsWith('{')) return { text: line };
  let record;
  try {
    record = JSON.parse(line);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { text: line };
  }
  if (typeof record?.MESSAGE !== 'string') return { text: line, priority: record?.PRIORITY };
  const time = new Date(Number(record.__REALTIME_TIMESTAMP) / 1000);
  const stamp = Number.isNaN(time.getTime()) ? '' : time.toISOString() + ' ';
  const label = record.SYSLOG_IDENTIFIER ? record.SYSLOG_IDENTIFIER + ': ' : '';
  return {
    text: stamp + label + record.MESSAGE,
    priority: record.PRIORITY,
    timestamp: stamp.trim(),
    key: JSON.stringify([record.PRIORITY, record.SYSLOG_IDENTIFIER, record.MESSAGE]),
  };
}

function severity({ text, priority }) {
  if (/^[0-3]$/.test(priority) || /\b(err(or)?s?|fatal|panic|critical|crit|alert|emerg(ency)?|fail(ed|ure)?|exception|timeout|timed out)\b|错误|异常|失败|超时/i.test(text)) return 'error';
  if (String(priority) === '4' || /\bwarn(ing)?s?\b|警告|告警/i.test(text)) return 'warn';
}

function logEntry(line, source) {
  if (source === 'systemd') return journalLine(line);
  const timestamp = line.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})(?=[ \t])/)?.[0];
  return { text: line, key: timestamp ? line.slice(timestamp.length) : line, timestamp };
}

function sameEntry(first, next) {
  return first.key && first.key === next.key && Boolean(first.timestamp) === Boolean(next.timestamp);
}

function summarize(selected) {
  const lines = [];
  for (let index = 0; index < selected.length;) {
    const first = selected[index];
    let end = index + 1;
    while (end < selected.length && sameEntry(first, selected[end])) end++;
    const count = end - index;
    const last = selected[end - 1].timestamp;
    const suffix = last && last !== first.timestamp ? '; last at ' + last : '';
    lines.push(count === 1 ? first : { ...first, text: first.text + ' [' + count + ' identical entries' + suffix + ']' });
    index = end;
  }
  return lines;
}

function selectWindows(entries, hits, contextUsed) {
  const selected = [];
  let next = 0;
  for (const index of hits) {
    const start = Math.max(0, index - contextUsed);
    if (start > next && selected.length) selected.push({ text: '…' });
    next = Math.max(next, start);
    while (next < entries.length && next <= index + contextUsed) selected.push(entries[next++]);
  }
  return selected;
}

function eventPattern(entry) {
  return entry.rank + ':' + (entry.key ?? entry.text)
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?/g, '#')
    .replace(/\b(?:[a-f\d]{8,}|\d+)\b/gi, (part) => /^[1-5]\d\d$/.test(part) ? part : '#');
}

function representativeIndexes(entries, budget) {
  const seen = new Set();
  const chosen = new Set();
  const gapCost = '\n…\n'.length;
  let remaining = budget - 1;
  for (const rank of ['error', 'warn']) {
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];
      if (entry.rank !== rank || entry.text.length + gapCost > remaining) continue;
      const pattern = eventPattern(entry);
      if (seen.has(pattern)) continue;
      seen.add(pattern);
      chosen.add(index);
      remaining -= entry.text.length + gapCost;
      if (chosen.size === 12) return chosen;
    }
  }
  return chosen;
}

function improvesCoverage(entries, chosen, { end, start }) {
  const visible = new Set();
  let visibleErrors = 0;
  let offset = 0;
  for (const entry of entries) {
    if (entry.rank && (offset + entry.text.length <= end || offset >= start)) {
      const pattern = eventPattern(entry);
      if (entry.rank === 'error' && !visible.has(pattern)) visibleErrors++;
      visible.add(pattern);
    }
    offset += entry.text.length + 1;
  }
  const chosenErrors = [...chosen].filter((index) => entries[index].rank === 'error').length;
  return chosen.size >= visible.size && chosenErrors >= visibleErrors &&
    (chosen.size > visible.size || chosenErrors > visibleErrors);
}

function logGaps(entries, text, budget) {
  const chosen = representativeIndexes(entries, budget);
  if (!chosen.size || !improvesCoverage(entries, chosen, shorten(text, budget))) return;
  const gaps = [];
  let offset = 0;
  let gapStart = 0;
  for (const [index, entry] of entries.entries()) {
    if (chosen.has(index)) {
      if (offset > gapStart) gaps.push([gapStart, offset - 1]);
      gapStart = offset + entry.text.length + 1;
    }
    offset += entry.text.length + 1;
  }
  if (offset > gapStart) gaps.push([gapStart, offset - 1]);
  return gaps.filter(([from, to]) => to > from + 1);
}

function filterLogs(stdout, { source, level, context, dedupe, maxOutputChars }) {
  const rows = stdout.split(/\r?\n/);
  if (rows.at(-1) === '') rows.pop();
  const entries = rows.map((line) => logEntry(line, source));
  const hits = [];
  for (const [index, entry] of entries.entries()) {
    entry.rank = severity(entry);
    if (level === 'all' || entry.rank === 'error' || entry.rank === level) hits.push(index);
  }
  const density = rows.length ? hits.length / rows.length : 0;
  const contextUsed = context ?? (density >= 0.25 ? 0 : density >= 0.1 ? 1 : 2);
  const selected = selectWindows(entries, hits, contextUsed);
  const lines = dedupe ? summarize(selected) : selected;
  const text = lines.map((entry) => entry.text).join('\n');
  const reply = { stdout: text, scanned: rows.length, matched: hits.length, deduplicated: selected.length - lines.length, contextUsed };
  if (maxOutputChars && text.length > maxOutputChars) reply.previewGaps = logGaps(lines, text, maxOutputChars);
  return reply;
}

export async function readLogs({
  alias, source, target, timeoutSec, maxOutputChars, cursor, incremental = cursor !== undefined,
  lines = logOptions.lines.default, level = logOptions.level.default, context, dedupe = logOptions.dedupe.default,
}) {
  if (!logOptions.source.enum.includes(source)) throw new Error('Invalid log source');
  if (!logOptions.level.enum.includes(level)) throw new Error('Invalid log level');
  if (typeof dedupe !== 'boolean') throw new Error('Invalid log dedupe');
  if (typeof incremental !== 'boolean' || (!incremental && cursor !== undefined)) throw new Error('Invalid log incremental or cursor');
  for (const [key, count] of Object.entries({ lines, context })) {
    if (count === undefined) continue;
    const { minimum, maximum } = logOptions[key];
    if (!Number.isInteger(count) || count < minimum || count > maximum) throw new Error('Invalid log ' + key);
  }
  const options = { alias, source, target, lines, cursor, maxBytes };
  const command = logCommand(source, target, cursor === undefined ? lines : lines + 2);
  const request = incremental ? cursorRequest(options, command) : { command, cap: 'tail -c ' + (maxBytes + 1) };
  const reply = await runIsolated({
    alias, timeoutSec, reader: 'CDPATH= cd "$__sshctl_pwd" && /bin/bash /dev/fd/3',
    source: 'set -o pipefail\n{\n' + request.command + '\n} 2>&1 | ' + request.cap,
  });
  if (incremental) {
    if (reply.exitCode !== 0 || reply.outcomeUnknown || reply.truncated) return reply;
    Object.assign(reply, cursorPage(reply.stdout, request, options));
  } else if (Buffer.byteLength(reply.stdout) > maxBytes) {
    reply.truncated = true;
    const newline = reply.stdout.indexOf('\n');
    const skip = newline >= 0 && newline < reply.stdout.length - 1 ? newline + 1 : 1;
    reply.stdout = reply.stdout.slice(skip).replace(/^[\uDC00-\uDFFF\uFFFD]+/, '');
  }
  if (reply.exitCode !== 0 || reply.outcomeUnknown) return reply;
  return { ...reply, ...filterLogs(reply.stdout, { source, level, context, dedupe, maxOutputChars }) };
}

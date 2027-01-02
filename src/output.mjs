import { randomUUID } from 'node:crypto';

const cache = new Map();
const maxEntries = 256;
const maxBytes = 16 * 1024 * 1024;
const ttlMs = 5 * 60 * 1000;
let cachedBytes = 0;

export const outputOptions = {
  compact: { type: 'boolean', default: process.env.SSHCTL_MCP_COMPACT !== '0', description: 'Omit timings and redundant fields on success only' },
  cacheOutput: { type: 'boolean', default: true, description: 'Keep omitted text in memory for ssh_output (5 min). Disable for secrets.' },
  maxOutputChars: {
    type: 'integer', minimum: 0, default: 4096,
    description: 'Shared reply character budget. 0 disables preview truncation for this call only.',
  },
};

export function checkOutputOptions({ compact, maxOutputChars, cacheOutput }) {
  if (compact !== undefined && typeof compact !== 'boolean') throw new Error('compact must be a boolean');
  if (cacheOutput !== undefined && typeof cacheOutput !== 'boolean') throw new Error('cacheOutput must be a boolean');
  if (maxOutputChars !== undefined && (!Number.isSafeInteger(maxOutputChars) || maxOutputChars < 0)) {
    throw new Error('maxOutputChars must be a non-negative safe integer');
  }
}

function forget(id) {
  const entry = cache.get(id);
  if (!entry) return;
  clearTimeout(entry.timer);
  cachedBytes -= entry.bytes.length;
  cache.delete(id);
}

function remember(text) {
  const bytes = Buffer.from(text, 'utf16le');
  while (cache.size >= maxEntries || cachedBytes + bytes.length > maxBytes) forget(cache.keys().next().value);
  const id = randomUUID();
  const timer = setTimeout(() => forget(id), ttlMs).unref();
  cache.set(id, { bytes, timer, expires: Date.now() + ttlMs });
  cachedBytes += bytes.length;
  return id;
}

export const pageLimit = { type: 'integer', minimum: 2, maximum: 65536, default: 4096 };

export function readOutput({ id, offset = 0, limit = pageLimit.default }) {
  const entry = cache.get(id);
  if (!entry || Date.now() >= entry.expires) {
    forget(id);
    throw new Error('Output unavailable or expired. Do not replay side-effecting commands.');
  }
  const length = entry.bytes.length / 2;
  const lowSurrogate = (position) => position < length && (entry.bytes.readUInt16LE(position * 2) & 0xfc00) === 0xdc00;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > length || lowSurrogate(offset)) throw new Error('Invalid output offset');
  if (!Number.isInteger(limit) || limit < pageLimit.minimum || limit > pageLimit.maximum) throw new Error('Invalid output limit');
  let end = Math.min(offset + limit, length);
  if (lowSurrogate(end)) end--;
  return { text: entry.bytes.toString('utf16le', offset * 2, end * 2), nextOffset: end < length ? end : null };
}

export function shorten(text, limit) {
  if (!limit) return { preview: '', end: 0, start: text.length };
  let end = Math.floor(limit / 2);
  let start = text.length - (limit - 1 - end);
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start++;
  return { preview: text.slice(0, end) + '…' + text.slice(start), end, start };
}

function shortenLogs(text, gaps) {
  let cursor = 0;
  let preview = '';
  const omissions = [];
  for (const [from, to] of gaps) {
    preview += text.slice(cursor, from);
    omissions.push({ at: preview.length, end: from, start: to });
    preview += '…';
    cursor = to;
  }
  return { preview: preview + text.slice(cursor), omissions };
}

function outputStreams(reply) {
  const streams = [];
  for (const [index, row] of (reply.results ?? [reply]).entries()) {
    for (const key of ['stderr', 'stdout', 'output']) {
      if (row[key]) streams.push({ row, index, key, length: row[key].length });
    }
  }
  return streams.sort((left, right) => left.length - right.length);
}

function limitOutput(reply, budget, cacheOutput) {
  const gaps = reply.previewGaps;
  delete reply.previewGaps;
  const streams = outputStreams(reply);
  let remaining = maxBytes;
  for (const [position, { row, index, key, length }] of streams.entries()) {
    const share = Math.ceil(budget / (streams.length - position));
    if (length > share) {
      const cut = gaps?.length && key === 'stdout' && streams.length === 1
        ? shortenLogs(row[key], gaps) : shorten(row[key], share);
      for (const { end, start, at = end } of cut.omissions ?? [cut]) {
        const chars = start - end;
        if (!cacheOutput || chars * 2 > remaining || (reply.outputRefs?.length ?? 0) >= maxEntries) continue;
        const id = remember(row[key].slice(end, start));
        (reply.outputRefs ??= []).push({ id, stream: key, ...(reply.results ? { index } : {}), at, chars });
        remaining -= chars * 2;
      }
      row[key] = cut.preview;
      row.truncated = true;
      reply.truncated = true;
    }
    budget -= row[key].length;
  }
}

function needsDiagnostics(row) {
  return ('exitCode' in row && row.exitCode !== 0) || row.ok === false || row.error || row.timedOut ||
    row.outcomeUnknown || row.truncated || row.stderr || row.saveError || row.fullSaved === false;
}

function compactRow(row) {
  if (row.matched === 0) {
    delete row.deduplicated;
    delete row.contextUsed;
  }
  for (const key of ['durationMs', 'connectMs', 'queueMs', 'totalMs', 'connectionReused', 'via']) delete row[key];
  if (row.exitCode === 0) delete row.exitCodeName;
  if (row.stderr === '') delete row.stderr;
  if (row.truncated === false) delete row.truncated;
  if (row.timedOut === false) delete row.timedOut;
}

export function formatOutput(reply, { compact, maxOutputChars, cacheOutput = true }) {
  const shortenFields = compact && !needsDiagnostics(reply) && !reply.results?.some(needsDiagnostics);
  if (!shortenFields && !maxOutputChars) return reply;
  const formatted = { ...reply };
  if (reply.results) formatted.results = reply.results.map((row) => ({ ...row }));
  if (maxOutputChars) limitOutput(formatted, maxOutputChars, cacheOutput);
  if (shortenFields) {
    compactRow(formatted);
    formatted.results?.forEach(compactRow);
  }
  return formatted;
}

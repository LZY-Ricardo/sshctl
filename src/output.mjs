export const outputOptions = {
  compact: { type: 'boolean', default: process.env.SSHCTL_MCP_COMPACT !== '0', description: 'Omit timings and redundant fields on success only' },
  maxOutputChars: {
    type: 'integer', minimum: 0, default: 4096,
    description: 'Shared reply character budget; keep head and tail. 0 returns all captured text for this call only.',
  },
};

export function checkOutputOptions({ compact, maxOutputChars }) {
  if (compact !== undefined && typeof compact !== 'boolean') throw new Error('compact must be a boolean');
  if (maxOutputChars !== undefined && (!Number.isSafeInteger(maxOutputChars) || maxOutputChars < 0)) {
    throw new Error('maxOutputChars must be a non-negative safe integer');
  }
}

function shorten(text, limit) {
  if (!limit) return '';
  let end = Math.floor(limit / 2);
  let start = text.length - (limit - 1 - end);
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start++;
  return text.slice(0, end) + '…' + text.slice(start);
}

function limitOutput(reply, budget) {
  const streams = [];
  for (const row of reply.results ?? [reply]) {
    for (const key of ['stderr', 'stdout', 'output']) {
      if (row[key]) streams.push({ row, key, length: row[key].length });
    }
  }
  streams.sort((left, right) => left.length - right.length);
  for (const [index, { row, key, length }] of streams.entries()) {
    const share = Math.ceil(budget / (streams.length - index));
    if (length > share) {
      row[key] = shorten(row[key], share);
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
  for (const key of ['durationMs', 'connectMs', 'queueMs', 'totalMs', 'connectionReused', 'via']) delete row[key];
  if (row.exitCode === 0) delete row.exitCodeName;
  if (row.stderr === '') delete row.stderr;
  if (row.truncated === false) delete row.truncated;
  if (row.timedOut === false) delete row.timedOut;
}

export function formatOutput(reply, { compact, maxOutputChars }) {
  const shortenFields = compact && !needsDiagnostics(reply) && !reply.results?.some(needsDiagnostics);
  if (!shortenFields && !maxOutputChars) return reply;
  const formatted = { ...reply };
  if (reply.results) formatted.results = reply.results.map((row) => ({ ...row }));
  if (maxOutputChars) limitOutput(formatted, maxOutputChars);
  if (shortenFields) {
    compactRow(formatted);
    formatted.results?.forEach(compactRow);
  }
  return formatted;
}

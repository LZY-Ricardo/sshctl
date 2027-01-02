import { createHash, randomBytes } from 'node:crypto';
import { shellQuote } from './files.mjs';

const cursors = new Map();
const ttlMs = 30 * 60 * 1000;
const overlap = 64;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const stale = 'Log cursor boundary lost. Start again with incremental: true and no cursor.';

function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

function checkpoint({ alias, source, target, cursor }) {
  if (cursor === undefined) return;
  const saved = cursors.get(cursor);
  if (!saved || saved.expires <= Date.now() || saved.alias !== alias || saved.source !== source || saved.target !== target) {
    throw new Error('Invalid or expired log cursor for this source. Start again without cursor.');
  }
  return saved.position;
}

function remember({ alias, source, target, cursor }, position) {
  const id = cursor && cursors.get(cursor)?.position === position ? cursor : randomBytes(16).toString('base64url');
  if (cursors.has(id)) cursors.delete(id);
  while (cursors.size) {
    const [oldest, saved] = cursors.entries().next().value;
    if (saved.expires > Date.now() && cursors.size < 256) break;
    cursors.delete(oldest);
  }
  cursors.set(id, { alias, source, target, position, expires: Date.now() + ttlMs });
  return id;
}

function fileCommand(target, previous, maxBytes) {
  const file = shellQuote(target);
  const start = previous ? Math.max(0, previous.offset - overlap) : '$((size > ' + maxBytes + ' ? size - ' + maxBytes + ' - 1 : 0))';
  return [
    '[ -f ' + file + ' ] || { echo "Expected a regular log file"; exit 1; }',
    'exec 4<' + file + ' || exit 1',
    'meta=$(stat -Lc "%d:%i %s" /dev/fd/4) || exit 1',
    'printf "%s\\n" "$meta"',
    'read -r identity size <<< "$meta"',
    'start=' + start,
    'count=$((size - start))',
    'if ((count > ' + (maxBytes + overlap) + ')); then count=' + (maxBytes + overlap) + '; fi',
    'if ((count > 0)); then dd if=/dev/fd/4 bs=64K iflag=skip_bytes,count_bytes skip="$start" count="$count" status=none | base64 -w0; fi',
  ].join('\n');
}

export function cursorRequest(options, command) {
  const previous = checkpoint(options);
  const { source, target, lines, maxBytes } = options;
  if (source === 'file') command = fileCommand(target, previous, fileLimit(maxBytes));
  if (source === 'systemd' && previous?.anchor) {
    command += ' --cursor=' + shellQuote(previous.anchor);
  }
  if (source === 'docker') {
    const range = previous?.stamp ? '--since ' + shellQuote(previous.stamp) : '--tail ' + (lines + 1);
    command = 'docker logs --timestamps ' + range + ' -- ' + shellQuote(target);
  }
  const limit = maxBytes + 1;
  const cap = previous && source !== 'file' ? '{ head -c ' + limit + '; cat >/dev/null; }' : 'tail -c ' + limit;
  return { command, cap, previous };
}

function fileLimit(maxBytes) {
  return Math.floor((maxBytes - 128) / 4) * 3 - overlap;
}

function fileWindow(stdout, previous, maxBytes) {
  const header = /^(\d+:\d+) (\d+)\n/.exec(stdout);
  if (!header) throw new Error('Invalid log file metadata');
  const identity = header[1];
  const size = Number(header[2]);
  if (!Number.isSafeInteger(size)) throw new Error('Invalid log file size');
  const offset = previous ? previous.offset : Math.max(0, size - maxBytes);
  const start = Math.max(0, offset - (previous ? overlap : 1));
  const bytes = Buffer.from(stdout.slice(header[0].length), 'base64');
  const skip = offset - start;
  if (bytes.length !== Math.min(size - start, maxBytes + overlap) ||
      (previous && (identity !== previous.identity || size < previous.offset || digest(bytes.subarray(0, skip)) !== previous.hash))) {
    throw new Error(stale);
  }
  return { identity, start, skip, size, bytes };
}

function completeLines({ start, skip, size, bytes }, previous, maxBytes) {
  const end = bytes.lastIndexOf(10, skip + maxBytes - 1);
  const begin = previous || !skip ? skip : bytes.indexOf(10) + 1;
  if (end < begin && size - start - skip >= maxBytes) throw new Error('Log line exceeds capture limit');
  const rows = end < begin ? [] : utf8.decode(bytes.subarray(begin, end)).split('\n');
  return { rows, end };
}

function filePage(stdout, previous, options) {
  const lines = options.lines;
  const maxBytes = fileLimit(options.maxBytes);
  const window = fileWindow(stdout, previous, maxBytes);
  const { identity, start, skip, size, bytes } = window;
  const { rows, end } = completeLines(window, previous, maxBytes);
  if (previous && !rows.length) return { text: '', position: previous };
  const page = previous ? rows.slice(0, lines) : rows.slice(-lines);
  const text = page.length ? page.join('\n') + '\n' : '';
  const consumed = previous ? skip + Buffer.byteLength(text) : end + 1;
  const hash = digest(bytes.subarray(Math.max(0, consumed - overlap), consumed));
  const position = { identity, offset: start + consumed, hash };
  const hasMore = previous && (rows.length > lines || start + skip + maxBytes < size);
  return { text, position, hasMore, truncated: !previous && skip > 0 && rows.length < lines };
}

function journalAnchor(line) {
  let anchor;
  try {
    anchor = JSON.parse(line)?.__CURSOR;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error('Invalid journal record');
  }
  if (typeof anchor !== 'string' || !anchor || anchor.length > 2048 || /[\0\r\n]/.test(anchor)) throw new Error(stale);
  return anchor;
}

function journalPage(rows, previous, lines) {
  if (previous?.anchor && (!rows.length || journalAnchor(rows.shift()) !== previous.anchor)) throw new Error(stale);
  const page = rows.slice(0, lines);
  const anchors = page.map(journalAnchor);
  const position = page.length ? { anchor: anchors.at(-1) } : previous ?? { empty: true };
  return { text: page.join('\n'), position, hasMore: rows.length > lines };
}

function dockerRecord(line) {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}Z) (.*)$/s.exec(line);
  if (!match) throw new Error('Expected timestamped Docker logs');
  return { stamp: match[1], text: match[2] };
}

function dockerPage(rows, previous, lines) {
  const records = rows.map(dockerRecord);
  if (records.some((row, index) => index && row.stamp < records[index - 1].stamp)) throw new Error(stale);
  const skip = previous?.count ?? 0;
  if (skip && (records[skip - 1]?.stamp !== previous.stamp || digest(rows.slice(0, skip).join('\n')) !== previous.hash)) throw new Error(stale);
  const end = previous ? Math.min(skip + lines, records.length) : records.length;
  if (end === skip) return { text: '', position: previous ?? { empty: true } };
  const stamp = records[end - 1].stamp;
  const count = records.slice(0, end).filter((row) => row.stamp === stamp).length;
  if (!previous && count > lines) throw new Error('Ambiguous Docker timestamp. Increase lines.');
  const page = records.slice(previous ? skip : -lines, end);
  const position = { stamp, count, hash: digest(rows.slice(end - count, end).join('\n')) };
  return { text: page.map((row) => row.text).join('\n') + '\n', position, hasMore: records.length > end };
}

function streamPage(stdout, previous, { source, lines, maxBytes }) {
  const overflow = Buffer.byteLength(stdout) > maxBytes;
  const rows = stdout.split(/\r?\n/);
  if (rows.pop() && !overflow) throw new Error('Incomplete log record');
  if (overflow && !previous) rows.shift();
  if (overflow && !rows.length) throw new Error('Log entry exceeds capture limit');
  if (previous?.empty && (overflow || rows.length > lines)) throw new Error(stale);
  if (source === 'docker' && !previous && overflow && rows[0].slice(0, 30) === rows.at(-1).slice(0, 30)) throw new Error(stale);
  const page = source === 'docker' ? dockerPage(rows, previous, lines) : journalPage(rows, previous, lines);
  if (overflow && previous && page.position === previous) throw new Error('Log entry exceeds capture limit');
  if (overflow && previous) page.hasMore = true;
  if (overflow && !previous) page.truncated = true;
  return page;
}

export function cursorPage(stdout, request, options) {
  const readPage = options.source === 'file' ? filePage : streamPage;
  const page = readPage(stdout, request.previous, options);
  const nextCursor = remember(options, page.position);
  return { stdout: page.text, nextCursor, ...(page.hasMore && { hasMore: true }), ...(page.truncated && { truncated: true }) };
}

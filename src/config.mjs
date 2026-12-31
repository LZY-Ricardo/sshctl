import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ALIAS_PATTERN = /^[A-Za-z0-9._-]+$/;

export function configPath() {
  return process.env.SSHCTL_CONFIG || path.join(os.homedir(), '.ssh', 'config');
}

// Leading "-" would let an alias be read as an ssh option, so it is rejected along with wildcards.
export function isDisplayableAlias(value) {
  return typeof value === 'string' && ALIAS_PATTERN.test(value) && !value.startsWith('-');
}

const isConcrete = (alias) => ALIAS_PATTERN.test(alias) && !/^[*?]/.test(alias);

// Mutable per-alias entry; a later Host block with the same alias overrides it.
function entryFor(map, alias) {
  if (!map.has(alias)) map.set(alias, { alias, host: alias, user: undefined, port: 22 });
  return map.get(alias);
}

function applyOption(entry, key, value) {
  if (key === 'hostname') entry.host = value;
  else if (key === 'user') entry.user = value;
  else if (key === 'port' && /^\d+$/.test(value)) entry.port = Number(value);
}

function applyOptions(entry, options) {
  for (const { key, value } of options) applyOption(entry, key, value);
}

function splitAliases(rest) {
  const tokens = rest.split(/\s+/).filter(Boolean);
  // A negated pattern like "!foo" only exists alongside wildcards; treat the whole line as non-concrete.
  if (tokens.some((t) => t.startsWith('!')) || tokens.every((t) => !isConcrete(t))) return null;
  return tokens.filter(isConcrete);
}

const IGNORE_MARKER = /sshctl:ignore/i;

// A Host block is skipped when its header or any comment line inside it carries the `sshctl:ignore` marker.
export function parseSshConfig(text) {
  const entries = new Map();
  let block = null; // null = before the first Host/Match; block.skipped covers non-concrete, ignored and Match blocks
  const closeBlock = () => {
    if (block && !block.ignored && block.aliases) {
      for (const alias of block.aliases) applyOptions(entryFor(entries, alias), block.options);
    }
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const match = line ? /^(\S+)\s*(.*)$/.exec(line) : null;
    const key = match ? match[1].toLowerCase() : null;
    // Only text after a '#' is a comment, so a HostName value is never mistaken for the marker.
    const afterHash = rawLine.slice(rawLine.indexOf('#'));
    if (key === 'host' || key === 'match') {
      closeBlock();
      block = key === 'host'
        ? { aliases: splitAliases(match[2].trim()), ignored: IGNORE_MARKER.test(afterHash), options: [] }
        : { aliases: null, ignored: false, options: [] };
    } else if (block && IGNORE_MARKER.test(afterHash)) {
      block.ignored = true;
    } else if (block?.aliases && match && match[2].trim()) {
      block.options.push({ key, value: match[2].trim() });
    }
  }
  closeBlock();
  return [...entries.values()];
}

export function loadHosts(filePath = configPath()) {
  let text = '';
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return parseSshConfig(text);
}

/** Returns the parsed entry for an accepted alias, or throws a validation error. */
export function resolveAlias(alias) {
  if (!isDisplayableAlias(alias)) throw new Error(`invalid alias: ${JSON.stringify(alias)}`);
  const entry = loadHosts().find((h) => h.alias === alias);
  if (!entry) throw new Error(`unknown alias: ${alias}`);
  return entry;
}

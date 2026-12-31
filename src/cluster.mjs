import { resolveAlias } from './config.mjs';

const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 16;

/** Validates the alias list (each must resolve) and clamps concurrency to 1..16 (default 4). */
export function validateClusterArgs({ aliases, command, concurrency }) {
  if (!Array.isArray(aliases) || aliases.length === 0) throw new Error('aliases must be a non-empty array');
  if (typeof command !== 'string' || !command.trim()) throw new Error('command must be a non-empty string');
  if (concurrency !== undefined && !(Number.isFinite(concurrency) && concurrency > 0)) {
    throw new Error('concurrency must be a positive number');
  }
  for (const alias of aliases) resolveAlias(alias);
  const limit = Math.min(Math.ceil(concurrency ?? DEFAULT_CONCURRENCY), MAX_CONCURRENCY);
  return { aliases: [...aliases], command, limit };
}

/** Runs `execOne(alias)` for each alias with at most `limit` in flight; results keep input order. */
export async function runPool(aliases, limit, execOne) {
  const results = new Array(aliases.length);
  let next = 0;
  async function worker() {
    while (next < aliases.length) {
      const index = next++;
      try {
        results[index] = { alias: aliases[index], ...(await execOne(aliases[index])) };
      } catch (err) {
        results[index] = { alias: aliases[index], error: err.message };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, aliases.length) }, worker));
  return results;
}

/** Handler for `ssh_cluster`: one ssh_exec per alias, never throws for a single host failure. */
export async function cluster({ aliases, command, timeoutSec, concurrency }, execOne) {
  const args = validateClusterArgs({ aliases, command, concurrency });
  return { results: await runPool(args.aliases, args.limit, (alias) => execOne({ alias, command, timeoutSec })) };
}

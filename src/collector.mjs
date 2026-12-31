import { loadHosts } from './config.mjs';
import { probe } from './probe.mjs';
import { saveSnapshot } from './snapshot.mjs';

const STAGGER_MS = 250;
let timer = null;
let tickInFlight = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One pass: probe each alias in turn, save only non-error results, keep going after a failure.
 * `onEach(summaryItem)` runs after each alias (the collector logs one stderr line per alias from it). */
export async function collectTick(aliases, probeFn, saveFn, onEach) {
  const summary = [];
  for (let i = 0; i < aliases.length; i++) {
    const alias = aliases[i];
    if (i > 0) await sleep(STAGGER_MS);
    let item;
    try {
      const result = await probeFn({ alias });
      if (!result.error) saveFn(alias, result);
      item = { alias, ok: !result.error, ...(result.error ? { error: result.error } : {}) };
    } catch (err) {
      item = { alias, ok: false, error: err.message };
    }
    summary.push(item);
    onEach?.(item);
  }
  return summary;
}

/** `SSHCTL_COLLECT_SEC`: absent, empty or 0 → 0 (off). */
export function parseCollectInterval(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

/** Probes every alias sequentially (saving successes) and logs one stderr line per alias; never throws. */
function runTick(aliases) {
  const targets = aliases ?? loadHosts().map((h) => h.alias);
  return collectTick(targets, probe, saveSnapshot, (item) => {
    process.stderr.write(`sshctl: collect ${item.ok ? `${item.alias} ok` : `${item.alias} failed: ${item.error}`}\n`);
  });
}

/** One tick now, then one every `intervalSec` (unref'd timer). Collects the given aliases or all from ~/.ssh/config.
 * Returns false (and starts nothing) when intervalSec is not a positive number. */
export function startCollector({ intervalSec, aliases } = {}) {
  if (!Number.isFinite(intervalSec) || intervalSec <= 0) return false;
  stopCollector();
  const tick = () => {
    if (tickInFlight) return;
    tickInFlight = true;
    runTick(aliases).catch((err) => process.stderr.write(`sshctl: collect tick failed: ${err.message}\n`)).finally(() => { tickInFlight = false; });
  };
  timer = setInterval(tick, intervalSec * 1000);
  timer.unref();
  tick();
  return true;
}

/** One pass over every alias in ~/.ssh/config (or `aliases`); saves successes like the periodic collector. */
export function runCollectOnce(aliases) {
  return runTick(aliases);
}

export function stopCollector() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Keeps a foreground `sshctl collect` process alive although the collector timer is unref'd. */
export function keepAliveForCollector() {
  setInterval(() => {}, 1 << 30);
}

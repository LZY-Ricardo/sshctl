import assert from 'node:assert/strict';
import { collectTick, parseCollectInterval } from '../src/collector.mjs';

assert.equal(parseCollectInterval('300'), 300);
assert.equal(parseCollectInterval(''), 0);
assert.equal(parseCollectInterval(undefined), 0);
assert.equal(parseCollectInterval('0'), 0);
assert.equal(parseCollectInterval('-5'), 0);
assert.equal(parseCollectInterval('nope'), 0);

// probes every alias in order, saves only non-error results, keeps going after a probe throw
const probed = [];
const saved = [];
const summary = await collectTick(['alpha', 'bravo', 'charlie', 'delta'], async ({ alias }) => {
  probed.push(alias);
  if (alias === 'alpha') return { alias, hostname: 'a', uptimeSec: 1 };
  if (alias === 'bravo') return { alias, error: 'ssh failed', exitCode: 255 };
  if (alias === 'charlie') throw new Error('boom');
  return { alias, hostname: 'd', uptimeSec: 4 };
}, (alias, result) => saved.push({ alias, result }));

assert.deepEqual(probed, ['alpha', 'bravo', 'charlie', 'delta']);
assert.deepEqual(saved.map((s) => s.alias), ['alpha', 'delta']);
assert.equal(saved[1].result.hostname, 'd');
assert.deepEqual(summary.map((s) => s.ok), [true, false, false, true]);
assert.equal(summary[2].error, 'boom');

// optional onEach: called once per alias, in order, with the same summary items
const seen = [];
const items = await collectTick(['alpha', 'bravo'], async ({ alias }) => (alias === 'alpha' ? { alias } : { alias, error: 'nope' }), () => {}, (item) => seen.push(item));
assert.deepEqual(seen, items);
assert.deepEqual(seen, [{ alias: 'alpha', ok: true }, { alias: 'bravo', ok: false, error: 'nope' }]);
// a throwing probe still reaches onEach
const thrown = [];
await collectTick(['charlie'], async () => { throw new Error('boom'); }, () => {}, (item) => thrown.push(item));
assert.deepEqual(thrown, [{ alias: 'charlie', ok: false, error: 'boom' }]);

// runCollectOnce: one pass with the real probe/save (empty PATH -> every probe fails, nothing saved, no throw)
const { runCollectOnce } = await import('../src/collector.mjs');
const once = await runCollectOnce(['alpha', 'bravo']);
assert.deepEqual(once.map((item) => item.alias), ['alpha', 'bravo']);
assert.ok(once.every((item) => item.ok === false), 'empty PATH makes every probe fail');

console.log('ok');

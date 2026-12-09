'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { TtlCache } = require('../src/npm-cache');

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test('entries expire after the TTL', () => {
  const c = clock();
  const cache = new TtlCache({ ttlMs: 100, maxEntries: 10, now: c.now });
  cache.set('a', 1);
  assert.strictEqual(cache.get('a'), 1);
  c.advance(99);
  assert.strictEqual(cache.get('a'), 1);
  c.advance(1);
  assert.strictEqual(cache.get('a'), undefined);
  assert.strictEqual(cache.size, 0);
});

test('least recently used entry is evicted when full', () => {
  const cache = new TtlCache({ ttlMs: 1000, maxEntries: 2 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.get('a');
  cache.set('c', 3);
  assert.strictEqual(cache.get('b'), undefined);
  assert.strictEqual(cache.get('a'), 1);
  assert.strictEqual(cache.get('c'), 3);
});

test('constructor rejects non-positive limits', () => {
  assert.throws(() => new TtlCache({ ttlMs: 0, maxEntries: 1 }));
  assert.throws(() => new TtlCache({ ttlMs: 1, maxEntries: 0 }));
});

test('getOrLoad deduplicates concurrent loads and caches the value', async () => {
  const cache = new TtlCache({ ttlMs: 1000, maxEntries: 10 });
  let calls = 0;
  const load = async () => {
    calls += 1;
    await new Promise((r) => setImmediate(r));
    return { name: 'pkg' };
  };
  const [a, b] = await Promise.all([cache.getOrLoad('pkg', load), cache.getOrLoad('pkg', load)]);
  assert.strictEqual(calls, 1);
  assert.strictEqual(a, b);
  await cache.getOrLoad('pkg', load);
  assert.strictEqual(calls, 1);
});

test('getOrLoad does not cache failures', async () => {
  const cache = new TtlCache({ ttlMs: 1000, maxEntries: 10 });
  await assert.rejects(cache.getOrLoad('x', async () => { throw new Error('boom'); }), /boom/);
  assert.strictEqual(await cache.getOrLoad('x', async () => 7), 7);
});

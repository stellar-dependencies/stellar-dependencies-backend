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

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { RateLimiter } = require('../src/rate-limiter');

test('allows max requests per window, then blocks', () => {
  let t = 0;
  const limiter = new RateLimiter({ windowMs: 10000, max: 2, now: () => t });
  assert.strictEqual(limiter.hit('a').allowed, true);
  assert.strictEqual(limiter.hit('a').allowed, true);
  const third = limiter.hit('a');
  assert.strictEqual(third.allowed, false);
  assert.strictEqual(third.remaining, 0);
  assert.strictEqual(limiter.hit('b').allowed, true, 'clients are independent');

  t = 4000;
  assert.strictEqual(limiter.hit('a').retryAfterSeconds, 6);

  t = 10000;
  assert.strictEqual(limiter.hit('a').allowed, true, 'window resets');
});

test('prune drops expired buckets', () => {
  let t = 0;
  const limiter = new RateLimiter({ windowMs: 1000, max: 1, now: () => t });
  limiter.hit('a');
  t = 500;
  limiter.hit('b');
  t = 1000;
  limiter.prune();
  assert.deepStrictEqual([...limiter.buckets.keys()], ['b']);
});

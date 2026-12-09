'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const {
  validateRef,
  buildContentsUrl,
  isRateLimited,
  fetchFileContents,
} = require('../src/github');
const { fakeFetch, githubFile, jsonResponse } = require('./helpers');

test('validateRef accepts branches, tags and SHAs', () => {
  assert.strictEqual(validateRef(undefined), null);
  assert.strictEqual(validateRef('main'), 'main');
  assert.strictEqual(validateRef('feature/x-1'), 'feature/x-1');
  assert.strictEqual(validateRef('v1.2.0'), 'v1.2.0');
  assert.strictEqual(validateRef('a'.repeat(40)), 'a'.repeat(40));
});

test('validateRef rejects unsafe refs', () => {
  for (const ref of ['', '  ', '../main', 'a..b', '/main', 'main/', '-x', 'a b', 'a?b', 'a'.repeat(256), 5]) {
    assert.throws(() => validateRef(ref), (err) => err.code === 'INVALID_REF', String(ref));
  }
});

test('buildContentsUrl encodes path segments and the ref', () => {
  assert.strictEqual(
    buildContentsUrl({ owner: 'o', repo: 'r', path: 'packages/web app/package.json', ref: 'feat/x' }),
    'https://api.github.com/repos/o/r/contents/packages/web%20app/package.json?ref=feat%2Fx'
  );
});

test('isRateLimited recognises GitHub rate-limit responses', () => {
  assert.strictEqual(isRateLimited(403, new Headers({ 'x-ratelimit-remaining': '0' })), true);
  assert.strictEqual(isRateLimited(403, new Headers({ 'retry-after': '60' })), true);
  assert.strictEqual(isRateLimited(429, new Headers()), true);
  assert.strictEqual(isRateLimited(403, new Headers({ 'x-ratelimit-remaining': '10' })), false);
  assert.strictEqual(isRateLimited(404, new Headers({ 'x-ratelimit-remaining': '0' })), false);
});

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

test('fetchFileContents decodes base64 content and sends the token', async () => {
  const fetchImpl = fakeFetch([['contents/package.json', githubFile('{"name":"x"}')]]);
  const file = await fetchFileContents({ owner: 'o', repo: 'r', path: 'package.json', token: 'tkn', fetchImpl });
  assert.strictEqual(file.content, '{"name":"x"}');
  assert.strictEqual(file.sha, 'abc123');
  assert.strictEqual(fetchImpl.calls[0].init.headers.Authorization, 'Bearer tkn');
});

test('fetchFileContents raises an actionable rate-limit error without retrying', async () => {
  const fetchImpl = fakeFetch([[
    'contents',
    jsonResponse(403, { message: 'API rate limit exceeded' }, {
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': '1700000000',
    }),
  ]]);
  await assert.rejects(
    fetchFileContents({ owner: 'o', repo: 'r', path: 'package.json', token: 't', fetchImpl }),
    (err) => {
      assert.strictEqual(err.code, 'GITHUB_RATE_LIMIT');
      assert.strictEqual(err.retryable, false);
      assert.match(err.message, /2023-11-14T22:13:20\.000Z/);
      assert.match(err.message, /GITHUB_TOKEN/);
      return true;
    }
  );
  assert.strictEqual(fetchImpl.calls.length, 1);
});

test('fetchFileContents reports 404s with a status and rejects directories', async () => {
  await assert.rejects(
    fetchFileContents({ owner: 'o', repo: 'r', path: 'missing.json', token: 't', fetchImpl: fakeFetch([]) }),
    (err) => err.status === 404
  );
  const dir = fakeFetch([['contents', jsonResponse(200, [{ name: 'a' }])]]);
  await assert.rejects(
    fetchFileContents({ owner: 'o', repo: 'r', path: 'src', token: 't', fetchImpl: dir }),
    /directory/
  );
});

test('fetchTreePaths lists blob paths from the recursive tree API', async () => {
  const { fetchTreePaths } = require('../src/github');
  const fetchImpl = fakeFetch([[
    /git\/trees\/HEAD\?recursive=1$/,
    jsonResponse(200, {
      truncated: false,
      tree: [
        { path: 'package.json', type: 'blob' },
        { path: 'packages', type: 'tree' },
        { path: 'packages/a/package.json', type: 'blob' },
      ],
    }),
  ]]);
  assert.deepStrictEqual(await fetchTreePaths({ owner: 'o', repo: 'r', token: 't', fetchImpl }), {
    paths: ['package.json', 'packages/a/package.json'],
    truncated: false,
  });
});

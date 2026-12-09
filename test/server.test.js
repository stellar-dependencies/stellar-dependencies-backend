'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { createServer } = require('../src/server');
const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/logger');
const { fakeFetch, githubFile, jsonResponse } = require('./helpers');

const silent = createLogger({ level: 'error', stream: { write() {} } });

async function withServer(env, fetchImpl, fn) {
  const config = { ...loadConfig(env), fetchImpl };
  const server = createServer(config, silent);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const upstream = () => fakeFetch([
  [/contents\/package\.json/, githubFile({ dependencies: { lodash: '^4.0.0' } })],
  ['registry.npmjs.org/lodash/latest', jsonResponse(200, { version: '4.17.21', license: 'MIT' })],
]);

test('CORS headers are sent only to allowed origins', async () => {
  await withServer({ ALLOWED_ORIGINS: 'https://app.example.com' }, upstream(), async (base) => {
    const allowed = await fetch(`${base}/api/scan`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.example.com' },
    });
    assert.strictEqual(allowed.status, 204);
    assert.strictEqual(allowed.headers.get('access-control-allow-origin'), 'https://app.example.com');
    assert.strictEqual(allowed.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');

    const denied = await fetch(`${base}/healthz`, { headers: { Origin: 'https://evil.example' } });
    assert.strictEqual(denied.headers.get('access-control-allow-origin'), null);
    assert.strictEqual(denied.headers.get('vary'), 'Origin');
    assert.match(denied.headers.get('content-security-policy'), /default-src 'none'/);
  });
});

test('GET and POST /api/scan return a report', async () => {
  await withServer({}, upstream(), async (base) => {
    const res = await fetch(`${base}/api/scan?repo=acme/app&ref=main`);
    assert.strictEqual(res.status, 200);
    const report = await res.json();
    assert.strictEqual(report.repository.ref, 'main');
    assert.strictEqual(report.packages[0].latestVersion, '4.17.21');
    assert.ok(res.headers.get('x-request-id'));

    const post = await fetch(`${base}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repository: 'https://github.com/acme/app' }),
    });
    assert.strictEqual(post.status, 200);
    assert.strictEqual((await post.json()).repository.owner, 'acme');
  });
});

test('/api/scan maps bad input to 4xx errors', async () => {
  await withServer({}, upstream(), async (base) => {
    const cases = [
      [fetch(`${base}/api/scan`), 400, 'missing_repository'],
      [fetch(`${base}/api/scan?repo=https://gitlab.com/a/b`), 400, 'invalid_input'],
      [fetch(`${base}/api/scan?repo=acme/app&path=../x/package.json`), 400, 'invalid_input'],
      [fetch(`${base}/api/scan?repo=acme/app&path=nope/package.json`), 404, 'manifest_not_found'],
      [fetch(`${base}/api/scan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' }), 400, 'invalid_json'],
      [fetch(`${base}/api/scan`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' }), 415, 'unsupported_media_type'],
      [fetch(`${base}/api/scan`, { method: 'DELETE' }), 405, 'method_not_allowed'],
    ];
    for (const [pending, status, error] of cases) {
      const res = await pending;
      assert.strictEqual(res.status, status, error);
      assert.strictEqual((await res.json()).error, error);
    }
  });
});

test('scan requests are rate limited per client with Retry-After', async () => {
  await withServer({ RATE_LIMIT_MAX: '2' }, upstream(), async (base) => {
    const spoof = (ip) => ({ headers: { 'X-Forwarded-For': ip } });
    assert.strictEqual((await fetch(`${base}/api/scan?repo=acme/app`, spoof('1.1.1.1'))).status, 200);
    assert.strictEqual((await fetch(`${base}/api/scan?repo=acme/app`, spoof('2.2.2.2'))).status, 200);
    const limited = await fetch(`${base}/api/scan?repo=acme/app`, spoof('3.3.3.3'));
    assert.strictEqual(limited.status, 429, 'X-Forwarded-For must not reset the limit');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.strictEqual((await limited.json()).error, 'rate_limited');

    assert.strictEqual((await fetch(`${base}/healthz`)).status, 200, 'health checks are exempt');
    assert.strictEqual((await fetch(`${base}/nope`)).status, 404, 'unknown routes are not limited');
  });
});

test('GitHub rate limits surface as 503 with Retry-After', async () => {
  const limited = fakeFetch([[
    'api.github.com',
    jsonResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'retry-after': '42' }),
  ]]);
  await withServer({}, limited, async (base) => {
    const res = await fetch(`${base}/api/scan?repo=acme/app`);
    assert.strictEqual(res.status, 503);
    assert.strictEqual(res.headers.get('retry-after'), '42');
    const body = await res.json();
    assert.strictEqual(body.error, 'github_rate_limited');
    assert.match(body.message, /GITHUB_TOKEN/);
  });
});

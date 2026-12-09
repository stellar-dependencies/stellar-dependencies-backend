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

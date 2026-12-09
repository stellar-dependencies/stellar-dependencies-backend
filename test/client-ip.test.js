'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { getClientIp } = require('../src/client-ip');

const req = (xff) => ({
  headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
  socket: { remoteAddress: '10.0.0.1' },
});

test('ignores X-Forwarded-For unless the proxy is trusted', () => {
  assert.strictEqual(getClientIp(req('1.2.3.4'), false), '10.0.0.1');
});

test('uses the right-most X-Forwarded-For entry behind a trusted proxy', () => {
  assert.strictEqual(getClientIp(req('6.6.6.6, 1.2.3.4'), true), '1.2.3.4');
  assert.strictEqual(getClientIp(req(''), true), '10.0.0.1');
  assert.strictEqual(getClientIp(req(), true), '10.0.0.1');
});

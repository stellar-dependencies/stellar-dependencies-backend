'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { parseLockfile, manifestDirectory, joinPath, fetchInstalledVersions } = require('../src/lockfile');
const { githubFile, fakeFetch, jsonResponse } = require('./helpers');

test('parseLockfile reads lockfileVersion 3 top-level packages only', () => {
  const versions = parseLockfile({
    lockfileVersion: 3,
    packages: {
      '': { name: 'root' },
      'node_modules/lodash': { version: '4.17.21' },
      'node_modules/@scope/pkg': { version: '1.2.3' },
      'node_modules/lodash/node_modules/nested': { version: '0.0.1' },
      'packages/app': { version: '1.0.0' },
    },
  });
  assert.deepStrictEqual(versions, { lodash: '4.17.21', '@scope/pkg': '1.2.3' });
});

test('parseLockfile falls back to lockfileVersion 1 dependencies', () => {
  const versions = parseLockfile('{"lockfileVersion":1,"dependencies":{"a":{"version":"1.0.0"}}}');
  assert.deepStrictEqual(versions, { a: '1.0.0' });
});

test('manifestDirectory and joinPath build lockfile paths', () => {
  assert.strictEqual(manifestDirectory('package.json'), '');
  assert.strictEqual(manifestDirectory('packages/web/package.json'), 'packages/web');
  assert.strictEqual(joinPath('', 'package-lock.json'), 'package-lock.json');
  assert.strictEqual(joinPath('packages/web/', 'package-lock.json'), 'packages/web/package-lock.json');
});

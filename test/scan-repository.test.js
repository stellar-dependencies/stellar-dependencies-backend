'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { scanRepository } = require('../src/scanner');
const { fakeFetch, githubFile, jsonResponse } = require('./helpers');

const MANIFEST = {
  name: 'app',
  dependencies: { lodash: '^4.17.0', local: 'file:../local', gone: '^1.0.0' },
  devDependencies: { mocha: '^10.0.0' },
  peerDependencies: { react: '^18.0.0' },
};

function routes(extra = []) {
  return fakeFetch([
    ...extra,
    [/contents\/package\.json/, githubFile(MANIFEST)],
    [/contents\/package-lock\.json/, githubFile({ packages: { 'node_modules/lodash': { version: '4.17.21' } } })],
    ['registry.npmjs.org/lodash/latest', jsonResponse(200, {
      version: '4.17.21', license: 'MIT', repository: 'lodash/lodash', maintainers: [{ name: 'jdalton' }],
    })],
    ['registry.npmjs.org/mocha/latest', jsonResponse(200, { version: '10.2.0', license: 'MIT' })],
    ['registry.npmjs.org/react/latest', jsonResponse(200, { version: '18.3.1', license: 'MIT' })],
  ]);
}

test('scanRepository reports runtime dependencies with metadata', async () => {
  const fetchImpl = routes();
  const report = await scanRepository('https://github.com/acme/app', { token: 't', fetchImpl });

  assert.deepStrictEqual(report.repository, {
    owner: 'acme', repo: 'app', url: 'https://github.com/acme/app', ref: null, manifestPath: 'package.json',
  });
  assert.strictEqual(report.lockfileFound, true);
  assert.deepStrictEqual(report.summary, { total: 3, resolved: 1, failed: 1, unsupported: 1 });

  const lodash = report.packages.find((p) => p.name === 'lodash');
  assert.deepStrictEqual(lodash, {
    name: 'lodash',
    spec: '^4.17.0',
    type: 'dependencies',
    installedVersion: '4.17.21',
    latestVersion: '4.17.21',
    license: 'MIT',
    repositoryUrl: 'https://github.com/lodash/lodash',
    maintainers: ['jdalton'],
  });

  const gone = report.packages.find((p) => p.name === 'gone');
  assert.strictEqual(gone.installedVersion, 'unknown');
  assert.match(gone.error, /not found on npm/);

  assert.deepStrictEqual(report.unsupported, [
    { name: 'local', spec: 'file:../local', type: 'dependencies', reason: 'local_path' },
  ]);
  assert.ok(!report.packages.some((p) => p.name === 'mocha' || p.name === 'react'));
});

test('scanRepository includes dev and peer dependencies only on request', async () => {
  const report = await scanRepository('acme/app', {
    token: 't',
    fetchImpl: routes(),
    includeDevDependencies: true,
    includePeerDependencies: true,
  });
  const types = Object.fromEntries(report.packages.map((p) => [p.name, p.type]));
  assert.strictEqual(types.mocha, 'devDependencies');
  assert.strictEqual(types.react, 'peerDependencies');
  assert.strictEqual(report.summary.total, 5);
});

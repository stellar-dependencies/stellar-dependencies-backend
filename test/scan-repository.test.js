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

test('scanRepository passes the ref and manifest path to GitHub', async () => {
  const fetchImpl = fakeFetch([
    [/contents\/packages\/web\/package\.json\?ref=v1\.0\.0$/, githubFile({ dependencies: {} })],
  ]);
  const report = await scanRepository('acme/app', {
    token: 't', fetchImpl, ref: 'v1.0.0', manifestPath: 'packages/web/package.json',
  });
  assert.strictEqual(report.repository.ref, 'v1.0.0');
  assert.strictEqual(report.lockfileFound, false);
  assert.deepStrictEqual(report.summary, { total: 0, resolved: 0, failed: 0, unsupported: 0 });
});

test('scanRepository rejects invalid input before any request', async () => {
  const fetchImpl = fakeFetch([]);
  const invalid = [
    ['https://gitlab.com/a/b', {}],
    ['acme/app', { manifestPath: '../package.json' }],
    ['acme/app', { manifestPath: 'composer.json' }],
    ['acme/app', { ref: '../etc' }],
  ];
  for (const [repo, opts] of invalid) {
    await assert.rejects(
      scanRepository(repo, { ...opts, token: 't', fetchImpl }),
      (err) => err.code === 'INVALID_INPUT',
      `${repo} ${JSON.stringify(opts)}`
    );
  }
  assert.strictEqual(fetchImpl.calls.length, 0);
});

test('scanRepository reports a missing manifest distinctly', async () => {
  await assert.rejects(
    scanRepository('acme/app', { token: 't', fetchImpl: fakeFetch([]) }),
    (err) => err.code === 'MANIFEST_NOT_FOUND' && /No package\.json found in acme\/app/.test(err.message)
  );
});

test('scanRepository aggregates and deduplicates workspace dependencies', async () => {
  const fetchImpl = fakeFetch([
    [/contents\/package\.json/, githubFile({ workspaces: ['packages/*'], dependencies: { shared: '^1.0.0' } })],
    [/git\/trees\/HEAD/, jsonResponse(200, {
      tree: [
        { path: 'package.json', type: 'blob' },
        { path: 'packages/a/package.json', type: 'blob' },
        { path: 'packages/b/package.json', type: 'blob' },
      ],
    })],
    [/contents\/packages\/a\/package\.json/, githubFile({ dependencies: { shared: '^1.1.0', left: '1.0.0' } })],
    [/contents\/packages\/b\/package\.json/, githubFile('{broken')],
    ['registry.npmjs.org/', jsonResponse(200, { version: '1.0.0' })],
  ]);
  const report = await scanRepository('acme/mono', { token: 't', fetchImpl });
  assert.deepStrictEqual(report.packages.map((p) => [p.name, p.spec]), [
    ['shared', '^1.0.0'],
    ['left', '1.0.0'],
  ]);
  assert.deepStrictEqual(report.workspaces.manifests, ['packages/a/package.json']);
  assert.strictEqual(report.workspaces.failed.length, 1);
  assert.strictEqual(report.workspaces.truncated, false);
});

test('transitive scanning is opt-in, deduplicated and depth-limited', async () => {
  const graph = { a: { b: '1', c: '1' }, b: { c: '1', d: '1' }, c: {}, d: { e: '1' }, e: {} };
  const fetchImpl = fakeFetch([
    [/contents\/package\.json/, githubFile({ dependencies: { a: '^1.0.0' } })],
    [/registry\.npmjs\.org\/(\w)\/latest/, (url) => {
      const name = /registry\.npmjs\.org\/(\w)\/latest/.exec(url)[1];
      return jsonResponse(200, { version: '1.0.0', dependencies: graph[name] });
    }],
  ]);

  const plain = await scanRepository('acme/app', { token: 't', fetchImpl });
  assert.strictEqual(plain.transitive, null);

  const report = await scanRepository('acme/app', { token: 't', fetchImpl, transitive: true, maxDepth: 2 });
  assert.deepStrictEqual(
    report.transitive.packages.map((p) => [p.name, p.depth]),
    [['b', 1], ['c', 1], ['d', 2]]
  );
  assert.strictEqual(report.transitive.maxDepth, 2);

  const capped = await scanRepository('acme/app', { token: 't', fetchImpl, transitive: true, maxPackages: 1 });
  assert.strictEqual(capped.transitive.packages.length, 1);
  assert.strictEqual(capped.transitive.truncated, true);
});

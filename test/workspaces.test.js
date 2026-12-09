'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { getWorkspacePatterns, globToRegExp, matchWorkspaceManifests } = require('../src/workspaces');

test('getWorkspacePatterns reads array and { packages } forms', () => {
  assert.deepStrictEqual(getWorkspacePatterns({ workspaces: ['packages/*'] }), ['packages/*']);
  assert.deepStrictEqual(getWorkspacePatterns({ workspaces: { packages: ['apps/*', 5, ''] } }), ['apps/*']);
  assert.deepStrictEqual(getWorkspacePatterns({}), []);
  assert.deepStrictEqual(getWorkspacePatterns(null), []);
});

test('globToRegExp supports *, ** and ?', () => {
  assert.ok(globToRegExp('packages/*').test('packages/a'));
  assert.ok(!globToRegExp('packages/*').test('packages/a/b'));
  assert.ok(globToRegExp('packages/**').test('packages/a/b'));
  assert.ok(globToRegExp('apps/**/web').test('apps/web'));
  assert.ok(globToRegExp('pkg-?').test('pkg-1'));
  assert.ok(!globToRegExp('pkg.x').test('pkgax'), 'dots are literal');
});

test('matchWorkspaceManifests selects manifests within the repository', () => {
  const paths = [
    'package.json',
    'packages/a/package.json',
    'packages/b/package.json',
    'packages/b/node_modules/dep/package.json',
    'packages/private/package.json',
    'apps/web/package.json',
    'apps/web/src/index.js',
    'other/package.json',
  ];
  const result = matchWorkspaceManifests(paths, ['packages/*', 'apps/*', '!packages/private', '../outside/*', '/abs/*']);
  assert.deepStrictEqual(result, {
    manifests: ['apps/web/package.json', 'packages/a/package.json', 'packages/b/package.json'],
    truncated: false,
  });
});

test('matchWorkspaceManifests caps the number of manifests', () => {
  const paths = Array.from({ length: 5 }, (_, i) => `packages/p${i}/package.json`);
  const result = matchWorkspaceManifests(paths, ['packages/*'], { maxManifests: 2 });
  assert.strictEqual(result.manifests.length, 2);
  assert.strictEqual(result.truncated, true);
});

const { test } = require('node:test');
const assert = require('node:assert');

const {
  parseManifest,
  buildReport,
  parseRepositoryUrl,
} = require('../src/scanner');

test('parseManifest collects peerDependencies separately from dependencies', () => {
  const manifest = {
    name: 'example-pkg',
    version: '1.0.0',
    dependencies: {
      lodash: '^4.17.21',
      express: '^4.18.2',
    },
    peerDependencies: {
      react: '^18.0.0',
      'react-dom': '^18.0.0',
    },
  };

  const result = parseManifest(manifest);

  assert.deepStrictEqual(result.dependencies, {
    lodash: '^4.17.21',
    express: '^4.18.2',
  });
  assert.deepStrictEqual(result.peerDependencies, {
    react: '^18.0.0',
    'react-dom': '^18.0.0',
  });
});

test('parseManifest returns empty peerDependencies when none are declared', () => {
  const manifest = {
    name: 'no-peers',
    version: '1.0.0',
    dependencies: {
      lodash: '^4.17.21',
    },
  };

  const result = parseManifest(manifest);

  assert.deepStrictEqual(result.dependencies, { lodash: '^4.17.21' });
  assert.deepStrictEqual(result.peerDependencies, {});
});

test('direct dependency list never mixes in peer dependencies', () => {
  const manifest = {
    name: 'mixed-pkg',
    version: '1.0.0',
    dependencies: {
      lodash: '^4.17.21',
    },
    peerDependencies: {
      react: '^18.0.0',
    },
  };

  const result = parseManifest(manifest);
  const directNames = Object.keys(result.dependencies);

  assert.deepStrictEqual(directNames, ['lodash']);
  assert.ok(!directNames.includes('react'));
});

test('report includes peer dependency section only when opt-in flag is set', () => {
  const manifest = {
    name: 'report-pkg',
    version: '1.0.0',
    dependencies: {
      lodash: '^4.17.21',
    },
    peerDependencies: {
      react: '^18.0.0',
    },
  };

  const parsed = parseManifest(manifest);

  const withPeers = buildReport(parsed, { includePeerDependencies: true });
  assert.ok(withPeers.peerDependencies);
  assert.deepStrictEqual(withPeers.peerDependencies, { react: '^18.0.0' });
  assert.deepStrictEqual(withPeers.dependencies, { lodash: '^4.17.21' });

  const withoutPeers = buildReport(parsed);
  assert.strictEqual(withoutPeers.peerDependencies, undefined);
  assert.deepStrictEqual(withoutPeers.dependencies, { lodash: '^4.17.21' });
});

test('report omits peer dependency section when opt-in flag is false', () => {
  const manifest = {
    name: 'report-pkg',
    version: '1.0.0',
    dependencies: {
      lodash: '^4.17.21',
    },
    peerDependencies: {
      react: '^18.0.0',
    },
  };

  const parsed = parseManifest(manifest);
  const report = buildReport(parsed, { includePeerDependencies: false });

  assert.strictEqual(report.peerDependencies, undefined);
  assert.deepStrictEqual(report.dependencies, { lodash: '^4.17.21' });
});
test('parseManifest merges optionalDependencies and keeps devDependencies apart', () => {
  const parsed = parseManifest({
    dependencies: { a: '1.0.0' },
    optionalDependencies: { b: '^2.0.0' },
    devDependencies: { c: '^3.0.0' },
  });
  assert.deepStrictEqual(parsed.dependencies, { a: '1.0.0', b: '^2.0.0' });
  assert.deepStrictEqual(parsed.devDependencies, { c: '^3.0.0' });

  assert.strictEqual(buildReport(parsed).devDependencies, undefined);
  assert.deepStrictEqual(
    buildReport(parsed, { includeDevDependencies: true }).devDependencies,
    { c: '^3.0.0' }
  );
});

test('parseManifest accepts JSON strings and rejects non-objects', () => {
  assert.deepStrictEqual(parseManifest('{"dependencies":{"x":"1"}}').dependencies, { x: '1' });
  assert.throws(() => parseManifest('{not json'), /valid JSON/);
  assert.throws(() => parseManifest('[]'), /JSON object/);
  assert.throws(() => parseManifest(null), /JSON object/);
});

test('parseManifest ignores non-string dependency specs', () => {
  const parsed = parseManifest({ dependencies: { ok: '1.0.0', bad: 5, worse: null } });
  assert.deepStrictEqual(parsed.dependencies, { ok: '1.0.0' });
});

test('parseRepositoryUrl returns owner and repo, stripping .git', () => {
  assert.deepStrictEqual(parseRepositoryUrl('https://github.com/acme/widgets.git'), {
    owner: 'acme',
    repo: 'widgets',
  });
  assert.throws(() => parseRepositoryUrl('https://github.com:443/acme/widgets'), /port/);
  assert.throws(() => parseRepositoryUrl('https://github.com/acme/w/../../x'), /segments/);
});

test('classifySpec separates registry specs from unsupported ones', () => {
  const { classifySpec } = require('../src/scanner');
  for (const spec of ['^1.2.3', '~1.0', '1.0.0', '>=2 <3', '1.x || 2.x', '*', '', 'latest', 'next']) {
    assert.deepStrictEqual(classifySpec('pkg', spec), { supported: true }, spec);
  }
  assert.deepStrictEqual(classifySpec('@scope/pkg', '^1.0.0'), { supported: true });
  assert.deepStrictEqual(classifySpec('a', 'npm:b@^1'), { supported: false, reason: 'npm_alias' });
  assert.deepStrictEqual(classifySpec('a', 'workspace:*'), { supported: false, reason: 'workspace_link' });
  assert.deepStrictEqual(classifySpec('a', 'file:../a'), { supported: false, reason: 'local_path' });
  assert.deepStrictEqual(classifySpec('a', 'github:o/r'), { supported: false, reason: 'git_dependency' });
  assert.deepStrictEqual(classifySpec('a', 'https://x.test/a.tgz'), { supported: false, reason: 'unknown' });
  assert.deepStrictEqual(classifySpec('Bad Name', '1.0.0'), { supported: false, reason: 'unknown' });
});

test('normalizeGithubRepository maps common repository forms', () => {
  const { normalizeGithubRepository } = require('../src/scanner');
  const expected = 'https://github.com/o/r';
  for (const input of [
    'o/r',
    'github:o/r',
    'git+https://github.com/o/r.git',
    'https://github.com/o/r',
    'git://github.com/o/r.git',
    'git+ssh://git@github.com/o/r.git',
    'git@github.com:o/r.git',
    { type: 'git', url: 'https://github.com/o/r.git' },
  ]) {
    assert.strictEqual(normalizeGithubRepository(input), expected, JSON.stringify(input));
  }
  assert.strictEqual(normalizeGithubRepository('https://gitlab.com/o/r'), null);
  assert.strictEqual(normalizeGithubRepository('gitlab:o/r'), null);
  assert.strictEqual(normalizeGithubRepository(undefined), null);
});

test('summarizeMetadata extracts version, license, repository and maintainer names', () => {
  const { summarizeMetadata } = require('../src/scanner');
  assert.deepStrictEqual(
    summarizeMetadata({
      version: '4.17.21',
      license: { type: 'MIT' },
      repository: { url: 'git+https://github.com/lodash/lodash.git' },
      maintainers: [{ name: 'jdalton', email: 'secret@example.com' }],
      dependencies: { a: '^1' },
    }),
    {
      latestVersion: '4.17.21',
      license: 'MIT',
      repositoryUrl: 'https://github.com/lodash/lodash',
      maintainers: ['jdalton'],
      dependencies: ['a'],
    }
  );
  assert.deepStrictEqual(summarizeMetadata(null), {
    latestVersion: null, license: null, repositoryUrl: null, maintainers: [], dependencies: [],
  });
});

test('fetchPackageSummary queries the registry once per cached package', async () => {
  const { fetchPackageSummary, registryLatestUrl } = require('../src/scanner');
  const { TtlCache } = require('../src/npm-cache');
  const { fakeFetch, jsonResponse } = require('./helpers');

  assert.strictEqual(registryLatestUrl('@types/node'), 'https://registry.npmjs.org/@types%2Fnode/latest');
  assert.throws(() => registryLatestUrl('../evil'), /Invalid npm package name/);

  const fetchImpl = fakeFetch([
    ['/lodash/latest', jsonResponse(200, { version: '4.17.21', license: 'MIT' })],
  ]);
  const cache = new TtlCache({ ttlMs: 60000, maxEntries: 10 });
  const first = await fetchPackageSummary('lodash', { cache, fetchImpl });
  const second = await fetchPackageSummary('lodash', { cache, fetchImpl });
  assert.strictEqual(first.latestVersion, '4.17.21');
  assert.strictEqual(second, first);
  assert.strictEqual(fetchImpl.calls.length, 1);

  await assert.rejects(fetchPackageSummary('missing', { fetchImpl }), /not found on npm/);
});

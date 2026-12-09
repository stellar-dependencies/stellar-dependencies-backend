'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { classifyReason, describeReason, REASON_CODES } = require('../src/reasons');

test('classifyReason maps each unsupported form to its code', () => {
  const cases = {
    'npm:other@^1.0.0': 'npm_alias',
    'workspace:*': 'workspace_link',
    'workspace:^': 'workspace_link',
    'file:../lib': 'local_path',
    'link:./pkg': 'local_path',
    './local': 'local_path',
    '../up': 'local_path',
    'github:owner/repo': 'git_dependency',
    'git+https://github.com/o/r.git': 'git_dependency',
    'git@github.com:o/r.git': 'git_dependency',
    'owner/repo': 'git_dependency',
    'owner/repo#v1': 'git_dependency',
    'https://example.com/pkg.tgz': 'unknown',
    '': 'unknown',
  };
  for (const [spec, code] of Object.entries(cases)) {
    assert.strictEqual(classifyReason(spec), code, spec);
  }
  assert.strictEqual(classifyReason(undefined), 'unknown');
});

test('every reason code has a description', () => {
  for (const code of REASON_CODES) {
    assert.ok(describeReason(code).length > 0, code);
  }
  assert.strictEqual(describeReason('nope'), describeReason('unknown'));
});

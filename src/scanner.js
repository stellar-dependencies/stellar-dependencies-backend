'use strict';

const fs = require('fs');
const path = require('path');

const { DEFAULTS } = require('./config');
const { classifyReason } = require('./reasons');
const github = require('./github');
const { fetchInstalledVersions } = require('./lockfile');
const { getWorkspacePatterns, matchWorkspaceManifests } = require('./workspaces');

const DEFAULT_MAX_DEPTH = 3;
const DEFAULT_MAX_PACKAGES = 100;

const ALLOWED_HOSTS = Object.freeze([
  'github.com',
  'api.github.com',
  'raw.githubusercontent.com',
  'registry.npmjs.org',
]);

const GITHUB_HOST = 'github.com';

const DIRECT_DEPENDENCY_FIELDS = ['dependencies', 'devDependencies'];
const PEER_DEPENDENCY_FIELD = 'peerDependencies';

function isAllowedHost(hostname) {
  return ALLOWED_HOSTS.includes(hostname);
}

const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const UNSAFE_CHARS = /[\s\u0000-\u001f\u007f%\\]/;

/**
 * Validate a GitHub repository URL without throwing.
 *
 * The raw string is checked before any URL parsing, because WHATWG URL
 * parsing silently normalizes default ports (":443"), dot segments ("/../")
 * and host case, which would let unsafe input through. Accepted forms:
 *
 *   https://github.com/owner/repo
 *   https://github.com/owner/repo.git
 *   https://github.com/owner/repo/            (one trailing slash)
 *   https://github.com/owner/repo/tree/<ref>  (and /blob/<ref>/<path>)
 *
 * Userinfo, ports, other hosts, query strings, fragments, percent-encoding,
 * whitespace, control characters and empty or dot segments are rejected.
 *
 * @param {unknown} input
 * @returns {{ok: true, host: string, owner: string, repo: string, url: string}
 *   | {ok: false, error: string}}
 */
function validateRepositoryUrl(input) {
  const fail = (error) => ({ ok: false, error });

  if (typeof input !== 'string' || input.length === 0) {
    return fail('Repository URL must be a non-empty string');
  }
  if (input.length > 2048) {
    return fail('Repository URL is too long');
  }
  if (UNSAFE_CHARS.test(input)) {
    return fail('Repository URL must not contain whitespace, control or encoded characters');
  }

  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)$/.exec(input);
  if (!match) {
    return fail('Repository URL must be of the form https://github.com/owner/repo');
  }

  const [, scheme, authority, rawPath] = match;
  if (scheme.toLowerCase() !== 'https') {
    return fail('Repository URL must use https');
  }
  if (authority.includes('@')) {
    return fail('Repository URL must not contain userinfo');
  }
  if (authority.includes(':')) {
    return fail('Repository URL must not specify a port');
  }
  const host = authority.toLowerCase();
  if (host !== GITHUB_HOST) {
    return fail('Repository URL must point to github.com');
  }

  // Allow exactly one trailing slash, then require non-empty, non-dot segments.
  const path = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  const segments = path.split('/').slice(1);
  if (segments.length < 2) {
    return fail('Repository URL must include an owner and a repository name');
  }
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      return fail('Repository URL must not contain empty, "." or ".." segments');
    }
  }

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, '');
  if (!NAME_PATTERN.test(owner) || owner.startsWith('.')) {
    return fail('Repository owner contains invalid characters');
  }
  if (!repo || !NAME_PATTERN.test(repo) || repo.startsWith('.')) {
    return fail('Repository name contains invalid characters');
  }

  if (segments.length > 2) {
    const kind = segments[2];
    if (segments[1] !== repo || (kind !== 'tree' && kind !== 'blob') || segments.length < 4) {
      return fail('Repository URL must be of the form https://github.com/owner/repo');
    }
  }

  return { ok: true, host, owner, repo, url: `https://${host}/${owner}/${repo}` };
}

/**
 * Throwing wrapper around validateRepositoryUrl.
 * @param {string} input
 * @returns {{owner: string, repo: string}}
 */
function parseRepositoryUrl(input) {
  const result = validateRepositoryUrl(input);
  if (!result.ok) {
    throw new Error(result.error);
  }
  return { owner: result.owner, repo: result.repo };
}

/**
 * Validate a manifest path within a repository without throwing. Rejects
 * absolute paths (POSIX, Windows and UNC), backslashes, percent-encoding,
 * whitespace, control characters and empty, "." or ".." segments.
 *
 * @param {unknown} input
 * @returns {{ok: true, path: string} | {ok: false, error: string}}
 */
function validateManifestPath(input) {
  const fail = (error) => ({ ok: false, error });

  if (typeof input !== 'string' || input.length === 0) {
    return fail('Manifest path must be a non-empty string');
  }
  if (input.length > 1024) {
    return fail('Manifest path is too long');
  }
  if (/%[0-9a-fA-F]{2}/.test(input) || input.includes('%')) {
    return fail('Manifest path must not contain encoded characters');
  }
  if (/[\s\u0000-\u001f\u007f]/.test(input)) {
    return fail('Manifest path must not contain whitespace or control characters');
  }
  if (input.startsWith('/')) {
    return fail('Manifest path must be relative');
  }
  if (/^[A-Za-z]:/.test(input)) {
    return fail('Manifest path must not be an absolute Windows path');
  }
  if (input.includes('\\')) {
    return fail('Manifest path must use forward slashes');
  }

  for (const segment of input.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      return fail('Manifest path must not contain empty, "." or ".." segments');
    }
  }

  return { ok: true, path: input };
}

/**
 * Build a URL for a fixed upstream host, asserting the host is allowed.
 */
function buildUpstreamUrl(hostname, pathname) {
  if (!isAllowedHost(hostname)) {
    throw new Error(`Upstream host not allowed: ${hostname}`);
  }
  const url = new URL(`https://${hostname}${pathname}`);
  if (url.hostname !== hostname) {
    throw new Error('Upstream URL host mismatch');
  }
  return url.toString();
}

/**
 * Fetch with a configurable timeout and response size limit.
 * Only allowed upstream hosts may be contacted.
 */
async function fetchWithLimits(urlString, options = {}) {
  const url = new URL(urlString);
  if (!isAllowedHost(url.hostname)) {
    throw new Error(`Refusing to contact disallowed host: ${url.hostname}`);
  }

  const timeoutMs = options.timeoutMs != null ? options.timeoutMs : DEFAULTS.REQUEST_TIMEOUT_MS;
  const maxResponseBytes =
    options.maxResponseBytes != null ? options.maxResponseBytes : DEFAULTS.MAX_RESPONSE_BYTES;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const doFetch = options.fetchImpl || globalThis.fetch;
    const response = await doFetch(urlString, {
      ...options.fetchOptions,
      signal: controller.signal,
    });

    const contentLength = response.headers.get('content-length');
    if (contentLength != null) {
      const declared = Number(contentLength);
      if (Number.isFinite(declared) && declared > maxResponseBytes) {
        throw new Error('Response exceeds maximum allowed size');
      }
    }

    const reader = response.body && response.body.getReader ? response.body.getReader() : null;
    if (!reader) {
      const text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > maxResponseBytes) {
        throw new Error('Response exceeds maximum allowed size');
      }
      return { status: response.status, headers: response.headers, body: text };
    }

    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxResponseBytes) {
        try {
          await reader.cancel();
        } catch (_) {
          // ignore
        }
        throw new Error('Response exceeds maximum allowed size');
      }
      chunks.push(Buffer.from(value));
    }

    const body = Buffer.concat(chunks).toString('utf8');
    return { status: response.status, headers: response.headers, body };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`Request timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run tasks with bounded concurrency using the configured lookup concurrency.
 */
async function mapWithConcurrency(items, worker, concurrency) {
  const limit = concurrency != null ? concurrency : DEFAULTS.LOOKUP_CONCURRENCY;
  const results = new Array(items.length);
  let index = 0;

  async function run() {
    for (;;) {
      const current = index;
      index += 1;
      if (current >= items.length) return;
      results[current] = await worker(items[current], current);
    }
  }

  const runners = [];
  const workerCount = Math.min(limit, items.length);
  for (let i = 0; i < workerCount; i += 1) {
    runners.push(run());
  }
  await Promise.all(runners);
  return results;
}

/**
 * Fetch package metadata from the npm registry.
 * @param {string} name
 * @param {string} version
 * @param {Function} [fetchImpl] - injectable fetch for testing
 * @returns {Promise<Object>} registry metadata
 */
async function fetchMetadata(name, version, fetchImpl) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new Error('No fetch implementation available');
  }
  const spec = version ? `${name}@${version}` : name;
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(
    version || 'latest'
  )}`;
  const res = await doFetch(url, { headers: { accept: 'application/json' } });
  if (!res || !res.ok) {
    throw new Error(`Failed to fetch metadata for ${spec}`);
  }
  return res.json();
}

/**
 * Extract dependency names from registry metadata.
 * @param {Object} metadata
 * @returns {string[]}
 */
function extractDependencies(metadata) {
  if (!metadata || typeof metadata !== 'object') return [];
  const deps = metadata.dependencies;
  if (!deps || typeof deps !== 'object') return [];
  return Object.keys(deps);
}

/**
 * Perform an opt-in breadth-first traversal of transitive dependencies.
 *
 * @param {Array<{name: string, version?: string}>} roots - root packages
 * @param {Object} [options]
 * @param {number} [options.maxDepth=DEFAULT_MAX_DEPTH] - maximum traversal depth
 * @param {number} [options.maxPackages=DEFAULT_MAX_PACKAGES] - total package cap
 * @param {Function} [options.fetchImpl] - injectable fetch for testing
 * @param {Function} [options.getDependencies] - injectable dependency resolver
 * @returns {Promise<Array<{name: string, version: string, depth: number}>>}
 */
async function scanTransitive(roots, options = {}) {
  const maxDepth =
    Number.isInteger(options.maxDepth) && options.maxDepth >= 0
      ? options.maxDepth
      : DEFAULT_MAX_DEPTH;
  const maxPackages =
    Number.isInteger(options.maxPackages) && options.maxPackages >= 0
      ? options.maxPackages
      : DEFAULT_MAX_PACKAGES;

  const fetchImpl = options.fetchImpl;
  const getDependencies = options.getDependencies;

  const results = [];
  const seen = new Set();
  const queue = [];

  const rootList = Array.isArray(roots) ? roots : [];
  for (const root of rootList) {
    if (!root || typeof root.name !== 'string' || root.name.length === 0) continue;
    const version = typeof root.version === 'string' ? root.version : '';
    const key = `${root.name}@${version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    queue.push({ name: root.name, version, depth: 0 });
  }

  let head = 0;
  while (head < queue.length) {
    if (results.length >= maxPackages) break;

    const current = queue[head++];
    results.push({
      name: current.name,
      version: current.version,
      depth: current.depth,
    });

    if (current.depth >= maxDepth) continue;

    let depNames = [];
    try {
      if (typeof getDependencies === 'function') {
        depNames = await getDependencies(current.name, current.version);
      } else {
        const metadata = await fetchMetadata(current.name, current.version, fetchImpl);
        depNames = extractDependencies(metadata);
      }
    } catch (err) {
      depNames = [];
    }

    if (!Array.isArray(depNames)) depNames = [];

    for (const depName of depNames) {
      if (typeof depName !== 'string' || depName.length === 0) continue;
      const key = `${depName}@`;
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push({ name: depName, version: '', depth: current.depth + 1 });
    }
  }

  return results;
}

/**
 * Read and parse a package manifest (package.json) from disk.
 *
 * @param {string} manifestPath Path to the package.json file.
 * @returns {object} The parsed manifest contents.
 */
function readManifest(manifestPath) {
  const resolvedPath = path.resolve(manifestPath);
  const raw = fs.readFileSync(resolvedPath, 'utf8');
  return JSON.parse(raw);
}

/**
 * Normalize a dependency map into a sorted array of { name, version } entries.
 *
 * @param {object} deps Dependency map from a manifest.
 * @returns {Array<{name: string, version: string}>}
 */
function normalizeDependencies(deps) {
  if (!deps || typeof deps !== 'object') {
    return [];
  }

  return Object.keys(deps)
    .sort()
    .map((name) => ({ name, version: deps[name] }));
}

/**
 * Collect the direct dependencies (dependencies + devDependencies) from a manifest.
 * Peer dependencies are intentionally excluded from this collection.
 *
 * @param {object} manifest Parsed package manifest.
 * @returns {Array<{name: string, version: string, type: string}>}
 */
function collectDirectDependencies(manifest) {
  const result = [];

  for (const field of DIRECT_DEPENDENCY_FIELDS) {
    const entries = normalizeDependencies(manifest[field]);
    for (const entry of entries) {
      result.push({ ...entry, type: field });
    }
  }

  return result;
}

/**
 * Collect the peer dependencies from a manifest.
 *
 * @param {object} manifest Parsed package manifest.
 * @returns {Array<{name: string, version: string, type: string}>}
 */
function collectPeerDependencies(manifest) {
  return normalizeDependencies(manifest[PEER_DEPENDENCY_FIELD]).map((entry) => ({
    ...entry,
    type: PEER_DEPENDENCY_FIELD,
  }));
}

/**
 * Scan a package manifest and return its direct and peer dependencies
 * as two distinct collections.
 *
 * @param {string|object} manifestOrPath Either a path to a package.json file
 *   or an already-parsed manifest object.
 * @returns {{directDependencies: Array, peerDependencies: Array}}
 */
function scanManifest(manifestOrPath) {
  const manifest =
    typeof manifestOrPath === 'string'
      ? readManifest(manifestOrPath)
      : manifestOrPath || {};

  return {
    directDependencies: collectDirectDependencies(manifest),
    peerDependencies: collectPeerDependencies(manifest),
  };
}

function pickDependencyMap(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [name, spec] of Object.entries(value)) {
    if (typeof name === 'string' && name.length > 0 && typeof spec === 'string') {
      out[name] = spec;
    }
  }
  return out;
}

/**
 * Parse a package.json object (or JSON string) into separate dependency maps.
 * Runtime and optional dependencies are merged into `dependencies`; dev and
 * peer dependencies are always kept apart so they can be reported only when
 * the caller opts in.
 *
 * @param {object|string} input
 * @returns {{name: string|null, version: string|null, dependencies: object,
 *   devDependencies: object, peerDependencies: object}}
 */
function parseManifest(input) {
  let manifest = input;
  if (typeof input === 'string') {
    try {
      manifest = JSON.parse(input);
    } catch (err) {
      throw new Error('Manifest is not valid JSON');
    }
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Manifest must be a JSON object');
  }

  return {
    name: typeof manifest.name === 'string' ? manifest.name : null,
    version: typeof manifest.version === 'string' ? manifest.version : null,
    dependencies: {
      ...pickDependencyMap(manifest.dependencies),
      ...pickDependencyMap(manifest.optionalDependencies),
    },
    devDependencies: pickDependencyMap(manifest.devDependencies),
    peerDependencies: pickDependencyMap(manifest.peerDependencies),
  };
}

/**
 * Select the dependency sections that belong in a report. Peer and dev
 * dependencies are opt-in and are omitted (not empty) when not requested.
 *
 * @param {ReturnType<typeof parseManifest>} parsed
 * @param {{includePeerDependencies?: boolean, includeDevDependencies?: boolean}} [options]
 */
function buildReport(parsed, options = {}) {
  const report = { dependencies: { ...(parsed && parsed.dependencies) } };
  if (options.includeDevDependencies) {
    report.devDependencies = { ...(parsed && parsed.devDependencies) };
  }
  if (options.includePeerDependencies) {
    report.peerDependencies = { ...(parsed && parsed.peerDependencies) };
  }
  return report;
}

// npm package names: optional @scope/, lowercase URL-safe characters.
const NPM_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

/**
 * Decide whether a dependency can be looked up on the npm registry.
 * Registry specs are semver ranges, exact versions and dist-tags. Anything
 * else (aliases, workspace links, paths, Git, tarball URLs) is unsupported
 * and carries a reason code from src/reasons.js.
 *
 * @param {string} name
 * @param {string} spec
 * @returns {{supported: true} | {supported: false, reason: string}}
 */
function classifySpec(name, spec) {
  if (typeof name !== 'string' || !NPM_NAME_PATTERN.test(name) || name.length > 214) {
    return { supported: false, reason: 'unknown' };
  }
  const value = typeof spec === 'string' ? spec.trim() : '';
  if (value === '' || value === '*' || value === 'latest') {
    return { supported: true };
  }
  // Registry ranges never contain ':' or '/', and never start with '.' or '~/'.
  if (!/[:/\\]/.test(value) && !/^\.|^~\//.test(value)) {
    return { supported: true };
  }
  return { supported: false, reason: classifyReason(value) };
}

/**
 * Map a package.json "repository" field to a canonical GitHub URL, or null
 * when it does not point at GitHub. Handles strings ("github:o/r", "o/r",
 * "git+https://github.com/o/r.git", "git@github.com:o/r.git") and
 * { url } objects. The result is publisher-reported: a lead, not proof of
 * ownership.
 *
 * @param {unknown} repository
 * @returns {string|null}
 */
function normalizeGithubRepository(repository) {
  const raw = repository && typeof repository === 'object' ? repository.url : repository;
  if (typeof raw !== 'string') return null;
  const value = raw.trim();

  let match = /^(?:github:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:#.*)?$/.exec(value);
  if (!match || /:/.test(value.replace(/^github:/, ''))) {
    match = /^(?:git\+)?(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?(?:#.*)?$/i.exec(value)
      || /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(value);
  }
  if (!match) return null;
  return `https://github.com/${match[1]}/${match[2]}`;
}

/**
 * Reduce npm registry metadata for a version document to the fields the
 * report needs. Maintainer emails are deliberately dropped.
 *
 * @param {object} metadata Registry document for one version.
 */
function summarizeMetadata(metadata) {
  const doc = metadata && typeof metadata === 'object' ? metadata : {};
  let license = null;
  if (typeof doc.license === 'string') license = doc.license;
  else if (doc.license && typeof doc.license.type === 'string') license = doc.license.type;

  const maintainers = Array.isArray(doc.maintainers)
    ? doc.maintainers
        .map((m) => (m && typeof m.name === 'string' ? m.name : typeof m === 'string' ? m.split(' <')[0] : null))
        .filter(Boolean)
    : [];

  return {
    latestVersion: typeof doc.version === 'string' ? doc.version : null,
    license,
    repositoryUrl: normalizeGithubRepository(doc.repository),
    maintainers,
    dependencies: extractDependencies(doc),
  };
}

/**
 * Build the registry URL for a package's latest version document.
 * Scoped names keep the "@" and encode the "/" as the registry expects.
 * @param {string} name
 */
function registryLatestUrl(name) {
  if (!NPM_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid npm package name: ${name}`);
  }
  return buildUpstreamUrl('registry.npmjs.org', `/${name.replace('/', '%2F')}/latest`);
}

/**
 * Fetch and summarize a package's latest npm metadata, through the cache
 * when one is given.
 *
 * @param {string} name
 * @param {object} [options]
 * @param {import('./npm-cache').TtlCache} [options.cache]
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxResponseBytes]
 */
async function fetchPackageSummary(name, options = {}) {
  const load = async () => {
    const response = await fetchWithLimits(registryLatestUrl(name), {
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      maxResponseBytes: options.maxResponseBytes,
      fetchOptions: { headers: { accept: 'application/json', 'user-agent': 'dependency-lens' } },
    });
    if (response.status === 404) {
      throw new Error(`Package ${name} was not found on npm`);
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`npm registry responded with status ${response.status} for ${name}`);
    }
    let metadata;
    try {
      metadata = JSON.parse(response.body);
    } catch (err) {
      throw new Error(`npm registry returned invalid JSON for ${name}`);
    }
    return summarizeMetadata(metadata);
  };
  return options.cache ? options.cache.getOrLoad(name, load) : load();
}

/**
 * Error for invalid scan input; the server maps it to HTTP 400.
 */
class ScanInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ScanInputError';
    this.code = 'INVALID_INPUT';
  }
}

/**
 * Accept "owner/repo" shorthand as well as full GitHub URLs.
 * @param {unknown} input
 * @returns {{owner: string, repo: string, url: string}}
 */
function normalizeRepositoryInput(input) {
  let candidate = input;
  if (typeof input === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input)) {
    candidate = `https://github.com/${input}`;
  }
  const result = validateRepositoryUrl(candidate);
  if (!result.ok) throw new ScanInputError(result.error);
  return { owner: result.owner, repo: result.repo, url: result.url };
}

const MAX_TRANSITIVE_DEPTH = 5;
const MAX_TRANSITIVE_PACKAGES = 500;

function clampInt(value, min, max, fallback) {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

const SECTION_FLAGS = [
  ['dependencies', null],
  ['devDependencies', 'includeDevDependencies'],
  ['peerDependencies', 'includePeerDependencies'],
];

/**
 * Scan a GitHub repository's package.json and build the JSON report.
 *
 * @param {string} repository GitHub URL or "owner/repo".
 * @param {object} [options]
 * @param {string} [options.manifestPath='package.json']
 * @param {string} [options.ref] Branch, tag or commit; default branch if omitted.
 * @param {boolean} [options.includeDevDependencies=false]
 * @param {boolean} [options.includePeerDependencies=false]
 * @param {boolean} [options.resolveLockfile=true]
 * @param {string|null} [options.token] GitHub token.
 * @param {number} [options.concurrency] Concurrent npm lookups.
 * @param {number} [options.requestTimeoutMs]
 * @param {number} [options.maxResponseBytes]
 * @param {import('./npm-cache').TtlCache} [options.cache]
 * @param {Function} [options.fetchImpl] Injectable fetch for tests.
 */
async function scanRepository(repository, options = {}) {
  const { owner, repo, url } = normalizeRepositoryInput(repository);

  const manifestPath = options.manifestPath == null || options.manifestPath === ''
    ? 'package.json'
    : options.manifestPath;
  const pathCheck = validateManifestPath(manifestPath);
  if (!pathCheck.ok) throw new ScanInputError(pathCheck.error);
  if (!/(^|\/)package\.json$/.test(manifestPath)) {
    throw new ScanInputError('Manifest path must point to a package.json file');
  }

  let ref;
  try {
    ref = github.validateRef(options.ref);
  } catch (err) {
    throw new ScanInputError(err.message);
  }

  const ghOptions = { owner, repo, ref, token: options.token, fetchImpl: options.fetchImpl };

  let manifestFile;
  try {
    manifestFile = await github.fetchFileContents({ ...ghOptions, path: manifestPath });
  } catch (err) {
    if (err && err.status === 404) {
      const notFound = new Error(`No ${manifestPath} found in ${owner}/${repo}${ref ? ` at ${ref}` : ''}`);
      notFound.code = 'MANIFEST_NOT_FOUND';
      throw notFound;
    }
    throw err;
  }

  let parsed;
  try {
    parsed = parseManifest(manifestFile.content);
  } catch (err) {
    throw new ScanInputError(`${manifestPath}: ${err.message}`);
  }

  const manifests = [{ path: manifestPath, parsed }];
  let workspaces = null;
  if (manifestPath === 'package.json') {
    const rootJson = JSON.parse(manifestFile.content);
    const patterns = getWorkspacePatterns(rootJson);
    if (patterns.length > 0) {
      const tree = await github.fetchTreePaths(ghOptions);
      const matched = matchWorkspaceManifests(tree.paths, patterns, {
        maxManifests: options.maxWorkspaceManifests,
      });
      const loaded = await mapWithConcurrency(matched.manifests, async (path) => {
        try {
          const file = await github.fetchFileContents({ ...ghOptions, path });
          return { path, parsed: parseManifest(file.content) };
        } catch (err) {
          if (err && err.code === 'GITHUB_RATE_LIMIT') throw err;
          return { path, error: err && err.message ? err.message : String(err) };
        }
      }, options.concurrency);
      for (const item of loaded) {
        if (item.parsed) manifests.push(item);
      }
      workspaces = {
        patterns,
        manifests: loaded.filter((m) => m.parsed).map((m) => m.path),
        failed: loaded.filter((m) => m.error).map((m) => ({ path: m.path, error: m.error })),
        truncated: matched.truncated || tree.truncated,
      };
    }
  }

  // Collect entries across all scanned manifests for the requested sections,
  // deduplicated by name; the first manifest and section to list a package wins.
  const entries = [];
  const seen = new Set();
  for (const manifest of manifests) {
    for (const [section, flag] of SECTION_FLAGS) {
      if (flag && !options[flag]) continue;
      for (const [name, spec] of Object.entries(manifest.parsed[section])) {
        if (seen.has(name)) continue;
        seen.add(name);
        entries.push({ name, spec, type: section });
      }
    }
  }

  const unsupported = [];
  const lookups = [];
  for (const entry of entries) {
    const verdict = classifySpec(entry.name, entry.spec);
    if (verdict.supported) lookups.push(entry);
    else unsupported.push({ ...entry, reason: verdict.reason });
  }

  const installed = options.resolveLockfile === false
    ? null
    : await fetchInstalledVersions({ ...ghOptions, manifestPath });

  const packages = await mapWithConcurrency(lookups, async (entry) => {
    const base = {
      name: entry.name,
      spec: entry.spec,
      type: entry.type,
      installedVersion: (installed && installed[entry.name]) || 'unknown',
    };
    try {
      const summary = await fetchPackageSummary(entry.name, {
        cache: options.cache,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.requestTimeoutMs,
        maxResponseBytes: options.maxResponseBytes,
      });
      return {
        ...base,
        latestVersion: summary.latestVersion,
        license: summary.license,
        repositoryUrl: summary.repositoryUrl,
        maintainers: summary.maintainers,
      };
    } catch (err) {
      return { ...base, error: err && err.message ? err.message : String(err) };
    }
  }, options.concurrency);

  const failed = packages.filter((p) => p.error).length;

  let transitive = null;
  if (options.transitive) {
    const maxDepth = clampInt(options.maxDepth, 1, MAX_TRANSITIVE_DEPTH, DEFAULT_MAX_DEPTH);
    const maxPackages = clampInt(options.maxPackages, 1, MAX_TRANSITIVE_PACKAGES, DEFAULT_MAX_PACKAGES);
    const lookupOptions = {
      cache: options.cache,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.requestTimeoutMs,
      maxResponseBytes: options.maxResponseBytes,
    };
    const roots = packages.filter((p) => !p.error).map((p) => ({ name: p.name }));
    // Direct packages count toward the cap so the total stays bounded.
    const walked = await scanTransitive(roots, {
      maxDepth,
      maxPackages: maxPackages + roots.length,
      getDependencies: async (name) =>
        (await fetchPackageSummary(name, lookupOptions)).dependencies.filter((dep) =>
          NPM_NAME_PATTERN.test(dep)
        ),
    });
    const nested = walked.filter((p) => p.depth > 0);
    const items = await mapWithConcurrency(nested, async (p) => {
      try {
        const summary = await fetchPackageSummary(p.name, lookupOptions);
        return {
          name: p.name,
          depth: p.depth,
          latestVersion: summary.latestVersion,
          license: summary.license,
          repositoryUrl: summary.repositoryUrl,
          maintainers: summary.maintainers,
        };
      } catch (err) {
        return { name: p.name, depth: p.depth, error: err && err.message ? err.message : String(err) };
      }
    }, options.concurrency);
    transitive = {
      maxDepth,
      maxPackages,
      truncated: walked.length >= maxPackages + roots.length,
      packages: items,
    };
  }

  return {
    repository: { owner, repo, url, ref: ref || null, manifestPath },
    generatedAt: new Date().toISOString(),
    lockfileFound: installed !== null,
    workspaces,
    summary: {
      total: entries.length,
      resolved: packages.length - failed,
      failed,
      unsupported: unsupported.length,
    },
    packages,
    unsupported,
    transitive,
  };
}

module.exports = {
  ALLOWED_HOSTS,
  GITHUB_HOST,
  isAllowedHost,
  validateRepositoryUrl,
  parseRepositoryUrl,
  validateManifestPath,
  buildUpstreamUrl,
  fetchWithLimits,
  mapWithConcurrency,
  scanTransitive,
  fetchMetadata,
  extractDependencies,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_PACKAGES,
  DIRECT_DEPENDENCY_FIELDS,
  PEER_DEPENDENCY_FIELD,
  readManifest,
  normalizeDependencies,
  collectDirectDependencies,
  collectPeerDependencies,
  scanManifest,
  parseManifest,
  buildReport,
  classifySpec,
  normalizeGithubRepository,
  summarizeMetadata,
  registryLatestUrl,
  fetchPackageSummary,
  ScanInputError,
  normalizeRepositoryInput,
  scanRepository,
};
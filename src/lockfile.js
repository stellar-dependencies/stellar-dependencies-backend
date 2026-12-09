'use strict';

const { fetchFileContents } = require('./github');

/**
 * Directory part of a repo-relative manifest path
 * ("packages/app/package.json" -> "packages/app", "package.json" -> "").
 * @param {string} [manifestPath]
 */
function manifestDirectory(manifestPath) {
  if (!manifestPath) return '';
  const idx = manifestPath.lastIndexOf('/');
  return idx === -1 ? '' : manifestPath.slice(0, idx);
}

/**
 * Join a repo-relative directory and a file name.
 * @param {string} dir
 * @param {string} name
 */
function joinPath(dir, name) {
  return dir ? `${dir.replace(/\/+$/, '')}/${name}` : name;
}

/**
 * Parse package-lock.json content into a map of top-level package name to
 * installed version. Supports lockfileVersion 2/3 ("packages") and 1
 * ("dependencies"). Nested node_modules entries are ignored.
 *
 * @param {string|object} content
 * @returns {Record<string, string>}
 */
function parseLockfile(content) {
  const lock = typeof content === 'string' ? JSON.parse(content) : content;
  const versions = {};
  if (!lock || typeof lock !== 'object') return versions;

  if (lock.packages && typeof lock.packages === 'object') {
    for (const [key, entry] of Object.entries(lock.packages)) {
      const match = /^node_modules\/(.+)$/.exec(key);
      if (!match || match[1].includes('/node_modules/')) continue;
      if (entry && typeof entry.version === 'string') {
        versions[match[1]] = entry.version;
      }
    }
    return versions;
  }

  if (lock.dependencies && typeof lock.dependencies === 'object') {
    for (const [name, entry] of Object.entries(lock.dependencies)) {
      if (entry && typeof entry.version === 'string') {
        versions[name] = entry.version;
      }
    }
  }
  return versions;
}

/**
 * Fetch the package-lock.json next to the scanned manifest, falling back to
 * the repository root, and return installed versions. Returns null when no
 * lockfile exists or it cannot be parsed, so the report can say "unknown".
 * Rate-limit and other upstream errors propagate.
 *
 * @param {object} params
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {string} [params.manifestPath]
 * @param {string} [params.ref]
 * @param {string} [params.token]
 * @param {Function} [params.fetchImpl]
 * @returns {Promise<Record<string, string>|null>}
 */
async function fetchInstalledVersions({ owner, repo, manifestPath, ref, token, fetchImpl }) {
  const dir = manifestDirectory(manifestPath);
  const candidates = dir ? [joinPath(dir, 'package-lock.json'), 'package-lock.json'] : ['package-lock.json'];

  for (const path of candidates) {
    let file;
    try {
      file = await fetchFileContents({ owner, repo, path, ref, token, fetchImpl });
    } catch (err) {
      if (err && err.status === 404) continue;
      throw err;
    }
    try {
      return parseLockfile(file.content);
    } catch (err) {
      return null;
    }
  }
  return null;
}

module.exports = {
  manifestDirectory,
  joinPath,
  parseLockfile,
  fetchInstalledVersions,
};

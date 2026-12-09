'use strict';

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];

const DEFAULTS = Object.freeze({
  HOST: '127.0.0.1',
  PORT: 3000,
  LOG_LEVEL: 'info',
  REQUEST_TIMEOUT_MS: 10000,
  MAX_RESPONSE_BYTES: 5242880,
  LOOKUP_CONCURRENCY: 6,
  RATE_LIMIT_WINDOW_MS: 60000,
  RATE_LIMIT_MAX: 30,
  NPM_CACHE_TTL_MS: 300000,
  NPM_CACHE_MAX_ENTRIES: 500,
});

const RANGES = Object.freeze({
  PORT: { min: 1, max: 65535 },
  REQUEST_TIMEOUT_MS: { min: 1000, max: 120000 },
  MAX_RESPONSE_BYTES: { min: 1024, max: 50000000 },
  LOOKUP_CONCURRENCY: { min: 1, max: 32 },
  RATE_LIMIT_WINDOW_MS: { min: 1000, max: 86400000 },
  RATE_LIMIT_MAX: { min: 1, max: 100000 },
  NPM_CACHE_TTL_MS: { min: 1000, max: 86400000 },
  NPM_CACHE_MAX_ENTRIES: { min: 1, max: 100000 },
});

function parsePositiveInt(name, raw, range) {
  const text = String(raw).trim();
  const value = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid ${name}: "${raw}" is not a positive integer`);
  }
  if (value < range.min || value > range.max) {
    throw new Error(`Invalid ${name}: ${value} is out of range (${range.min}-${range.max})`);
  }
  return value;
}

function parseBoolean(name, raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  if (['true', '1', 'yes'].includes(value)) return true;
  if (['false', '0', 'no'].includes(value)) return false;
  throw new Error(`Invalid ${name}: "${raw}" (expected true or false)`);
}

/**
 * Parse a comma-separated list of exact origins. A wildcard is rejected so
 * the server never sends `Access-Control-Allow-Origin: *`.
 * @param {string} [raw]
 * @returns {Set<string>}
 */
function parseAllowedOrigins(raw) {
  const origins = new Set();
  if (!raw) return origins;
  for (const part of String(raw).split(',')) {
    const origin = part.trim().replace(/\/+$/, '');
    if (!origin) continue;
    if (origin === '*') {
      throw new Error('Invalid ALLOWED_ORIGINS: wildcard "*" is not allowed; list exact origins');
    }
    origins.add(origin);
  }
  return origins;
}

/**
 * Read and validate configuration from the environment. Throws a descriptive
 * error on the first invalid value so the server refuses to start.
 * @param {NodeJS.ProcessEnv} [env]
 */
function loadConfig(env = process.env) {
  const source = env || {};

  const rawLogLevel = source.LOG_LEVEL;
  let logLevel = DEFAULTS.LOG_LEVEL;
  if (rawLogLevel !== undefined && rawLogLevel !== '') {
    logLevel = String(rawLogLevel).trim().toLowerCase();
    if (!LOG_LEVELS.includes(logLevel)) {
      throw new Error(
        `Invalid LOG_LEVEL: "${rawLogLevel}" (expected one of ${LOG_LEVELS.join(', ')})`
      );
    }
  }

  const num = (name) => {
    const raw = source[name];
    if (raw === undefined || raw === '') return DEFAULTS[name];
    return parsePositiveInt(name, raw, RANGES[name]);
  };

  const host = source.HOST && source.HOST.trim() ? source.HOST.trim() : DEFAULTS.HOST;
  const githubToken = source.GITHUB_TOKEN && source.GITHUB_TOKEN.trim()
    ? source.GITHUB_TOKEN.trim()
    : null;

  return {
    host,
    port: num('PORT'),
    logLevel,
    githubToken,
    allowedOrigins: parseAllowedOrigins(source.ALLOWED_ORIGINS),
    requestTimeoutMs: num('REQUEST_TIMEOUT_MS'),
    maxResponseBytes: num('MAX_RESPONSE_BYTES'),
    lookupConcurrency: num('LOOKUP_CONCURRENCY'),
    rateLimitWindowMs: num('RATE_LIMIT_WINDOW_MS'),
    rateLimitMax: num('RATE_LIMIT_MAX'),
    trustProxy: parseBoolean('TRUST_PROXY', source.TRUST_PROXY, false),
    npmCacheTtlMs: num('NPM_CACHE_TTL_MS'),
    npmCacheMaxEntries: num('NPM_CACHE_MAX_ENTRIES'),
    // Request bodies are tiny JSON objects; keep the cap small and fixed.
    maxRequestBytes: 16 * 1024,
  };
}

module.exports = {
  loadConfig,
  parseAllowedOrigins,
  DEFAULTS,
  RANGES,
  LOG_LEVELS,
};

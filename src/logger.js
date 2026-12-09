'use strict';

const crypto = require('crypto');

const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const REDACTED = '[REDACTED]';
const SENSITIVE_KEY_PATTERN = /token|authorization|secret|password|cookie/i;

function resolveLevel(value) {
  if (typeof value !== 'string') {
    return 'info';
  }
  const normalized = value.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(LEVELS, normalized) ? normalized : 'info';
}

/**
 * Recursively redact sensitive values from a value.
 * Keys matching SENSITIVE_KEY_PATTERN have their values replaced with '[REDACTED]'.
 * Authorization headers are stripped entirely.
 */
function redact(value, seen) {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value !== 'object') {
    return value;
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (Buffer.isBuffer(value)) {
    return `[Buffer length=${value.length}]`;
  }

  const visited = seen || new WeakSet();
  if (visited.has(value)) {
    return '[Circular]';
  }
  visited.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redact(item, visited));
  }

  const result = {};
  for (const key of Object.keys(value)) {
    const item = value[key];

    if (SENSITIVE_KEY_PATTERN.test(key)) {
      // Strip Authorization headers entirely; redact other sensitive values.
      if (/authorization/i.test(key)) {
        continue;
      }
      result[key] = REDACTED;
      continue;
    }

    result[key] = redact(item, visited);
  }

  return result;
}

function buildLine(level, message, meta) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message: typeof message === 'string' ? message : String(message),
  };

  if (meta && typeof meta === 'object') {
    const redacted = redact(meta);
    if (redacted && typeof redacted === 'object' && !Array.isArray(redacted)) {
      Object.assign(entry, redacted);
    } else {
      entry.data = redacted;
    }
  }

  try {
    return JSON.stringify(entry);
  } catch (err) {
    return JSON.stringify({
      timestamp: entry.timestamp,
      level,
      message: entry.message,
      logError: 'Failed to serialize log entry',
    });
  }
}

/**
 * Create a structured JSON logger writing one line per entry.
 * @param {object} [options]
 * @param {string} [options.level] Minimum level: debug, info, warn or error.
 * @param {{write: Function}} [options.stream] Destination (default stdout).
 */
function createLogger(options = {}) {
  let level = resolveLevel(options.level);
  const stream = options.stream || process.stdout;

  const enabled = (target) => (LEVELS[target] || LEVELS.info) >= LEVELS[level];
  const log = (target, message, meta) => {
    if (!enabled(target)) return;
    stream.write(`${buildLine(target, message, meta)}\n`);
  };

  return {
    debug: (message, meta) => log('debug', message, meta),
    info: (message, meta) => log('info', message, meta),
    warn: (message, meta) => log('warn', message, meta),
    error: (message, meta) => log('error', message, meta),
    getLevel: () => level,
    setLevel: (value) => {
      level = resolveLevel(value);
      return level;
    },
    isEnabled: enabled,
    redact,
  };
}

const logger = createLogger({ level: process.env.LOG_LEVEL });

/**
 * Strip the query string from a path so query secrets are never logged.
 */
function sanitizePath(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return '/';
  }
  const queryIndex = rawUrl.indexOf('?');
  const hashIndex = rawUrl.indexOf('#');
  let end = rawUrl.length;
  if (queryIndex !== -1) {
    end = Math.min(end, queryIndex);
  }
  if (hashIndex !== -1) {
    end = Math.min(end, hashIndex);
  }
  const path = rawUrl.slice(0, end);
  return path.length > 0 ? path : '/';
}

/**
 * Build a request logging function bound to a logger. Call the returned
 * function once the response has finished. It writes one structured line
 * holding the request id, method, path (query string removed), status and
 * duration. Headers are never logged, so Authorization values and tokens in
 * query strings cannot leak.
 *
 * @param {ReturnType<typeof createLogger>} [target]
 * @returns {(req: object, res: object, durationMs: number, requestId?: string) => void}
 */
function requestLogger(target = logger) {
  return function logRequest(req, res, durationMs, requestId) {
    const headers = (req && req.headers) || {};
    const headerId = typeof headers['x-request-id'] === 'string' ? headers['x-request-id'] : null;
    target.info('request', {
      requestId: requestId || headerId || crypto.randomUUID(),
      method: (req && req.method) || 'UNKNOWN',
      path: sanitizePath((req && (req.originalUrl || req.url)) || '/'),
      status: res && typeof res.statusCode === 'number' ? res.statusCode : 0,
      durationMs: Math.round(Number(durationMs || 0) * 1000) / 1000,
    });
  };
}

module.exports = logger;
module.exports.logger = logger;
module.exports.createLogger = createLogger;
module.exports.requestLogger = requestLogger;
module.exports.redact = redact;
module.exports.sanitizePath = sanitizePath;
module.exports.LEVELS = LEVELS;
'use strict';

const http = require('http');
const { URL } = require('url');

const { loadConfig } = require('./config');
const { createLogger, requestLogger } = require('./logger');
const crypto = require('crypto');
const { scanRepository } = require('./scanner');
const { RateLimiter } = require('./rate-limiter');
const { getClientIp } = require('./client-ip');
const { TtlCache } = require('./npm-cache');

/**
 * Headers for a JSON-only API: nothing may be rendered, framed or sniffed.
 */
function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
}

/**
 * Send CORS headers only for exactly matching allowed origins. A wildcard is
 * never sent. Vary: Origin is always set so caches keep responses apart.
 * @returns {boolean} whether the origin is allowed
 */
function applyCorsHeaders(req, res, allowedOrigins) {
  res.setHeader('Vary', 'Origin');
  const origin = req.headers.origin;
  if (!origin || !allowedOrigins.has(origin)) {
    return false;
  }
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
  return true;
}

/**
 * Apply the per-client scan rate limit. Sends 429 with Retry-After and
 * returns false when the client is over the limit.
 */
function checkRateLimit(req, res, config, requestId) {
  const result = config.rateLimiter.hit(getClientIp(req, config.trustProxy));
  res.setHeader('RateLimit-Limit', String(config.rateLimiter.max));
  res.setHeader('RateLimit-Remaining', String(result.remaining));
  if (result.allowed) return true;
  res.setHeader('Retry-After', String(result.retryAfterSeconds));
  sendJson(res, 429, {
    error: 'rate_limited',
    message: `Too many scan requests. Retry after ${result.retryAfterSeconds} second(s).`,
  }, requestId);
  return false;
}

function sendJson(res, statusCode, payload, requestId) {
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  };
  if (requestId) {
    headers['X-Request-Id'] = requestId;
  }
  res.writeHead(statusCode, headers);
  res.end(body);
}

function createServer(config, logger) {
  if (!config.npmCache) {
    config.npmCache = new TtlCache({ ttlMs: config.npmCacheTtlMs, maxEntries: config.npmCacheMaxEntries });
  }
  if (!config.rateLimiter) {
    config.rateLimiter = new RateLimiter({ windowMs: config.rateLimitWindowMs, max: config.rateLimitMax });
  }
  const stopPruning = config.rateLimiter.startPruning();
  const logRequest = requestLogger(logger);
  const server = http.createServer((req, res) => {
    const start = process.hrtime.bigint();
    const requestId = resolveRequestId(req.headers['x-request-id']);

    res.on('finish', () => {
      logRequest(req, res, Number(process.hrtime.bigint() - start) / 1e6, requestId);
    });

    handleRequest(req, res, config, logger, requestId).catch((err) => {
      logger.error('unhandled_error', {
        requestId,
        message: err && err.message ? err.message : String(err),
      });
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal_error' }, requestId);
      } else {
        res.end();
      }
    });
  });

  server.requestTimeout = config.requestTimeoutMs;
  server.headersTimeout = config.requestTimeoutMs;
  server.keepAliveTimeout = config.requestTimeoutMs;

  server.on('close', stopPruning);

  server.on('clientError', (err, socket) => {
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    }
  });

  return server;
}

async function handleRequest(req, res, config, logger, requestId) {
  applySecurityHeaders(res);

  if (req.method === 'OPTIONS') {
    applyCorsHeaders(req, res, config.allowedOrigins);
    res.statusCode = 204;
    res.end();
    return;
  }

  applyCorsHeaders(req, res, config.allowedOrigins);

  let parsed;
  try {
    parsed = new URL(req.url, 'http://localhost');
  } catch (err) {
    sendJson(res, 400, { error: 'Bad Request' }, requestId);
    return;
  }

  const pathname = parsed.pathname;

  // Health check endpoint: cheap liveness probe.
  // Mounted before rate limiting and performs no upstream calls or shared state access.
  if (pathname === '/healthz' || pathname === '/health') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      sendJson(res, 405, { error: 'Method Not Allowed' }, requestId);
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Request-Id': requestId,
      });
      res.end();
      return;
    }
    sendJson(res, 200, { status: 'ok' }, requestId);
    return;
  }

  if (pathname === '/' && req.method === 'GET') {
    sendJson(res, 200, { name: 'dependency-lens-api', status: 'running' }, requestId);
    return;
  }

  if (pathname === '/api/scan' || pathname === '/scan') {
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' }, requestId);
      return;
    }
    if (!checkRateLimit(req, res, config, requestId)) return;

    let input;
    if (req.method === 'GET') {
      input = scanInputFromQuery(parsed.searchParams);
    } else {
      const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (type !== 'application/json') {
        sendJson(res, 415, { error: 'unsupported_media_type', message: 'Send the request body as application/json.' }, requestId);
        return;
      }
      let body;
      try {
        body = await readBody(req, config.maxRequestBytes);
      } catch (err) {
        sendJson(res, 413, { error: 'payload_too_large' }, requestId);
        return;
      }
      try {
        input = scanInputFromBody(body.length ? JSON.parse(body) : {});
      } catch (err) {
        sendJson(res, 400, { error: 'invalid_json', message: 'Request body is not valid JSON.' }, requestId);
        return;
      }
    }

    if (typeof input.repository !== 'string' || input.repository.length === 0) {
      sendJson(res, 400, { error: 'missing_repository', message: 'Provide a GitHub repository URL or owner/name.' }, requestId);
      return;
    }

    try {
      const { repository, ...scanOptions } = input;
      const result = await scanRepository(repository, {
        ...scanOptions,
        token: config.githubToken,
        cache: config.npmCache,
        concurrency: config.lookupConcurrency,
        maxResponseBytes: config.maxResponseBytes,
        requestTimeoutMs: config.requestTimeoutMs,
        fetchImpl: config.fetchImpl,
      });
      sendJson(res, 200, result, requestId);
    } catch (err) {
      const { status, payload, headers } = scanErrorResponse(err);
      if (status >= 500) {
        logger.warn('scan_failed', { requestId, code: err && err.code, message: err && err.message });
      }
      for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
      sendJson(res, status, payload, requestId);
    }
    return;
  }

  // Catch-all: unknown routes return a JSON 404. The API server no longer
  // serves frontend assets; the UI lives in a separate repository.
  sendJson(res, 404, { error: 'not_found' }, requestId);
}

const TRUE_VALUES = new Set(['1', 'true', 'yes']);

function flag(value) {
  if (typeof value === 'boolean') return value;
  return typeof value === 'string' && TRUE_VALUES.has(value.toLowerCase());
}

function optionalInt(value) {
  if (value === undefined || value === null || value === '') return undefined;
  return typeof value === 'number' ? value : Number(value);
}

/** Map GET /api/scan query parameters to scan options. */
function scanInputFromQuery(params) {
  return {
    repository: params.get('repo') || params.get('repository') || '',
    manifestPath: params.get('path') || undefined,
    ref: params.has('ref') ? params.get('ref') : undefined,
    includeDevDependencies: flag(params.get('dev')),
    includePeerDependencies: flag(params.get('peers')),
    transitive: flag(params.get('transitive')),
    maxDepth: optionalInt(params.get('depth')),
    maxPackages: optionalInt(params.get('maxPackages')),
  };
}

/** Map a POST /api/scan JSON body to scan options. */
function scanInputFromBody(payload) {
  const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  return {
    repository: body.repository || body.repo || '',
    manifestPath: body.manifestPath || body.path || undefined,
    ref: body.ref == null ? undefined : body.ref,
    includeDevDependencies: flag(body.includeDevDependencies ?? body.dev),
    includePeerDependencies: flag(body.includePeerDependencies ?? body.peers),
    transitive: flag(body.transitive),
    maxDepth: optionalInt(body.maxDepth ?? body.depth),
    maxPackages: optionalInt(body.maxPackages),
  };
}

/**
 * Translate a scan failure into an HTTP response. Messages are safe to show:
 * they come from validation or describe the upstream condition.
 */
function scanErrorResponse(err) {
  const code = err && err.code;
  const message = err && err.message ? err.message : 'Scan failed';
  if (code === 'INVALID_INPUT') {
    return { status: 400, payload: { error: 'invalid_input', message }, headers: {} };
  }
  if (code === 'MANIFEST_NOT_FOUND') {
    return { status: 404, payload: { error: 'manifest_not_found', message }, headers: {} };
  }
  if (code === 'GITHUB_RATE_LIMIT') {
    const headers = {};
    if (err.retryAfter != null) headers['Retry-After'] = String(err.retryAfter);
    else if (err.resetTime) {
      headers['Retry-After'] = String(Math.max(1, Math.ceil((err.resetTime.getTime() - Date.now()) / 1000)));
    }
    return {
      status: 503,
      payload: { error: 'github_rate_limited', message, resetAt: err.resetTime ? err.resetTime.toISOString() : null },
      headers,
    };
  }
  if (code === 'GITHUB_REQUEST_FAILED' && err.status === 404) {
    return { status: 404, payload: { error: 'repository_not_found', message: 'Repository or ref not found on GitHub.' }, headers: {} };
  }
  return { status: 502, payload: { error: 'upstream_error', message: 'Could not complete the scan against GitHub or npm.' }, headers: {} };
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;

    const finish = (err, value) => {
      if (done) return;
      done = true;
      if (err) reject(err);
      else resolve(value);
    };

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        finish(new Error('request_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    req.on('error', (err) => finish(err));
  });
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Reuse an incoming X-Request-Id only when it is short and plain, so
 * clients cannot inject arbitrary text into logs or response headers.
 */
function resolveRequestId(header) {
  if (typeof header === 'string' && REQUEST_ID_PATTERN.test(header)) return header;
  return crypto.randomUUID();
}

function main() {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    process.stderr.write(
      JSON.stringify({
        level: 'fatal',
        message: 'invalid_configuration',
        error: err && err.message ? err.message : String(err),
      }) + '\n'
    );
    process.exit(1);
    return;
  }

  const logger = createLogger({ level: config.logLevel });
  const server = createServer(config, logger);

  server.listen(config.port, config.host, () => {
    logger.info('server_started', {
      host: config.host,
      port: config.port,
      githubAuth: config.githubToken ? 'enabled' : 'disabled',
      allowedOrigins: [...config.allowedOrigins],
      trustProxy: config.trustProxy,
    });
  });

  const shutdown = (signal) => {
    logger.info('server_stopping', { signal });
    server.close(() => process.exit(0));
    // Do not hang on keep-alive sockets during shutdown.
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

/**
 * Create a server from the environment and start listening. Accepts the same
 * arguments as http.Server#listen and returns the server.
 */
function listen(...args) {
  const config = loadConfig(process.env);
  const server = createServer(config, createLogger({ level: config.logLevel }));
  return server.listen(...args);
}

if (require.main === module) {
  main();
}

module.exports = {
  createServer,
  handleRequest,
  main,
  listen,
  applyCorsHeaders,
  applySecurityHeaders,
  scanInputFromQuery,
  scanInputFromBody,
  scanErrorResponse,
  resolveRequestId,
};

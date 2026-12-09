# DependencyLens Backend

[![CI](https://github.com/stellar-dependencies/stellar-dependencies-backend/actions/workflows/ci.yml/badge.svg)](https://github.com/stellar-dependencies/stellar-dependencies-backend/actions/workflows/ci.yml)

HTTP API and GitHub/npm scanner for DependencyLens: see the open-source projects behind a JavaScript application and prepare a funding shortlist.

Version 0.2.0. Independent of Drips; no affiliation or funding guarantee.

This repository is one of three:

- **stellar-dependencies-backend** (this repo): API and scanner
- **stellar-dependencies-frontend**: web UI
- **stellar-dependencies-contract**: optional Solidity `ShortlistRegistry`

Earlier versions served the web UI from this server on one origin. The UI now lives in its own repository.

## Quick start

Install Node.js 22 or newer, then run:

```sh
npm start
```

There are no third-party runtime dependencies, so no `npm install` is needed. The server listens on `http://127.0.0.1:3000` by default (see `HOST` and `PORT` below). Check that it is up and run a first scan:

```sh
curl http://127.0.0.1:3000/healthz
curl "http://127.0.0.1:3000/api/scan?repo=expressjs/express"
```

Unauthenticated GitHub requests are limited to about 60 per hour per IP, and each scan uses a few. Set `GITHUB_TOKEN` (see below) for anything beyond a quick try.

Cross-origin access is disabled by default. To let the web UI call the API from another origin, set `ALLOWED_ORIGINS` to a comma-separated list of exact origins, for example `ALLOWED_ORIGINS=https://app.example.com,http://localhost:5173`. Only listed origins receive CORS headers; a wildcard is never sent.

Optional configuration: copy `.env.example` to `.env` (Windows PowerShell: `Copy-Item .env.example .env`; macOS/Linux: `cp .env.example .env`). A server-side `GITHUB_TOKEN` can increase API access capacity; use a token limited to public repository reads. Never commit it.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address |
| `PORT` | `3000` | Listen port |
| `GITHUB_TOKEN` | unset | Raises GitHub API capacity (public repository reads only) |
| `ALLOWED_ORIGINS` | unset | Comma-separated exact origins that receive CORS headers; `*` is rejected |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate-limit window length in milliseconds |
| `RATE_LIMIT_MAX` | `30` | Maximum scan requests per client per window |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` for client IPs (see caveat below) |
| `NPM_CACHE_TTL_MS` | `300000` | npm registry metadata cache TTL in milliseconds |
| `NPM_CACHE_MAX_ENTRIES` | `500` | Maximum cached npm packages |
| `LOG_LEVEL` | `info` | Minimum log level, one of `debug`, `info`, `warn`, `error` |
| `REQUEST_TIMEOUT_MS` | `10000` | Per-request timeout in milliseconds |
| `MAX_RESPONSE_BYTES` | `5242880` | Maximum accepted response size in bytes |
| `LOOKUP_CONCURRENCY` | `6` | Number of concurrent npm lookups |

All values are validated at startup. On an invalid value the server exits with a JSON `invalid_configuration` line naming the variable and its accepted range.

### Rate limiting

Scan endpoints are rate limited in memory per client IP; `/healthz` and unknown routes are not. Clients exceeding the limit receive `429 Too Many Requests` with a `Retry-After` header (seconds until the window resets) and `RateLimit-Limit`/`RateLimit-Remaining` headers. Limits are per process: restarting the server resets them, and replicas do not share them.

Client IPs come from the socket address by default. Set `TRUST_PROXY=true` only when the server sits behind a reverse proxy you control that sets `X-Forwarded-For`; the server then uses the right-most entry, which your proxy appended. Without a trusted proxy, clients could spoof the header and evade the limit.

### npm registry cache

npm registry lookups are cached in memory with a TTL and a bounded entry count (`NPM_CACHE_TTL_MS`, `NPM_CACHE_MAX_ENTRIES`). Repeated scans of the same package within the TTL make no upstream request. Tests can bypass the cache.

## Included features

- GitHub public repository validation and manifest retrieval.
- Optional relative manifest path, such as packages/web/package.json.
- Optional `ref` parameter to scan a specific branch, tag or commit instead of the default branch.
- Automatic workspace traversal: when the root `package.json` declares `workspaces`, their manifests are discovered and scanned too.
- Direct runtime and optional dependencies; development and peer dependencies opt in and are reported with their `type`.
- Configurable concurrent npm lookups, individual lookup failure reporting, request timeouts and response size limits.
- Bounded in-memory npm registry cache with configurable TTL and size.
- Per-client rate limiting on scan endpoints with `429` and `Retry-After`.
- Structured JSON request logs (request id, method, path, status, duration) with tokens and `Authorization` headers redacted.
- Publisher-reported GitHub repository mapping, latest version, license, and npm maintainer usernames in the JSON report.
- Optional installed-version resolution from the repository's `package-lock.json`; the report marks the installed version as `unknown` when no lockfile is found.
- Opt-in transitive dependency scanning with configurable depth and total-package caps; packages are deduplicated and depth is recorded in the report.
- Structured reason codes for unsupported dependency specifications.
- Actionable errors when the GitHub API rate limit is hit.
- Node HTTP server, automated tests, Dockerfile, MIT license, contribution and security guidance. Report vulnerabilities through the private channel described in `SECURITY.md`.
- `GET /healthz` liveness endpoint: returns `200` with a small JSON body, makes no upstream calls and is exempt from rate limiting. Suitable for a Docker `HEALTHCHECK` or Kubernetes liveness/readiness probes; see `docs/DEPLOYMENT.md`.

## API reference

All responses are JSON and carry an `X-Request-Id` header. Send your own `X-Request-Id` (letters, digits, `.`, `_`, `-`, up to 128 characters) to correlate with server logs.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET`, `HEAD` | `/healthz` | Liveness probe. No upstream calls, not rate limited. |
| `GET` | `/api/scan` | Scan a repository, options in the query string. |
| `POST` | `/api/scan` | Scan a repository, options in a JSON body (`Content-Type: application/json` required). |

`POST /scan` is kept as an alias of `POST /api/scan`. Every other path returns `404 {"error":"not_found"}`.

### Scan options

| Query parameter | JSON field | Default | Meaning |
| --- | --- | --- | --- |
| `repo` | `repository` | required | `https://github.com/owner/name` or `owner/name` |
| `path` | `manifestPath` | `package.json` | Relative path to a `package.json`, e.g. `packages/web/package.json` |
| `ref` | `ref` | default branch | Branch, tag or commit SHA |
| `dev` | `includeDevDependencies` | `false` | Include `devDependencies` |
| `peers` | `includePeerDependencies` | `false` | Include `peerDependencies` |
| `transitive` | `transitive` | `false` | Also walk transitive dependencies |
| `depth` | `maxDepth` | `3` | Transitive depth, 1–5 |
| `maxPackages` | `maxPackages` | `100` | Transitive package cap, 1–500 |

Query flags accept `true`, `1` or `yes`.

```sh
curl "http://127.0.0.1:3000/api/scan?repo=owner/name&path=packages/web/package.json&dev=true"

curl -X POST http://127.0.0.1:3000/api/scan \
  -H 'Content-Type: application/json' \
  -d '{"repository":"https://github.com/owner/name","ref":"v1.2.0","transitive":true,"maxDepth":2}'
```

### Report shape

```json
{
  "repository": { "owner": "owner", "repo": "name", "url": "https://github.com/owner/name", "ref": null, "manifestPath": "package.json" },
  "generatedAt": "2026-01-01T00:00:00.000Z",
  "lockfileFound": true,
  "workspaces": null,
  "summary": { "total": 3, "resolved": 1, "failed": 1, "unsupported": 1 },
  "packages": [
    {
      "name": "lodash",
      "spec": "^4.17.0",
      "type": "dependencies",
      "installedVersion": "4.17.21",
      "latestVersion": "4.17.21",
      "license": "MIT",
      "repositoryUrl": "https://github.com/lodash/lodash",
      "maintainers": ["jdalton"]
    },
    { "name": "gone", "spec": "^1.0.0", "type": "dependencies", "installedVersion": "unknown", "error": "Package gone was not found on npm" }
  ],
  "unsupported": [
    { "name": "local", "spec": "file:../local", "type": "dependencies", "reason": "local_path" }
  ],
  "transitive": null
}
```

- `installedVersion` is `"unknown"` when no lockfile lists the package.
- A package whose npm lookup failed has an `error` field instead of metadata; the rest of the scan still completes.
- `workspaces` is set when the root manifest declares workspaces: `{ patterns, manifests, failed, truncated }`.
- `transitive` is set when requested: `{ maxDepth, maxPackages, truncated, packages: [{ name, depth, latestVersion, license, repositoryUrl, maintainers }] }`.

### Errors

Errors look like `{ "error": "<code>", "message": "<human-readable>" }`.

| Status | `error` | When |
| --- | --- | --- |
| 400 | `missing_repository`, `invalid_input`, `invalid_json` | Missing or invalid repository, path, ref or body |
| 404 | `manifest_not_found`, `repository_not_found` | No manifest at that path/ref, or no such repository |
| 405 | `method_not_allowed` | Method other than `GET`/`POST` on `/api/scan` |
| 413 | `payload_too_large` | JSON body over 16 KiB |
| 415 | `unsupported_media_type` | `POST` without `Content-Type: application/json` |
| 429 | `rate_limited` | Client exceeded `RATE_LIMIT_MAX`; see `Retry-After` |
| 502 | `upstream_error` | GitHub or npm failed or timed out |
| 503 | `github_rate_limited` | GitHub quota exhausted; see `Retry-After` and `resetAt` |

## Scanning a specific ref

By default manifests are fetched from the repository's default branch. Pass an optional `ref` (branch, tag or commit SHA) to scan a different revision:

```sh
curl "http://localhost:3000/api/scan?repo=owner/name&ref=v1.2.0"
```

Refs are validated before any request is made: only letters, digits, `.`, `_`, `-` and `/` are allowed, and the length is capped. Refs that fail validation are rejected with a clear error. When `ref` is omitted, the default branch is used.

## Workspace traversal

If the scanned manifest is the root `package.json` and it declares `workspaces`, DependencyLens resolves those globs (array or `{ "packages": [...] }` form) and scans each matching `package.json` as well. Globs are resolved safely within the repository: paths that escape the repository root are ignored. The number of workspace manifests is capped, and dependencies are aggregated and deduplicated across all scanned manifests, so a package listed by several workspaces appears once in the report.

## Unsupported dependency reason codes

Dependency specifications that cannot be resolved to an npm package are reported as unsupported, each with a machine-readable `reason` code in the JSON report:

| Code | Meaning |
| --- | --- |
| `npm_alias` | npm alias spec, e.g. `npm:other-package@^1.0.0` |
| `workspace_link` | Workspace protocol link, e.g. `workspace:*` |
| `local_path` | Local file or directory path, e.g. `file:../lib` |
| `git_dependency` | Git URL or shorthand, e.g. `github:owner/repo` |
| `unknown` | Any other specification that could not be classified |

## GitHub rate limits

Unauthenticated GitHub API requests hit rate limits quickly. When GitHub responds with `403` or `429` and rate-limit headers, DependencyLens returns an error that includes the reset time and reminds you to set `GITHUB_TOKEN`. Requests are not retried automatically, so a rate-limited scan fails fast instead of causing a retry storm. Set a server-side `GITHUB_TOKEN` (limited to public repository reads) to raise the limit.

## Security model

- **Fixed upstreams.** The server only ever contacts `api.github.com` and `registry.npmjs.org`. Repository URLs must be `https://github.com/owner/name`; userinfo, ports, other hosts, encoded characters, `..` segments, query strings and fragments are rejected before any request is made.
- **Bounded work.** Every upstream request has a timeout and a response size cap. npm lookups run with bounded concurrency. Workspace manifests, transitive depth and transitive package count are all capped.
- **Fail fast on GitHub limits.** GitHub rate-limit responses are never retried automatically.
- **No secrets in logs.** Request logs record only request id, method, path (query string removed), status and duration. Keys that look like tokens, secrets, passwords or cookies are redacted, and `Authorization` headers are dropped.
- **API-only headers.** Responses send `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`.
- **Strict CORS.** Only exact origins in `ALLOWED_ORIGINS` receive CORS headers, and only for `GET`, `POST` and `OPTIONS`. `POST` requires `application/json`, so a plain cross-site form cannot trigger a scan.

Report vulnerabilities privately as described in `SECURITY.md`.

## Project structure

| Path | Contents |
| --- | --- |
| `src/server.js` | HTTP server, routing, CORS, security headers, error mapping |
| `src/scanner.js` | URL/path validation, manifest parsing, npm lookups, `scanRepository` |
| `src/github.js` | GitHub contents and trees API, ref validation, rate-limit errors |
| `src/lockfile.js` | `package-lock.json` (v1–v3) installed-version resolution |
| `src/workspaces.js` | Workspace glob matching |
| `src/reasons.js` | Reason codes for unsupported dependency specs |
| `src/npm-cache.js` | Bounded TTL/LRU cache with request deduplication |
| `src/rate-limiter.js`, `src/client-ip.js` | Per-client rate limiting and proxy-aware client IPs |
| `src/config.js`, `src/logger.js` | Validated configuration and structured, redacting JSON logs |
| `test/` | Unit and HTTP integration tests, run without network access via a fake `fetch` (`test/helpers.js`) |
| `docs/DEPLOYMENT.md` | Docker and standalone deployment, proxies, TLS, CORS, rate limits |

## Development

```sh
npm run dev     # Restart on file changes
npm test        # Unit and HTTP integration tests (no network needed)
npm run check   # Syntax-check every file in src/ and test/
```

CI runs both commands on Node 22 and 24 for every pull request. See `CONTRIBUTING.md` before opening one.

## What this version does not do

It does not verify repository ownership, calculate funding need, check Drips claim status, create Drip Lists, connect wallets or send funds. npm aliases, workspace links, local paths and Git dependency specifications are marked unsupported and carry a reason code (see above). Unknown metadata stays unknown; no funding statistics are fabricated.

Installed versions are resolved from `package-lock.json` only when present; without a lockfile the report marks the installed version as `unknown`. Transitive dependency scanning is opt-in and bounded by depth and total-package caps.

Metadata comes from each package's **latest** npm release, which may differ from the version your application uses. A repository URL is a lead to review, not proof of ownership. Review licenses and project identities before supporting a repository.

The app has no database, login, persisted reports or background jobs. Public deployment requires the controls described in `docs/DEPLOYMENT.md`.

## Deploying the API

The API runs as a standalone service; the web UI is hosted separately from its own repository. Operators deploying the API should follow `docs/DEPLOYMENT.md`, which covers Docker and standalone deployment, environment variables, CORS origins for the frontend, reverse-proxy settings, TLS and rate limits. The frontend repository's hosting notes describe how to point the UI at this API.

## Reference documentation

- GitHub contents API: https://docs.github.com/en/rest/repos/contents
- npm metadata: https://github.com/npm/registry/blob/main/docs/responses/package-metadata.md
- Drips concepts: https://docs.drips.network/
- Drips claim flow: https://docs.drips.network/get-support/claim-your-repository/

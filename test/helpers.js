'use strict';

/**
 * Build a minimal fetch Response stand-in.
 * @param {number} status
 * @param {unknown} body JSON-serializable body
 * @param {Record<string, string>} [headers]
 */
function jsonResponse(status, body, headers = {}) {
  const text = JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText: String(status),
    headers: new Headers({ 'content-type': 'application/json', ...headers }),
    json: async () => JSON.parse(text),
    text: async () => text,
    body: null,
  };
}

/** GitHub contents API response for a file. */
function githubFile(content) {
  return jsonResponse(200, {
    type: 'file',
    encoding: 'base64',
    sha: 'abc123',
    content: Buffer.from(typeof content === 'string' ? content : JSON.stringify(content)).toString('base64'),
  });
}

/**
 * Create a fake fetch that routes by URL. `routes` maps a substring or RegExp
 * test to a response factory. Unmatched URLs return 404. Every requested URL
 * is recorded in `calls`.
 */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    const href = String(url);
    calls.push({ url: href, init });
    for (const [pattern, respond] of routes) {
      const hit = pattern instanceof RegExp ? pattern.test(href) : href.includes(pattern);
      if (hit) return typeof respond === 'function' ? respond(href, init) : respond;
    }
    return jsonResponse(404, { message: 'Not Found' });
  };
  fn.calls = calls;
  return fn;
}

module.exports = { jsonResponse, githubFile, fakeFetch };

'use strict';

/**
 * Determine the client address used for rate limiting.
 *
 * X-Forwarded-For is only honoured when trustProxy is true. Otherwise any
 * client could send a different header value on every request and never hit
 * the limit. With a trusted proxy, the right-most address is used, because
 * that is the one the proxy appended; addresses further left are
 * client-supplied.
 *
 * @param {import('http').IncomingMessage} req
 * @param {boolean} trustProxy
 * @returns {string}
 */
function getClientIp(req, trustProxy) {
  if (trustProxy) {
    const header = req.headers['x-forwarded-for'];
    const value = Array.isArray(header) ? header.join(',') : header;
    if (typeof value === 'string') {
      const parts = value.split(',').map((p) => p.trim()).filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1];
    }
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

module.exports = { getClientIp };

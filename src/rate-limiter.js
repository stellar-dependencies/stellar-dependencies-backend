'use strict';

/**
 * Fixed-window, in-memory rate limiter keyed by client id. Limits are per
 * process and reset on restart.
 */
class RateLimiter {
  /**
   * @param {object} options
   * @param {number} options.windowMs Window length in milliseconds.
   * @param {number} options.max Requests allowed per client per window.
   * @param {() => number} [options.now] Clock, injectable for tests.
   */
  constructor({ windowMs, max, now = Date.now }) {
    if (!(windowMs > 0)) throw new Error('windowMs must be positive');
    if (!(max > 0)) throw new Error('max must be positive');
    this.windowMs = windowMs;
    this.max = max;
    this.now = now;
    this.buckets = new Map();
  }

  /**
   * Record one request for key.
   * @param {string} key
   * @returns {{allowed: boolean, remaining: number, retryAfterSeconds: number}}
   */
  hit(key) {
    const now = this.now();
    let bucket = this.buckets.get(key);
    if (!bucket || now - bucket.start >= this.windowMs) {
      bucket = { start: now, count: 0 };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;

    const resetInMs = bucket.start + this.windowMs - now;
    return {
      allowed: bucket.count <= this.max,
      remaining: Math.max(0, this.max - bucket.count),
      retryAfterSeconds: Math.max(1, Math.ceil(resetInMs / 1000)),
    };
  }

  /** Drop buckets whose window has ended. */
  prune() {
    const now = this.now();
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.start >= this.windowMs) this.buckets.delete(key);
    }
  }

  /**
   * Prune periodically without keeping the process alive.
   * @returns {() => void} stop function
   */
  startPruning() {
    const timer = setInterval(() => this.prune(), this.windowMs);
    if (typeof timer.unref === 'function') timer.unref();
    return () => clearInterval(timer);
  }
}

module.exports = { RateLimiter };

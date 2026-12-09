'use strict';

/**
 * Bounded in-memory cache with a per-entry TTL, used for npm registry
 * metadata. When full, the least recently used entry is evicted. Concurrent
 * lookups for the same key share one pending promise, so a burst of scans of
 * the same package makes a single upstream request.
 */
class TtlCache {
  /**
   * @param {object} options
   * @param {number} options.ttlMs Entry lifetime in milliseconds.
   * @param {number} options.maxEntries Maximum number of entries kept.
   * @param {() => number} [options.now] Clock, injectable for tests.
   */
  constructor({ ttlMs, maxEntries, now = Date.now }) {
    if (!(ttlMs > 0)) throw new Error('ttlMs must be positive');
    if (!(maxEntries > 0)) throw new Error('maxEntries must be positive');
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
    this.pending = new Map();
  }

  get size() {
    return this.entries.size;
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh recency: Map iteration order is insertion order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest);
    }
  }

  clear() {
    this.entries.clear();
    this.pending.clear();
  }

  /**
   * Return the cached value for key, or call load() once and cache its result.
   * Rejected loads are not cached.
   * @param {string} key
   * @param {() => Promise<unknown>} load
   */
  async getOrLoad(key, load) {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    if (this.pending.has(key)) return this.pending.get(key);

    const promise = (async () => {
      try {
        const value = await load();
        this.set(key, value);
        return value;
      } finally {
        this.pending.delete(key);
      }
    })();
    this.pending.set(key, promise);
    return promise;
  }
}

module.exports = { TtlCache };

/**
 * Sliding-window in-memory rate limiter keyed by client IP.
 */
class SlidingWindowRateLimiter {
  constructor({ windowMs = 60 * 1000, maxRequests = 20 } = {}) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.buckets = new Map();
  }

  consume(key, now = Date.now()) {
    const cutoff = now - this.windowMs;
    const timestamps = (this.buckets.get(key) || []).filter((ts) => ts > cutoff);

    if (timestamps.length >= this.maxRequests) {
      this.buckets.set(key, timestamps);
      const oldest = timestamps[0];
      return {
        allowed: false,
        remaining: 0,
        limit: this.maxRequests,
        resetAt: oldest + this.windowMs,
      };
    }

    timestamps.push(now);
    this.buckets.set(key, timestamps);
    return {
      allowed: true,
      remaining: this.maxRequests - timestamps.length,
      limit: this.maxRequests,
      resetAt: timestamps[0] + this.windowMs,
    };
  }

  reset() {
    this.buckets.clear();
  }
}

module.exports = { SlidingWindowRateLimiter };

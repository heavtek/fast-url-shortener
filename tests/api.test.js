const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');

describe('URL Shortener + Analytics API', () => {
  let server;
  let baseUrl;
  let appCache;
  let appLimiter;

  before(async () => {
    const app = createApp({
      dbPath: ':memory:',
      cacheMax: 3,
      rateLimitMax: 5,
      rateLimitWindowMs: 60_000,
      adminToken: 'secret-admin',
      seed: true,
    });
    server = app.server;
    appCache = app.cache;
    appLimiter = app.limiter;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('seeds demo data on startup for zero-friction preview', async () => {
    const res = await fetch(`${baseUrl}/api/links`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.links.length >= 3);
    const seeded = body.links.find((l) => l.slug === 'system-design');
    assert.ok(seeded);
    assert.ok(seeded.total_clicks > 0);
  });

  it('creates a custom short link and rejects duplicate slug with 409', async () => {
    appLimiter.reset();
    const res1 = await fetch(`${baseUrl}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUrl: 'https://example.com/docs', slug: 'my-docs' }),
    });
    assert.equal(res1.status, 201);
    const created = await res1.json();
    assert.equal(created.slug, 'my-docs');

    const res2 = await fetch(`${baseUrl}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUrl: 'https://example.com/other', slug: 'my-docs' }),
    });
    assert.equal(res2.status, 409);
  });

  it('rejects invalid URLs with 400 Bad Request', async () => {
    appLimiter.reset();
    const res = await fetch(`${baseUrl}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUrl: 'javascript:alert(1)' }),
    });
    assert.equal(res.status, 400);
  });

  it('redirects fast via LRU cache and records click analytics', async () => {
    appCache.clear();

    // First request -> cache MISS (falls back to SQLite)
    const r1 = await fetch(`${baseUrl}/system-design`, {
      redirect: 'manual',
      headers: {
        Referer: 'https://news.ycombinator.com/item?id=1',
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile',
      },
    });
    assert.equal(r1.status, 302);
    assert.equal(r1.headers.get('x-cache'), 'MISS');
    assert.equal(r1.headers.get('location'), 'https://github.com/donnemartin/system-design-primer');

    // Second request -> cache HIT
    const r2 = await fetch(`${baseUrl}/system-design`, { redirect: 'manual' });
    assert.equal(r2.status, 302);
    assert.equal(r2.headers.get('x-cache'), 'HIT');

    // Verify analytics aggregated the click
    const analyticsRes = await fetch(`${baseUrl}/api/links/system-design/analytics`);
    assert.equal(analyticsRes.status, 200);
    const analytics = await analyticsRes.json();
    assert.ok(analytics.summary.total_clicks >= 2);
    assert.ok(analytics.topReferrers.some((r) => r.referrer === 'news.ycombinator.com'));
    assert.ok(analytics.deviceTypes.some((d) => d.device_type === 'Mobile'));
  });

  it('enforces sliding-window rate limiting on link creation (429)', async () => {
    appLimiter.reset();
    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${baseUrl}/api/links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetUrl: `https://example.com/${i}` }),
      });
      assert.equal(res.status, 201);
    }

    const blocked = await fetch(`${baseUrl}/api/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUrl: 'https://example.com/blocked' }),
    });
    assert.equal(blocked.status, 429);
  });

  it('returns 403 Forbidden when deleting without admin token and 200 with valid token', async () => {
    const forbidden = await fetch(`${baseUrl}/api/links/my-docs`, {
      method: 'DELETE',
    });
    assert.equal(forbidden.status, 403);

    const allowed = await fetch(`${baseUrl}/api/links/my-docs`, {
      method: 'DELETE',
      headers: { 'x-admin-token': 'secret-admin' },
    });
    assert.equal(allowed.status, 200);
  });
});

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { LRUCache } = require('./lruCache');
const { SlidingWindowRateLimiter } = require('./rateLimiter');
const { initDatabase, seedDemoData, getAllLinks, getLinkAnalytics } = require('./db');

const RESERVED_SLUGS = new Set(['api', 'analytics', 'health', 'favicon.ico']);
const SLUG_REGEX = /^[a-zA-Z0-9_-]{3,32}$/;
const BASE62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

function generateSlug(length = 6) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += BASE62[bytes[i] % BASE62.length];
  }
  return out;
}

function parseDeviceType(ua = '') {
  const s = ua.toLowerCase();
  if (/bot|crawler|spider|curl|wget|python-requests/.test(s)) return 'Bot';
  if (/ipad|tablet|playbook|silk/.test(s)) return 'Tablet';
  if (/mobile|iphone|ipod|android.*mobile|windows phone/.test(s)) return 'Mobile';
  return 'Desktop';
}

function parseReferrer(refererHeader) {
  if (!refererHeader) return 'Direct';
  try {
    return new URL(refererHeader).hostname || 'Direct';
  } catch {
    return 'Direct';
  }
}

function validateTargetUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function serveHtml(res, filePath) {
  const html = fs.readFileSync(filePath, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
  });
  res.end(html);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || '127.0.0.1';
}

function createApp({
  dbPath = ':memory:',
  cacheMax = 500,
  cacheTtlMs = 5 * 60 * 1000,
  rateLimitMax = 20,
  rateLimitWindowMs = 60 * 1000,
  adminToken = process.env.ADMIN_TOKEN || 'demo-admin-token',
  seed = true,
} = {}) {
  const db = initDatabase(dbPath);
  if (seed) {
    seedDemoData(db);
  }

  const cache = new LRUCache({ maxSize: cacheMax, ttlMs: cacheTtlMs });
  const limiter = new SlidingWindowRateLimiter({
    windowMs: rateLimitWindowMs,
    maxRequests: rateLimitMax,
  });

  const publicDir = path.join(__dirname, '..', 'public');
  const findLinkStmt = db.prepare('SELECT id, slug, target_url FROM links WHERE slug = ?');
  const insertClickStmt = db.prepare(
    'INSERT INTO clicks (link_id, clicked_at, referrer, device_type, user_agent) VALUES (?, ?, ?, ?, ?)'
  );

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;
    const method = req.method || 'GET';

    try {
      // Static UI routes
      if (method === 'GET' && pathname === '/') {
        return serveHtml(res, path.join(publicDir, 'index.html'));
      }
      if (method === 'GET' && pathname.startsWith('/analytics/')) {
        return serveHtml(res, path.join(publicDir, 'analytics.html'));
      }

      // Health & cache telemetry
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, cache: cache.stats() });
      }

      // List all links
      if (method === 'GET' && pathname === '/api/links') {
        return sendJson(res, 200, {
          links: getAllLinks(db),
          cache: cache.stats(),
        });
      }

      // Create shortened link (rate-limited)
      if (method === 'POST' && pathname === '/api/links') {
        const ip = getClientIp(req);
        const rate = limiter.consume(ip);
        const rateHeaders = {
          'X-RateLimit-Limit': String(rate.limit),
          'X-RateLimit-Remaining': String(rate.remaining),
          'X-RateLimit-Reset': String(Math.ceil(rate.resetAt / 1000)),
        };

        if (!rate.allowed) {
          return sendJson(
            res,
            429,
            { error: 'Rate limit exceeded. Try again shortly.' },
            rateHeaders
          );
        }

        const body = await readJsonBody(req);
        const targetUrl = validateTargetUrl(body.targetUrl);
        if (!targetUrl) {
          return sendJson(
            res,
            400,
            { error: 'Invalid targetUrl. Must be a valid http:// or https:// URL.' },
            rateHeaders
          );
        }

        let slug = typeof body.slug === 'string' ? body.slug.trim() : '';
        if (slug.length > 0) {
          if (!SLUG_REGEX.test(slug) || RESERVED_SLUGS.has(slug.toLowerCase())) {
            return sendJson(
              res,
              400,
              { error: 'Slug must be 3-32 chars (letters, numbers, - or _) and not reserved.' },
              rateHeaders
            );
          }
        } else {
          slug = generateSlug(6);
        }

        const existing = findLinkStmt.get(slug);
        if (existing) {
          return sendJson(res, 409, { error: `Slug "${slug}" is already taken.` }, rateHeaders);
        }

        const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : '';
        const createdAt = new Date().toISOString();
        const result = db
          .prepare('INSERT INTO links (slug, target_url, title, created_at) VALUES (?, ?, ?, ?)')
          .run(slug, targetUrl, title, createdAt);

        const created = {
          id: Number(result.lastInsertRowid),
          slug,
          target_url: targetUrl,
          title,
          created_at: createdAt,
        };

        cache.set(slug, { id: created.id, target_url: created.target_url });
        return sendJson(res, 201, created, rateHeaders);
      }

      // Analytics endpoint per link
      const analyticsMatch = pathname.match(/^\/api\/links\/([^/]+)\/analytics$/);
      if (method === 'GET' && analyticsMatch) {
        const slug = decodeURIComponent(analyticsMatch[1]);
        const analytics = getLinkAnalytics(db, slug);
        if (!analytics) {
          return sendJson(res, 404, { error: 'Link not found.' });
        }
        return sendJson(res, 200, { ...analytics, cache: cache.stats() });
      }

      // Protected delete route (demonstrates 403 Forbidden for non-admin)
      const deleteMatch = pathname.match(/^\/api\/links\/([^/]+)$/);
      if (method === 'DELETE' && deleteMatch) {
        const token = req.headers['x-admin-token'];
        if (token !== adminToken) {
          return sendJson(res, 403, { error: 'Forbidden: valid x-admin-token required.' });
        }
        const slug = decodeURIComponent(deleteMatch[1]);
        const result = db.prepare('DELETE FROM links WHERE slug = ?').run(slug);
        cache.delete(slug);
        if (result.changes === 0) {
          return sendJson(res, 404, { error: 'Link not found.' });
        }
        return sendJson(res, 200, { deleted: true, slug });
      }

      // Demo seed endpoint (idempotent)
      if (method === 'POST' && pathname === '/api/demo/seed') {
        const result = seedDemoData(db);
        return sendJson(res, 200, result);
      }

      // Fast redirect route: GET /:slug
      const slugMatch = pathname.match(/^\/([a-zA-Z0-9_-]{3,32})$/);
      if (method === 'GET' && slugMatch && !RESERVED_SLUGS.has(slugMatch[1].toLowerCase())) {
        const slug = slugMatch[1];
        let cached = cache.get(slug);
        let cacheStatus = 'HIT';

        if (!cached) {
          cacheStatus = 'MISS';
          const row = findLinkStmt.get(slug);
          if (!row) {
            return sendJson(res, 404, { error: 'Short link not found.' });
          }
          cached = { id: row.id, target_url: row.target_url };
          cache.set(slug, cached);
        }

        // Record click synchronously in WAL SQLite (sub-millisecond)
        const ua = String(req.headers['user-agent'] || 'Unknown').slice(0, 200);
        const referrer = parseReferrer(req.headers.referer || req.headers.referrer);
        const deviceType = parseDeviceType(ua);
        insertClickStmt.run(cached.id, new Date().toISOString(), referrer, deviceType, ua);

        res.writeHead(302, {
          Location: cached.target_url,
          'X-Cache': cacheStatus,
          'Cache-Control': 'no-store',
        });
        return res.end();
      }

      return sendJson(res, 404, { error: 'Not found.' });
    } catch (err) {
      if (err.message === 'INVALID_JSON') {
        return sendJson(res, 400, { error: 'Invalid JSON body.' });
      }
      if (err.message === 'PAYLOAD_TOO_LARGE') {
        return sendJson(res, 413, { error: 'Payload too large.' });
      }
      return sendJson(res, 500, { error: 'Internal server error.' });
    }
  });

  return { server, db, cache, limiter };
}

module.exports = { createApp };

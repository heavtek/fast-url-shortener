const { DatabaseSync } = require('node:sqlite');

function initDatabase(dbPath = ':memory:') {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      target_url TEXT NOT NULL,
      title TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS clicks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      link_id INTEGER NOT NULL,
      clicked_at TEXT NOT NULL,
      referrer TEXT NOT NULL,
      device_type TEXT NOT NULL,
      user_agent TEXT NOT NULL,
      FOREIGN KEY (link_id) REFERENCES links(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_links_slug ON links(slug);
    CREATE INDEX IF NOT EXISTS idx_clicks_link_date ON clicks(link_id, clicked_at);
  `);
  return db;
}

function seedDemoData(db) {
  const existing = db.prepare('SELECT COUNT(*) AS count FROM links').get();
  if (existing.count > 0) {
    return { seeded: false, count: existing.count };
  }

  const demoLinks = [
    {
      slug: 'system-design',
      target_url: 'https://github.com/donnemartin/system-design-primer',
      title: 'System Design Primer',
    },
    {
      slug: 'node-docs',
      target_url: 'https://nodejs.org/en/docs',
      title: 'Node.js Official Docs',
    },
    {
      slug: 'sqlite-wal',
      target_url: 'https://www.sqlite.org/wal.html',
      title: 'SQLite Write-Ahead Logging',
    },
  ];

  const insertLink = db.prepare(
    'INSERT INTO links (slug, target_url, title, created_at) VALUES (?, ?, ?, ?)'
  );
  const insertClick = db.prepare(
    'INSERT INTO clicks (link_id, clicked_at, referrer, device_type, user_agent) VALUES (?, ?, ?, ?, ?)'
  );

  const referrers = ['github.com', 'linkedin.com', 'x.com', 'Direct', 'news.ycombinator.com'];
  const devices = ['Desktop', 'Desktop', 'Desktop', 'Mobile', 'Mobile', 'Tablet'];
  const now = Date.now();

  db.exec('BEGIN');
  try {
    demoLinks.forEach((link, idx) => {
      const createdAt = new Date(now - (14 - idx) * 86400000).toISOString();
      const result = insertLink.run(link.slug, link.target_url, link.title, createdAt);
      const linkId = Number(result.lastInsertRowid);

      // Generate deterministic realistic clicks across the last 10 days
      const totalClicks = 42 - idx * 9;
      for (let i = 0; i < totalClicks; i += 1) {
        const dayOffset = i % 10;
        const hourOffset = (i * 3) % 24;
        const clickedAt = new Date(
          now - dayOffset * 86400000 - hourOffset * 3600000
        ).toISOString();
        const referrer = referrers[(i + idx) % referrers.length];
        const device = devices[(i + idx) % devices.length];
        insertClick.run(linkId, clickedAt, referrer, device, `DemoAgent/${device}`);
      }
    });
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { seeded: true, count: demoLinks.length };
}

function getAllLinks(db) {
  return db
    .prepare(
      `SELECT
         l.id,
         l.slug,
         l.target_url,
         l.title,
         l.created_at,
         COUNT(c.id) AS total_clicks,
         SUM(CASE WHEN c.clicked_at >= datetime('now', '-1 day') THEN 1 ELSE 0 END) AS clicks_24h
       FROM links l
       LEFT JOIN clicks c ON c.link_id = l.id
       GROUP BY l.id
       ORDER BY l.created_at DESC, l.id DESC`
    )
    .all();
}

function getLinkAnalytics(db, slug) {
  const link = db.prepare('SELECT * FROM links WHERE slug = ?').get(slug);
  if (!link) return null;

  const totals = db
    .prepare(
      `SELECT
         COUNT(*) AS total_clicks,
         SUM(CASE WHEN clicked_at >= datetime('now', '-1 day') THEN 1 ELSE 0 END) AS clicks_24h,
         MAX(clicked_at) AS last_clicked_at
       FROM clicks
       WHERE link_id = ?`
    )
    .get(link.id);

  const dailyClicks = db
    .prepare(
      `SELECT substr(clicked_at, 1, 10) AS day, COUNT(*) AS clicks
       FROM clicks
       WHERE link_id = ?
       GROUP BY day
       ORDER BY day ASC
       LIMIT 30`
    )
    .all(link.id);

  const topReferrers = db
    .prepare(
      `SELECT referrer, COUNT(*) AS clicks
       FROM clicks
       WHERE link_id = ?
       GROUP BY referrer
       ORDER BY clicks DESC
       LIMIT 6`
    )
    .all(link.id);

  const deviceTypes = db
    .prepare(
      `SELECT device_type, COUNT(*) AS clicks
       FROM clicks
       WHERE link_id = ?
       GROUP BY device_type
       ORDER BY clicks DESC`
    )
    .all(link.id);

  const recentClicks = db
    .prepare(
      `SELECT clicked_at, referrer, device_type
       FROM clicks
       WHERE link_id = ?
       ORDER BY clicked_at DESC, id DESC
       LIMIT 15`
    )
    .all(link.id);

  return {
    link,
    summary: {
      total_clicks: totals.total_clicks || 0,
      clicks_24h: totals.clicks_24h || 0,
      last_clicked_at: totals.last_clicked_at || null,
    },
    dailyClicks,
    topReferrers,
    deviceTypes,
    recentClicks,
  };
}

module.exports = {
  initDatabase,
  seedDemoData,
  getAllLinks,
  getLinkAnalytics,
};

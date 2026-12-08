# PulseLink — URL Shortener + Real-Time Analytics

A fast, zero-dependency Node.js + SQLite URL shortener built to demonstrate backend performance primitives: **O(1) LRU caching**, **sliding-window rate limiting**, **SQL click aggregation**, and **zero-friction demo mode**.

## Quick Start (10 Seconds)

```bash
npm start
# Open http://localhost:3001
```

Pre-seeded with 3 sample links and 10 days of realistic click history so you can inspect charts immediately without signing up.

Run the integration test suite:

```bash
npm test
```

## Architecture

```mermaid
flowchart LR
  Client -->|GET /:slug| Router
  Router -->|1. Check O(1) Map| LRU[In-Memory LRU Cache]
  LRU -->|HIT: 302 Redirect| Client
  LRU -->|MISS| SQLite[(SQLite WAL)]
  SQLite -->|Populate Cache + Record Click| Client
  Client -->|POST /api/links| Limiter[Sliding-Window Rate Limiter]
  Limiter -->|Allowed| SQLite
```

### Key Features
- **Fast Redirect Route (`GET /:slug`)**: Checks an in-memory O(1) LRU cache (`X-Cache: HIT|MISS`) before falling back to SQLite WAL.
- **Sliding-Window Rate Limiting**: Per-IP rate limiter on `POST /api/links` returning `429 Too Many Requests` and `X-RateLimit-*` headers.
- **SQL Aggregation Queries**: Aggregates daily clicks, top referrers, and device types (`Desktop`, `Mobile`, `Tablet`, `Bot`) directly in SQLite.
- **Role-Protected Deletion**: `DELETE /api/links/:slug` enforces `x-admin-token` (`403 Forbidden` for non-admin requests).
- **2-Page UI**: `/` (Create & Manage Links) and `/analytics/:slug` (Live SVG Charts & Recent Clicks).

## Screenshots

> Start the server (`npm start`) and capture:
> 1. `docs/dashboard.png` — Create & Manage page (`/`) showing cache hit rate & seeded links
> 2. `docs/analytics.png` — Per-link Analytics page (`/analytics/system-design`) showing daily clicks SVG chart, top referrers, and device breakdown

## Trade-offs & What I'd Improve at Scale

| Area | Current Choice | At Scale (100k+ RPS) |
| :--- | :--- | :--- |
| **Cache** | Single-process in-memory `Map` LRU | Distributed **Redis** cluster with local L1 cache + pub/sub invalidation |
| **Click Ingestion** | Synchronous SQLite WAL write on redirect | Push click events to **Kafka / SQS** and batch-insert into **ClickHouse** or **TimescaleDB** |
| **Rate Limiting** | In-memory per-IP sliding window | Redis `ZREMRANGEBYSCORE` / Lua token-bucket shared across API replicas |
| **Database** | Embedded SQLite (`node:sqlite`) | Sharded PostgreSQL (keyed by slug hash) with read replicas for analytics |

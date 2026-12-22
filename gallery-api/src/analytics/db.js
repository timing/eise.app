import { createClient } from '@libsql/client/web';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sites (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    site_id TEXT NOT NULL,
    first_ts INTEGER NOT NULL,
    last_ts INTEGER NOT NULL,
    first_referrer_url TEXT,
    first_referrer_host TEXT,
    first_utm_source TEXT,
    first_utm_medium TEXT,
    first_utm_campaign TEXT,
    first_utm_term TEXT,
    first_utm_content TEXT,
    country TEXT,
    ua_browser TEXT,
    ua_os TEXT,
    ua_device TEXT,
    role TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    site_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    user_id TEXT,
    ts INTEGER NOT NULL,
    event_name TEXT NOT NULL,
    path TEXT,
    referrer_url TEXT,
    referrer_host TEXT,
    referrer_path TEXT,
    visitor_hash TEXT,
    props_json TEXT,
    variant TEXT,
    role TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_events_site_ts ON events(site_id, ts DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_events_site_event_ts ON events(site_id, event_name, ts DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_site_first ON sessions(site_id, first_ts DESC)`,
  `CREATE TABLE IF NOT EXISTS experiments (
    id TEXT PRIMARY KEY,
    site_id TEXT NOT NULL,
    name TEXT NOT NULL,
    variants_json TEXT NOT NULL,
    traffic_split_json TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    UNIQUE(site_id, name)
  )`,
  `CREATE TABLE IF NOT EXISTS experiment_assignments (
    session_id TEXT NOT NULL,
    experiment_id TEXT NOT NULL,
    variant TEXT NOT NULL,
    assigned_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, experiment_id)
  )`,
];

const MIGRATIONS = [
  `ALTER TABLE events ADD COLUMN role TEXT`,
  `ALTER TABLE sessions ADD COLUMN role TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_events_role_ts ON events(role, ts DESC)`,
  `ALTER TABLE events ADD COLUMN bot TEXT`,
  `ALTER TABLE sessions ADD COLUMN bot TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_events_bot_ts ON events(bot, ts DESC)`,
  `ALTER TABLE sessions ADD COLUMN variants_json TEXT`,
];

// A statement is safe to retry only if it cannot change anything. Anything
// that is not plainly a read is left alone: replaying an INSERT would double
// an event, and the beacon is the one path we must never corrupt.
const READ_ONLY = /^\s*(SELECT|WITH|EXPLAIN|PRAGMA)\b/i;
const isRead = (stmt) => READ_ONLY.test(String(stmt?.sql ?? stmt ?? ''));

// Bunny's preview tier intermittently answers a perfectly ordinary read with a
// 502, a 503 "Database is starting", or a dropped request. Measured 2026-12-22:
// the dashboard's 10-statement batch is 1.3-2.4s almost always, but now and
// then takes 20s or dies at 40s, and with no retry that surfaces as a blank
// panel or "failed to fetch". One retry converts almost all of those into a
// slightly slow success. The backoff has to outlast a 503, which can persist a
// second or two, so it ramps rather than hammering.
const BACKOFF_MS = [400, 1200];

async function retryRead(run, stmtOrList, label) {
  const retryable = Array.isArray(stmtOrList) ? stmtOrList.every(isRead) : isRead(stmtOrList);
  let lastErr;
  for (let attempt = 0; attempt <= (retryable ? BACKOFF_MS.length : 0); attempt++) {
    try { return await run(); }
    catch (e) {
      lastErr = e;
      if (attempt === (retryable ? BACKOFF_MS.length : 0)) break;
      console.warn(`[db] retrying ${label} after ${e?.cause?.code || e?.code || 'error'}`);
      await new Promise(r => setTimeout(r, BACKOFF_MS[attempt]));
    }
  }
  throw lastErr;
}

export function createAnalyticsDb(env) {
  const url = env.ANALYTICS_DB_URL;
  if (!url) return null;
  const authToken = env.ANALYTICS_DB_TOKEN || undefined;
  const client = createClient({ url, authToken });

  // ANALYTICS_DB_DEBUG=1 logs how long each statement took. Off by default and
  // never on in production: it is here so "the dashboard is slow" can be
  // answered with which query, rather than by reading the SQL and guessing.
  const debug = env.ANALYTICS_DB_DEBUG === '1';
  const one = (sql) => String(sql).replace(/\s+/g, ' ').trim().slice(0, 90);
  const timed = async (fn, label) => {
    if (!debug) return fn();
    const t0 = Date.now();
    try { return await fn(); }
    finally { console.log(`[db] ${String(Date.now() - t0).padStart(6)} ms  ${label}`); }
  };

  return {
    ...client,
    execute: (stmt) => timed(
      () => retryRead(() => client.execute(stmt), stmt, one(stmt?.sql ?? stmt)),
      one(stmt?.sql ?? stmt),
    ),
    batch: (stmts, mode) => timed(
      () => retryRead(() => client.batch(stmts, mode), stmts, `BATCH(${stmts.length})`),
      `BATCH(${stmts.length})  first: ${one(stmts[0]?.sql ?? stmts[0])}`,
    ),
  };
}

export async function initAnalyticsSchema(db) {
  for (const stmt of SCHEMA) await db.execute(stmt);
  for (const stmt of MIGRATIONS) {
    try { await db.execute(stmt); } catch { /* likely already applied */ }
  }
}

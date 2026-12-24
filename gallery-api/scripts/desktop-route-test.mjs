#!/usr/bin/env node
/**
 * desktop-route-test.mjs - run the /admin/analytics/desktop route for real,
 * against a throwaway SQLite database seeded with known desktop events.
 *
 * Usage: node gallery-api/scripts/desktop-route-test.mjs
 *
 * Worth doing rather than eyeballing the SQL: the route uses a window function
 * and json_extract, and the only other way to find out whether those work is
 * to deploy and watch the admin page return 500. node:sqlite speaks the same
 * dialect as libSQL closely enough for that question.
 *
 * The route is imported, not copied, so this cannot drift from what ships.
 */
import { DatabaseSync } from 'node:sqlite';
import { createAnalyticsAdminRoutes } from '../src/analytics/adminRoutes.js';

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    site_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT,
    ts INTEGER NOT NULL, event_name TEXT NOT NULL, path TEXT,
    referrer_url TEXT, referrer_host TEXT, referrer_path TEXT,
    visitor_hash TEXT, props_json TEXT, variant TEXT, role TEXT, bot INTEGER
  );
  CREATE TABLE sessions (id TEXT PRIMARY KEY, site_id TEXT, first_ts INTEGER, ua_os TEXT);
`);

// Minimal libSQL-shaped adapter. The routes call db.execute({sql,args}) and
// db.batch([...], 'read'); the batch is sequential here, which is all the
// route's semantics need since every statement in it reads.
const db = {
  async execute({ sql, args = [] }) {
    const stmt = sqlite.prepare(sql);
    return { rows: stmt.all(...args.map(a => (typeof a === 'boolean' ? (a ? 1 : 0) : a))) };
  },
  async batch(stmts) {
    const out = [];
    for (const st of stmts) out.push(await db.execute(st));
    return out;
  },
};

const DAY = 86400000;
const now = Date.now();
let id = 0;
function launch(install, dayAgo, props, name = 'electron_launch') {
  sqlite.prepare(`
    INSERT INTO events (site_id, session_id, user_id, ts, event_name, props_json, role, bot)
    VALUES ('eise-electron', ?, ?, ?, ?, ?, NULL, NULL)
  `).run(`s${++id}`, install, now - dayAgo * DAY, name, JSON.stringify(props));
}

const CURRENT = '2026-12-18T18:50:26.063Z';
const STUCK = '2026-09-19T19:17:56.516Z';

// install A: launched twice, ended up current (so "latest wins" is exercised)
launch('install-a', 3, { content_version: STUCK, app_version: '2026.12.09', platform: 'darwin', arch: 'arm64' });
launch('install-a', 1, { content_version: CURRENT, app_version: '2026.12.09', platform: 'darwin', arch: 'arm64' });
launch('install-a', 1, { content_version: CURRENT, app_version: '2026.12.09' }, 'electron_update_applied');
// install B: busy machine, still stuck - five launches must count as ONE install
for (const d of [5, 4, 3, 2, 1]) {
  launch('install-b', d, { content_version: STUCK, app_version: '2026.12.09', platform: 'linux', arch: 'x64' });
}
launch('install-b', 1, { content_version: STUCK, reason: 'hash mismatch for index.html', app_version: '2026.12.09', platform: 'linux' }, 'electron_update_failed');
// install C: brand new today
launch('install-c', 0, { content_version: CURRENT, app_version: '2026.12.18', platform: 'win32', arch: 'x64' });
launch('install-c', 0, { content_version: CURRENT, app_version: '2026.12.18' }, 'electron_first_launch');
// noise that must not appear: another site, and an admin session
sqlite.prepare(`INSERT INTO events (site_id, session_id, user_id, ts, event_name, props_json)
  VALUES ('eise-prod','s-web','web-user',?,'electron_launch','{}')`).run(now - DAY);
sqlite.prepare(`INSERT INTO events (site_id, session_id, user_id, ts, event_name, props_json, role)
  VALUES ('eise-electron','s-admin','install-admin',?,'electron_launch','{}','admin')`).run(now - DAY);

const app = createAnalyticsAdminRoutes({ db });
const res = await app.request(`/desktop?site_id=eise-electron&from=${now - 30 * DAY}&to=${now + DAY}`);

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${!ok && detail ? ` - ${detail}` : ''}`);
  if (!ok) failures++;
};

check('route responds 200', res.status === 200, `got ${res.status}: ${await res.clone().text()}`);
if (res.status !== 200) process.exit(1);
const body = await res.json();

// Rows are grouped by version AND build AND platform, so one release can
// span several rows; a version total is the sum of its rows, which is what
// the page's "behind latest" figure does too.
const installsOn = (v) => body.releases.filter(r => r.content_version === v)
  .reduce((sum, r) => sum + r.installs, 0);
const stuckRow = body.releases.find(r => r.content_version === STUCK);
check('newest launch decides the row, not every launch',
  installsOn(CURRENT) === 2 && installsOn(STUCK) === 1, JSON.stringify(body.releases));
check('a busy stuck machine counts once', stuckRow?.installs === 1, JSON.stringify(stuckRow));
check('platform survives the pivot', stuckRow?.platform === 'linux', JSON.stringify(stuckRow));

const totals = {};
for (const row of body.daily) totals[row.event_name] = (totals[row.event_name] || 0) + row.count;
check('launches counted', totals.electron_launch === 8, JSON.stringify(totals));
check('first launches counted', totals.electron_first_launch === 1, JSON.stringify(totals));
check('applied counted', totals.electron_update_applied === 1, JSON.stringify(totals));
check('failures counted', totals.electron_update_failed === 1, JSON.stringify(totals));
check('distinct installs per bucket present', body.daily.some(r => r.installs >= 1), JSON.stringify(body.daily));

// Adoption: launches split by the DATE of the release they ran, which is what
// the stacked wave on the page is drawn from.
const opensOn = (d) => body.adoption.filter(r => r.release_date === d)
  .reduce((sum, r) => sum + r.opens, 0);
check('adoption rounds the release to a date',
  body.adoption.every(r => r.release_date === null || /^\d{4}-\d{2}-\d{2}$/.test(r.release_date)),
  JSON.stringify(body.adoption));
check('adoption splits opens by release',
  opensOn('2026-12-18') === 2 && opensOn('2026-09-19') === 6,
  JSON.stringify(body.adoption));
check('adoption opens match total launches',
  body.adoption.reduce((sum, r) => sum + r.opens, 0) === 8,
  JSON.stringify(body.adoption));

check('failure reason surfaced',
  body.failures[0]?.reason === 'hash mismatch for index.html', JSON.stringify(body.failures));

check('other sites excluded', !body.releases.some(r => r.app_version === null && r.installs > 2));
check('admin traffic excluded by default',
  body.releases.reduce((s, r) => s + r.installs, 0) === 3,
  JSON.stringify(body.releases));

const withAdmin = await (await app.request(
  `/desktop?site_id=eise-electron&include_admin=1&from=${now - 30 * DAY}&to=${now + DAY}`)).json();
check('include_admin=1 brings the admin install back',
  withAdmin.releases.reduce((s, r) => s + r.installs, 0) === 4,
  JSON.stringify(withAdmin.releases));

console.log(failures === 0 ? '\nPASS' : `\nFAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);

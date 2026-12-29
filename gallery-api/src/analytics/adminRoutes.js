import { Hono } from 'hono';

const MAX_LIMIT = 500;

// A pageview counts as "returning" when the session's cookie was first
// minted more than this many ms before the pageview. 8h is chosen so a
// single late-night visit (23:00 to 03:00) doesn't split into two.
const RETURNING_GAP_MS = 8 * 60 * 60 * 1000;

// Where donations go. Every "buy me a coffee" link on the site points here,
// so the Monetization report is this one host filtered out of click_ext.
const DONATE_HOST = 'buymeacoffee.com';

function parseRange(c) {
  const now = Date.now();
  // Number.isFinite, not `||`: from=0 is a legitimate "since the epoch" and
  // would otherwise fall through to the 30-day default, which is exactly the
  // range an all-time view is asking NOT to get.
  const num = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && v !== '' && v != null ? n : fallback;
  };
  return {
    from: num(c.req.query('from'), now - 30 * 24 * 60 * 60 * 1000),
    to: num(c.req.query('to'), now),
  };
}

function siteId(c) {
  const s = c.req.query('site_id');
  if (!s) return null;
  return String(s).slice(0, 64);
}

// Several sites at once, for a view that is about the feedback rather than
// about one surface: a rating written in the desktop app and one written on
// the website are the same kind of thing and belong in the same list. Takes
// the same `site_id` parameter, comma-separated.
function siteIdList(c) {
  const raw = c.req.query('site_id');
  if (!raw) return [];
  const seen = new Set();
  for (const part of String(raw).split(',')) {
    const s = part.trim().slice(0, 64);
    if (s) seen.add(s);
  }
  return [...seen].slice(0, 8);
}

function includeAdmin(c) {
  const v = c.req.query('include_admin');
  return v === '1' || v === 'true' ? 1 : 0;
}

function includeBots(c) {
  const v = c.req.query('include_bots');
  return v === '1' || v === 'true' ? 1 : 0;
}

// Optional OS filter. Returns a SQL fragment + args suitable for AND-appending
// to a query on the events table (unqualified `session_id` column) — the empty
// case returns { sql: '', args: [] } so it disappears when no filter is set.
// For queries that already join sessions, use `AND s.ua_os = ?` inline instead.
function osFilter(c) {
  const raw = c.req.query('os');
  if (!raw) return { sql: '', args: [] };
  const os = String(raw).slice(0, 64);
  return {
    sql: ' AND session_id IN (SELECT id FROM sessions WHERE ua_os = ?)',
    args: [os],
  };
}

function osValue(c) {
  const raw = c.req.query('os');
  return raw ? String(raw).slice(0, 64) : null;
}

// Optional page-path filter. Matches by PREFIX, so `/gallery` also covers
// `/gallery/some-slug` and `/gallery?page=2` — that is what you want when
// asking "are visits to this section going up". `%` and `_` in the user's
// input are escaped so a path can never turn into a wildcard by accident.
// Pass a column prefix (e.g. 'e.path') for queries that alias the events
// table. Empty case returns { sql: '', args: [] } so it disappears entirely.
function pathFilter(c, col = 'path') {
  const raw = c.req.query('path');
  if (!raw) return { sql: '', args: [] };
  const p = String(raw).slice(0, 512);
  return {
    sql: ` AND ${col} LIKE ? ESCAPE '\\'`,
    args: [p.replace(/[\\%_]/g, m => '\\' + m) + '%'],
  };
}

function pathValue(c) {
  const raw = c.req.query('path');
  return raw ? String(raw).slice(0, 512) : null;
}

function limitArg(c, fallback = 50) {
  const raw = Number(c.req.query('limit'));
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(raw, MAX_LIMIT);
}

export function createAnalyticsAdminRoutes({ db, storage }) {
  const app = new Hono();

  app.get('/sites', async c => {
    const res = await db.execute(`
      SELECT site_id,
             COUNT(*) AS events,
             MAX(ts) AS last_ts,
             MIN(ts) AS first_ts
      FROM events
      GROUP BY site_id
      ORDER BY last_ts DESC
    `);
    return c.json({ items: res.rows });
  });

  app.get('/os-list', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const res = await db.execute({
      sql: `
        SELECT ua_os AS os, COUNT(*) AS sessions
        FROM sessions
        WHERE site_id = ? AND ua_os IS NOT NULL AND ua_os != ''
        GROUP BY ua_os
        ORDER BY sessions DESC
      `,
      args: [site],
    });
    return c.json({ items: res.rows });
  });

  app.get('/summary', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const osF = osFilter(c);
    const pathF = pathFilter(c);

    const days = await db.execute({
      sql: `
        SELECT DATE(ts/1000, 'unixepoch') AS day,
               COUNT(*) AS pageviews,
               COUNT(DISTINCT session_id) AS sessions,
               COUNT(DISTINCT visitor_hash) AS daily_uniques,
               SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) AS admin_pageviews
        FROM events
        WHERE site_id = ? AND event_name = 'pageview'
          AND ts >= ? AND ts < ?
          AND (? = 1 OR COALESCE(role, '') != 'admin')
          AND (? = 1 OR bot IS NULL)${osF.sql}${pathF.sql}
        GROUP BY day
        ORDER BY day ASC
      `,
      args: [site, from, to, inc, incBots, ...osF.args, ...pathF.args],
    });

    const totals = await db.execute({
      sql: `
        SELECT COUNT(*) AS pageviews,
               COUNT(DISTINCT session_id) AS sessions,
               SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) AS admin_pageviews
        FROM events
        WHERE site_id = ? AND event_name = 'pageview'
          AND ts >= ? AND ts < ?
          AND (? = 1 OR COALESCE(role, '') != 'admin')
          AND (? = 1 OR bot IS NULL)${osF.sql}${pathF.sql}
      `,
      args: [site, from, to, inc, incBots, ...osF.args, ...pathF.args],
    });

    return c.json({
      range: { from, to },
      include_admin: !!inc,
      include_bots: !!incBots,
      path: pathValue(c),
      totals: totals.rows[0] || { pageviews: 0, sessions: 0, admin_pageviews: 0 },
      days: days.rows,
    });
  });

  app.get('/pages', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const osF = osFilter(c);
    const pathF = pathFilter(c);
    const limit = limitArg(c);

    const res = await db.execute({
      sql: `
        SELECT path,
               COUNT(*) AS pageviews,
               COUNT(DISTINCT session_id) AS sessions
        FROM events
        WHERE site_id = ? AND event_name = 'pageview'
          AND path IS NOT NULL
          AND ts >= ? AND ts < ?
          AND (? = 1 OR COALESCE(role, '') != 'admin')
          AND (? = 1 OR bot IS NULL)${osF.sql}${pathF.sql}
        GROUP BY path
        ORDER BY pageviews DESC
        LIMIT ?
      `,
      args: [site, from, to, inc, incBots, ...osF.args, ...pathF.args, limit],
    });
    return c.json({ items: res.rows });
  });

  app.get('/referrers', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const osF = osFilter(c);
    const pathF = pathFilter(c);
    const limit = limitArg(c);

    const res = await db.execute({
      sql: `
        SELECT referrer_host,
               COUNT(*) AS pageviews,
               COUNT(DISTINCT session_id) AS sessions,
               COUNT(DISTINCT referrer_url) AS distinct_urls
        FROM events
        WHERE site_id = ? AND event_name = 'pageview'
          AND referrer_host IS NOT NULL AND referrer_host != ''
          AND ts >= ? AND ts < ?
          AND (? = 1 OR COALESCE(role, '') != 'admin')
          AND (? = 1 OR bot IS NULL)${osF.sql}${pathF.sql}
        GROUP BY referrer_host
        ORDER BY pageviews DESC
        LIMIT ?
      `,
      args: [site, from, to, inc, incBots, ...osF.args, ...pathF.args, limit],
    });
    return c.json({ items: res.rows });
  });

  app.get('/referrers/urls', async c => {
    const site = siteId(c);
    const host = c.req.query('host');
    if (!site) return c.json({ error: 'site_id required' }, 400);
    if (!host) return c.json({ error: 'host required' }, 400);
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const osF = osFilter(c);
    const limit = limitArg(c);

    const res = await db.execute({
      sql: `
        SELECT referrer_url,
               COUNT(*) AS pageviews,
               COUNT(DISTINCT session_id) AS sessions
        FROM events
        WHERE site_id = ? AND event_name = 'pageview'
          AND referrer_host = ?
          AND referrer_url IS NOT NULL
          AND ts >= ? AND ts < ?
          AND (? = 1 OR COALESCE(role, '') != 'admin')
          AND (? = 1 OR bot IS NULL)${osF.sql}
        GROUP BY referrer_url
        ORDER BY pageviews DESC
        LIMIT ?
      `,
      args: [site, String(host).slice(0, 253), from, to, inc, incBots, ...osF.args, limit],
    });
    return c.json({ items: res.rows });
  });

  const DIMENSIONS = {
    country: 's.country',
    device: 's.ua_device',
    os: 's.ua_os',
    browser: 's.ua_browser',
  };

  app.get('/breakdown', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const dim = c.req.query('dimension');
    const col = DIMENSIONS[dim];
    if (!col) return c.json({ error: `dimension must be one of: ${Object.keys(DIMENSIONS).join(', ')}` }, 400);
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const os = osValue(c);
    const limit = limitArg(c, 100);

    const res = await db.execute({
      sql: `
        SELECT COALESCE(${col}, '(unknown)') AS value,
               COUNT(DISTINCT e.session_id) AS sessions,
               COUNT(*) AS pageviews
        FROM events e
        JOIN sessions s ON s.id = e.session_id
        WHERE e.site_id = ? AND e.event_name = 'pageview'
          AND e.ts >= ? AND e.ts < ?
          AND (? = 1 OR COALESCE(e.role, '') != 'admin')
          AND (? = 1 OR e.bot IS NULL)
          AND (? = '' OR s.ua_os = ?)
        GROUP BY value
        ORDER BY pageviews DESC
        LIMIT ?
      `,
      args: [site, from, to, inc, incBots, os || '', os || '', limit],
    });
    return c.json({ dimension: dim, items: res.rows });
  });

  app.get('/dashboard', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const osF = osFilter(c);
    const os = osValue(c);
    const pathF = pathFilter(c);
    const pathFE = pathFilter(c, 'e.path');
    const limit = limitArg(c, 50);

    const adminFilter = `AND (? = 1 OR COALESCE(role, '') != 'admin')`;
    const botFilter = `AND (? = 1 OR bot IS NULL)`;
    const baseArgs = [site, from, to, inc, incBots, ...osF.args, ...pathF.args];

    // The three table panels (pages, referrers, custom events) are the
    // expensive two-thirds of this endpoint and are not what the page is
    // usually opened for, so they can be fetched separately and arrive late.
    //
    // The custom-events one is the worst of the batch by a wide margin:
    // `event_name != 'pageview'` is an inequality, so it cannot use
    // idx_events_site_event_ts at all and falls back to scanning the whole
    // site+time range. Measured 2026-12-22 over 30 days: it walks 235,443
    // rows of which 143,041 are stack_ping, for a p50 of 894ms against
    // ~130-170ms for the pageview-only queries.
    //
    // `part` is optional and defaults to everything, so existing callers and
    // bookmarked URLs keep working unchanged.
    const part = c.req.query('part') || 'all';
    const wantPrimary = part === 'all' || part === 'primary';
    const wantSecondary = part === 'all' || part === 'secondary';

    const stmts = [
      // 0 - daily
      { sql: `SELECT DATE(ts/1000, 'unixepoch') AS day, COUNT(*) AS pageviews,
                COUNT(DISTINCT session_id) AS sessions,
                COUNT(DISTINCT visitor_hash) AS daily_uniques,
                SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) AS admin_pageviews
              FROM events WHERE site_id = ? AND event_name = 'pageview' AND ts >= ? AND ts < ? ${adminFilter} ${botFilter}${osF.sql}${pathF.sql}
              GROUP BY day ORDER BY day ASC`,
        args: baseArgs },
      // 1 - totals
      { sql: `SELECT COUNT(*) AS pageviews, COUNT(DISTINCT session_id) AS sessions,
                SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) AS admin_pageviews
              FROM events WHERE site_id = ? AND event_name = 'pageview' AND ts >= ? AND ts < ? ${adminFilter} ${botFilter}${osF.sql}${pathF.sql}`,
        args: baseArgs },
      // 2 - pages
      { sql: `SELECT path, COUNT(*) AS pageviews, COUNT(DISTINCT session_id) AS sessions
              FROM events WHERE site_id = ? AND event_name = 'pageview' AND path IS NOT NULL
                AND ts >= ? AND ts < ? ${adminFilter} ${botFilter}${osF.sql}${pathF.sql}
              GROUP BY path ORDER BY pageviews DESC LIMIT ?`,
        args: [...baseArgs, limit] },
      // 3 - referrers
      { sql: `SELECT referrer_host, COUNT(*) AS pageviews, COUNT(DISTINCT session_id) AS sessions,
                COUNT(DISTINCT referrer_url) AS distinct_urls
              FROM events WHERE site_id = ? AND event_name = 'pageview'
                AND referrer_host IS NOT NULL AND referrer_host != ''
                AND ts >= ? AND ts < ? ${adminFilter} ${botFilter}${osF.sql}${pathF.sql}
              GROUP BY referrer_host ORDER BY pageviews DESC LIMIT ?`,
        args: [...baseArgs, limit] },
      // 4 - custom events
      { sql: `SELECT event_name, COUNT(*) AS occurrences, COUNT(DISTINCT session_id) AS sessions
              FROM events WHERE site_id = ? AND event_name != 'pageview'
                AND ts >= ? AND ts < ? ${adminFilter} ${botFilter}${osF.sql}${pathF.sql}
              GROUP BY event_name ORDER BY occurrences DESC LIMIT ?`,
        args: [...baseArgs, limit] },
      // 5 - returning visitors: sessions with a pageview in range whose
      // cookie was first seen more than 8h before that pageview. The 8h gap
      // treats a late-night session (23:00 to 03:00) as one visit, not two.
      // Alias avoids the RETURNING keyword.
      { sql: `SELECT COUNT(DISTINCT e.session_id) AS returning_count
              FROM events e JOIN sessions s ON s.id = e.session_id
              WHERE e.site_id = ? AND e.event_name = 'pageview'
                AND e.ts >= ? AND e.ts < ?
                AND s.first_ts < e.ts - ${RETURNING_GAP_MS}
                AND (? = 1 OR COALESCE(e.role, '') != 'admin')
                AND (? = 1 OR e.bot IS NULL)
                AND (? = '' OR s.ua_os = ?)${pathFE.sql}`,
        args: [site, from, to, inc, incBots, os || '', os || '', ...pathFE.args] },
    ];

    // 6..9 - breakdowns. The OS breakdown deliberately ignores the OS filter
    // so switching between OS values stays possible; the other three are
    // filtered so they reflect the currently selected slice.
    const breakdownDims = ['country', 'device', 'os', 'browser'];
    const bdBaseArgs = [site, from, to, inc, incBots];
    for (const dim of breakdownDims) {
      const col = DIMENSIONS[dim];
      const applyOs = dim !== 'os';
      stmts.push({
        sql: `SELECT COALESCE(${col}, '(unknown)') AS value,
                COUNT(DISTINCT e.session_id) AS sessions, COUNT(*) AS pageviews
              FROM events e JOIN sessions s ON s.id = e.session_id
              WHERE e.site_id = ? AND e.event_name = 'pageview' AND e.ts >= ? AND e.ts < ?
                AND (? = 1 OR COALESCE(e.role, '') != 'admin')
                AND (? = 1 OR e.bot IS NULL)
                ${applyOs ? "AND (? = '' OR s.ua_os = ?)" : ''}${pathFE.sql}
              GROUP BY value ORDER BY pageviews DESC LIMIT ?`,
        args: applyOs
          ? [...bdBaseArgs, os || '', os || '', ...pathFE.args, dim === 'country' ? 30 : 10]
          : [...bdBaseArgs, ...pathFE.args, dim === 'country' ? 30 : 10],
      });
    }

    // Positions in `stmts` as built above. Keep in sync if the order changes.
    const PRIMARY = [0, 1, 5, 6, 7, 8, 9];
    const SECONDARY = [2, 3, 4];
    const wanted = [
      ...(wantPrimary ? PRIMARY : []),
      ...(wantSecondary ? SECONDARY : []),
    ].sort((a, b) => a - b);

    const batched = await db.batch(wanted.map(i => stmts[i]), 'read');
    // Map back to original indices so the reads below stay readable.
    const results = {};
    wanted.forEach((orig, i) => { results[orig] = batched[i]; });
    const rows = (i) => results[i]?.rows ?? [];

    const body = {
      range: { from, to },
      include_admin: !!inc,
      include_bots: !!incBots,
      os: os || null,
      path: pathValue(c),
      part,
    };
    if (wantPrimary) {
      const totals = results[1].rows[0] || { pageviews: 0, sessions: 0, admin_pageviews: 0 };
      totals.returning = Number(results[5].rows[0]?.returning_count) || 0;
      body.days = rows(0);
      body.totals = totals;
      body.breakdowns = {
        country: rows(6), device: rows(7), os: rows(8), browser: rows(9),
      };
    }
    if (wantSecondary) {
      body.pages = rows(2);
      body.referrers = rows(3);
      body.events = rows(4);
    }
    return c.json(body);
  });

  app.get('/events', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const osF = osFilter(c);
    const limit = limitArg(c);

    const res = await db.execute({
      sql: `
        SELECT event_name,
               COUNT(*) AS occurrences,
               COUNT(DISTINCT session_id) AS sessions
        FROM events
        WHERE site_id = ? AND event_name != 'pageview'
          AND ts >= ? AND ts < ?
          AND (? = 1 OR COALESCE(role, '') != 'admin')
          AND (? = 1 OR bot IS NULL)${osF.sql}
        GROUP BY event_name
        ORDER BY occurrences DESC
        LIMIT ?
      `,
      args: [site, from, to, inc, incBots, ...osF.args, limit],
    });
    return c.json({ items: res.rows });
  });

  // Pricing poll on /download: a `license_price_vote` event per click, carrying
  // props.value as a number ($0 is the "Nothing" option). Reported separately
  // from /events because the interesting part is the distribution of the
  // values, which the generic event list can only show one row at a time.
  //
  // People can change their answer, so a raw GROUP BY would count one undecided
  // visitor three times. Only the LAST vote per session is counted; the ones it
  // supersedes are reported as `changed` instead. Session is the unit of
  // analysis throughout, so `respondents` is the number to quote.
  app.get('/price-poll', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const osF = osFilter(c);

    const res = await db.execute({
      sql: `
        WITH votes AS (
          SELECT session_id,
                 CAST(json_extract(props_json, '$.value') AS INTEGER) AS value,
                 ROW_NUMBER() OVER (
                   PARTITION BY session_id ORDER BY ts DESC, id DESC
                 ) AS rn,
                 COUNT(*) OVER (PARTITION BY session_id) AS votes_in_session
          FROM events
          WHERE site_id = ? AND event_name = 'license_price_vote'
            AND ts >= ? AND ts < ?
            AND json_extract(props_json, '$.value') IS NOT NULL
            AND (? = 1 OR COALESCE(role, '') != 'admin')
            AND (? = 1 OR bot IS NULL)${osF.sql}
        )
        SELECT value,
               COUNT(*) AS respondents,
               SUM(votes_in_session) AS clicks,
               SUM(CASE WHEN votes_in_session > 1 THEN 1 ELSE 0 END) AS changed
        FROM votes
        WHERE rn = 1
        GROUP BY value
        ORDER BY value ASC
      `,
      args: [site, from, to, inc, incBots, ...osF.args],
    });

    const items = res.rows.map(r => ({
      value: Number(r.value),
      respondents: Number(r.respondents),
      clicks: Number(r.clicks),
      changed: Number(r.changed),
    }));

    const respondents = items.reduce((a, r) => a + r.respondents, 0);
    const clicks = items.reduce((a, r) => a + r.clicks, 0);
    const changed = items.reduce((a, r) => a + r.changed, 0);

    // Averaging over everyone, zeros included, answers "what is a visitor
    // worth". Averaging over only those who named a price answers "what should
    // it cost". They are different questions, so both are returned rather than
    // one standing in for the other.
    const paying = items.filter(r => r.value > 0);
    const payingN = paying.reduce((a, r) => a + r.respondents, 0);
    const payingSum = paying.reduce((a, r) => a + r.value * r.respondents, 0);

    // Median off the expanded list. With five buckets this is cheap, and it is
    // the figure that survives one person picking $100 out of a dozen answers.
    const medianOf = (rows) => {
      const expanded = rows.flatMap(r => Array(r.respondents).fill(r.value));
      if (!expanded.length) return null;
      const mid = Math.floor(expanded.length / 2);
      return expanded.length % 2 ? expanded[mid] : (expanded[mid - 1] + expanded[mid]) / 2;
    };

    return c.json({
      items,
      totals: {
        respondents,
        clicks,
        changed,
        would_pay: payingN,
        average_paying: payingN ? payingSum / payingN : null,
        median_paying: medianOf(paying),
        average_all: respondents ? payingSum / respondents : null,
        median_all: medianOf(items),
      },
    });
  });

  app.get('/timeseries', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const osF = osFilter(c);
    const os = osValue(c);
    const pathF = pathFilter(c);
    const pathFE = pathFilter(c, 'e.path');
    const bucket = c.req.query('bucket') === 'hour' ? 'hour' : 'day';
    const metric = String(c.req.query('metric') || '').slice(0, 32);
    const eventName = String(c.req.query('event_name') || 'pageview').slice(0, 64);
    const bucketMs = bucket === 'hour' ? 3600000 : 86400000;

    // Returning visitors: per-bucket distinct sessions whose cookie was
    // first seen more than 8h before the pageview (see RETURNING_GAP_MS).
    if (metric === 'returning') {
      const res = await db.execute({
        sql: `
          SELECT (e.ts / ${bucketMs}) * ${bucketMs} AS bucket_ts,
                 COUNT(DISTINCT e.session_id) AS count
          FROM events e JOIN sessions s ON s.id = e.session_id
          WHERE e.site_id = ? AND e.event_name = 'pageview'
            AND e.ts >= ? AND e.ts < ?
            AND s.first_ts < e.ts - ${RETURNING_GAP_MS}
            AND (? = 1 OR COALESCE(e.role, '') != 'admin')
            AND (? = 1 OR e.bot IS NULL)
            AND (? = '' OR s.ua_os = ?)${pathFE.sql}
          GROUP BY bucket_ts
          ORDER BY bucket_ts ASC
        `,
        args: [site, from, to, inc, incBots, os || '', os || '', ...pathFE.args],
      });
      return c.json({
        bucket,
        bucket_ms: bucketMs,
        metric: 'returning',
        range: { from, to },
        path: pathValue(c),
        items: res.rows,
      });
    }

    const res = await db.execute({
      sql: `
        SELECT (ts / ${bucketMs}) * ${bucketMs} AS bucket_ts,
               COUNT(*) AS count,
               COUNT(DISTINCT session_id) AS sessions,
               COUNT(DISTINCT visitor_hash) AS uniques
        FROM events
        WHERE site_id = ? AND event_name = ?
          AND ts >= ? AND ts < ?
          AND (? = 1 OR COALESCE(role, '') != 'admin')
          AND (? = 1 OR bot IS NULL)${osF.sql}${pathF.sql}
        GROUP BY bucket_ts
        ORDER BY bucket_ts ASC
      `,
      args: [site, eventName, from, to, inc, incBots, ...osF.args, ...pathF.args],
    });

    return c.json({
      bucket,
      bucket_ms: bucketMs,
      event_name: eventName,
      range: { from, to },
      path: pathValue(c),
      items: res.rows,
    });
  });

  app.get('/live', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const osF = osFilter(c);
    const pathF = pathFilter(c);
    const windowMs = 5 * 60 * 1000;
    const now = Date.now();
    const from = now - windowMs;

    const res = await db.execute({
      sql: `
        SELECT COUNT(*) AS pageviews,
               COUNT(DISTINCT visitor_hash) AS visitors
        FROM events
        WHERE site_id = ? AND event_name = 'pageview'
          AND ts >= ?
          AND (? = 1 OR COALESCE(role, '') != 'admin')
          AND (? = 1 OR bot IS NULL)${osF.sql}${pathF.sql}
      `,
      args: [site, from, inc, incBots, ...osF.args, ...pathF.args],
    });
    const row = res.rows[0] || { pageviews: 0, visitors: 0 };
    return c.json({
      window_ms: windowMs,
      now,
      pageviews: Number(row.pageviews) || 0,
      visitors: Number(row.visitors) || 0,
    });
  });

  app.get('/event-detail', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const name = String(c.req.query('event_name') || '').slice(0, 64);
    if (!name) return c.json({ error: 'event_name required' }, 400);
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const osF = osFilter(c);
    const limit = limitArg(c, 100);

    const res = await db.execute({
      sql: `
        SELECT ts, path, props_json, referrer_host
        FROM events
        WHERE site_id = ? AND event_name = ?
          AND ts >= ? AND ts < ?
          AND (? = 1 OR COALESCE(role, '') != 'admin')
          AND (? = 1 OR bot IS NULL)${osF.sql}
        ORDER BY ts DESC
        LIMIT ?
      `,
      args: [site, name, from, to, inc, incBots, ...osF.args, limit],
    });
    return c.json({ items: res.rows });
  });

  // The individual star ratings behind the stack_rating count, newest first.
  // A bare count hides what matters here: the distribution is bimodal (lots of
  // 1s and lots of 5s), and the 1s usually come with a comment explaining a bad
  // stack. Those comments are the useful part, so they are pulled out as a
  // column rather than left inside props_json.
  app.get('/stack-ratings', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const osF = osFilter(c);
    const limit = limitArg(c, 200);

    const res = await db.execute({
      sql: `
        SELECT ts,
               CAST(json_extract(props_json, '$.rating') AS INTEGER) AS rating,
               json_extract(props_json, '$.comment')       AS comment,
               json_extract(props_json, '$.email')         AS email,
               json_extract(props_json, '$.file_type')     AS file_type,
               json_extract(props_json, '$.reader')        AS reader,
               json_extract(props_json, '$.stacking_mode') AS stacking_mode,
               json_extract(props_json, '$.stack_job_id')  AS stack_job_id
        FROM events
        WHERE site_id = ? AND event_name = 'stack_rating'
          AND ts >= ? AND ts < ?
          AND json_extract(props_json, '$.rating') IS NOT NULL
          AND (? = 1 OR COALESCE(role, '') != 'admin')
          AND (? = 1 OR bot IS NULL)${osF.sql}
        ORDER BY ts DESC
        LIMIT ?
      `,
      args: [site, from, to, inc, incBots, ...osF.args, limit],
    });
    return c.json({ items: res.rows });
  });

  // Everything people said about a stack: star ratings and bad-stack reports in
  // one feed, newest first.
  //
  // One query rather than two endpoints because they are one form in the app
  // (components/StackFeedbackModal.vue) and one inbox here. `kind` is what the
  // table splits on; the columns that only apply to one of them come back null
  // for the other.
  app.get('/stack-feedback', async c => {
    const feedbackSites = siteIdList(c);
    if (!feedbackSites.length) return c.json({ error: 'site_id required' }, 400);
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const osF = osFilter(c);
    const limit = limitArg(c, 200);

    const res = await db.execute({
      sql: `
        SELECT ts,
               -- Which surface it came from. The desktop app reports under
               -- eise-electron and the website under eise-prod, and the page
               -- shows both at once, so the row has to say which.
               site_id,
               event_name AS kind,
               CAST(json_extract(props_json, '$.rating') AS INTEGER) AS rating,
               json_extract(props_json, '$.category')      AS category,
               json_extract(props_json, '$.trigger')       AS trigger,
               json_extract(props_json, '$.verdict')       AS verdict,
               -- A rating calls it a comment and a report calls it a message.
               -- Same box in the same form, so they arrive as one column.
               COALESCE(json_extract(props_json, '$.comment'),
                        json_extract(props_json, '$.message')) AS note,
               json_extract(props_json, '$.email')         AS email,
               json_extract(props_json, '$.image_path')    AS image_path,
               json_extract(props_json, '$.image_state')   AS image_state,
               -- Why an attachment was lost, and how big it was. image_state
               -- 'failed' on its own does not say whether to fix the origin
               -- list, raise the 20MB cap, or do nothing because the network
               -- dropped. Only present on reports that actually tried to
               -- attach, so older rows and declined ones come back null.
               json_extract(props_json, '$.image_error')   AS image_error,
               json_extract(props_json, '$.image_bytes')   AS image_bytes,
               json_extract(props_json, '$.filename')      AS filename,
               json_extract(props_json, '$.file_type')     AS file_type,
               json_extract(props_json, '$.reader')        AS reader,
               json_extract(props_json, '$.stacking_mode') AS stacking_mode,
               json_extract(props_json, '$.stack_job_id')  AS stack_job_id
        FROM events
        WHERE site_id IN (${feedbackSites.map(() => '?').join(', ')})
          AND event_name IN ('stack_rating', 'stack_report')
          AND ts >= ? AND ts < ?
          AND (? = 1 OR COALESCE(role, '') != 'admin')
          AND (? = 1 OR bot IS NULL)${osF.sql}
        ORDER BY ts DESC
        LIMIT ?
      `,
      args: [...feedbackSites, from, to, inc, incBots, ...osF.args, limit],
    });
    return c.json({ items: res.rows });
  });

  // The stack someone attached to their feedback.
  //
  // Proxied through here rather than linked from the storage pull zone, which
  // serves anything in the bucket to anyone holding the URL. These images were
  // handed over on the promise that they would not be published, so the only
  // way to see one is to be signed in as the admin. That is also why the admin
  // page fetches it as a blob: the auth header cannot ride on an <img src>.
  //
  // The path is matched against the exact shape POST /feedback-image writes,
  // so this cannot be walked up into the rest of the bucket.
  const FEEDBACK_PATH = /^feedback\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{32}\.png$/;
  app.get('/feedback-image', async c => {
    if (!storage) return c.json({ error: 'storage not configured' }, 500);
    const path = c.req.query('path') || '';
    if (!FEEDBACK_PATH.test(path)) return c.json({ error: 'bad path' }, 400);
    let res;
    try {
      res = await storage.get(path);
    } catch (e) {
      return c.json({ error: 'storage read failed' }, 502);
    }
    if (!res) return c.json({ error: 'not found' }, 404);
    return new Response(res.body, {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        // Never cached by a shared cache: it is admin-only content behind an
        // Authorization header.
        'Cache-Control': 'private, max-age=300',
      },
    });
  });

  // Distinct experiment names ever seen for a site — powers the A/B dropdown
  // so we can look up historical (finalized) experiments too.
  app.get('/ab-experiments', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const res = await db.execute({
      sql: `
        SELECT DISTINCT j.key AS name,
               COUNT(DISTINCT s.id) AS sessions,
               MAX(s.last_ts) AS last_ts
        FROM sessions s, json_each(s.variants_json) j
        WHERE s.site_id = ? AND s.variants_json IS NOT NULL
        GROUP BY j.key
        ORDER BY last_ts DESC
      `,
      args: [site],
    });
    return c.json({ items: res.rows });
  });

  // A/B experiment results. Variants are stored once per session in
  // sessions.variants_json (json object like {"homepage": "A"}). Conversion
  // metric: sessions that fired human_interaction AND the experiment's
  // success event without a try_sample event in the same session.
  //
  // Default success event is stack_start; experiments where the variant only
  // affects the pipeline downstream of the stack starting (e.g. video_reader,
  // which changes video decoding) override this with stack_finished so the
  // metric reflects whether the pipeline actually completed.
  //
  // Some experiments only affect a subset of users (e.g. video_reader only
  // changes behavior when a user uploads a video-format file). For those, we
  // restrict the participant pool to sessions that actually reached the code
  // path so unaffected users don't dilute the signal.
  const DEFAULT_SUCCESS_EVENT = 'stack_start';
  const EXPERIMENT_CONFIG = {
    // social_proof_counter: variant B shows a "N Stacks today" badge between
    // the logo and the nav on desktop. Enrollment happens client-side inside
    // the layout mount, gated on `matchMedia('(min-width: 701px)')`, so only
    // desktop sessions ever get a variant stored in localStorage — and the
    // variant only lands on the server session after the user fires their
    // first tracked event (activeVariants() reads localStorage, not getVariant).
    // No predicate needed: the WHERE variants_json IS NOT NULL filter already
    // restricts the pool to desktop-enrolled sessions.
    social_proof_counter: {
      successEvent: 'stack_start',
      label: 'Desktop-only "N Stacks today" badge between logo and nav (variant B). ' +
             'Only desktop sessions enroll; mobile visitors are excluded automatically via the layout mount gate.',
    },
    // video_reader: variant B skips mediabunny for videos. Only sessions that
    // fired a stack_start on a video-format file exercise the differing code
    // path. Success = the video stack actually finished.
    //
    // gpu_enabled=1 is required because the mediabunny/ffmpeg branching in
    // FileUploader.vue is gated on `effectiveUseGpu.value && variant !== 'B'`.
    // CPU-mode users take the ffmpeg path in BOTH variants — including them
    // dilutes the pool with sessions that were never affected by the split.
    video_reader: {
      successEvent: 'stack_finished',
      label: 'Restricted to sessions that started a GPU-mode stack on a video (mp4/mov/webm/etc.). ' +
             'SER, AVI, image, and CPU-mode uploads are excluded because the variant does not affect them.',
      predicate: "SUM(CASE WHEN e.event_name = 'stack_start' AND json_extract(e.props_json, '$.file_type') = 'video' AND json_extract(e.props_json, '$.gpu_enabled') = 1 THEN 1 ELSE 0 END) > 0",
    },
  };

  app.get('/ab', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const name = String(c.req.query('name') || '').trim();
    if (!/^[a-z0-9_]{1,32}$/i.test(name)) {
      return c.json({ error: 'invalid experiment name' }, 400);
    }
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const jsonPath = `$.${name}`;
    const expConfig = EXPERIMENT_CONFIG[name];
    const successEvent = expConfig?.successEvent || DEFAULT_SUCCESS_EVENT;
    const havingClause = expConfig?.predicate ? `HAVING ${expConfig.predicate}` : '';

    const res = await db.execute({
      sql: `
        WITH session_variant AS (
          SELECT s.id AS session_id,
                 json_extract(s.variants_json, ?) AS variant,
                 MAX(CASE WHEN e.event_name = 'human_interaction' THEN 1 ELSE 0 END) AS did_interact,
                 MAX(CASE WHEN e.event_name = ? THEN 1 ELSE 0 END) AS did_succeed,
                 MAX(CASE WHEN e.event_name = 'try_sample' THEN 1 ELSE 0 END) AS did_try_sample
          FROM sessions s
          JOIN events e ON e.session_id = s.id
          WHERE s.site_id = ?
            AND e.ts >= ? AND e.ts < ?
            AND (? = 1 OR COALESCE(e.role, '') != 'admin')
            AND (? = 1 OR e.bot IS NULL)
            AND json_extract(s.variants_json, ?) IS NOT NULL
          GROUP BY s.id, variant
          ${havingClause}
        )
        SELECT variant,
               COUNT(*) AS participants,
               SUM(did_interact) AS interacted,
               SUM(CASE WHEN did_succeed = 1 AND did_try_sample = 0 THEN 1 ELSE 0 END) AS own_conversion,
               SUM(CASE WHEN did_interact = 1 AND did_succeed = 1 AND did_try_sample = 0 THEN 1 ELSE 0 END) AS converted
        FROM session_variant
        GROUP BY variant
        ORDER BY variant
      `,
      args: [jsonPath, successEvent, site, from, to, inc, incBots, jsonPath],
    });

    return c.json({
      name,
      range: { from, to },
      success_event: successEvent,
      filter: expConfig?.label ? { label: expConfig.label } : null,
      variants: res.rows.map(r => ({
        variant: r.variant,
        participants: Number(r.participants) || 0,
        interacted: Number(r.interacted) || 0,
        own_conversion: Number(r.own_conversion) || 0,
        converted: Number(r.converted) || 0,
      })),
    });
  });

  // Stack jobs: one row per stack_job_id, aggregating stack_* events for the
  // mediabunny reliability debugging surface. Terminal state derived from
  // whether stack_finished / stack_failed / stack_cancelled fired.
  app.get('/stack-jobs', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const os = osValue(c);
    const limit = limitArg(c, 100);
    const outcome = String(c.req.query('outcome') || '').toLowerCase();

    const res = await db.execute({
      sql: `
        WITH j AS (
          SELECT json_extract(props_json, '$.stack_job_id') AS job_id,
                 MIN(session_id) AS session_id,
                 MIN(ts) AS first_ts,
                 MAX(ts) AS last_ts,
                 COUNT(*) AS events,
                 SUM(CASE WHEN event_name = 'stack_step' THEN 1 ELSE 0 END) AS steps,
                 SUM(CASE WHEN event_name = 'stack_ping' THEN 1 ELSE 0 END) AS pings,
                 MAX(CASE WHEN event_name = 'stack_start' THEN 1 ELSE 0 END) AS started,
                 MAX(CASE WHEN event_name = 'stack_finished' THEN 1 ELSE 0 END) AS finished,
                 MAX(CASE WHEN event_name = 'stack_failed' THEN 1 ELSE 0 END) AS failed,
                 MAX(CASE WHEN event_name = 'stack_cancelled' THEN 1 ELSE 0 END) AS cancelled,
                 MAX(json_extract(props_json, '$.reader')) AS reader,
                 MAX(json_extract(props_json, '$.file_type')) AS file_type,
                 MAX(json_extract(props_json, '$.gpu_enabled')) AS gpu_enabled,
                 MAX(CASE WHEN event_name = 'stack_step'
                          THEN json_extract(props_json, '$.step') END) AS any_step,
                 MAX(CASE WHEN event_name = 'stack_ping'
                          THEN CAST(json_extract(props_json, '$.errors') AS INTEGER) END) AS max_errors,
                 MAX(CASE WHEN event_name = 'stack_ping'
                          THEN CAST(json_extract(props_json, '$.mem_used_mb') AS INTEGER) END) AS max_mem_mb,
                 MAX(CASE WHEN event_name = 'stack_failed'
                          THEN json_extract(props_json, '$.reason') END) AS fail_reason,
                 MAX(CASE WHEN event_name = 'stack_rating'
                          THEN CAST(json_extract(props_json, '$.rating') AS INTEGER) END) AS rating,
                 MAX(CASE WHEN event_name = 'stack_rating'
                          THEN json_extract(props_json, '$.comment') END) AS rating_comment
          FROM events
          WHERE site_id = ?
            AND event_name LIKE 'stack\\_%' ESCAPE '\\'
            AND json_extract(props_json, '$.stack_job_id') IS NOT NULL
            AND ts >= ? AND ts < ?
            AND (? = 1 OR COALESCE(role, '') != 'admin')
            AND (? = 1 OR bot IS NULL)
          GROUP BY job_id
        )
        SELECT j.*,
               s.ua_device AS device, s.ua_os AS os, s.ua_browser AS browser
        FROM j
        LEFT JOIN sessions s ON s.id = j.session_id
        WHERE (? = '' OR s.ua_os = ?)
        ORDER BY j.last_ts DESC
        LIMIT ?
      `,
      args: [site, from, to, inc, incBots, os || '', os || '', limit],
    });

    let items = res.rows.map(r => {
      let outcomeVal = 'pending';
      if (r.finished) outcomeVal = 'finished';
      else if (r.failed) outcomeVal = 'failed';
      else if (r.cancelled) outcomeVal = 'cancelled';
      else if (r.started) outcomeVal = 'silent';  // Started but no terminal event.
      // Continuous-stacking artifact — legacy bucket. Historically, every
      // post-processor Prev/Next click called setInputFilename which minted a
      // new stack_job_id, and the ping timer from the parent stack (which
      // handleStackedImageReady doesn't stop in continuous mode) would tag a
      // couple of pings with that fresh id, producing dozens of "jobs" per
      // session that were really UI navigation. Fixed by splitting
      // setInputFilename from startNewStackJob; existing rows keep this label
      // for continuity, new sessions shouldn't produce it after deploy.
      else if (r.pings > 0 && !r.steps) outcomeVal = 'continuous';
      return { ...r, outcome: outcomeVal };
    });
    if (outcome) items = items.filter(x => x.outcome === outcome);
    return c.json({ range: { from, to }, items });
  });

  app.get('/stack-jobs/:jobId', async c => {
    const site = siteId(c);
    if (!site) return c.json({ error: 'site_id required' }, 400);
    // Job IDs are 8 base-36 chars per useProcessingState.js:shortJobHash.
    const jobId = String(c.req.param('jobId') || '').slice(0, 32);
    if (!/^[a-z0-9]+$/i.test(jobId)) return c.json({ error: 'invalid job id' }, 400);

    const res = await db.execute({
      sql: `
        SELECT event_name, ts, session_id, props_json
        FROM events
        WHERE site_id = ?
          AND json_extract(props_json, '$.stack_job_id') = ?
        ORDER BY ts ASC
        LIMIT 5000
      `,
      args: [site, jobId],
    });

    const items = res.rows.map(r => {
      let props = null;
      try { props = r.props_json ? JSON.parse(r.props_json) : null; } catch (_) {}
      return { event_name: r.event_name, ts: r.ts, session_id: r.session_id, props };
    });

    // One session's UA info is enough — a stack job lives inside a single session.
    let session_info = null;
    const sessionId = items[0]?.session_id;
    if (sessionId) {
      const s = await db.execute({
        sql: 'SELECT ua_device, ua_os, ua_browser, country FROM sessions WHERE id = ? LIMIT 1',
        args: [sessionId],
      });
      const row = s.rows[0];
      if (row) session_info = { device: row.ua_device, os: row.ua_os, browser: row.ua_browser, country: row.country };
    }

    return c.json({ job_id: jobId, session_info, items });
  });

  // Desktop app health, for the eise-electron site. Answers one question the
  // web stats cannot: is the self-updater actually reaching installs?
  //
  // electron_launch carries the running web release (content_version) and the
  // installer build (app_version) on every launch, keyed by the shell's stable
  // install id in user_id. That is enough to see adoption and, more usefully,
  // the installs stuck behind it — which is how a six-week updater outage
  // could have been spotted on day one had anyone queried it.
  // The desktop funnel spans two site ids by construction, so this route does
  // NOT take a site_id. The build stamps eise-electron into the app and
  // beacon.js re-asserts it at runtime, while everything before the install
  // happens in a browser on eise-prod. Letting the caller choose a site made
  // the page answerable with "no data" for every value but one, which is not a
  // question worth offering.
  const DESKTOP_SITE = 'eise-electron';
  const WEB_SITE = 'eise-prod';

  app.get('/desktop', async c => {
    const site = DESKTOP_SITE;
    const downloadSite = WEB_SITE;
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const bucketMs = c.req.query('bucket') === 'hour' ? 3600000 : 86400000;

    const guard = `AND (? = 1 OR COALESCE(role, '') != 'admin') AND (? = 1 OR bot IS NULL)`;
    const guardArgs = [inc, incBots];

    // One row per bucket per event, pivoted client-side. Distinct user_id is
    // installs rather than launches: a machine opened five times is one.
    const dailyStmt = {
      sql: `
        SELECT (ts / ${bucketMs}) * ${bucketMs} AS bucket_ts,
               event_name,
               COUNT(*) AS count,
               COUNT(DISTINCT user_id) AS installs
        FROM events
        WHERE site_id = ? AND ts >= ? AND ts < ?
          AND event_name IN ('electron_launch', 'electron_first_launch',
                             'electron_update_applied', 'electron_update_ready',
                             'electron_update_failed')
          ${guard}
        GROUP BY bucket_ts, event_name
        ORDER BY bucket_ts ASC
      `,
      args: [site, from, to, ...guardArgs],
    };

    // Launches split by the release each one was running: the adoption wave.
    // content_version is an ISO timestamp, cut to its DATE here - several
    // bundles can go out on one day and plotting each separately turns the
    // wave into confetti without changing what it says.
    const adoptionStmt = {
      sql: `
        SELECT (ts / ${bucketMs}) * ${bucketMs} AS bucket_ts,
               substr(json_extract(props_json, '$.content_version'), 1, 10) AS release_date,
               COUNT(*) AS opens,
               COUNT(DISTINCT user_id) AS installs
        FROM events
        WHERE site_id = ? AND ts >= ? AND ts < ?
          AND event_name = 'electron_launch'
          ${guard}
        GROUP BY bucket_ts, release_date
        ORDER BY bucket_ts ASC
      `,
      args: [site, from, to, ...guardArgs],
    };

    // What each install is RUNNING, taken from its most recent launch in the
    // range. Counting every launch instead would let one busy machine look
    // like a whole version cohort.
    const latestPerInstall = `
      SELECT user_id,
             json_extract(props_json, '$.content_version') AS content_version,
             json_extract(props_json, '$.app_version')     AS app_version,
             json_extract(props_json, '$.platform')        AS platform,
             json_extract(props_json, '$.arch')            AS arch,
             ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY ts DESC) AS rn
      FROM events
      WHERE site_id = ? AND event_name = 'electron_launch'
        AND ts >= ? AND ts < ? AND user_id IS NOT NULL
        ${guard}
    `;

    const releasesStmt = {
      sql: `
        SELECT content_version, app_version, platform, arch, COUNT(*) AS installs
        FROM (${latestPerInstall})
        WHERE rn = 1
        GROUP BY content_version, app_version, platform, arch
        ORDER BY installs DESC
        LIMIT 200
      `,
      args: [site, from, to, ...guardArgs],
    };

    // Why an update could not be downloaded, newest first. Before these
    // existed the only symptom was an install that silently never moved.
    const failuresStmt = {
      sql: `
        SELECT ts,
               json_extract(props_json, '$.reason')          AS reason,
               json_extract(props_json, '$.app_version')     AS app_version,
               json_extract(props_json, '$.content_version') AS content_version,
               json_extract(props_json, '$.platform')        AS platform
        FROM events
        WHERE site_id = ? AND event_name = 'electron_update_failed'
          AND ts >= ? AND ts < ?
          ${guard}
        ORDER BY ts DESC
        LIMIT ?
      `,
      args: [site, from, to, ...guardArgs, limitArg(c, 50)],
    };

    // Download clicks, the step BEFORE any of the above exists: nobody can
    // launch an install that was never downloaded. The event is fired by
    // pages/download.vue on the WEB site, never on eise-electron, so this one
    // statement deliberately reads a different site_id than its siblings.
    // Clicks are intent, not installs - one person can click twice, and the
    // event fires before the file finishes - so it is plotted next to
    // electron_first_launch rather than compared against it.
    const downloadsStmt = {
      sql: `
        SELECT (ts / ${bucketMs}) * ${bucketMs} AS bucket_ts,
               COUNT(*) AS count,
               COUNT(DISTINCT session_id) AS sessions
        FROM events
        WHERE site_id = ? AND ts >= ? AND ts < ?
          AND event_name = 'download'
          ${guard}
        GROUP BY bucket_ts
        ORDER BY bucket_ts ASC
      `,
      args: [downloadSite, from, to, ...guardArgs],
    };

    // The step before the click: people who reached the download page at all.
    // Without it the funnel starts halfway through and a drop in downloads
    // cannot be told apart from a drop in traffic.
    //
    // The path is stored without a trailing slash, and a handful of visits
    // carry a query string (?hl=en-GB), so this matches both rather than
    // testing equality. Sessions matter more than views here: one person
    // re-reading the page is not two prospects.
    const pageViewsStmt = {
      sql: `
        SELECT (ts / ${bucketMs}) * ${bucketMs} AS bucket_ts,
               COUNT(*) AS count,
               COUNT(DISTINCT session_id) AS sessions
        FROM events
        WHERE site_id = ? AND ts >= ? AND ts < ?
          AND event_name = 'pageview'
          AND (path = '/download' OR path = '/download/' OR path LIKE '/download?%')
          ${guard}
        GROUP BY bucket_ts
        ORDER BY bucket_ts ASC
      `,
      args: [downloadSite, from, to, ...guardArgs],
    };

    // One round trip, not six. Every statement is an independent chance to
    // roll one of this DB's multi-second spikes (see scripts/lib/db.mjs).
    const [daily, adoption, releases, failures, downloads, pageViews] = await db.batch(
      [dailyStmt, adoptionStmt, releasesStmt, failuresStmt, downloadsStmt, pageViewsStmt], 'read');

    return c.json({
      site_id: site,
      download_site_id: downloadSite,
      range: { from, to },
      bucket_ms: bucketMs,
      daily: daily.rows,
      adoption: adoption.rows,
      releases: releases.rows,
      failures: failures.rows,
      downloads: downloads.rows,
      page_views: pageViews.rows,
    });
  });

  // Donation clicks. Every link to the donation host is an auto-tracked
  // `click_ext` carrying props.url, so the whole thing is one event name
  // filtered by host. A click is NOT a donation: Buy Me a Coffee is the only
  // place the actual payment is visible, and it reports nothing back here.
  // What this answers is which pages send people there and how often, which
  // is the half that is ours to change.
  app.get('/monetization', async c => {
    // Both surfaces at once. A coffee is a coffee whether the link was
    // clicked in the browser or in the desktop app, and reading them apart
    // meant the desktop half was never read at all. Still a list rather than
    // a hardcoded pair, so a single site_id keeps working.
    const sites = siteIdList(c);
    if (!sites.length) return c.json({ error: 'site_id required' }, 400);
    const siteIn = `site_id IN (${sites.map(() => '?').join(', ')})`;
    const { from, to } = parseRange(c);
    const inc = includeAdmin(c);
    const incBots = includeBots(c);
    const osF = osFilter(c);
    const bucketMs = c.req.query('bucket') === 'hour' ? 3600000 : 86400000;

    const guard = `AND (? = 1 OR COALESCE(role, '') != 'admin') AND (? = 1 OR bot IS NULL)`;
    const guardArgs = [inc, incBots];

    // Host match rather than an exact URL: the links carry no path today but
    // a campaign suffix or a /timing/e/... deep link would silently drop out
    // of the chart if this were an equality test.
    const donateFilter = `
      AND event_name = 'click_ext'
      AND json_extract(props_json, '$.url') LIKE 'https://${DONATE_HOST}%'
    `;

    const dailyStmt = {
      sql: `
        SELECT (ts / ${bucketMs}) * ${bucketMs} AS bucket_ts,
               -- Which surface the click came from, so the chart can stack
               -- the desktop app on top of the website instead of hiding it
               -- inside one bar.
               site_id,
               COUNT(*) AS clicks,
               COUNT(DISTINCT session_id) AS sessions
        FROM events
        WHERE ${siteIn} AND ts >= ? AND ts < ?
          ${donateFilter}
          ${guard}${osF.sql}
        GROUP BY bucket_ts, site_id
        ORDER BY bucket_ts ASC
      `,
      args: [...sites, from, to, ...guardArgs, ...osF.args],
    };

    // The denominator, per bucket. Without it a quiet week and a week where
    // nobody visited look identical.
    const visitorsStmt = {
      sql: `
        SELECT (ts / ${bucketMs}) * ${bucketMs} AS bucket_ts,
               COUNT(DISTINCT visitor_hash) AS visitors
        FROM events
        WHERE ${siteIn} AND event_name = 'pageview'
          AND ts >= ? AND ts < ?
          ${guard}${osF.sql}
        GROUP BY bucket_ts
        ORDER BY bucket_ts ASC
      `,
      args: [...sites, from, to, ...guardArgs, ...osF.args],
    };

    // Which page the click came from. This is as fine-grained as the data
    // gets: several links can sit on one page (header CTA, footer, export
    // modal) and they all record the same URL, so a page is a placement only
    // where it has one link.
    const byPathStmt = {
      sql: `
        SELECT COALESCE(path, '') AS path,
               -- The same route exists on both surfaces, so the page alone
               -- no longer identifies a placement.
               site_id,
               COUNT(*) AS clicks,
               COUNT(DISTINCT session_id) AS sessions
        FROM events
        WHERE ${siteIn} AND ts >= ? AND ts < ?
          ${donateFilter}
          ${guard}${osF.sql}
        GROUP BY path, site_id
        ORDER BY clicks DESC
        LIMIT 100
      `,
      args: [...sites, from, to, ...guardArgs, ...osF.args],
    };

    // Range totals, separate from the daily rows because distinct visitors
    // across a range is not the sum of its days.
    const totalsStmt = {
      sql: `
        SELECT COUNT(DISTINCT visitor_hash) AS visitors,
               COUNT(DISTINCT session_id) AS sessions
        FROM events
        WHERE ${siteIn} AND event_name = 'pageview'
          AND ts >= ? AND ts < ?
          ${guard}${osF.sql}
      `,
      args: [...sites, from, to, ...guardArgs, ...osF.args],
    };

    const donorsStmt = {
      sql: `
        SELECT COUNT(*) AS clicks,
               COUNT(DISTINCT session_id) AS sessions,
               COUNT(DISTINCT visitor_hash) AS visitors
        FROM events
        WHERE ${siteIn} AND ts >= ? AND ts < ?
          ${donateFilter}
          ${guard}${osF.sql}
      `,
      args: [...sites, from, to, ...guardArgs, ...osF.args],
    };

    // Did the clicker get anything out of the app first? A donation click
    // from someone who never stacked is a different signal from one that
    // follows a finished stack, and the export modal carries the ask that is
    // meant to produce the second kind. Both are counted per session, so the
    // same person clicking twice is one.
    const afterStackStmt = {
      sql: `
        SELECT COUNT(DISTINCT CASE WHEN stacked THEN session_id END) AS after_stack,
               COUNT(DISTINCT CASE WHEN exported THEN session_id END) AS after_export
        FROM (
          SELECT e.session_id,
                 EXISTS (SELECT 1 FROM events x
                         WHERE x.session_id = e.session_id
                           AND x.event_name = 'stack_finished' AND x.ts <= e.ts) AS stacked,
                 EXISTS (SELECT 1 FROM events x
                         WHERE x.session_id = e.session_id
                           AND x.event_name = 'export' AND x.ts <= e.ts) AS exported
          FROM events e
          WHERE e.site_id IN (${sites.map(() => '?').join(', ')}) AND e.ts >= ? AND e.ts < ?
            AND e.event_name = 'click_ext'
            AND json_extract(e.props_json, '$.url') LIKE 'https://${DONATE_HOST}%'
            AND (? = 1 OR COALESCE(e.role, '') != 'admin')
            AND (? = 1 OR e.bot IS NULL)
        )
      `,
      args: [...sites, from, to, ...guardArgs],
    };

    const recentStmt = {
      sql: `
        SELECT ts, site_id, path, referrer_host,
               json_extract(props_json, '$.url') AS url
        FROM events
        WHERE ${siteIn} AND ts >= ? AND ts < ?
          ${donateFilter}
          ${guard}${osF.sql}
        ORDER BY ts DESC
        LIMIT ?
      `,
      args: [...sites, from, to, ...guardArgs, ...osF.args, limitArg(c, 50)],
    };

    // One round trip. Each extra statement is another chance to roll one of
    // this DB's multi-second spikes (see scripts/lib/db.mjs).
    const [daily, visitors, byPath, totals, donors, afterStack, recent] = await db.batch(
      [dailyStmt, visitorsStmt, byPathStmt, totalsStmt, donorsStmt, afterStackStmt, recentStmt],
      'read',
    );

    return c.json({
      site_ids: sites,
      range: { from, to },
      bucket_ms: bucketMs,
      donate_host: DONATE_HOST,
      daily: daily.rows,
      visitors: visitors.rows,
      by_path: byPath.rows,
      recent: recent.rows,
      totals: {
        visitors: Number(totals.rows[0]?.visitors) || 0,
        sessions: Number(totals.rows[0]?.sessions) || 0,
        clicks: Number(donors.rows[0]?.clicks) || 0,
        click_sessions: Number(donors.rows[0]?.sessions) || 0,
        click_visitors: Number(donors.rows[0]?.visitors) || 0,
        after_stack_sessions: Number(afterStack.rows[0]?.after_stack) || 0,
        after_export_sessions: Number(afterStack.rows[0]?.after_export) || 0,
      },
    });
  });


  return app;
}

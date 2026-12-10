// Report: per-day trend of stack outcomes for a filtered slice.
//
// The stack-analytics skill mandates a per-day breakdown before flagging (or
// un-flagging) any finding, because tracking and product fixes land in bursts
// and a flat N-day aggregate hides step-changes. This is that check, as a
// reusable script rather than an inline query.
//
// Success = stack_finished AND NOT fell_back (a real success on the chosen
// reader, not an ffmpeg-rescue). Same definition as mediabunny-by-platform.mjs.
//
// Outcomes are resolved per stack_job_id via scripts/lib/stack-outcome.mjs.
// This script previously matched "any terminal event later in the same
// session", which credited a failed attempt with a later retry's success. That
// understated silent by ~14 points. Numbers from before 2026-12-10 are not
// comparable with numbers from after it.
// OS/browser/device come from sessions.ua_* (server-parsed at ingest); never
// bucket from props.is_mobile — it's null on stack_start.
//
// Usage:
//   cd gallery-api && node --env-file=.env scripts/stack-daily-trend.mjs [days] [--os=Android] [--browser=Chrome] [--reader=mediabunny] [--file-type=video] [--include-samples]
//
// Examples:
//   node --env-file=.env scripts/stack-daily-trend.mjs 21 --os=Android --reader=mediabunny --file-type=video
//   node --env-file=.env scripts/stack-daily-trend.mjs 30 --os=iOS
import { createClient } from '@libsql/client';
import { terminalSql, fellBackSql, JOB_ID_COL } from './lib/stack-outcome.mjs';

const url = process.env.ANALYTICS_DB_URL;
const authToken = process.env.ANALYTICS_DB_TOKEN;
if (!url) { console.error('ANALYTICS_DB_URL not set'); process.exit(1); }

const argv = process.argv.slice(2);
const days = Number(argv.find(a => /^\d+$/.test(a)) || 21);
const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000;
const includeSamples = argv.includes('--include-samples');
const opt = (name) => {
  const hit = argv.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const fOs = opt('os'), fBrowser = opt('browser');
const fReader = opt('reader'), fFileType = opt('file-type');
// Today is always a PARTIAL day, which biases it two ways: fewer jobs, and an
// inflated silent% because jobs started minutes ago have not reached a terminal
// event yet. Comparing today's rate against yesterday's full day is therefore
// always pessimistic. --before-hour=N truncates EVERY day to jobs started before
// hour N (UTC, matching the date() bucket) so today is compared like for like.
const beforeHour = opt('before-hour') !== null ? Number(opt('before-hour')) : null;

const db = createClient({ url, authToken });
async function q(sql, args = []) { return (await db.execute({ sql, args })).rows; }
function pct(n, total) { return total ? ((n / total) * 100).toFixed(1) + '%' : '—'; }

const ownFootageFilter = includeSamples ? '' : `
      AND NOT EXISTS(
        SELECT 1 FROM events ts_ev
        WHERE ts_ev.session_id = e.session_id
          AND ts_ev.event_name = 'try_sample'
      )`;

const where = [];
const args = [sinceMs];
if (fFileType) { where.push(`AND json_extract(e.props_json, '$.file_type') = ?`); args.push(fFileType); }
if (fReader)   { where.push(`AND json_extract(e.props_json, '$.reader')    = ?`); args.push(fReader); }
if (fOs)       { where.push(`AND COALESCE(s.ua_os, '?')      = ?`); args.push(fOs); }
if (fBrowser)  { where.push(`AND COALESCE(s.ua_browser, '?') = ?`); args.push(fBrowser); }
if (beforeHour !== null) {
  where.push(`AND CAST(strftime('%H', e.ts / 1000, 'unixepoch') AS INTEGER) < ?`);
  args.push(beforeHour);
}

const rows = await q(`
  WITH starts AS (
    SELECT
      e.session_id AS sid,
      e.ts         AS start_ts,
      ${JOB_ID_COL},
      date(e.ts / 1000, 'unixepoch') AS d
    FROM events e
    JOIN sessions s ON s.id = e.session_id
    WHERE e.event_name = 'stack_start'
      AND e.ts >= ?
      AND e.site_id = 'eise-prod'
      AND COALESCE(e.role, '') != 'admin'
      AND e.bot IS NULL
      ${where.join('\n      ')}
      ${ownFootageFilter}
  )
  SELECT
    s.d,
    ${fellBackSql('s')} AS fell_back,
    ${terminalSql('s')} AS terminal
  FROM starts s
`, args);

const byDay = new Map();
for (const r of rows) {
  const b = byDay.get(r.d) || { d: r.d, total: 0, success: 0, after_fb: 0, fallback: 0, silent: 0, cancelled: 0, failed: 0 };
  b.total++;
  const term = r.terminal || 'silent';
  if (r.fell_back) b.fallback++;
  if (!r.fell_back && term === 'stack_finished') b.success++;
  if ( r.fell_back && term === 'stack_finished') b.after_fb++;
  if (term === 'silent')          b.silent++;
  if (term === 'stack_cancelled') b.cancelled++;
  if (term === 'stack_failed')    b.failed++;
  byDay.set(r.d, b);
}

const filters = [
  fOs && `os=${fOs}`, fBrowser && `browser=${fBrowser}`,
  fFileType && `file_type=${fFileType}`, fReader && `reader=${fReader}`
].filter(Boolean).join(' ') || 'no filter (all stack starts)';

console.log(`\n=== Daily stack trend — last ${days} days (n=${rows.length}) ===`);
console.log(`filter: ${filters} ${includeSamples ? '(sample-inclusive)' : '(own-footage only)'}`);
if (beforeHour !== null) console.log(`window: jobs started before ${String(beforeHour).padStart(2, '0')}:00 UTC on each day (like-for-like vs a partial today)`);
console.log('');
console.log('day'.padEnd(12) + 'n'.padStart(5) + 'success'.padStart(10) +
  'after_fb'.padStart(10) + 'fallback'.padStart(10) +
  'silent'.padStart(9) + 'cancel'.padStart(9) + 'failed'.padStart(9));

const sorted = [...byDay.values()].sort((a, b) => a.d.localeCompare(b.d));
for (const b of sorted) {
  console.log(String(b.d).padEnd(12) + String(b.total).padStart(5) +
    pct(b.success, b.total).padStart(10) + pct(b.after_fb, b.total).padStart(10) +
    pct(b.fallback, b.total).padStart(10) + pct(b.silent, b.total).padStart(9) +
    pct(b.cancelled, b.total).padStart(9) + pct(b.failed, b.total).padStart(9));
}

// Split the window in half so a step-change is visible without eyeballing.
if (sorted.length >= 4) {
  const mid = Math.floor(sorted.length / 2);
  const sum = (arr) => arr.reduce((a, b) => ({
    total: a.total + b.total, success: a.success + b.success,
    after_fb: a.after_fb + b.after_fb, fallback: a.fallback + b.fallback,
    silent: a.silent + b.silent, failed: a.failed + b.failed
  }), { total: 0, success: 0, after_fb: 0, fallback: 0, silent: 0, failed: 0 });
  const first = sum(sorted.slice(0, mid)), second = sum(sorted.slice(mid));
  console.log('\n== First half vs second half ==');
  for (const [label, b] of [[`${sorted[0].d}..${sorted[mid - 1].d}`, first], [`${sorted[mid].d}..${sorted[sorted.length - 1].d}`, second]]) {
    console.log(label.padEnd(24) + String(b.total).padStart(5) +
      pct(b.success, b.total).padStart(10) + pct(b.after_fb, b.total).padStart(10) +
      pct(b.fallback, b.total).padStart(10) + pct(b.silent, b.total).padStart(9) +
      ''.padStart(9) + pct(b.failed, b.total).padStart(9));
  }
}

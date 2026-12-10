// Report: is a drop in "Stack conversion" for one OS/browser slice real, or noise?
//
// The admin dashboard tile computes stack conversion as a RAW EVENT RATIO:
//   count(stack_finished) / count(stack_start)  within the selected range,
// filtered by ua_os, admin/bots excluded, samples INCLUDED
// (pages/admin/analytics.vue:505). This script reproduces that number first so
// the figure the user is looking at is the figure we reason about, then adds
// the three things the tile cannot tell you:
//
//   1. Like-for-like. "Today" is a partial day. Jobs started in the last few
//      minutes have not reached a terminal event yet, and the ratio is over
//      event counts in a fixed window, so a finish that lands after the cutoff
//      is simply lost. That drags today's ratio down every single day. Every
//      day is therefore also truncated to the same elapsed-hours window as
//      today (UTC) before being compared.
//   2. Significance. Daily macOS stack volume is small (tens), so a swing of
//      20pp can be pure sampling noise. Two-proportion z-test of today against
//      the pooled prior days over the same hour window, plus a 95% CI.
//   3. Batch mode. A batch run fires one `stack_start` PER FILE (app.vue's
//      `debayer-processing-started` handler, hit once per file because batch
//      only supports SER and raw-Bayer AVI, both of which go through
//      useDebayerReader) but terminates on `batch_stack_finished`, never
//      `stack_finished`. A single 40-file batch therefore adds 40 to the
//      denominator and 0 to the numerator, and can halve the daily tile on its
//      own. Batch sessions are reported as a separate column, never mixed in.
//   4. Where it went. Job-level outcome mix (success/failed/cancelled/silent),
//      failure-reason clusters, and an input-mix diff (reader, file_type,
//      browser, gpu) so a change in WHAT users uploaded is not mistaken for a
//      regression in how well we stack it.
//
// Usage:
//   cd gallery-api && node --env-file=.env scripts/stack-conversion-check.mjs [days] [--os=macOS] [--browser=Safari] [--own-footage] [--hour-cut=N]
//
// Examples:
//   node --env-file=.env scripts/stack-conversion-check.mjs 14 --os=macOS
//   node --env-file=.env scripts/stack-conversion-check.mjs 21 --os=Windows --own-footage
import { createClient } from '@libsql/client';
import { terminalSql, fellBackSql, propOfSql, JOB_ID_COL } from './lib/stack-outcome.mjs';
import { twoProportionPValue, diffConfidenceInterval } from './lib/ab-config.mjs';

const url = process.env.ANALYTICS_DB_URL;
const authToken = process.env.ANALYTICS_DB_TOKEN;
if (!url) { console.error('ANALYTICS_DB_URL not set'); process.exit(1); }

const argv = process.argv.slice(2);
const days = Number(argv.find(a => /^\d+$/.test(a)) || 14);
const opt = (n) => { const h = argv.find(a => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : null; };
const fOs = opt('os');
const fBrowser = opt('browser');
// The dashboard tile includes sample-clip sessions; --own-footage strips them
// to match the success metric the repo actually steers on (MEMORY.md
// feedback_ab_success_metric).
const ownFootage = argv.includes('--own-footage');
const SITE_ID = process.env.AB_SITE_ID || 'eise-prod';

const db = createClient({ url, authToken });
const q = async (sql, args = []) => (await db.execute({ sql, args })).rows;
const pct = (n, t, d = 1) => (t ? ((n / t) * 100).toFixed(d) + '%' : '—');
const pp = (x) => (x == null || !isFinite(x) ? '—' : (x >= 0 ? '+' : '') + (x * 100).toFixed(1) + 'pp');

const now = new Date();
const todayUtc = now.toISOString().slice(0, 10);
// Hours ELAPSED today in UTC, so every prior day gets truncated to the same
// window. Explicit --hour-cut overrides (24 = no truncation).
const hourCut = opt('hour-cut') !== null ? Number(opt('hour-cut')) : now.getUTCHours() + 1;
const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000;

// Shared filter fragments. OS/browser always come from sessions.ua_* (parsed
// server-side at ingest) — never from props.is_mobile.
const sliceWhere = [];
const sliceArgs = [];
if (fOs) { sliceWhere.push(`AND COALESCE(s.ua_os, '?') = ?`); sliceArgs.push(fOs); }
if (fBrowser) { sliceWhere.push(`AND COALESCE(s.ua_browser, '?') = ?`); sliceArgs.push(fBrowser); }
const slice = sliceWhere.join('\n      ');
const sampleFilter = ownFootage ? `
      AND NOT EXISTS(SELECT 1 FROM events ts_ev
                     WHERE ts_ev.session_id = e.session_id AND ts_ev.event_name = 'try_sample')` : '';
const baseWhere = `
      e.site_id = ?
      AND e.ts >= ?
      AND COALESCE(e.role, '') != 'admin'
      AND e.bot IS NULL`;

const label = [fOs && `os=${fOs}`, fBrowser && `browser=${fBrowser}`].filter(Boolean).join(' ') || 'all traffic';
console.log(`\n=== Stack conversion check — ${label} — last ${days} days ===`);
console.log(`${ownFootage ? 'own-footage only' : 'sample-inclusive (matches the dashboard tile)'}; admin+bots excluded`);
console.log(`today (UTC) = ${todayUtc}; elapsed-hours cutoff = ${String(hourCut).padStart(2, '0')}:00 UTC\n`);

// ── 1+2. Dashboard event ratio, full day and truncated to the same hours ────
const evRows = await q(`
  WITH batch AS (
    SELECT DISTINCT session_id AS sid FROM events
    WHERE event_name = 'batch_stack_finished' AND site_id = ? AND ts >= ?
  )
  SELECT date(e.ts / 1000, 'unixepoch') AS d,
         CAST(strftime('%H', e.ts / 1000, 'unixepoch') AS INTEGER) AS h,
         e.event_name AS ev,
         (b.sid IS NOT NULL) AS is_batch,
         COUNT(*) AS n
  FROM events e
  JOIN sessions s ON s.id = e.session_id
  LEFT JOIN batch b ON b.sid = e.session_id
  WHERE ${baseWhere}
    AND e.event_name IN ('stack_start', 'stack_finished')
    ${slice}
    ${sampleFilter}
  GROUP BY d, h, ev, is_batch
`, [SITE_ID, sinceMs, SITE_ID, sinceMs, ...sliceArgs]);

const daily = new Map();
for (const r of evRows) {
  const b = daily.get(r.d) || { d: r.d, start: 0, fin: 0, cStart: 0, cFin: 0, bStart: 0, bFin: 0 };
  const n = Number(r.n);
  if (r.is_batch) {
    // Kept out of every rate below: a batch contributes starts but can never
    // contribute a stack_finished, so folding it in only measures batch usage.
    if (r.ev === 'stack_start') b.bStart += n; else b.bFin += n;
  } else if (r.ev === 'stack_start') {
    b.start += n; if (r.h < hourCut) b.cStart += n;
  } else {
    b.fin += n; if (r.h < hourCut) b.cFin += n;
  }
  daily.set(r.d, b);
}
const dayList = [...daily.values()].sort((a, b) => a.d.localeCompare(b.d));

console.log('── 1. Dashboard metric: stack_finished ÷ stack_start (event counts), batch sessions excluded');
console.log('day'.padEnd(12) + 'starts'.padStart(8) + 'finished'.padStart(10) + 'conv'.padStart(9) +
  '   |' + 'starts'.padStart(8) + 'finished'.padStart(10) + 'conv'.padStart(9) +
  '   |' + 'batch'.padStart(8) + '   (mid cols = truncated to same hours)');
let batchTotal = 0;
for (const b of dayList) {
  batchTotal += b.bStart;
  const mark = b.d === todayUtc ? ' <- today (partial)' : '';
  console.log(String(b.d).padEnd(12) + String(b.start).padStart(8) + String(b.fin).padStart(10) +
    pct(b.fin, b.start).padStart(9) + '   |' +
    String(b.cStart).padStart(8) + String(b.cFin).padStart(10) + pct(b.cFin, b.cStart).padStart(9) +
    '   |' + String(b.bStart || '').padStart(8) + mark);
}
if (batchTotal) {
  console.log(`\nNOTE: ${batchTotal} stack_start events in this window came from batch-mode sessions and are`);
  console.log('excluded above. The dashboard tile DOES count them, and they can never produce a');
  console.log('stack_finished, so the tile reads lower than the numbers here on any day with a batch.');
}

// ── 3. Significance of today vs the pooled prior days, like-for-like ────────
const today = daily.get(todayUtc) || { cStart: 0, cFin: 0, start: 0, fin: 0 };
const prior = dayList.filter(b => b.d !== todayUtc)
  .reduce((a, b) => ({ cStart: a.cStart + b.cStart, cFin: a.cFin + b.cFin }), { cStart: 0, cFin: 0 });

console.log('\n── 2. Today vs pooled prior days (same elapsed-hours window)');
console.log(`prior ${dayList.length - 1} days : ${prior.cFin}/${prior.cStart} = ${pct(prior.cFin, prior.cStart)}`);
console.log(`today          : ${today.cFin}/${today.cStart} = ${pct(today.cFin, today.cStart)}`);
const p = twoProportionPValue(prior.cFin, prior.cStart, today.cFin, today.cStart);
const ci = diffConfidenceInterval(prior.cFin, prior.cStart, today.cFin, today.cStart);
if (p == null || !ci) {
  console.log('verdict        : not enough data to test');
} else {
  console.log(`difference     : ${pp(ci.diff)}  (95% CI ${pp(ci.lo)} .. ${pp(ci.hi)})`);
  console.log(`p-value        : ${p.toFixed(3)}`);
  const crossesZero = ci.lo <= 0 && ci.hi >= 0;
  console.log(`verdict        : ${p < 0.05 && !crossesZero
    ? 'SIGNIFICANT at 95% — the drop is unlikely to be chance'
    : 'NOT significant — consistent with normal day-to-day variance at this volume'}`);
  // Smallest drop this sample size could have detected, so "no signal" is not
  // confused with "no problem".
  const se = ci.se;
  console.log(`detectable     : this n could only resolve a drop of ~${(1.96 * se * 100).toFixed(1)}pp or larger`);
}

// ── 4. Job-level outcome mix per day ────────────────────────────────────────
const jobRows = await q(`
  WITH batch AS (
    SELECT DISTINCT session_id AS sid FROM events
    WHERE event_name = 'batch_stack_finished' AND site_id = ? AND ts >= ?
  ),
  starts AS (
    SELECT e.session_id AS sid, e.ts AS start_ts,
           ${JOB_ID_COL},
           date(e.ts / 1000, 'unixepoch') AS d,
           json_extract(e.props_json, '$.reader')    AS reader,
           json_extract(e.props_json, '$.file_type') AS file_type,
           json_extract(e.props_json, '$.gpu_enabled') AS gpu,
           s.ua_browser AS browser
    FROM events e JOIN sessions s ON s.id = e.session_id
    WHERE ${baseWhere}
      AND e.event_name = 'stack_start'
      AND e.session_id NOT IN (SELECT sid FROM batch)
      AND CAST(strftime('%H', e.ts / 1000, 'unixepoch') AS INTEGER) < ?
      ${slice}
      ${sampleFilter}
  )
  SELECT st.d, st.reader, st.file_type, st.gpu, st.browser,
    ${fellBackSql()} AS fell_back,
    ${terminalSql()} AS terminal,
    ${propOfSql('reason', ['stack_failed'])} AS fail_reason,
    ${propOfSql('last_step', ['stack_failed', 'stack_cancelled'])} AS last_step
  FROM starts st
`, [SITE_ID, sinceMs, SITE_ID, sinceMs, hourCut, ...sliceArgs]);

const outcomeOf = (r) => {
  const t = r.terminal || 'silent';
  if (t === 'stack_finished') return r.fell_back ? 'after_fb' : 'success';
  if (t === 'stack_failed') return 'failed';
  if (t === 'stack_cancelled') return 'cancelled';
  return 'silent';
};
const jobDaily = new Map();
for (const r of jobRows) {
  const b = jobDaily.get(r.d) || { d: r.d, total: 0, success: 0, after_fb: 0, failed: 0, cancelled: 0, silent: 0 };
  b.total++; b[outcomeOf(r)]++;
  jobDaily.set(r.d, b);
}
console.log('\n── 3. Job-level outcome mix (one row per stack_start, same hour window)');
console.log('day'.padEnd(12) + 'jobs'.padStart(6) + 'success'.padStart(10) + 'after_fb'.padStart(10) +
  'failed'.padStart(9) + 'cancel'.padStart(9) + 'silent'.padStart(9));
for (const b of [...jobDaily.values()].sort((a, x) => a.d.localeCompare(x.d))) {
  console.log(String(b.d).padEnd(12) + String(b.total).padStart(6) +
    pct(b.success, b.total).padStart(10) + pct(b.after_fb, b.total).padStart(10) +
    pct(b.failed, b.total).padStart(9) + pct(b.cancelled, b.total).padStart(9) +
    pct(b.silent, b.total).padStart(9) + (b.d === todayUtc ? '  <- today' : ''));
}

// ── 5. Input-mix diff: did users change, or did we? ─────────────────────────
const todayJobs = jobRows.filter(r => r.d === todayUtc);
const priorJobs = jobRows.filter(r => r.d !== todayUtc);
function mixDiff(title, keyFn) {
  const tally = (rows) => { const m = new Map(); for (const r of rows) { const k = keyFn(r) ?? '(null)'; m.set(k, (m.get(k) || 0) + 1); } return m; };
  const tm = tally(todayJobs), pm = tally(priorJobs);
  const keys = [...new Set([...tm.keys(), ...pm.keys()])]
    .sort((a, b) => (tm.get(b) || 0) - (tm.get(a) || 0));
  console.log(`\n   ${title}`);
  console.log('   ' + 'value'.padEnd(30) + 'today'.padStart(14) + 'prior days'.padStart(16) + 'shift'.padStart(10));
  for (const k of keys) {
    const tn = tm.get(k) || 0, pn = pm.get(k) || 0;
    const ts = todayJobs.length ? tn / todayJobs.length : 0;
    const ps = priorJobs.length ? pn / priorJobs.length : 0;
    console.log('   ' + String(k).slice(0, 29).padEnd(30) +
      `${tn} (${(ts * 100).toFixed(0)}%)`.padStart(14) +
      `${pn} (${(ps * 100).toFixed(0)}%)`.padStart(16) + pp(ts - ps).padStart(10));
  }
}
console.log('\n── 4. Input mix, today vs prior days (a shift here is a user-mix change, not a regression)');
mixDiff('by reader', r => r.reader);
mixDiff('by file_type', r => r.file_type);
mixDiff('by browser', r => r.browser);
mixDiff('by gpu_enabled', r => r.gpu);

// ── 6. Where today's non-successes died ─────────────────────────────────────
function lossClusters(title, rows) {
  const m = new Map();
  for (const r of rows) {
    const o = outcomeOf(r);
    if (o === 'success' || o === 'after_fb') continue;
    const k = `${o} | ${r.reader ?? '?'} | ${r.file_type ?? '?'} | ${r.fail_reason ?? '—'} | ${r.last_step ?? '—'}`;
    m.set(k, (m.get(k) || 0) + 1);
  }
  console.log(`\n   ${title} (n=${[...m.values()].reduce((a, b) => a + b, 0)})`);
  if (!m.size) { console.log('   (none)'); return; }
  for (const [k, n] of [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
    console.log('   ' + String(n).padStart(4) + '  ' + k);
  }
}
console.log('\n── 5. Where the non-successes died  [outcome | reader | file_type | reason | last_step]');
lossClusters('today', todayJobs);
lossClusters('prior days (for comparison)', priorJobs);

console.log('');

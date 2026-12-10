// Report: mediabunny success rate by OS, browser, and OS × browser.
// Answers "on which platform does mediabunny work / always fail?".
//
// Success = stack_finished AND NOT fell_back (real mediabunny success, not an
// ffmpeg-rescue). Device/OS/browser come from sessions.ua_* (server-parsed at
// ingest); never bucket from props.is_mobile — it's null on stack_start.
//
// Usage: cd gallery-api && node --env-file=.env scripts/mediabunny-by-platform.mjs [days]
import { createClient } from '@libsql/client';
import { terminalSql, JOB_ID_COL } from './lib/stack-outcome.mjs';

const url = process.env.ANALYTICS_DB_URL;
const authToken = process.env.ANALYTICS_DB_TOKEN;
if (!url) { console.error('ANALYTICS_DB_URL not set'); process.exit(1); }

const days = Number(process.argv[2] || 7);
const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000;
// Own-footage only by default. See mediabunny-outcomes.mjs for rationale.
const includeSamples = process.argv.includes('--include-samples');

const db = createClient({ url, authToken });
async function q(sql, args = []) { return (await db.execute({ sql, args })).rows; }
function pct(n, total) { return total ? ((n / total) * 100).toFixed(1) + '%' : '—'; }

// One row per mediabunny stack_start with terminal-event + fallback flag +
// device/os/browser labels from the sessions row.
const ownFootageFilter = includeSamples ? '' : `
      AND NOT EXISTS(
        SELECT 1 FROM events ts_ev
        WHERE ts_ev.session_id = e.session_id
          AND ts_ev.event_name = 'try_sample'
      )`;

const rows = await q(`
  WITH starts AS (
    SELECT
      e.id           AS start_id,
      e.session_id   AS sid,
      ${JOB_ID_COL},
      e.ts           AS start_ts,
      COALESCE(s.ua_os, '?')      AS os,
      COALESCE(s.ua_browser, '?') AS browser,
      COALESCE(s.ua_device, '?')  AS device
    FROM events e
    JOIN sessions s ON s.id = e.session_id
    WHERE e.event_name = 'stack_start'
      AND e.ts >= ?
      AND e.site_id = 'eise-prod'
      AND COALESCE(e.role, '') != 'admin'
      AND e.bot IS NULL
      AND json_extract(e.props_json, '$.file_type') = 'video'
      AND json_extract(e.props_json, '$.reader') = 'mediabunny'
      ${ownFootageFilter}
  )
  SELECT
    s.os, s.browser, s.device,
    EXISTS(
      SELECT 1 FROM events x
      WHERE x.session_id = s.sid AND x.ts >= s.start_ts
        AND x.event_name = 'stack_reader_fallback'
        AND json_extract(x.props_json, '$.from') = 'mediabunny'
        AND json_extract(x.props_json, '$.stack_job_id') = s.job_id
    ) AS fell_back,
    ${terminalSql('s')} AS terminal
  FROM starts s
`, [sinceMs]);

function bucket(rows, keyFn) {
  const m = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    const b = m.get(k) || { key: k, total: 0, success: 0, after_fb: 0, fallback: 0, silent: 0, cancelled: 0, failed: 0 };
    b.total++;
    const term = r.terminal || 'silent';
    if (r.fell_back) b.fallback++;
    if (!r.fell_back && term === 'stack_finished') b.success++;
    if ( r.fell_back && term === 'stack_finished') b.after_fb++;
    if (term === 'silent') b.silent++;
    if (term === 'stack_cancelled') b.cancelled++;
    if (term === 'stack_failed')    b.failed++;
    m.set(k, b);
  }
  return [...m.values()].sort((a, b) => b.total - a.total);
}

function printTable(title, buckets, keyPad = 24) {
  console.log('');
  console.log('== ' + title + ' ==');
  console.log('key'.padEnd(keyPad) +
    'n'.padStart(5) +
    'success'.padStart(10) +
    'after_fb'.padStart(10) +
    'fallback'.padStart(10) +
    'silent'.padStart(9) +
    'cancel'.padStart(9) +
    'failed'.padStart(9));
  for (const b of buckets) {
    console.log(String(b.key).padEnd(keyPad) +
      String(b.total).padStart(5) +
      pct(b.success, b.total).padStart(10) +
      pct(b.after_fb, b.total).padStart(10) +
      pct(b.fallback, b.total).padStart(10) +
      pct(b.silent, b.total).padStart(9) +
      pct(b.cancelled, b.total).padStart(9) +
      pct(b.failed, b.total).padStart(9));
  }
}

console.log(`\n=== Mediabunny by platform — last ${days} days (n=${rows.length}) ${includeSamples ? '(sample-inclusive)' : '(own-footage only)'} ===`);

printTable('By OS', bucket(rows, r => r.os), 12);
printTable('By browser (all)', bucket(rows, r => r.browser), 12);
printTable('By OS × browser (top 12 by volume)', bucket(rows, r => r.os + ' / ' + r.browser).slice(0, 12), 24);

// Zero-success surfaces (any bucket with n ≥ some threshold and 0 successes).
// These are the "always fails" clusters.
console.log('');
console.log('== Zero-success surfaces (n ≥ 5, real success = 0) ==');
const allBuckets = bucket(rows, r => r.os + ' / ' + r.browser);
const zeros = allBuckets.filter(b => b.total >= 5 && b.success === 0);
if (!zeros.length) {
  console.log('  (none — every OS×browser with n≥5 has at least 1 real success)');
} else {
  for (const b of zeros) {
    console.log('  ' + String(b.key).padEnd(24) + 'n=' + String(b.total).padStart(4) +
      '  fallback=' + pct(b.fallback, b.total).padEnd(6) +
      '  silent=' + pct(b.silent, b.total));
  }
}

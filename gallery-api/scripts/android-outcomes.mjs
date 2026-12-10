// Overall stack outcome by OS for own-footage jobs (all readers), last 30 days.
// Numbers are % of stack_start attempts that terminated in each state.
import { createClient } from '@libsql/client';
import { terminalSql, JOB_ID_COL } from './lib/stack-outcome.mjs';
const url = process.env.ANALYTICS_DB_URL;
const authToken = process.env.ANALYTICS_DB_TOKEN;
if (!url) { console.error('ANALYTICS_DB_URL not set'); process.exit(1); }
const days = Number(process.argv[2] || 30);
const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000;
const db = createClient({ url, authToken });
async function q(sql, args = []) { return (await db.execute({ sql, args })).rows; }
function pct(n, total) { return total ? ((n / total) * 100).toFixed(1) + '%' : '—'; }

const rows = await q(`
  WITH starts AS (
    SELECT
      e.id AS start_id,
      e.session_id AS sid,
      ${JOB_ID_COL},
      e.ts AS start_ts,
      COALESCE(s.ua_os, '?') AS os,
      COALESCE(s.ua_browser, '?') AS browser,
      json_extract(e.props_json, '$.file_type') AS file_type,
      json_extract(e.props_json, '$.reader') AS reader
    FROM events e
    JOIN sessions s ON s.id = e.session_id
    WHERE e.event_name = 'stack_start'
      AND e.ts >= ?
      AND e.site_id = 'eise-prod'
      AND COALESCE(e.role, '') != 'admin'
      AND e.bot IS NULL
      AND NOT EXISTS(
        SELECT 1 FROM events ts_ev
        WHERE ts_ev.session_id = e.session_id AND ts_ev.event_name = 'try_sample'
      )
  )
  SELECT
    s.os, s.browser, s.file_type, s.reader,
    ${terminalSql('s')} AS terminal
  FROM starts s
`, [sinceMs]);

function bucket(rows, keyFn) {
  const m = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    const b = m.get(k) || { key: k, n: 0, finished: 0, failed: 0, cancelled: 0, silent: 0 };
    b.n++;
    const t = r.terminal || 'silent';
    if (t === 'stack_finished') b.finished++;
    else if (t === 'stack_failed') b.failed++;
    else if (t === 'stack_cancelled') b.cancelled++;
    else b.silent++;
    m.set(k, b);
  }
  return [...m.values()].sort((a, b) => b.n - a.n);
}

function printTable(title, buckets, pad = 24) {
  console.log('\n== ' + title + ' ==');
  console.log('key'.padEnd(pad) + 'n'.padStart(6) + 'finished'.padStart(10) + 'failed'.padStart(9) + 'cancel'.padStart(9) + 'silent'.padStart(9));
  for (const b of buckets) {
    console.log(String(b.key).padEnd(pad) + String(b.n).padStart(6) + pct(b.finished, b.n).padStart(10) + pct(b.failed, b.n).padStart(9) + pct(b.cancelled, b.n).padStart(9) + pct(b.silent, b.n).padStart(9));
  }
}

console.log(`=== All-reader stack outcomes — last ${days} days (n=${rows.length}) (own-footage only) ===`);
printTable('By OS', bucket(rows, r => r.os), 12);
printTable('Android by file_type × reader', bucket(rows.filter(r => r.os === 'Android'), r => `${r.file_type} / ${r.reader}`), 24);
printTable('Android by browser', bucket(rows.filter(r => r.os === 'Android'), r => r.browser), 12);

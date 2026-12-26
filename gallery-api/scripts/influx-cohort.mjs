// When a sky event dumps a wave of casual visitors on the site, do they get a
// stack out of it? Splits a date window by device/OS and reports the funnel
// pageview -> stack_start -> stack_finished, plus the input they brought.
//
// The audience a "moon" search sends is not the audience a SER file comes
// from: phone handheld or phone-through-an-eyepiece, not a planetary camera.
// This script is how you tell those two apart in the data instead of guessing.
//
// Usage: cd gallery-api && node --env-file=.env scripts/influx-cohort.mjs <start> <end> [baselineStart baselineEnd]
import { openAnalyticsDb } from './lib/db.mjs';

const { q } = openAnalyticsDb();
const [start, end, bStart, bEnd] = process.argv.slice(2);
if (!start || !end) { console.error('Usage: influx-cohort.mjs <start> <end> [baselineStart baselineEnd]'); process.exit(1); }

const OWN = `s.site_id='eise-prod' AND COALESCE(s.role,'')!='admin' AND s.bot IS NULL`;

async function funnel(a, b, label) {
  const rows = await q(`
    SELECT COALESCE(s.ua_device,'?') AS device, COALESCE(s.ua_os,'?') AS os,
      COUNT(DISTINCT s.id) AS sessions,
      COUNT(DISTINCT CASE WHEN e.event_name='stack_start'    THEN s.id END) AS started,
      COUNT(DISTINCT CASE WHEN e.event_name='stack_finished' THEN s.id END) AS finished,
      COUNT(DISTINCT CASE WHEN e.event_name='stack_failed'   THEN s.id END) AS failed,
      COUNT(DISTINCT CASE WHEN e.event_name='export'         THEN s.id END) AS exported
    FROM sessions s LEFT JOIN events e ON e.session_id=s.id
    WHERE ${OWN} AND date(s.first_ts/1000,'unixepoch') BETWEEN ? AND ?
    GROUP BY device, os HAVING sessions>=5 ORDER BY sessions DESC
  `, [a, b]);
  const pc = (n, d) => d ? ((n / d) * 100).toFixed(0) + '%' : '-';
  console.log(`\n=== ${label}: ${a} -> ${b} ===`);
  console.log('device   os            sessions  started  start%  finished  fin/start  exported');
  console.log('-'.repeat(82));
  let T = { sessions: 0, started: 0, finished: 0, exported: 0 };
  for (const r of rows) {
    for (const k of Object.keys(T)) T[k] += r[k];
    console.log(`${r.device.padEnd(8)} ${r.os.padEnd(12)} ${String(r.sessions).padStart(9)} ${String(r.started).padStart(8)} ${pc(r.started, r.sessions).padStart(7)} ${String(r.finished).padStart(9)} ${pc(r.finished, r.started).padStart(10)} ${String(r.exported).padStart(9)}`);
  }
  console.log(`${'ALL'.padEnd(21)} ${String(T.sessions).padStart(9)} ${String(T.started).padStart(8)} ${pc(T.started, T.sessions).padStart(7)} ${String(T.finished).padStart(9)} ${pc(T.finished, T.started).padStart(10)} ${String(T.exported).padStart(9)}`);
  return T;
}

const now = await funnel(start, end, 'WINDOW');
if (bStart && bEnd) await funnel(bStart, bEnd, 'BASELINE');

// What input did the window's mobile sessions actually bring?
const inputs = await q(`
  SELECT COALESCE(json_extract(e.props_json,'$.file_type'),'?') AS file_type,
         COALESCE(json_extract(e.props_json,'$.reader'),'?')    AS reader,
         COUNT(*) AS starts,
         SUM(CASE WHEN EXISTS(SELECT 1 FROM events f WHERE f.session_id=e.session_id
             AND f.event_name='stack_finished'
             AND json_extract(f.props_json,'$.stack_job_id')=json_extract(e.props_json,'$.stack_job_id')) THEN 1 ELSE 0 END) AS finished
  FROM events e JOIN sessions s ON s.id=e.session_id
  WHERE e.event_name='stack_start' AND ${OWN} AND s.ua_device='mobile'
    AND date(e.ts/1000,'unixepoch') BETWEEN ? AND ?
  GROUP BY file_type, reader ORDER BY starts DESC
`, [start, end]);
console.log(`\n=== What MOBILE brought, ${start} -> ${end} (per stack_job_id) ===`);
console.log('file_type  reader        starts  finished   rate');
console.log('-'.repeat(52));
for (const r of inputs) console.log(`${r.file_type.padEnd(10)} ${r.reader.padEnd(12)} ${String(r.starts).padStart(7)} ${String(r.finished).padStart(9)} ${(r.starts ? ((r.finished / r.starts) * 100).toFixed(0) + '%' : '-').padStart(6)}`);

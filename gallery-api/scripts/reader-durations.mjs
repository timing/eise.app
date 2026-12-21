// Report: how LONG does a successful stack take, per reader path?
//
// The conversion numbers say which paths finish. This says what finishing
// costs in wall-clock, which is the other half of "is this worth fixing" when
// a change makes successes faster rather than more numerous.
//
// Duration source: stack_finished.ts - stack_start.ts, joined on stack_job_id.
// NOT ms_since_start, which is null on stack_finished (the trace fields are
// only populated on the watchdog/cancel paths). The clock therefore starts at
// stack_start, so a job that fell back INCLUDES its failed mediabunny attempt,
// which is exactly what the user sat through.
//
// Usage:
//   cd gallery-api && node --env-file=.env scripts/reader-durations.mjs [days]
import { createClient } from '@libsql/client';

const url = process.env.ANALYTICS_DB_URL;
if (!url) { console.error('ANALYTICS_DB_URL not set'); process.exit(1); }
const db = createClient({ url, authToken: process.env.ANALYTICS_DB_TOKEN });

const days = Number(process.argv[2] || 30);
const sinceMs = Date.now() - days * 86400_000;
const q = async (sql, args = []) => (await db.execute({ sql, args })).rows;

const rows = await q(`
  SELECT
    COALESCE(json_extract(f.props_json,'$.reader'),'?')    AS reader,
    COALESCE(json_extract(f.props_json,'$.file_type'),'?') AS file_type,
    COALESCE(ss.ua_device,'?')                             AS device,
    (f.ts - st.ts)                                         AS ms,
    EXISTS(
      SELECT 1 FROM events x
      WHERE x.event_name='stack_reader_fallback'
        AND x.session_id=f.session_id
        AND json_extract(x.props_json,'$.stack_job_id')=json_extract(f.props_json,'$.stack_job_id')
        AND json_extract(x.props_json,'$.to')='ffmpeg'
    ) AS fell_back
  FROM events f
  JOIN events st ON st.event_name='stack_start'
       AND st.session_id=f.session_id
       AND json_extract(st.props_json,'$.stack_job_id')=json_extract(f.props_json,'$.stack_job_id')
  JOIN sessions ss ON ss.id=f.session_id
  WHERE f.event_name='stack_finished' AND f.ts >= ?
    AND f.site_id='eise-prod' AND COALESCE(f.role,'')!='admin' AND f.bot IS NULL
    AND NOT EXISTS(SELECT 1 FROM events t WHERE t.session_id=f.session_id AND t.event_name='try_sample')
`, [sinceMs]);

const pctl = (arr, p) => { if (!arr.length) return null; const a = [...arr].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(p * a.length))]; };
const fmt = (ms) => ms == null ? '   n/a' : ms >= 60000 ? `${(ms / 60000).toFixed(1)}m` : `${(ms / 1000).toFixed(0)}s`;

function report(title, groups) {
  console.log(`\n=== ${title} ===`);
  console.log(`  ${'group'.padEnd(34)} ${'n'.padStart(5)}  ${'p50'.padStart(7)} ${'p75'.padStart(7)} ${'p90'.padStart(7)}`);
  for (const [k, v] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
    if (v.length < 5) continue;
    console.log(`  ${k.padEnd(34)} ${String(v.length).padStart(5)}  ${fmt(pctl(v, 0.5)).padStart(7)} ${fmt(pctl(v, 0.75)).padStart(7)} ${fmt(pctl(v, 0.9)).padStart(7)}`);
  }
}

const byReader = new Map();
for (const r of rows) {
  if (!(r.ms > 0) || r.ms > 4 * 3600_000) continue; // drop impossible clocks
  const k = `${r.reader}/${r.file_type}/${r.device}`;
  if (!byReader.has(k)) byReader.set(k, []);
  byReader.get(k).push(r.ms);
}
report(`Time to stack_finished, by reader (last ${days}d, own footage)`, byReader);

// The one true A/B here: same reader label, desktop video, with vs without a
// fallback. Both ran the same mediabunny probe; one then paid for ffmpeg.
const fb = new Map();
for (const r of rows) {
  if (!(r.ms > 0) || r.ms > 4 * 3600_000) continue;
  if (r.file_type !== 'video' || r.device !== 'desktop') continue;
  const k = r.fell_back ? 'desktop video, fell back to ffmpeg' : 'desktop video, mediabunny only';
  if (!fb.has(k)) fb.set(k, []);
  fb.get(k).push(r.ms);
}
report('Desktop video: cost of the fallback', fb);

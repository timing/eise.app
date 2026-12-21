// Report: does the desktop app need the mediabunny -> ffmpeg fallback less
// often than the browser does?
//
// If it does, that is a concrete, honest argument for promoting the download.
// If it does not, promoting it on decoder grounds would be a claim we cannot
// back, and the download pitch has to rest on something else.
//
// TWO THINGS TO KEEP STRAIGHT:
//   1. Electron beacons to its own site_id ('eise-electron', beacon.js:12), so
//      every eise-prod query excludes it. Compare like for like: desktop only.
//   2. ffmpeg-WASM was DEAD in Electron until 2026-12-09 (no SharedArrayBuffer
//      under app://, see the electron-ffmpeg memory note). Any window that
//      reaches back before then measures that bug, not decoder capability.
//      Hence the --since-fix split.
//
// Usage:
//   cd gallery-api && node --env-file=.env scripts/electron-fallback-compare.mjs [days]
import { createClient } from '@libsql/client';

const url = process.env.ANALYTICS_DB_URL;
if (!url) { console.error('ANALYTICS_DB_URL not set'); process.exit(1); }
const db = createClient({ url, authToken: process.env.ANALYTICS_DB_TOKEN });
const q = async (sql, args = []) => (await db.execute({ sql, args })).rows;

const days = Number(process.argv[2] || 30);
const FIX_TS = Date.parse('2026-12-10T00:00:00Z'); // day after the SAB flag release

async function window_(label, sinceMs, sites) {
  console.log(`\n=== ${label} ===`);
  console.log(`  ${'site / device'.padEnd(28)} ${'video jobs'.padStart(10)} ${'fell back'.padStart(10)} ${'rate'.padStart(8)} ${'finished'.padStart(9)}`);
  for (const site of sites) {
    const rows = await q(`
      SELECT
        COALESCE(ss.ua_device,'?') AS device,
        json_extract(e.props_json,'$.stack_job_id') AS job,
        e.session_id AS sid,
        EXISTS(
          SELECT 1 FROM events f
          WHERE f.event_name='stack_reader_fallback' AND f.session_id=e.session_id
            AND json_extract(f.props_json,'$.stack_job_id')=json_extract(e.props_json,'$.stack_job_id')
            AND json_extract(f.props_json,'$.to')='ffmpeg'
        ) AS fell_back,
        EXISTS(
          SELECT 1 FROM events x
          WHERE x.event_name='stack_finished' AND x.session_id=e.session_id
            AND json_extract(x.props_json,'$.stack_job_id')=json_extract(e.props_json,'$.stack_job_id')
        ) AS finished
      FROM events e
      JOIN sessions ss ON ss.id=e.session_id
      WHERE e.event_name='stack_start' AND e.ts >= ?
        AND e.site_id=?
        AND json_extract(e.props_json,'$.file_type')='video'
        AND COALESCE(e.role,'')!='admin' AND e.bot IS NULL
        AND NOT EXISTS(SELECT 1 FROM events t WHERE t.session_id=e.session_id AND t.event_name='try_sample')
    `, [sinceMs, site]);
    const desktop = rows.filter(r => r.device === 'desktop');
    for (const [name, set] of [[`${site} / desktop`, desktop]]) {
      if (!set.length) { console.log(`  ${name.padEnd(28)} ${String(0).padStart(10)}`); continue; }
      const fb = set.filter(r => r.fell_back).length;
      const fin = set.filter(r => r.finished).length;
      console.log(`  ${name.padEnd(28)} ${String(set.length).padStart(10)} ${String(fb).padStart(10)} ${(100 * fb / set.length).toFixed(1).padStart(7)}% ${(100 * fin / set.length).toFixed(1).padStart(8)}%`);
    }
  }
}

await window_(`Last ${days}d (spans the Electron SharedArrayBuffer bug - NOT comparable)`,
  Date.now() - days * 86400_000, ['eise-prod', 'eise-electron']);
await window_(`Since 2026-12-10 only (after the SAB flag shipped)`,
  FIX_TS, ['eise-prod', 'eise-electron']);

console.log(`\n=== Electron fallback fail_stage mix, since the fix ===`);
const stages = await q(`
  SELECT COALESCE(json_extract(e.props_json,'$.fail_stage'),'?') AS stage,
         COALESCE(json_extract(e.props_json,'$.to'),'?') AS dest,
         COUNT(*) n
  FROM events e
  WHERE e.event_name='stack_reader_fallback' AND e.ts >= ? AND e.site_id='eise-electron'
    AND COALESCE(e.role,'')!='admin' AND e.bot IS NULL
  GROUP BY stage, dest ORDER BY n DESC
`, [FIX_TS]);
if (!stages.length) console.log('  none recorded.');
for (const r of stages) console.log(`  n=${String(r.n).padStart(4)}  stage=${r.stage.padEnd(18)} to=${r.dest}`);

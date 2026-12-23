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
import { openAnalyticsDb } from './lib/db.mjs';

const { db, q, qAll } = openAnalyticsDb();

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

// Sizing question for any Windows-specific native-decode work: how much of
// the desktop-app population is even on Windows? If Electron skews macOS, a
// Windows-only native path serves a small slice of an already small site.
console.log(`\n=== Electron video jobs by OS, since the fix ===`);
const byOs = await q(`
  SELECT COALESCE(ss.ua_os,'?') AS os, COUNT(*) n,
    SUM(CASE WHEN EXISTS(
      SELECT 1 FROM events f WHERE f.event_name='stack_reader_fallback'
        AND f.session_id=e.session_id
        AND json_extract(f.props_json,'$.stack_job_id')=json_extract(e.props_json,'$.stack_job_id')
        AND json_extract(f.props_json,'$.to')='ffmpeg') THEN 1 ELSE 0 END) fb
  FROM events e JOIN sessions ss ON ss.id=e.session_id
  WHERE e.event_name='stack_start' AND e.ts >= ? AND e.site_id='eise-electron'
    AND json_extract(e.props_json,'$.file_type')='video'
    AND COALESCE(e.role,'')!='admin' AND e.bot IS NULL
  GROUP BY os ORDER BY n DESC
`, [FIX_TS]);
for (const r of byOs) {
  console.log(`  ${String(r.os).padEnd(10)} ${String(r.n).padStart(4)} video jobs   fell back ${r.fb} (${(100 * r.fb / r.n).toFixed(0)}%)`);
}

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

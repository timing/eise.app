// "no compact target detected" is the largest single stack_failed cluster on
// the site. The error text itself names the Moon and tells people to enable
// Surface mode, which means every one of these is a person who pointed the
// app at a lunar/solar closeup with Planet mode on.
//
// This script answers the two things the error count alone cannot:
//   1. What were those sessions actually shooting (filename evidence)?
//   2. Did they recover in the same session, or did they leave?
//
// Surface mode is NOT a tracked prop, so filename classification is the only
// available evidence. Treat the lunar share as a floor: most people never
// rename a file, so IMG_1234.JPG is unclassifiable, not non-lunar.
//
// Usage: cd gallery-api && node --env-file=.env scripts/surface-mode-misses.mjs [days]
import { openAnalyticsDb } from './lib/db.mjs';

const { q } = openAnalyticsDb();

const days = Number(process.argv[2] || 30);
const sinceMs = Date.now() - days * 864e5;

const OWN = `
  e.site_id='eise-prod'
  AND COALESCE(e.role,'')!='admin'
  AND e.bot IS NULL
  AND NOT EXISTS(SELECT 1 FROM events se WHERE se.session_id=e.session_id AND se.event_name='try_sample')
`;
const MISS = `(
  json_extract(e.props_json,'$.reason') LIKE '%no compact target detected%'
  OR json_extract(e.props_json,'$.reason') LIKE '%No planet or moon detected%'
)`;

const LUNAR = /moon|luna|lune|mond|crater|tycho|copernicus|clavius|plato\b|mare\b/i;
const SOLAR = /\bsol\b|solar|\bsun\b|sunspot|halpha|h-alpha|prominence/i;
const PLANET = /jupiter|jup\b|saturn|\bsat[-_]|mars\b|venus|mercury|uranus|neptune/i;

const byPath = await q(`
  SELECT COALESCE(json_extract(e.props_json,'$.reader'),'?')    AS reader,
         COALESCE(json_extract(e.props_json,'$.file_type'),'?') AS file_type,
         COUNT(*) AS n, COUNT(DISTINCT e.session_id) AS sessions
  FROM events e
  WHERE e.event_name='stack_failed' AND e.ts>=? AND ${OWN} AND ${MISS}
  GROUP BY reader, file_type ORDER BY n DESC
`, [sinceMs]);
const total = byPath.reduce((a, r) => a + r.n, 0);

console.log(`\n=== "no target detected" failures, last ${days}d ===`);
console.log('reader       file_type      n  sessions');
console.log('-'.repeat(44));
for (const r of byPath) console.log(`${r.reader.padEnd(12)} ${r.file_type.padEnd(9)} ${String(r.n).padStart(5)} ${String(r.sessions).padStart(9)}`);
console.log(`${'TOTAL'.padEnd(22)} ${String(total).padStart(5)}`);

const names = await q(`
  WITH miss AS (
    SELECT DISTINCT e.session_id AS sid
    FROM events e
    WHERE e.event_name='stack_failed' AND e.ts>=? AND ${OWN} AND ${MISS}
  )
  SELECT m.sid, json_extract(e.props_json,'$.filename') AS filename
  FROM miss m JOIN events e ON e.session_id=m.sid
  WHERE e.event_name IN ('stack_start','post_open','post_failed')
    AND json_extract(e.props_json,'$.filename') IS NOT NULL
`, [sinceMs]);

const perSession = new Map();
for (const r of names) {
  if (!perSession.has(r.sid)) perSession.set(r.sid, new Set());
  perSession.get(r.sid).add(r.filename);
}
const tally = { lunar: 0, solar: 0, planet: 0, unnamed: 0 };
const lunarNames = [];
for (const [, files] of perSession) {
  const all = [...files].join(' | ');
  if (LUNAR.test(all)) { tally.lunar++; lunarNames.push(all.slice(0, 70)); }
  else if (SOLAR.test(all)) tally.solar++;
  else if (PLANET.test(all)) tally.planet++;
  else tally.unnamed++;
}
const n = perSession.size;
const pc = (v) => n ? ((v / n) * 100).toFixed(0) + '%' : '-';
const classifiable = tally.lunar + tally.solar + tally.planet;
console.log(`\n=== What those sessions named (${n} sessions revealed a filename) ===`);
console.log(`  lunar       ${String(tally.lunar).padStart(4)}  ${pc(tally.lunar)}`);
console.log(`  solar       ${String(tally.solar).padStart(4)}  ${pc(tally.solar)}`);
console.log(`  planet      ${String(tally.planet).padStart(4)}  ${pc(tally.planet)}  <- NOT a surface-mode miss`);
console.log(`  unnamed     ${String(tally.unnamed).padStart(4)}  ${pc(tally.unnamed)}  <- camera defaults, unclassifiable`);
console.log(`\n  lunar+solar share of CLASSIFIABLE sessions: ${classifiable ? (((tally.lunar + tally.solar) / classifiable) * 100).toFixed(0) + '%' : '-'}`);
console.log('\n  sample lunar-named sessions that hit this failure:');
for (const s of lunarNames.slice(0, 12)) console.log(`    ${s}`);

const recovery = await q(`
  WITH miss AS (
    SELECT e.session_id AS sid, MIN(e.ts) AS miss_ts
    FROM events e
    WHERE e.event_name='stack_failed' AND e.ts>=? AND ${OWN} AND ${MISS}
    GROUP BY e.session_id
  )
  SELECT m.sid,
         SUM(CASE WHEN e.event_name='stack_finished' AND e.ts>m.miss_ts THEN 1 ELSE 0 END) AS later_finished,
         SUM(CASE WHEN e.event_name='stack_start'    AND e.ts>m.miss_ts THEN 1 ELSE 0 END) AS later_starts
  FROM miss m JOIN events e ON e.session_id=m.sid
  GROUP BY m.sid
`, [sinceMs]);
const retried = recovery.filter((r) => r.later_starts > 0).length;
const recovered = recovery.filter((r) => r.later_finished > 0).length;
const R = recovery.length || 1;
console.log(`\n=== Recovery after the first "no target" failure (${recovery.length} sessions) ===`);
console.log(`  tried again in the same session : ${retried} (${((retried / R) * 100).toFixed(0)}%)`);
console.log(`  ever reached stack_finished     : ${recovered} (${((recovered / R) * 100).toFixed(0)}%)`);
console.log(`  left without a stack            : ${recovery.length - recovered} (${(((recovery.length - recovered) / R) * 100).toFixed(0)}%)`);

// Daily split of named targets, for attributing traffic spikes to sky events.
//
// A supermoon, an opposition or a comet shows up here as a lunar/planetary
// share swing that a totals-only trend cannot distinguish from "more traffic".
// Pairs with scripts/start-volume-trend.mjs (volume) and the seo/ reports.
//
// Buckets are deliberately coarse: lunar, solar, planet (the other bodies),
// deep_sky/calibration lumped as deepsky, and everything else as other.
// Only events that actually carry a filename are counted, so the row totals
// are a SUBSET of stack_start volume, not the whole of it.
//
// Usage: cd gallery-api && node --env-file=.env scripts/target-daily-trend.mjs [days]
import { openAnalyticsDb } from './lib/db.mjs';

const { q } = openAnalyticsDb();

const days = Number(process.argv[2] || 21);
const sinceMs = Date.now() - days * 864e5;

const OWN = `
  e.site_id='eise-prod'
  AND COALESCE(e.role,'')!='admin'
  AND e.bot IS NULL
  AND NOT EXISTS(SELECT 1 FROM events se WHERE se.session_id=e.session_id AND se.event_name='try_sample')
`;

const BUCKETS = [
  [/moon|luna|lune|mond|crater|tycho|copernicus|clavius|plato\b|mare\b/i, 'lunar'],
  [/\bsol\b|solar|\bsun\b|sunspot|halpha|h-alpha|proto?minence/i, 'solar'],
  [/jupiter|jup\b|saturn|\bsat[-_]|mars\b|venus|mercury|uranus|neptune/i, 'planet'],
  [/\bm\s?\d{1,3}\b|ngc\s?\d|\bic\s?\d|orion|androm|nebula|galax|pleiad|^lights?[-_]|^darks?[-_]|^flats?[-_]|calibrat/i, 'deepsky'],
];
const bucket = (name) => {
  const s = String(name || '');
  for (const [re, label] of BUCKETS) if (re.test(s)) return label;
  return 'other';
};

const rows = await q(`
  SELECT date(e.ts/1000,'unixepoch') AS d,
         json_extract(e.props_json,'$.filename') AS filename
  FROM events e
  WHERE e.event_name IN ('stack_start','post_open') AND e.ts>=? AND ${OWN}
    AND json_extract(e.props_json,'$.filename') IS NOT NULL
`, [sinceMs]);

const byDay = new Map();
for (const r of rows) {
  if (!byDay.has(r.d)) byDay.set(r.d, { lunar: 0, solar: 0, planet: 0, deepsky: 0, other: 0 });
  byDay.get(r.d)[bucket(r.filename)]++;
}

console.log(`\n=== Named targets per day, last ${days}d (stack_start + post_open with a filename) ===`);
console.log('day          lunar  solar planet deepsky  other  total  lunar%');
console.log('-'.repeat(66));
for (const d of [...byDay.keys()].sort()) {
  const b = byDay.get(d);
  const total = b.lunar + b.solar + b.planet + b.deepsky + b.other;
  const p = (n) => String(n).padStart(6);
  console.log(`${d} ${p(b.lunar)}${p(b.solar)}${p(b.planet)}${p(b.deepsky)}${p(b.other)}${p(total)}  ${total ? ((b.lunar / total) * 100).toFixed(0) : 0}%`);
}

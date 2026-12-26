// How much does the automatic analysis downscale actually buy, and did it land?
//
// Run it BEFORE shipping for the baseline and AFTER for the grade. The thing to
// watch is the ANALYZE bucket going to roughly zero while STACKING stays put:
// the downscale only touches the analyze path, so a drop in both would mean
// something else changed (or traffic moved), not that the fix over-delivered.
//
// Counting sessions, not events, is the point. One person retrying a 12MP DNG
// five times is five stack_failed rows and one disappointed person, and the
// per-event number flatters the fix by about 5x.
//
// Usage: cd gallery-api && node --env-file=.env scripts/size-cap-impact.mjs [days=30]
import { openAnalyticsDb } from './lib/db.mjs';

const { q } = openAnalyticsDb();
const days = Number(process.argv[2] || 30);
const sinceMs = Date.now() - days * 864e5;

const OWN = `e.site_id='eise-prod' AND COALESCE(e.role,'')!='admin' AND e.bot IS NULL`;

// The analyze path is what chooseAnalyzeFactor/decimateBayerFrames reduce.
// webgpu_stacking.js has its own cap and is deliberately NOT in scope.
const ANALYZE = /momentsPixelBuffer|cannot analyze|too large for this mobile GPU|too large for a mobile browser|analysis buffer exceeds|boundsPixelBuffer/i;
const STACKING = /stacking\.frameBuffer|stacking\.\w+Buffer/i;

const rows = await q(`
  SELECT e.session_id AS sid,
         COALESCE(s.ua_os,'?') AS os, COALESCE(s.ua_device,'?') AS device,
         COALESCE(json_extract(e.props_json,'$.file_type'),'?') AS file_type,
         json_extract(e.props_json,'$.reason') AS reason
  FROM events e JOIN sessions s ON s.id=e.session_id
  WHERE e.event_name='stack_failed' AND e.ts>=? AND ${OWN}
    AND json_extract(e.props_json,'$.reason') IS NOT NULL
`, [sinceMs]);

const bucketOf = (r) => STACKING.test(r) ? 'stacking' : (ANALYZE.test(r) ? 'analyze' : null);

const byBucket = { analyze: new Map(), stacking: new Map() };
const eventCount = { analyze: 0, stacking: 0 };
let totalFailEvents = 0;
const allFailSessions = new Set();
for (const r of rows) {
    totalFailEvents++;
    allFailSessions.add(r.sid);
    const b = bucketOf(r.reason);
    if (!b) continue;
    eventCount[b]++;
    if (!byBucket[b].has(r.sid)) byBucket[b].set(r.sid, r);
}

// A session that hit the cap and still got a stack out does not need rescuing.
const rescuable = async (sids) => {
    if (!sids.length) return { finished: 0, stranded: 0 };
    const marks = sids.map(() => '?').join(',');
    const fin = await q(`
      SELECT DISTINCT session_id AS sid FROM events
      WHERE event_name='stack_finished' AND session_id IN (${marks})
    `, sids);
    const done = new Set(fin.map((r) => r.sid));
    return { finished: done.size, stranded: sids.length - done.size };
};

console.log(`\n=== Buffer-limit failures, last ${days}d ===`);
console.log(`all stack_failed events: ${totalFailEvents} across ${allFailSessions.size} sessions\n`);
console.log('bucket     events  sessions  of all fail sessions');
console.log('-'.repeat(54));
for (const b of ['analyze', 'stacking']) {
    const n = byBucket[b].size;
    console.log(`${b.padEnd(10)} ${String(eventCount[b]).padStart(6)} ${String(n).padStart(9)}  ${((n / (allFailSessions.size || 1)) * 100).toFixed(1)}%`);
}

const analyzeSids = [...byBucket.analyze.keys()];
const { finished, stranded } = await rescuable(analyzeSids);
console.log(`\n=== Of the ${analyzeSids.length} sessions the downscale addresses ===`);
console.log(`  got a stack anyway (retried, smaller file, gave up on one): ${finished}`);
console.log(`  left with NOTHING stacked  <- the population this rescues  : ${stranded}`);
console.log(`  events per stranded session (how much the event count flatters it): ${(eventCount.analyze / (stranded || 1)).toFixed(1)}x`);

const split = (keyFn, title) => {
    const m = new Map();
    for (const r of byBucket.analyze.values()) {
        const k = keyFn(r);
        m.set(k, (m.get(k) || 0) + 1);
    }
    console.log(`\n${title}`);
    for (const [k, v] of [...m].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
        console.log(`  ${String(k).padEnd(22)} ${String(v).padStart(4)} sessions`);
    }
};
split((r) => `${r.device}/${r.os}`, 'addressed sessions by platform');
split((r) => r.file_type, 'addressed sessions by file type');

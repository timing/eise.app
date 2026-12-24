// How far behind is the web content a desktop app is actually running?
//
// The installer and the web content update independently: the app downloads
// content, stages it, and applies it at the NEXT launch. So "how fast does a
// frontend deploy reach desktop users" is not a deploy question, it is this
// distribution. It decides how long any server-side change has to stay
// backwards compatible with old content - the upload-token grace window in
// src/uploadToken.js is sized from this number.
//
// Usage: cd gallery-api && node --env-file=.env scripts/electron-content-lag.mjs [days=30]
import { openAnalyticsDb } from './lib/db.mjs';

const days = Number(process.argv[2] || 30);
const since = Date.now() - days * 86400e3;
const { q } = openAnalyticsDb();

const rows = await q(
	`SELECT ts, json_extract(props_json,'$.content_version') cv,
	        json_extract(props_json,'$.app_version') av,
	        json_extract(props_json,'$.platform') plat
	 FROM events
	 WHERE ts >= ? AND site_id = 'eise-electron'
	   AND event_name IN ('electron_launch','electron_first_launch')`,
	[since]);

const lags = [];
let noVersion = 0;
for (const r of rows) {
	const cvMs = Date.parse(r.cv || '');
	if (!Number.isFinite(cvMs)) { noVersion++; continue; }
	lags.push((Number(r.ts) - cvMs) / 86400e3);
}
lags.sort((a, b) => a - b);
const pc = p => (lags[Math.floor(lags.length * p)] ?? NaN).toFixed(1);

console.log(`Desktop launches, last ${days}d: ${rows.length} (${noVersion} report no content_version)\n`);
console.log(`Age of the content being run, in days:`);
console.log(`  p50 ${pc(0.5)}   p75 ${pc(0.75)}   p90 ${pc(0.9)}   p95 ${pc(0.95)}   p99 ${pc(0.99)}   max ${(lags.at(-1) ?? NaN).toFixed(1)}`);

const BUCKETS = [[1, '<1d'], [3, '1-3d'], [7, '3-7d'], [14, '7-14d'], [30, '14-30d'], [60, '30-60d'], [Infinity, '60d+']];
const counts = new Map(BUCKETS.map(([, label]) => [label, 0]));
for (const lag of lags) {
	const label = BUCKETS.find(([limit]) => lag < limit)[1];
	counts.set(label, counts.get(label) + 1);
}
console.log(`\nDistribution:`);
for (const [, label] of BUCKETS) {
	const n = counts.get(label);
	if (n) console.log(`  ${label.padEnd(8)} ${String(n).padStart(4)}  ${(100 * n / lags.length).toFixed(1)}%`);
}

// The number the grace window is sized against: how long after a deploy
// before essentially everyone is current.
console.log(`\nA server change must stay compatible with content ~${pc(0.99)} days old to cover 99% of launches.`);

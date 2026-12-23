// Every A/B experiment key and variant value ever stored on a session, so an
// allowlist can be built without rejecting a live experiment.
// Usage: cd gallery-api && node --env-file=.env scripts/variant-key-census.mjs
import { openAnalyticsDb } from './lib/db.mjs';
const { q } = openAnalyticsDb();
const rows = await q(`SELECT variants_json, COUNT(*) n, MIN(first_ts) f, MAX(first_ts) l
                      FROM sessions WHERE variants_json IS NOT NULL GROUP BY variants_json`);
const keys = new Map();
for (const r of rows) {
	let obj; try { obj = JSON.parse(r.variants_json); } catch { continue; }
	for (const [k, v] of Object.entries(obj)) {
		if (!keys.has(k)) keys.set(k, { n: 0, vals: new Set(), f: Infinity, l: 0 });
		const e = keys.get(k);
		e.n += Number(r.n); e.vals.add(v);
		e.f = Math.min(e.f, Number(r.f)); e.l = Math.max(e.l, Number(r.l));
	}
}
const d = ms => new Date(ms).toISOString().slice(0, 10);
console.log('experiment key              sessions  variants      first       last');
for (const [k, e] of [...keys].sort((a, b) => b[1].n - a[1].n)) {
	console.log(`${k.padEnd(26)} ${String(e.n).padStart(8)}  ${[...e.vals].join(',').padEnd(12)} ${d(e.f)}  ${d(e.l)}`);
}

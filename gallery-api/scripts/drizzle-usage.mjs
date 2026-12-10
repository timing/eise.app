// Which stacking mode gallery submitters actually used.
//
// Usage: cd gallery-api && node --env-file=.env scripts/drizzle-usage.mjs
//
// Why this script and not analytics: drizzle_scale and pixfrac are NOT in any
// first-party event. useProcessingState's tracking context carries only
// file_type / reader / initial_reader / gpu_enabled / stack_job_id /
// stacking_mode, so stack_start cannot answer "does anyone use pixfrac
// drizzle". The parameters are recorded by recordStackOutcome() into
// stackSettings, which reaches exactly two places: the exported PNG's text
// chunk, and submissions.stack_settings_json here.
//
// Read the bias before trusting the numbers: this counts people who stacked,
// liked the result enough to submit it, and did so after provenance shipped.
// It is an upper bound on engagement, not a usage rate. A mode at 0% here is
// evidence of nothing; a mode with real share here is genuinely used.
//
// Two vintages of row exist. Older ones carry only drizzle_scale/pixfrac, which
// is what the pipeline RAN: lite mode pins the scale to 1.0, so a phone that
// chose pixfrac drizzle is indistinguishable from one that chose nothing.
// Newer rows also carry drizzle_requested/pixfrac_requested/lite_mode, which is
// what the user ASKED for. Where both exist the requested value is the honest
// answer to "does anyone use this", and the two are reported separately rather
// than blended, because mixing them would hide exactly the bias being fixed.
import { createClient } from '@libsql/client';

const db = createClient({
	url: process.env.BUNNY_DATABASE_URL,
	authToken: process.env.BUNNY_DATABASE_AUTH_TOKEN,
});

const rows = (await db.execute(
	`SELECT created_at, stack_settings_json FROM submissions
	 WHERE stack_settings_json IS NOT NULL ORDER BY created_at`,
)).rows;

const total = (await db.execute('SELECT COUNT(*) AS n FROM submissions')).rows[0].n;

// drizzle_scale > 1 with pixfrac < 1 is the true-drizzle path in
// warpAccumulateBatchShader; drizzle_scale > 1 with pixfrac == 1 is bicubic.
const modes = new Map();
const requested = new Map();
const pixfracs = new Map();
let parsed = 0, unparsed = 0, noDrizzleField = 0, withRequested = 0, liteRows = 0, downgraded = 0;

for (const r of rows) {
	let s;
	try { s = JSON.parse(r.stack_settings_json); } catch { unparsed++; continue; }
	parsed++;
	const scale = s.drizzle_scale;
	const pf = s.pixfrac;
	if (scale === undefined) { noDrizzleField++; continue; }
	const mode = scale > 1 ? (pf !== undefined && pf < 1 ? 'pixfrac drizzle' : 'bicubic 1.5x') : 'normal 1x';
	modes.set(mode, (modes.get(mode) || 0) + 1);
	if (mode === 'pixfrac drizzle') pixfracs.set(pf, (pixfracs.get(pf) || 0) + 1);

	if (s.drizzle_requested !== undefined) {
		withRequested++;
		const req = s.drizzle_requested;
		requested.set(req, (requested.get(req) || 0) + 1);
		if (s.lite_mode) liteRows++;
		// The case the extra fields exist to expose: asked for an upscale,
		// ran at 1x anyway.
		if (req !== 'normal' && scale === 1) downgraded++;
		if (req === 'drizzle' && s.pixfrac_requested !== undefined) {
			pixfracs.set(s.pixfrac_requested, (pixfracs.get(s.pixfrac_requested) || 0) + 1);
		}
	}
}

const pct = (n, d) => d ? ((n / d) * 100).toFixed(1) + '%' : '-';

console.log(`submissions total            ${total}`);
console.log(`  with stack_settings_json   ${rows.length} (${pct(rows.length, total)})`);
console.log(`  parsed ok                  ${parsed}${unparsed ? `, unparseable ${unparsed}` : ''}`);
console.log(`  missing drizzle_scale      ${noDrizzleField}`);
if (rows.length) console.log(`  date range                 ${rows[0].created_at} .. ${rows[rows.length - 1].created_at}`);

const withMode = [...modes.values()].reduce((a, b) => a + b, 0);
console.log(`\nstacking mode (n=${withMode}):`);
for (const [m, n] of [...modes].sort((a, b) => b[1] - a[1])) {
	console.log(`  ${m.padEnd(18)} ${String(n).padStart(4)}  ${pct(n, withMode)}`);
}

if (withRequested) {
	console.log(`\nmode REQUESTED by the user (n=${withRequested}, rows carrying the newer fields):`);
	for (const [m, n] of [...requested].sort((a, b) => b[1] - a[1])) {
		console.log(`  ${m.padEnd(18)} ${String(n).padStart(4)}  ${pct(n, withRequested)}`);
	}
	console.log(`  lite mode                  ${liteRows}`);
	console.log(`  asked for upscale, ran 1x  ${downgraded}`);
} else {
	console.log(`\nNo rows carry drizzle_requested yet, so every number above is`);
	console.log(`"what ran", not "what was asked for". Lite-mode jobs that chose a`);
	console.log(`drizzle mode are counted as normal 1x here.`);
}

if (pixfracs.size) {
	console.log(`\npixfrac values chosen:`);
	for (const [v, n] of [...pixfracs].sort((a, b) => a[0] - b[0])) {
		console.log(`  ${String(v).padEnd(18)} ${String(n).padStart(4)}${v === 0.7 ? '  (default)' : ''}`);
	}
}

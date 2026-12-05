// Backfill submissions.pipeline for rows published before the client reported
// it, using the analytics reconstruction in scripts/lib/provenance.mjs.
//
// Dry run by default. Pass --write to apply.
//
// Two rules this must never break:
//   - a row whose provenance_source is 'client' or 'admin' is settled: the
//     first is the browser that made the image reporting what it did, the
//     second is the admin overruling it by hand. Never overwrite either with
//     a guess.
//   - everything written here is marked provenance_source='analytics_backfill',
//     so the gallery and any later analysis can tell a reconstruction from a
//     first-hand report.
//
// Settings columns are left alone: analytics records that a stack happened, not
// what it was run with. Those only exist for images published from here on.
//
// Usage: cd gallery-api && node --env-file=.env scripts/backfill-provenance.mjs [days] [--write]
import { createClient } from '@libsql/client';
import { classifySubmissions, openClients } from './lib/provenance.mjs';

const args = process.argv.slice(2);
const write = args.includes('--write');
const days = Number(args.find(a => !a.startsWith('--')) || 3650);

const { gallery, analytics } = openClients(createClient);
const results = await classifySubmissions({
	gallery, analytics,
	since: Date.now() - days * 86400e3,
	siteId: process.env.AB_SITE_ID || 'eise-prod',
});

const SETTLED = new Set(['client', 'admin']);
const skippedSettled = results.filter(r => SETTLED.has(r.submission.provenance_source));
const candidates = results.filter(r => !SETTLED.has(r.submission.provenance_source));
const unchanged = candidates.filter(r =>
	r.submission.pipeline === r.pipeline && r.submission.provenance_source === 'analytics_backfill');
const toWrite = candidates.filter(r => !unchanged.includes(r));

const tally = {};
for (const r of toWrite) tally[r.pipeline] = (tally[r.pipeline] || 0) + 1;

console.log(`${results.length} submissions in the last ${days}d`);
console.log(`  ${skippedSettled.length} reported by the client or set in the admin, left untouched`);
console.log(`  ${unchanged.length} already backfilled with the same verdict`);
console.log(`  ${toWrite.length} to ${write ? 'write' : 'write (dry run)'}:`);
for (const [pipeline, n] of Object.entries(tally).sort((a, b) => b[1] - a[1])) {
	console.log(`      ${String(n).padStart(3)}  ${pipeline}`);
}

if (!write) {
	console.log('\nDry run. Re-run with --write to apply.');
	process.exit(0);
}

let written = 0;
for (const r of toWrite) {
	await gallery.execute({
		sql: `UPDATE submissions SET pipeline = ?, provenance_source = 'analytics_backfill'
		      WHERE id = ? AND COALESCE(provenance_source, '') NOT IN ('client', 'admin')`,
		args: [r.pipeline, r.submission.id],
	});
	written++;
}
console.log(`\nwrote ${written} rows`);

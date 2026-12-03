// Report: how did each gallery submission get here, and was it stacked in Eise?
//
// Rows published since the client started reporting provenance carry it in the
// `pipeline` column; this reconstructs the answer for everything older, from
// analytics event timing. See scripts/lib/provenance.mjs for how (and for why
// nothing here is proof). To write the result back, use backfill-provenance.mjs.
//
// Usage: cd gallery-api && node --env-file=.env scripts/submission-provenance.mjs [days] [windowMin]
import { createClient } from '@libsql/client';
import { classifySubmissions, openClients, VERDICT } from './lib/provenance.mjs';

const days = Number(process.argv[2] || 60);
const windowMin = Number(process.argv[3] || 15);
const siteId = process.env.AB_SITE_ID || 'eise-prod';

const { gallery, analytics } = openClients(createClient);
const results = await classifySubmissions({
	gallery, analytics,
	since: Date.now() - days * 86400e3,
	windowMs: windowMin * 60e3,
	siteId,
});

const date = ms => new Date(Number(ms)).toISOString().slice(0, 16).replace('T', ' ');

console.log(`Gallery submissions, last ${days}d (match window ${windowMin}min, site ${siteId})\n`);
for (const r of results) {
	const s = r.submission;
	const who = (s.name || '').slice(0, 18).padEnd(18);
	const title = (s.title || '-').slice(0, 28).padEnd(28);
	const stored = s.pipeline ? ` [stored: ${s.pipeline} via ${s.provenance_source || '?'}]` : '';
	let detail = r.detail;
	if (r.deltaS !== null) detail = `publish ${r.deltaS >= 0 ? '+' : ''}${r.deltaS}s, ${detail}`;
	if (r.candidates > 1) detail += ` [${r.candidates} cands]`;
	console.log(
		`${date(s.created_at)}  ${who} ${title} ${s.width}x${s.height}`.padEnd(100) +
		`${r.verdict.padEnd(24)} ${detail}${stored}`
	);
}

const tally = {};
for (const r of results) tally[r.verdict] = (tally[r.verdict] || 0) + 1;
console.log(`\n${results.length} submissions`);
for (const [verdict, n] of Object.entries(tally).sort((a, b) => b[1] - a[1])) {
	console.log(`  ${String(n).padStart(3)}  ${verdict}`);
}
const alreadyStored = results.filter(r => r.submission.pipeline).length;
console.log(`  ${String(alreadyStored).padStart(3)}  already carry a stored pipeline`);
if (results.some(r => r.verdict === VERDICT.PICKER)) {
	console.log('\nPICKER UPLOAD means "no publish_open nearby", which an ad blocker also produces.');
}

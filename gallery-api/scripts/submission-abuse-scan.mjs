// Scan gallery submissions for probe/abuse payloads in the free-text fields
// and for spoofed-looking values in the `ip` column.
//
// The `ip` column is filled from the X-Forwarded-For / X-Real-IP request
// headers, which a client controls end to end, so both the field contents and
// the stored IP are attacker-supplied strings. This prints them raw so we can
// see what someone actually sent.
//
// Usage: cd gallery-api && node --env-file=.env scripts/submission-abuse-scan.mjs [days]
import { createClient } from '@libsql/client';

const days = Number(process.argv[2] || 90);
const since = Date.now() - days * 86400e3;

const db = createClient({
	url: process.env.BUNNY_DATABASE_URL,
	authToken: process.env.BUNNY_DATABASE_AUTH_TOKEN,
});

const SUSPICIOUS = [
	[/<\s*script|<\s*img|<\s*svg|onerror\s*=|javascript:/i, 'html/js injection'],
	[/\{\{|\$\{|<%=/, 'template injection'],
	[/union\s+select|'\s*or\s*'1|--\s*$|;\s*drop\s+table/i, 'sql injection'],
	[/x-forwarded|x-real-ip|forwarded-for|cf-connecting|client-ip/i, 'header-probe text'],
	[/127\.0\.0\.1|localhost|0\.0\.0\.0|169\.254\.169\.254|::1\b/i, 'loopback/metadata host'],
	[/\.\.\/|\.\.\\|%2e%2e/i, 'path traversal'],
	[/\$\(|`|\|\s*(curl|wget|nc)\b/i, 'command injection'],
	[/https?:\/\/(?!(www\.)?astrobin\.com)/i, 'external url'],
];

const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;
const IPV6 = /^[0-9a-f:]+$/i;

function flagsFor(text) {
	const hits = [];
	for (const [re, label] of SUSPICIOUS) if (re.test(text)) hits.push(label);
	return hits;
}

function ipFlags(ip) {
	if (!ip) return [];
	const hits = [];
	if (!IPV4.test(ip) && !IPV6.test(ip)) hits.push('not an IP literal');
	if (ip.length > 45) hits.push(`overlong (${ip.length} chars)`);
	if (/^(10\.|192\.168\.|127\.|172\.(1[6-9]|2\d|3[01])\.|::1$)/.test(ip)) hits.push('private/loopback');
	return hits;
}

const { rows } = await db.execute({
	sql: `SELECT id, slug, name, title, description, astrobin_url, status, ip, created_at, pipeline
	      FROM submissions WHERE created_at > ? ORDER BY created_at DESC`,
	args: [since],
});

const date = ms => new Date(Number(ms)).toISOString().slice(0, 16).replace('T', ' ');
let flagged = 0;

console.log(`Gallery submissions, last ${days}d: ${rows.length} rows\n`);

for (const r of rows) {
	const text = [r.name, r.title, r.description, r.astrobin_url].filter(Boolean).join(' ␟ ');
	const hits = [...new Set([...flagsFor(text), ...ipFlags(r.ip).map(h => `ip: ${h}`)])];
	if (!hits.length) continue;
	flagged++;
	console.log(`--- ${date(r.created_at)}  ${r.status.padEnd(8)} id=${r.id} slug=${r.slug || '-'}`);
	console.log(`    flags : ${hits.join(', ')}`);
	console.log(`    ip    : ${JSON.stringify(r.ip)}`);
	console.log(`    name  : ${JSON.stringify(r.name)}`);
	console.log(`    title : ${JSON.stringify(r.title)}`);
	console.log(`    desc  : ${JSON.stringify((r.description || '').slice(0, 600))}`);
	console.log(`    url   : ${JSON.stringify(r.astrobin_url)}`);
	console.log();
}

console.log(`${flagged} of ${rows.length} submissions flagged.`);

// Distinct stored IPs, so a spoofed set stands out as a cluster.
const byIp = new Map();
for (const r of rows) {
	const k = r.ip == null ? '(null)' : r.ip;
	if (!byIp.has(k)) byIp.set(k, []);
	byIp.get(k).push(r);
}
console.log(`\nDistinct stored ip values: ${byIp.size}`);
for (const [ip, list] of [...byIp.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 25)) {
	const f = ipFlags(ip === '(null)' ? null : ip);
	console.log(`  ${String(list.length).padStart(3)}x  ${JSON.stringify(ip)}${f.length ? '   <-- ' + f.join(', ') : ''}`);
}

// `--list` dumps every row's free-text fields raw, for eyeballing what the
// pattern list above does not catch.
if (process.argv.includes('--list')) {
	console.log('\n--- all rows, raw ---');
	for (const r of rows) {
		console.log(`${date(r.created_at)} ${String(r.status).padEnd(8)} ${String(r.ip).padEnd(40)} id=${r.id} name=${JSON.stringify(r.name)} title=${JSON.stringify(r.title)} url=${JSON.stringify(r.astrobin_url)}`);
		if (r.description) console.log(`      desc=${JSON.stringify(r.description.slice(0, 160))}`);
	}
}

// End-to-end check of the provenance columns against a throwaway local SQLite
// database: migrations apply, a submission carries pipeline + settings through
// POST, the public JSON serves them back parsed, and the admin can overrule
// the recorded pipeline by hand.
//
// Run: cd gallery-api && node scripts/provenance-roundtrip-test.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { createApp } from '../src/index.js';

const dir = mkdtempSync(join(tmpdir(), 'eise-gallery-'));
const env = {
	BUNNY_STORAGE_ZONE: 'test-zone',
	BUNNY_STORAGE_ACCESS_KEY: 'test-key',
	BUNNY_STORAGE_PUBLIC_URL: 'https://img.example',
	ADMIN_USER: 'admin',
	ADMIN_PASS: 'test',
	CORS_ORIGIN: '*',
};

// Storage is a real Bunny PUT over global fetch. Swallow those; this test is
// about the database columns, not about object storage.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
	const url = typeof input === 'string' ? input : input?.url || '';
	if (url.includes('storage.bunnycdn.com')) return new Response('', { status: 201 });
	return realFetch(input, init);
};

let failures = 0;
const check = (name, cond, extra = '') => {
	if (cond) return console.log(`  ok   ${name}`);
	failures++;
	console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
};

// Smallest valid 1x1 PNG and WebP, so the format guards pass.
const PNG_1X1 = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64');
const WEBP_1X1 = Buffer.from(
	'UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==',
	'base64');

// The node client, not the web one src/db.js imports: only this one opens a
// local file. createApp takes deps.db for exactly this case.
const db = createClient({ url: `file:${join(dir, 'test.db')}` });
const app = createApp(env, { db });
await app.__init();

async function submit(fields) {
	const fd = new FormData();
	fd.set('name', 'Tester');
	fd.set('title', 'Saturn');
	for (const [k, v] of Object.entries(fields)) fd.set(k, v);
	fd.set('image', new Blob([PNG_1X1], { type: 'image/png' }), 'stack.png');
	fd.set('thumb', new Blob([WEBP_1X1], { type: 'image/webp' }), 'thumb.webp');
	const res = await app.fetch(new Request('http://x/submissions', { method: 'POST', body: fd }));
	return { status: res.status, body: await res.json() };
}

const auth = 'Basic ' + Buffer.from('admin:test').toString('base64');
async function approve(id) {
	const res = await app.fetch(new Request(`http://x/admin/submissions/${id}/approve`, {
		method: 'POST',
		headers: { Authorization: auth },
	}));
	return res.status;
}

async function setPipeline(id, pipeline, body) {
	const res = await app.fetch(new Request(`http://x/admin/submissions/${id}/pipeline`, {
		method: 'POST',
		headers: { Authorization: auth, 'Content-Type': 'application/json' },
		body: body === undefined ? JSON.stringify({ pipeline }) : body,
	}));
	return { status: res.status, body: await res.json() };
}

async function publicRow(id) {
	const listed = await (await app.fetch(new Request('http://x/submissions'))).json();
	return listed.items.find(i => i.id === id);
}

try {
	console.log('full provenance');
	const stackJson = JSON.stringify({ frames_stacked: 120, ap_patch_size: 20, quality_percent: 30 });
	const postJson = JSON.stringify({ applied: true, gain: 1.4, waveletsAmount: 25 });
	const a = await submit({ pipeline: 'stacked+postprocessed', stack_settings: stackJson, post_settings: postJson });
	check('accepted', a.status === 201, JSON.stringify(a.body));
	check('approve works', (await approve(a.body.id)) === 200);

	const listed = await (await app.fetch(new Request('http://x/submissions'))).json();
	const row = listed.items.find(i => i.id === a.body.id);
	check('pipeline served', row?.pipeline === 'stacked+postprocessed');
	check('provenance_source is client', row?.provenance_source === 'client');
	check('stack settings parsed to object', row?.stack_settings?.frames_stacked === 120);
	check('post settings parsed to object', row?.post_settings?.gain === 1.4);

	console.log('\nmissing and malformed input');
	const b = await submit({});
	check('no fields still publishes', b.status === 201);
	await approve(b.body.id);
	const c = await submit({ pipeline: 'nonsense-value', stack_settings: 'not json', post_settings: '[1,2,3]' });
	check('bad fields still publish', c.status === 201);
	await approve(c.body.id);

	const after = await (await app.fetch(new Request('http://x/submissions'))).json();
	const bare = after.items.find(i => i.id === b.body.id);
	const junk = after.items.find(i => i.id === c.body.id);
	check('absent pipeline defaults to unknown', bare?.pipeline === 'unknown');
	check('absent settings are null', bare?.stack_settings === null && bare?.post_settings === null);
	check('unrecognised pipeline becomes unknown', junk?.pipeline === 'unknown');
	check('non-JSON settings dropped', junk?.stack_settings === null);
	check('JSON array rejected as settings', junk?.post_settings === null);

	console.log('\noversized settings');
	const big = JSON.stringify({ blob: 'x'.repeat(5000) });
	const d = await submit({ pipeline: 'stacked', stack_settings: big });
	check('oversized settings do not block publish', d.status === 201);
	await approve(d.body.id);
	const last = await (await app.fetch(new Request('http://x/submissions'))).json();
	const big_row = last.items.find(i => i.id === d.body.id);
	check('oversized settings dropped', big_row?.stack_settings === null);
	check('pipeline still recorded', big_row?.pipeline === 'stacked');

	console.log('\nadmin pipeline override');
	// The case this exists for: a row the client reported as 'imported' that
	// the admin knows was stacked here and exported before being published.
	const edit = await setPipeline(a.body.id, 'postprocessed');
	check('edit accepted', edit.status === 200, JSON.stringify(edit.body));
	const edited = await publicRow(a.body.id);
	check('pipeline changed', edited?.pipeline === 'postprocessed');
	check('marked as set by the admin', edited?.provenance_source === 'admin');
	check('settings left alone', edited?.stack_settings?.frames_stacked === 120);

	const unauthorised = await app.fetch(new Request(`http://x/admin/submissions/${a.body.id}/pipeline`, {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ pipeline: 'stacked' }),
	}));
	check('rejects an unauthenticated edit', unauthorised.status === 401);

	// Unlike the publish path, a value we do not know is an error rather than
	// silently stored as 'unknown'.
	check('rejects an unknown value', (await setPipeline(a.body.id, 'definitely-not')).status === 400);
	check('rejects a missing value', (await setPipeline(a.body.id, undefined, '{}')).status === 400);
	check('rejects a non-JSON body', (await setPipeline(a.body.id, undefined, 'not json')).status === 400);
	check('404s on an unknown submission', (await setPipeline('nosuchid', 'stacked')).status === 404);
	check('a rejected edit changed nothing', (await publicRow(a.body.id))?.pipeline === 'postprocessed');

	// 'unknown' is a real choice here: the admin saying this is not Eise work.
	check('can be set to unknown', (await setPipeline(a.body.id, 'unknown')).status === 200);
	check('unknown stored', (await publicRow(a.body.id))?.pipeline === 'unknown');

	console.log('\nfeatured endpoint carries provenance');
	const featured = await (await app.fetch(new Request('http://x/featured'))).json();
	check('featured row has the field', featured.item && 'pipeline' in featured.item);
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);

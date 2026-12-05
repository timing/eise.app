// Slug behaviour end to end against a throwaway SQLite database: minting at
// publish, uniqueness, resolution by slug and by id prefix, and the prev/next
// walk the image page's arrows use.
//
// Run: cd gallery-api && node scripts/slug-roundtrip-test.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { createApp } from '../src/index.js';
import { buildSlug, slugify, slugIdPrefix } from '../src/slug.js';

const dir = mkdtempSync(join(tmpdir(), 'eise-slug-'));
const env = {
	BUNNY_STORAGE_ZONE: 'test-zone',
	BUNNY_STORAGE_ACCESS_KEY: 'test-key',
	BUNNY_STORAGE_PUBLIC_URL: 'https://img.example',
	ADMIN_USER: 'admin', ADMIN_PASS: 'test', CORS_ORIGIN: '*',
};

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

const PNG_1X1 = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64');
const WEBP_1X1 = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64');

const db = createClient({ url: `file:${join(dir, 'test.db')}` });
const app = createApp(env, { db });
await app.__init();
const auth = 'Basic ' + Buffer.from('admin:test').toString('base64');

async function publish(title, name) {
	const fd = new FormData();
	fd.set('name', name);
	if (title) fd.set('title', title);
	fd.set('image', new Blob([PNG_1X1], { type: 'image/png' }), 'stack.png');
	fd.set('thumb', new Blob([WEBP_1X1], { type: 'image/webp' }), 'thumb.webp');
	const res = await app.fetch(new Request('http://x/submissions', { method: 'POST', body: fd }));
	const body = await res.json();
	await app.fetch(new Request(`http://x/admin/submissions/${body.id}/approve`, {
		method: 'POST', headers: { Authorization: auth },
	}));
	return body.id;
}

const get = async slug => {
	const res = await app.fetch(new Request(`http://x/submissions/${slug}`));
	return { status: res.status, body: await res.json() };
};
const slugOf = async id => {
	const r = await db.execute({ sql: 'SELECT slug FROM submissions WHERE id = ?', args: [id] });
	return r.rows[0]?.slug;
};

try {
	console.log('slugify');
	check('folds accents', slugify('Café Münchën') === 'cafe-munchen');
	// NFKD leaves these intact, so without transliteration they are deleted and
	// a real contributor becomes `engin-deniz-sarg-n`.
	check('transliterates letters NFKD cannot split', slugify('Engin Deniz Sargın') === 'engin-deniz-sargin');
	check('and the Nordic ones', slugify('Søren Ødegård Weiß') === 'soren-odegard-weiss');
	check('collapses punctuation', slugify('Jupiter & Io -- eclipse!') === 'jupiter-io-eclipse');
	check('nothing sluggable gives empty', slugify('...') === '');
	check('cuts on a word boundary', slugify('alpha beta gamma delta', 14) === 'alpha-beta');
	check('reads back its id prefix', slugIdPrefix(buildSlug({ id: 'abcdef0123', title: 'M', name: 'N' })) === 'abcdef');
	check('no prefix when absent', slugIdPrefix('saturn-by-someone') === null);

	console.log('\nminting at publish');
	const first = await publish('Saturn', 'Jean-Claude Leclercq');
	const firstSlug = await slugOf(first);
	check('shaped title-by-author-id', firstSlug === `saturn-by-jean-claude-leclercq-${first.slice(0, 6)}`, firstSlug);

	// The gallery's real shape: the same title and author twice over.
	const second = await publish('Saturn', 'Jean-Claude Leclercq');
	const secondSlug = await slugOf(second);
	check('a duplicate title still gets its own slug', secondSlug !== firstSlug, secondSlug);

	const bare = await publish('', '.');
	// An unsignable name drops the segment instead of inventing one.
	check('no title and no usable name', (await slugOf(bare)) === `untitled-${bare.slice(0, 6)}`, await slugOf(bare));
	const unsigned = await publish('Lunar south pole', '.');
	check('usable title, unusable name', (await slugOf(unsigned)) === `lunar-south-pole-${unsigned.slice(0, 6)}`, await slugOf(unsigned));

	console.log('\nresolution');
	const hit = await get(firstSlug);
	check('exact slug resolves', hit.status === 200 && hit.body.item.id === first);
	check('serves the full row', hit.body.item.thumb_url?.startsWith('https://img.example/'));
	check('not flagged as a redirect', hit.body.canonical === false);

	// A link shared before the title was corrected: wrong words, right tail.
	const stale = await get(`jupiter-by-someone-else-${first.slice(0, 6)}`);
	check('a stale slug still finds the image', stale.status === 200 && stale.body.item.id === first);
	check('and asks the page to canonical', stale.body.canonical === true);
	check('reporting the current slug', stale.body.item.slug === firstSlug);

	check('a bare row id resolves', (await get(first)).body.item?.id === first);
	check('unknown slug 404s', (await get('nothing-by-nobody-aaaaaa')).status === 404);
	check('junk 404s', (await get('junk')).status === 404);

	console.log('\nneighbours');
	// Approved oldest-first above, and the grid reads newest-first, so `unsigned`
	// is at the top and `first` at the bottom.
	const middle = await get(secondSlug);
	check('prev is the newer image', middle.body.prev?.id === bare);
	check('next is the older image', middle.body.next?.id === first);
	check('neighbour carries a thumbnail', !!middle.body.prev?.thumb_url);
	check('newest has no prev', (await get(await slugOf(unsigned))).body.prev === null);
	check('oldest has no next', (await get(firstSlug)).body.next === null);

	console.log('\nunapproved images have no page');
	const fd = new FormData();
	fd.set('name', 'Pending Person');
	fd.set('title', 'Secret Mars');
	fd.set('image', new Blob([PNG_1X1], { type: 'image/png' }), 'stack.png');
	fd.set('thumb', new Blob([WEBP_1X1], { type: 'image/webp' }), 'thumb.webp');
	const pendingId = (await (await app.fetch(new Request('http://x/submissions', { method: 'POST', body: fd }))).json()).id;
	check('pending row still got a slug', !!(await slugOf(pendingId)));
	check('but its page 404s', (await get(await slugOf(pendingId))).status === 404);

	console.log('\nthe list carries slugs');
	const listed = await (await app.fetch(new Request('http://x/submissions'))).json();
	check('every approved card can be linked', listed.items.every(i => !!i.slug));
} finally {
	rmSync(dir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);

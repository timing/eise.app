// The guards on POST /submissions, against a throwaway local SQLite database:
// the upload token, the Origin check, and the minimum image size.
//
// These three are what a prober runs into. The token and the Origin check are
// the CSRF pair (see the comment above originAllowed in src/index.js); the
// size floor is what rejects the 1x1 placeholders that probing leaves behind.
//
// Run: cd gallery-api && node scripts/upload-guard-test.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { createApp } from '../src/index.js';
import { signUploadToken, electronGraceActive, ELECTRON_GRACE_UNTIL } from '../src/uploadToken.js';
import { pngOfSize, WEBP_1X1 } from './lib/fixtures.mjs';

const dir = mkdtempSync(join(tmpdir(), 'eise-upload-'));
const SALT = 'test-salt';
const env = {
	BUNNY_STORAGE_ZONE: 'test-zone',
	BUNNY_STORAGE_ACCESS_KEY: 'test-key',
	BUNNY_STORAGE_PUBLIC_URL: 'https://img.example',
	ADMIN_USER: 'admin', ADMIN_PASS: 'test',
	CORS_ORIGIN: 'https://eise.app,http://localhost:3000',
	ANALYTICS_SALT: SALT,
	// Raised out of the way: this file posts more than the production five in
	// a row from one IP, and the rate limit is not what is under test here.
	RATE_LIMIT_MAX_PER_HOUR: '100',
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

const db = createClient({ url: `file:${join(dir, 'test.db')}` });
const app = createApp(env, { db });
await app.__init();

// Every caller here is the same IP unless it says otherwise, since the token
// is bound to the one that asked for it.
const IP = '203.0.113.9';

async function getToken({ ip = IP, origin = null } = {}) {
	const headers = { 'x-forwarded-for': ip };
	if (origin) headers.origin = origin;
	const res = await app.fetch(new Request('http://x/submissions/token', { headers }));
	return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function post({ token, ip = IP, origin = null, width = 32, height = 32 } = {}) {
	const fd = new FormData();
	fd.set('name', 'Tester');
	fd.set('title', 'Saturn');
	fd.set('image', new Blob([pngOfSize(width, height)], { type: 'image/png' }), 'stack.png');
	fd.set('thumb', new Blob([WEBP_1X1], { type: 'image/webp' }), 'thumb.webp');
	const headers = { 'x-forwarded-for': ip };
	if (token) headers['x-upload-token'] = token;
	if (origin) headers.origin = origin;
	const res = await app.fetch(new Request('http://x/submissions', { method: 'POST', body: fd, headers }));
	return { status: res.status, body: await res.json().catch(() => ({})) };
}

console.log('\nthe token endpoint');
{
	const { status, body } = await getToken();
	check('issues a token', status === 200 && typeof body.token === 'string', `${status} ${JSON.stringify(body)}`);
	check('says how long it lasts', Number(body.expires_in) > 0);
	// GET /submissions/:slug is registered after this route; if that order ever
	// flips, "token" starts being read as a slug and this 404s instead.
	check('is not swallowed by the slug route', status !== 404);
	const fromOtherSite = await getToken({ origin: 'https://evil.example' });
	check('refuses a token to another origin', fromOtherSite.status === 403, `got ${fromOtherSite.status}`);
	const fromOurSite = await getToken({ origin: 'https://eise.app' });
	check('issues one to our own origin', fromOurSite.status === 200);
}

console.log('\nthe upload token guard');
{
	const bare = await post({});
	check('no token is refused', bare.status === 403, `got ${bare.status}`);
	const junk = await post({ token: 'not.a.token' });
	check('a made-up token is refused', junk.status === 403, `got ${junk.status}`);
	const unsigned = await post({ token: `abc.${Math.floor(Date.now() / 1000) + 600}.nope` });
	check('an unsigned token is refused', unsigned.status === 403, `got ${unsigned.status}`);

	const expired = await signUploadToken(SALT, IP, -1);
	check('an expired token is refused', (await post({ token: expired })).status === 403);

	const elsewhere = (await getToken({ ip: '198.51.100.7' })).body.token;
	check('a token issued to another IP is refused', (await post({ token: elsewhere })).status === 403);

	const good = (await getToken()).body.token;
	const ok = await post({ token: good });
	check('a fresh token is accepted', ok.status === 201, `${ok.status} ${JSON.stringify(ok.body)}`);
}

console.log('\nthe origin guard');
{
	const token = (await getToken({ origin: 'https://eise.app' })).body.token;
	const crossSite = await post({ token, origin: 'https://evil.example' });
	check('a cross-site post is refused', crossSite.status === 403, `got ${crossSite.status}`);
	check('even holding a valid token', crossSite.body.error === 'bad origin');

	const ownSite = await post({ token: (await getToken()).body.token, origin: 'https://eise.app' });
	check('our own origin goes through', ownSite.status === 201, `got ${ownSite.status}`);

	const desktop = await post({ token: (await getToken()).body.token, origin: 'app://eise' });
	check('the Electron origin goes through', desktop.status === 201, `got ${desktop.status}`);
}

console.log('\nthe desktop grace window');
{
	// Desktop content turns over slowly (p99 is 84 days old, see
	// scripts/electron-content-lag.mjs), so an installed app with no idea the
	// token exists still has to be able to publish until the date passes.
	const desktop = await post({ origin: 'app://eise' });
	check('a tokenless desktop upload is accepted', desktop.status === 201, `got ${desktop.status} ${JSON.stringify(desktop.body)}`);

	const row = await db.execute({ sql: 'SELECT upload_auth FROM submissions WHERE id = ?', args: [desktop.body.id] });
	check('and is recorded as having used the grace', row.rows[0]?.upload_auth === 'electron-grace', `got ${row.rows[0]?.upload_auth}`);

	const withToken = await post({ origin: 'app://eise', token: (await getToken()).body.token });
	const tokenRow = await db.execute({ sql: 'SELECT upload_auth FROM submissions WHERE id = ?', args: [withToken.body.id] });
	check('a current desktop client still records the token path', tokenRow.rows[0]?.upload_auth === 'token', `got ${tokenRow.rows[0]?.upload_auth}`);

	// The grace is the ONLY thing the desktop origin buys. Every other origin
	// still needs a token, or the window would be a hole for the whole web.
	const browser = await post({ origin: 'https://eise.app' });
	check('the grace does not extend to the website', browser.status === 403, `got ${browser.status}`);
	const headless = await post({});
	check('nor to a caller sending no origin at all', headless.status === 403, `got ${headless.status}`);

	// Clock-dependent, so checked against the function rather than by waiting.
	const before = ELECTRON_GRACE_UNTIL - 86400e3;
	const after = ELECTRON_GRACE_UNTIL + 86400e3;
	check('active the day before it expires', electronGraceActive('app://eise', before));
	check('gone the day after', !electronGraceActive('app://eise', after));
	check('never applies to another origin', !electronGraceActive('https://eise.app', before));
	check('not fooled by a lookalike origin', !electronGraceActive('app://eise.evil.example', before));
}

console.log('\nthe minimum image size');
{
	for (const [w, h, want] of [[1, 1, 400], [4, 4, 400], [15, 16, 400], [16, 15, 400], [16, 16, 201], [32, 32, 201]]) {
		const token = (await getToken()).body.token;
		const res = await post({ token, width: w, height: h });
		check(`${w}x${h} → ${want}`, res.status === want, `got ${res.status} ${JSON.stringify(res.body)}`);
	}
}

rmSync(dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);

// Exercises the top-picks flow against a throwaway local SQLite file.
// Never touches the production database: a temp file-backed client is injected
// and the storage env vars are dummies (no network calls on these paths).
//
//   node gallery-api/scripts/test-top-picks.mjs
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { createApp } from '../src/index.js';
import { initSchema } from '../src/db.js';

const dbFile = join(tmpdir(), `eise-top-picks-test-${Date.now()}.db`);
const env = {
  BUNNY_STORAGE_ZONE: 'test-zone',
  BUNNY_STORAGE_ACCESS_KEY: 'test-key',
  BUNNY_STORAGE_PUBLIC_URL: 'https://example.invalid',
  ADMIN_USER: 'admin',
  ADMIN_PASS: 'test',
};

const db = createClient({ url: `file:${dbFile}` });
const app = createApp(env, { db });
await initSchema(db);

const auth = 'Basic ' + Buffer.from(`${env.ADMIN_USER}:${env.ADMIN_PASS}`).toString('base64');
const call = async (method, path, withAuth = false) => {
  const res = await app.fetch(new Request(`http://local${path}`, {
    method,
    headers: withAuth ? { Authorization: auth } : {},
  }));
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
};

let failures = 0;
const check = (label, cond, detail = '') => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${label}${detail && !cond ? ` -> ${detail}` : ''}`);
  if (!cond) failures++;
};

const seed = async (id, status, approvedAt) => db.execute({
  sql: `INSERT INTO submissions (id, name, title, status, image_path, thumb_path, created_at, approved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  args: [id, `Author ${id}`, `Stack ${id}`, status, `${id}/full.png`, `${id}/thumb.webp`, 1, approvedAt],
});
// Five approved (a oldest .. e newest) plus one pending.
for (const [id, at] of [['aaa', 1000], ['bbb', 2000], ['ccc', 3000], ['ddd', 4000], ['eee', 5000]]) {
  await seed(id, 'approved', at);
}
await seed('ppp', 'pending', null);

const ids = rows => (rows || []).map(r => r.id);

// 1. Nothing picked: the row is empty and every approved stack is in the grid.
let r = await call('GET', '/submissions');
check('no picks yet', Array.isArray(r.body?.top_picks) && r.body.top_picks.length === 0,
  JSON.stringify(r.body?.top_picks));
check('all approved in the grid', ids(r.body?.items).join() === 'eee,ddd,ccc,bbb,aaa', ids(r.body?.items).join());

// 2. Picking is a set, not a slot: two can be picked at once, newest pick first.
check('pick returns ok', (await call('POST', '/admin/submissions/aaa/pick', true)).status === 200);
check('second pick returns ok', (await call('POST', '/admin/submissions/ccc/pick', true)).status === 200);
r = await call('GET', '/submissions');
check('both picks returned, newest pick first', ids(r.body?.top_picks).join() === 'ccc,aaa', ids(r.body?.top_picks).join());
// Additive on purpose: the picks stay in `items` so a frontend bundle that
// predates top picks still renders every approved stack. A client that knows
// about them filters on the `top_pick` flag instead. Dropping them here once
// made eight live images vanish from eise.app; do not "tidy" this back.
check('picks still in the grid for old clients', ids(r.body?.items).join() === 'eee,ddd,ccc,bbb,aaa', ids(r.body?.items).join());
check('top_pick flag exposed', r.body.top_picks.every(i => i.top_pick === true));
check('flag set on the grid copies too', ids(r.body.items.filter(i => i.top_pick)).join() === 'ccc,aaa',
  ids(r.body.items.filter(i => i.top_pick)).join());
check('unpicked rows are not flagged', r.body.items.filter(i => !i.top_pick).every(i => i.top_pick === false));

// 3. Featuring is independent of picking: one stack can be both.
await call('POST', '/admin/submissions/aaa/feature', true);
r = await call('GET', '/submissions');
check('featuring leaves the pick alone', ids(r.body?.top_picks).join() === 'ccc,aaa', ids(r.body?.top_picks).join());
r = await call('GET', '/featured');
check('picking leaves the homepage card alone', r.body?.item?.id === 'aaa', JSON.stringify(r.body?.item?.id));

// 4. Pagination: picks ride along with page one only, and the offsets of the
//    remaining rows stay consistent because the picks are out of every page.
r = await call('GET', '/submissions?limit=2&offset=0');
check('page one carries the picks', ids(r.body?.top_picks).join() === 'ccc,aaa', ids(r.body?.top_picks).join());
check('page one grid', ids(r.body?.items).join() === 'eee,ddd', ids(r.body?.items).join());
r = await call('GET', '/submissions?limit=2&offset=2');
check('page two has no picks key', r.body?.top_picks === undefined, JSON.stringify(r.body?.top_picks));
check('page two continues without a gap', ids(r.body?.items).join() === 'ccc,bbb', ids(r.body?.items).join());
// The flag has to reach later pages too, or the client cannot filter there.
check('page two rows carry the flag', r.body.items.find(i => i.id === 'ccc')?.top_pick === true,
  JSON.stringify(r.body.items.map(i => [i.id, i.top_pick])));

// 5. Only approved rows can be picked.
r = await call('POST', '/admin/submissions/ppp/pick', true);
check('pending cannot be picked', r.status === 400, `${r.status} ${JSON.stringify(r.body)}`);
r = await call('POST', '/admin/submissions/zzz/pick', true);
check('unknown id 404s', r.status === 404, String(r.status));

// 6. A pick that is later rejected drops out of the row without being unpicked.
await call('POST', '/admin/submissions/ccc/reject', true);
r = await call('GET', '/submissions');
check('rejected pick leaves the row', ids(r.body?.top_picks).join() === 'aaa', ids(r.body?.top_picks).join());
check('rejected pick leaves the grid too', !ids(r.body?.items).includes('ccc'), ids(r.body?.items).join());

// 7. Unpicking returns the stack to its chronological place in the grid.
r = await call('POST', '/admin/submissions/aaa/unpick', true);
check('unpick returns ok', r.status === 200, String(r.status));
r = await call('GET', '/submissions');
check('row is empty again', r.body?.top_picks.length === 0, JSON.stringify(r.body?.top_picks));
check('nothing flagged any more', r.body.items.every(i => i.top_pick === false));
check('full grid, in order', ids(r.body?.items).join() === 'eee,ddd,bbb,aaa', ids(r.body?.items).join());

// 8. Admin routes stay protected.
check('pick requires auth', (await call('POST', '/admin/submissions/aaa/pick')).status === 401);
check('unpick requires auth', (await call('POST', '/admin/submissions/aaa/unpick')).status === 401);

rmSync(dbFile, { force: true });
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);

// Fill submissions.slug for every row published before the column existed.
//
// Dry run by default. Pass --write to apply.
//
// Unlike the provenance backfill this one guesses nothing: a slug is a pure
// function of the row's own title, name and id. It exists only because the 181
// rows that predate the column have NULL there, and a NULL slug is a card the
// gallery cannot link to by its real URL.
//
// Rows that already have a slug are never touched, even if the title has since
// changed. The whole point of the hex suffix is that a published URL keeps
// working; silently reminting it on every run would defeat that.
//
// Usage: cd gallery-api && node --env-file=.env scripts/backfill-slugs.mjs [--write]
import { createClient } from '@libsql/client';
import { buildSlug, ID_PREFIX_LEN } from '../src/slug.js';

const write = process.argv.includes('--write');

const gallery = createClient({
	url: process.env.BUNNY_DATABASE_URL,
	authToken: process.env.BUNNY_DATABASE_AUTH_TOKEN || undefined,
});

const { rows } = await gallery.execute(
	`SELECT id, title, name, status, slug FROM submissions ORDER BY created_at ASC`);

const taken = new Set(rows.map(r => r.slug).filter(Boolean));
const missing = rows.filter(r => !r.slug);

const planned = [];
for (const row of missing) {
	let slug = null;
	for (let len = ID_PREFIX_LEN; len <= String(row.id).length; len++) {
		const candidate = buildSlug(row, len);
		if (!taken.has(candidate)) { slug = candidate; break; }
	}
	if (!slug) {
		console.error(`  cannot build a unique slug for ${row.id}`);
		process.exit(1);
	}
	taken.add(slug);
	planned.push({ row, slug });
}

console.log(`${rows.length} submissions, ${rows.length - missing.length} already slugged`);
console.log(`${planned.length} to ${write ? 'write' : 'write (dry run)'}`);
const lengthened = planned.filter(p => p.slug !== buildSlug(p.row));
if (lengthened.length) console.log(`  ${lengthened.length} needed a longer id suffix to stay unique`);
for (const { row, slug } of planned.slice(0, 10)) {
	console.log(`  ${row.status.padEnd(8)}  ${slug}`);
}
if (planned.length > 10) console.log(`  … and ${planned.length - 10} more`);

if (!write) {
	console.log('\nDry run. Re-run with --write to apply.');
	process.exit(0);
}

let written = 0;
for (const { row, slug } of planned) {
	// The WHERE guard makes this idempotent and safe to run twice: a row that
	// gained a slug since the SELECT above keeps the one it has.
	const res = await gallery.execute({
		sql: `UPDATE submissions SET slug = ? WHERE id = ? AND slug IS NULL`,
		args: [slug, row.id],
	});
	written += res.rowsAffected;
}
console.log(`\nwrote ${written} rows`);

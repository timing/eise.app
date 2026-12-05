/**
 * URL slugs for gallery images.
 *
 * Shape: `<title>-by-<author>-<6 hex of the row id>`, e.g.
 *   saturn-by-jean-claude-leclercq-a1b2c3
 *
 * The readable half is for people and for search engines; the hex half is what
 * makes it an identifier. Titles are not remotely unique - of 124 approved
 * images, 120 have a title but they share only 62 distinct slugs, because most
 * are just "Saturn" or "Jupiter". Title and author together still collide (two
 * different rows are both `saturn by jean-claude-leclercq`). So anything built
 * from the words alone needs collision logic, and collision logic makes the URL
 * depend on insert order. Six hex characters off the row's own id need neither.
 *
 * Six and not four: four already collides across the 181 rows that exist
 * today. Six leaves 16.7M values, and ids are random, so the first duplicate is
 * not expected until the gallery has thousands of images. The column is UNIQUE
 * regardless, and makeSlug lengthens the suffix rather than failing if one ever
 * does land.
 */

// Enough to read, short enough to stay a URL. The longest title in the gallery
// is the full 120 characters the publish form allows.
const MAX_TITLE = 60;
const MAX_AUTHOR = 40;
export const ID_PREFIX_LEN = 6;

/**
 * One word-ish run of ASCII letters and digits, hyphen-separated.
 * Accents are folded rather than dropped (Munchen, not mnchen; jose, not jos),
 * so a European name stays readable instead of losing half its letters.
 */
// Letters NFKD cannot take apart, because they are their own letter rather
// than a base plus an accent. Without this they are simply deleted, which
// turned a real contributor's name into `engin-deniz-sarg-n`.
const TRANSLITERATE = {
	'\u0131': 'i', '\u0130': 'i', '\u00f8': 'o', '\u00d8': 'o', '\u00df': 'ss',
	'\u0111': 'd', '\u0110': 'd', '\u0142': 'l', '\u0141': 'l', '\u00e6': 'ae',
	'\u00c6': 'ae', '\u0153': 'oe', '\u0152': 'oe', '\u00fe': 'th', '\u00de': 'th',
	'\u00f0': 'd', '\u00d0': 'd',
};

export function slugify(text, max = 80) {
	const folded = String(text ?? '')
		.replace(/[\u0131\u0130\u00f8\u00d8\u00df\u0111\u0110\u0142\u0141\u00e6\u00c6\u0153\u0152\u00fe\u00de\u00f0\u00d0]/g,
			ch => TRANSLITERATE[ch])
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
	if (folded.length <= max) return folded;
	// Cut at a hyphen so the slug never ends mid-word.
	const cut = folded.slice(0, max);
	const lastDash = cut.lastIndexOf('-');
	return (lastDash > max / 2 ? cut.slice(0, lastDash) : cut).replace(/-+$/, '');
}

/**
 * @param {{id: string, title?: string|null, name?: string|null}} row
 * @param {number} prefixLen  only raised by makeSlugUnique on a real collision
 */
export function buildSlug(row, prefixLen = ID_PREFIX_LEN) {
	const id = String(row.id).slice(0, prefixLen);
	const title = slugify(row.title, MAX_TITLE) || 'untitled';
	// 32 of the 181 published rows give '.' as the name, which slugifies to
	// nothing. The author segment is then dropped rather than filled with
	// 'anonymous': they declined to sign the image, and a URL should not put a
	// word in their mouth. The slug still parses the same way, by its hex tail.
	const author = slugify(row.name, MAX_AUTHOR);
	return author ? `${title}-by-${author}-${id}` : `${title}-${id}`;
}

/**
 * The id prefix a slug points at, or null if it does not end in one.
 *
 * This is what lets an old link survive a retitling: the stored slug changes,
 * but the hex at the end still finds the row, and the page can then redirect to
 * the current spelling. It also means a hand-typed or truncated slug resolves
 * as long as the tail is intact.
 */
export function slugIdPrefix(slug) {
	// Leading hyphen optional so a bare row id works as a permalink too, which
	// is what the gallery grid falls back to if a row somehow has no slug.
	const m = /(?:^|-)([0-9a-f]{4,32})$/.exec(String(slug || '').toLowerCase());
	return m ? m[1] : null;
}

/**
 * buildSlug, lengthened until it is not already taken.
 *
 * @param {object} row
 * @param {(slug: string) => Promise<boolean>} isTaken
 */
export async function makeSlugUnique(row, isTaken) {
	for (let len = ID_PREFIX_LEN; len <= String(row.id).length; len++) {
		const slug = buildSlug(row, len);
		if (!(await isTaken(slug))) return slug;
	}
	// Two rows with the same full id cannot happen: it is the primary key.
	throw new Error(`cannot build a unique slug for ${row.id}`);
}

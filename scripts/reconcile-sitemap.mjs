// Makes dist/sitemap.xml agree with the HTML that `nuxt generate` actually
// produced, and runs first in `postgenerate` so every later step (version.json
// hashing, generate-markdown-routes.mjs) sees the reconciled file.
//
// Why this exists. The 2026-12-05 deploy shipped 125 prerendered gallery pages
// and a sitemap that listed none of them. The sitemap half is explained by the
// build log ("WARNING: gallery images omitted from sitemap (The operation was
// aborted due to timeout)"), but the pages still got prerendered, because Nitro
// crawls links as well as taking the route list nuxt.config.ts derives from the
// sitemap: it reached /gallery/ and followed the cards. So the sitemap is not
// the single source of truth the config comment claims, and a build can end up
// with pages nothing points at.
//
// Rather than try to keep two mechanisms in step, derive the answer from the
// one thing that is unambiguous at this point: the files in dist.
//
//   - A sitemap URL with no prerendered HTML is dropped. Since config/
//     cloudflare_redirects.txt no longer rewrites /gallery/* to the app shell,
//     such a URL is a hard 404, and handing Google a 404 is worse than omitting
//     the page.
//   - A prerendered gallery page missing from the sitemap is added, reusing the
//     image metadata from its sitemap entry when there was one, and recovering
//     title and og:image from the page itself when there was not.
//
// Either direction firing is a loud warning: it means the two reads disagreed,
// which is the bug this is here to contain rather than hide.
//
// Usage:
//   node scripts/reconcile-sitemap.mjs [--dist <path>]

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distFlag = process.argv.indexOf('--dist');
const distDir = distFlag === -1
	? path.join(repoRoot, 'dist')
	: path.resolve(process.argv[distFlag + 1]);
const SITEMAP = path.join(distDir, 'sitemap.xml');
const BASE_URL = 'https://eise.app';

function xmlEscape(s) {
	return String(s).replace(/[<>&'"]/g, (ch) => (
		{ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[ch]
	));
}

// dist path holding the HTML for a route. '/' is dist/index.html, everything
// else is the directory index Nitro writes for a trailing-slash route.
function htmlPathFor(route) {
	return path.join(distDir, route.replace(/^\//, ''), 'index.html');
}

async function exists(file) {
	return fs.access(file).then(() => true, () => false);
}

const xml = await fs.readFile(SITEMAP, 'utf8').catch(() => null);
if (xml === null) {
	console.error(`No ${path.relative(repoRoot, SITEMAP)}, refusing to continue.`);
	process.exit(1);
}

// Keep each <url> block verbatim: the image metadata inside it came from the
// gallery API and cannot be rebuilt from the HTML as faithfully.
const blocks = [...xml.matchAll(/\t<url>[\s\S]*?<\/url>/g)].map((m) => m[0]);
if (!blocks.length) {
	console.error('No <url> entries in sitemap.xml, refusing to continue.');
	process.exit(1);
}

const entries = blocks.map((block) => ({
	block,
	route: (block.match(/<loc>([^<]+)<\/loc>/)?.[1] || '').replace(BASE_URL, ''),
}));

const galleryDir = path.join(distDir, 'gallery');

// A gallery page whose API lookup came back empty at prerender time renders the
// not-found panel and declares `noindex`, at a perfectly healthy 200. That is
// how nine image pages landed in Search Console as "Excluded by 'noindex' tag",
// crawled on 2026-12-08 with pageFetchState SUCCESSFUL; Google even collapsed
// several of them onto one canonical, since every such page has the same body.
//
// pages/gallery/[slug].vue now throws rather than render that panel during the
// build, so Nitro should write no file at all. This is the second line: delete
// any that reach dist anyway, which demotes the page to a 404 the next build
// repairs, instead of a live page telling Google to forget it.
//
// Matched on the title, not on "noindex": a local or preview build sets
// `noindex, nofollow` sitewide, and that is correct there.
const NOT_FOUND_TITLE = '<title>Image not found';
const removed = [];
for (const dir of await fs.readdir(galleryDir, { withFileTypes: true }).catch(() => [])) {
	if (!dir.isDirectory()) continue;
	const file = htmlPathFor(`/gallery/${dir.name}/`);
	const html = await fs.readFile(file, 'utf8').catch(() => null);
	if (html === null || !html.includes(NOT_FOUND_TITLE)) continue;
	await fs.rm(path.dirname(file), { recursive: true, force: true });
	removed.push(`/gallery/${dir.name}/`);
}
if (removed.length) {
	console.warn(`\nWARNING: removing ${removed.length} gallery page(s) that prerendered as "Image not found".`);
	console.warn('These ship a 200 with noindex, which takes the image out of Google until a');
	console.warn('later build puts it back. Check the gallery API was reachable during the build.');
	for (const route of removed) console.warn(`  ${route}`);
}

const kept = [];
const dropped = [];
for (const entry of entries) {
	if (await exists(htmlPathFor(entry.route))) kept.push(entry);
	else dropped.push(entry.route);
}

// Gallery pages in dist that no sitemap entry covers.
const slugDirs = await fs.readdir(galleryDir, { withFileTypes: true }).catch(() => []);
const listed = new Set(kept.map((e) => e.route));
const added = [];
// The gallery index first, then each image page under it.
const galleryRoutes = (await exists(path.join(galleryDir, 'index.html')) ? ['/gallery/'] : [])
	.concat(slugDirs.filter((d) => d.isDirectory()).map((d) => `/gallery/${d.name}/`));
for (const route of galleryRoutes) {
	if (listed.has(route)) continue;
	const html = await fs.readFile(htmlPathFor(route), 'utf8').catch(() => null);
	if (html === null) continue;

	const title = html.match(/<title>([^<]*)<\/title>/)?.[1]?.replace(/\s*[—-]\s*Eise\.app\s*$/, '') || '';
	const image = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/)?.[1]
		|| html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:image"/)?.[1]
		|| '';
	const imageTag = image
		? `\n\t\t<image:image>\n\t\t\t<image:loc>${xmlEscape(image)}</image:loc>\n` +
			(title ? `\t\t\t<image:title>${xmlEscape(title)}</image:title>\n` : '') +
			`\t\t</image:image>`
		: '';
	added.push({
		route,
		block: `\t<url>\n\t\t<loc>${BASE_URL}${route}</loc>${imageTag}\n\t</url>`,
	});
}

if (!dropped.length && !added.length) {
	console.log(`sitemap.xml agrees with dist: ${kept.length} URLs, all prerendered.`);
	if (removed.length) console.log(`(${removed.length} not-found page(s) removed above were not listed in it.)`);
	process.exit(0);
}

if (dropped.length) {
	console.warn(`\nWARNING: dropping ${dropped.length} sitemap URL(s) with no prerendered HTML in dist.`);
	console.warn('Without config/cloudflare_redirects.txt rewriting /gallery/*, these would 404.');
	for (const route of dropped) console.warn(`  ${route}`);
}
if (added.length) {
	console.warn(`\nWARNING: adding ${added.length} prerendered page(s) the sitemap did not list.`);
	console.warn('The prerender list and the shipped sitemap disagreed; check the build log for');
	console.warn('"[nuxt.config] prerendering N gallery image pages" against the sitemap total.');
	for (const { route } of added.slice(0, 10)) console.warn(`  ${route}`);
	if (added.length > 10) console.warn(`  ... and ${added.length - 10} more`);
}

const header = xml.slice(0, xml.indexOf('\t<url>'));
const footer = xml.slice(xml.lastIndexOf('</url>') + '</url>'.length);
const out = header + [...kept, ...added].map((e) => e.block).join('\n') + footer;
await fs.writeFile(SITEMAP, out);
console.log(`\nWrote ${kept.length + added.length} URLs to ${path.relative(repoRoot, SITEMAP)}.`);

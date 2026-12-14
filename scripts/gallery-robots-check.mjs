// Reads <meta name="robots"> for gallery image pages, both as served (curl-
// equivalent) and after the browser has rendered and hydrated the page.
//
// Written for a Search Console report claiming image pages were noindex. The
// served HTML and the rendered DOM can disagree: pages/gallery/[slug].vue
// swaps the sitewide "index, follow" for "noindex" whenever the API lookup
// comes back empty, and Google reads the *rendered* tag.
//
// Usage:
//   node scripts/gallery-robots-check.mjs                 # whole sitemap
//   node scripts/gallery-robots-check.mjs <slug> [slug..] # named pages
//   BASE=http://localhost:3000 node scripts/gallery-robots-check.mjs
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'https://eise.app';
const CONCURRENCY = Number(process.env.CONCURRENCY || 6);

async function sitemapSlugs() {
	const xml = await (await fetch(`${BASE}/sitemap.xml`)).text();
	return [...xml.matchAll(/<loc>[^<]*\/gallery\/([^<\/]+)\/?<\/loc>/g)].map(m => m[1]);
}

const slugs = process.argv.slice(2).length ? process.argv.slice(2) : await sitemapSlugs();
console.log(`checking ${slugs.length} page(s) against ${BASE}`);

const browser = await chromium.launch({ headless: true });
const results = [];

async function check(slug) {
	const url = `${BASE}/gallery/${slug}/`;
	const served = await fetch(url).then(r => r.text()).then(
		h => (h.match(/<meta name="robots" content="([^"]*)"/) || [, 'MISSING'])[1],
		e => `FETCH_ERROR ${e}`);
	const page = await browser.newPage();
	const bad = [];
	page.on('response', r => { if (r.status() >= 400) bad.push(`${r.status()} ${r.url()}`); });
	let rendered = 'LOAD_ERROR';
	try {
		await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 });
		rendered = await page.evaluate(() =>
			[...document.querySelectorAll('meta[name="robots"]')].map(m => m.content).join(' | ') || 'MISSING');
	} catch (e) { bad.push(String(e)); }
	await page.close();
	results.push({ slug, served, rendered, bad });
	const flag = rendered.includes('noindex') || served.includes('noindex') ? 'NOINDEX' : 'ok';
	console.log(`  ${flag.padEnd(8)} served=${served.padEnd(14)} rendered=${rendered.padEnd(14)} ${slug}`);
	if (bad.length) console.log(`           errors: ${bad.join(', ')}`);
}

const queue = [...slugs];
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
	while (queue.length) await check(queue.shift());
}));
await browser.close();

const bad = results.filter(r => r.rendered.includes('noindex') || r.served.includes('noindex'));
console.log(`\n${results.length - bad.length}/${results.length} indexable`);
if (bad.length) {
	console.log('noindex pages:');
	for (const r of bad) console.log(`  ${r.slug}  served=${r.served} rendered=${r.rendered}`);
	process.exit(1);
}

// Drives the gallery in a real browser: clicking cards, walking with the
// arrows, and paging. Written because the gallery's failures this far have all
// been invisible to curl - the image that stayed at opacity 0 served perfectly
// correct HTML, and the page that sat on "Loading…" returned 200.
//
// Needs the dev server already running on :3000 (or pass BASE=...).
//
// Usage:
//   node scripts/gallery-click-test.mjs
//   BASE=https://eise.app node scripts/gallery-click-test.mjs
//   HEADED=1 node scripts/gallery-click-test.mjs      # watch it happen
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://localhost:3000';
const PAGE_SIZE = 60;

let failures = 0;
const check = (name, cond, extra = '') => {
	if (cond) return console.log(`  ok   ${name}`);
	failures++;
	console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
};

const browser = await chromium.launch({ headless: !process.env.HEADED });
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });

// Anything the page logs as an error is a failure in its own right, even if
// the assertions below happen to pass.
const consoleErrors = [];
page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', e => consoleErrors.push(String(e)));
// A console 404 says nothing about which request failed, so record the URL
// separately; a 404 from the gallery API on a deliberate miss is expected,
// a 404 on a page asset is not.
const failedRequests = [];
page.on('response', r => { if (r.status() >= 400) failedRequests.push(`${r.status()} ${r.url()}`); });

/**
 * Wait until the grid is showing something other than `previousHref` first.
 *
 * A URL change is not a content change: the pager swaps the query string
 * immediately and the cards follow when the fetch lands, so asserting straight
 * after waitForURL reads the previous page and fails for the wrong reason.
 */
async function waitForGridChange(previousHref) {
	await page.waitForFunction(
		prev => document.querySelector('a.gallery-card')?.getAttribute('href') !== prev,
		previousHref,
		{ timeout: 15000 },
	);
}

/**
 * Wait for the photo to be decoded AND for its fade-in transition to finish.
 * Reading opacity the moment `complete` flips catches the transition mid-flight
 * at values like 0.998, which is correct behaviour failing a too-strict read.
 */
async function waitForPhotoSettled() {
	await page.waitForFunction(() => {
		const i = document.querySelector('.image-frame img');
		return i && i.complete && i.naturalWidth > 0 && Number(getComputedStyle(i).opacity) === 1;
	}, null, { timeout: 15000 }).catch(() => {});
}

/**
 * Photo settled AND the data fetch finished. A cached image settles instantly,
 * which can still be a tick before `pending` clears, and an arrow pressed in
 * that window is deliberately ignored by the page. `.is-loading` is the class
 * bound to that same `pending`, so it is the honest signal to wait on.
 */
async function waitForPageSettled() {
	await waitForPhotoSettled();
	await page.waitForSelector('.image-content:not(.is-loading)', { timeout: 15000 }).catch(() => {});
}

/** The main photo, as the browser actually renders it. */
async function mainImageState() {
	return page.evaluate(() => {
		const img = document.querySelector('.image-frame img');
		if (!img) return { present: false };
		return {
			present: true,
			src: img.getAttribute('src'),
			complete: img.complete,
			naturalWidth: img.naturalWidth,
			opacity: Number(getComputedStyle(img).opacity),
			spinnerVisible: !!document.querySelector('.image-spinner'),
		};
	});
}

try {
	console.log(`gallery click-through against ${BASE}\n`);

	console.log('the grid');
	await page.goto(`${BASE}/gallery/`, { waitUntil: 'networkidle' });
	const cards = page.locator('a.gallery-card');
	check(`${PAGE_SIZE} cards on page one`, (await cards.count()) === PAGE_SIZE, `got ${await cards.count()}`);
	const firstHref = await cards.first().getAttribute('href');
	check('cards link by slug, not id', /^\/gallery\/[a-z0-9-]*[a-z]-[0-9a-f]{6}\/$/.test(firstHref || ''), firstHref);
	const firstTitle = (await cards.first().locator('.card-title').innerText()).trim();

	console.log('\nclicking a card');
	await cards.first().click();
	await page.waitForURL(`**${firstHref}`);
	check('lands on the image page', page.url().endsWith(firstHref));
	await page.waitForSelector('.image-frame img');
	const h1 = (await page.locator('h1').first().innerText()).trim();
	check('h1 is the image title', h1 === firstTitle, `h1 "${h1}" vs card "${firstTitle}"`);

	// The regression that curl could not see.
	await waitForPhotoSettled();
	const shown = await mainImageState();
	check('the photo actually decoded', shown.naturalWidth > 0, JSON.stringify(shown));
	check('and is visible, not faded out', shown.opacity === 1, `opacity ${shown.opacity}`);
	check('spinner gone once loaded', !shown.spinnerVisible);
	check('no overlay arrows on the photo', (await page.locator('.image-frame .arrow').count()) === 0);
	check('neighbours sit above the photo', await page.evaluate(() => {
		const n = document.querySelector('.neighbours');
		const f = document.querySelector('.image-frame');
		return !!n && !!f && n.getBoundingClientRect().bottom <= f.getBoundingClientRect().top + 1;
	}));

	console.log('\nwalking with the Older link');
	const olderHref = await page.locator('.neighbour').last().getAttribute('href');
	await page.locator('.neighbour').last().click();
	await page.waitForURL(`**${olderHref}`);
	check('navigates to the older image', page.url().endsWith(olderHref));
	await page.waitForSelector('.image-frame img');
	const second = await mainImageState();
	check('a different photo is shown', second.src !== shown.src, second.src);
	await waitForPhotoSettled();
	check('it fades in to visible', (await mainImageState()).opacity === 1);

	console.log('\nkeyboard');
	await page.keyboard.press('ArrowLeft');
	await page.waitForURL(`**${firstHref}`, { timeout: 10000 }).catch(() => {});
	check('ArrowLeft goes back to the newer image', page.url().endsWith(firstHref), page.url());
	// Let the page settle first. A press during loading is deliberately ignored,
	// because prev/next still describe the image being replaced.
	await waitForPageSettled();
	await page.keyboard.press('ArrowRight');
	await page.waitForURL(`**${olderHref}`, { timeout: 10000 }).catch(() => {});
	check('ArrowRight goes to the older one', page.url().endsWith(olderHref), page.url());

	// Mashing an arrow must not walk two images at once.
	await waitForPageSettled();
	await page.keyboard.press('ArrowLeft');
	await page.keyboard.press('ArrowRight');
	await page.waitForTimeout(1500);
	check('a fast Left,Right pair does not skip an image',
		page.url().endsWith(firstHref) || page.url().endsWith(olderHref), page.url());
	await page.keyboard.press('Escape');
	await page.waitForURL('**/gallery/', { timeout: 10000 }).catch(() => {});
	check('Escape returns to the grid', new URL(page.url()).pathname === '/gallery/', page.url());

	console.log('\nback button');
	await cards.first().click();
	await page.waitForURL(`**${firstHref}`);
	await page.goBack();
	await page.waitForURL('**/gallery/');
	check('back lands on the grid', new URL(page.url()).pathname === '/gallery/');
	check('with its cards intact', (await page.locator('a.gallery-card').count()) === PAGE_SIZE);

	console.log('\npaging');
	const pageOneFirst = await page.locator('a.gallery-card').first().getAttribute('href');
	await page.locator('.pager-link', { hasText: 'Older' }).click();
	await page.waitForURL('**/gallery/?page=2');
	check('Older reaches page two', new URL(page.url()).search === '?page=2');
	await waitForGridChange(pageOneFirst);
	const pageTwo = await page.locator('a.gallery-card').count();
	check('page two is full', pageTwo === PAGE_SIZE, `got ${pageTwo}`);
	const pageTwoFirst = await page.locator('a.gallery-card').first().getAttribute('href');
	check('showing different images from page one', pageTwoFirst !== pageOneFirst);
	check('position reads "Page 2"', (await page.locator('.pager-position').innerText()).includes('Page 2'));

	await page.locator('.pager-link', { hasText: 'Older' }).click();
	await page.waitForURL('**/gallery/?page=3');
	await waitForGridChange(pageTwoFirst);
	const pageThree = await page.locator('a.gallery-card').count();
	check('page three holds the remainder', pageThree > 0 && pageThree < PAGE_SIZE, `got ${pageThree}`);
	check('no Older link on the last page',
		(await page.locator('.pager-link', { hasText: 'Older' }).count()) === 0);
	console.log(`       (${PAGE_SIZE} + ${pageTwo} + ${pageThree} = ${PAGE_SIZE + pageTwo + pageThree} images reachable)`);

	// No two pages may share a card, which a stale offset would quietly break.
	const allHrefs = new Set();
	for (const n of ['', '?page=2', '?page=3']) {
		await page.goto(`${BASE}/gallery/${n}`, { waitUntil: 'networkidle' });
		for (const h of await page.locator('a.gallery-card').evaluateAll(
			els => els.map(e => e.getAttribute('href')))) allHrefs.add(h);
	}
	check('the three pages do not overlap', allHrefs.size === PAGE_SIZE + pageTwo + pageThree,
		`${allHrefs.size} distinct of ${PAGE_SIZE + pageTwo + pageThree}`);

	await page.goto(`${BASE}/gallery/?page=2`, { waitUntil: 'networkidle' });
	await page.locator('.pager-link', { hasText: 'Newer' }).click();
	await page.waitForURL(url => !url.search || url.search === '');
	check('Newer walks back to page one', new URL(page.url()).search === '');

	console.log('\nedges');
	await page.goto(`${BASE}/gallery/?page=99`, { waitUntil: 'networkidle' });
	check('a page past the end says so', (await page.locator('.gallery-msg').innerText()).includes('Nothing on page 99'));
	check('and is noindex', await page.evaluate(() =>
		document.querySelector('meta[name="robots"]')?.content.includes('noindex') ?? false));

	console.log('\nconsole');
	// Checked here rather than at the very end: the not-found navigation below
	// asks the API for an image that does not exist, so its 404 is the correct
	// behaviour and would otherwise be reported as a failure.
	check('no console errors through the whole walk', consoleErrors.length === 0,
		failedRequests.slice(0, 3).join(' | ') || consoleErrors.slice(0, 3).join(' | '));

	console.log('\nunknown image');
	await page.goto(`${BASE}/gallery/nothing-by-nobody-aaaaaa/`, { waitUntil: 'networkidle' });
	check('shows the not-found panel', (await page.locator('.not-found').count()) === 1);
	check('with a way back to the gallery',
		(await page.locator('.not-found a[href="/gallery/"]').count()) === 1);
	check('and raises nothing but the expected 404',
		consoleErrors.every(e => /404|Failed to load resource/.test(e)),
		consoleErrors.filter(e => !/404|Failed to load resource/.test(e)).join(' | '));
} catch (err) {
	failures++;
	console.log(`\n  FAIL threw — ${err.message}`);
} finally {
	await browser.close();
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);

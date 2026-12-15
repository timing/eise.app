#!/usr/bin/env node
/**
 * Screenshot a page, or one element of it, from the running dev server.
 *
 * Usage: node scripts/screenshot.mjs <out.png> <url> [selector] [viewportWidth]
 *   node scripts/screenshot.mjs /tmp/home.png http://localhost:3000/ .home-anim 1280
 *
 * Shot at devicePixelRatio 2, so what comes back is what a retina screen shows
 * rather than a blurry half-size version. With no selector it captures the
 * full page.
 */
import { chromium } from 'playwright';

const [out, url, selector, width] = process.argv.slice(2);
if (!out || !url) {
	console.error('Usage: node scripts/screenshot.mjs <out.png> <url> [selector] [viewportWidth]');
	process.exit(1);
}

const browser = await chromium.launch();
try {
	const page = await browser.newPage({
		viewport: { width: Number(width) || 1280, height: 1000 },
		deviceScaleFactor: 2,
	});
	await page.goto(url, { waitUntil: 'networkidle' });
	if (selector) {
		const el = page.locator(selector).first();
		await el.scrollIntoViewIfNeeded();
		// Lets lazy images decode and any entrance transition settle.
		await page.waitForTimeout(600);
		await el.screenshot({ path: out });
	} else {
		await page.waitForTimeout(600);
		await page.screenshot({ path: out, fullPage: true });
	}
	console.log(`Wrote ${out}`);
} finally {
	await browser.close();
}

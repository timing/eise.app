// Screenshots ONE element, not the whole page. Use when reviewing a single
// component (a card, a message block, a dialog) where a full-page shot is
// mostly scrollback.
//
// The dev server (npm run dev on :3000) must be running.
//
// Usage:
//   node scripts/screenshot-element.mjs <url> <selector> <outFile> [width] [scale]
//
//   node scripts/screenshot-element.mjs http://localhost:3000/about/ .maker-card /tmp/card.png
//   node scripts/screenshot-element.mjs http://localhost:3000/about/ .maker-card /tmp/card.png 390
//
// `scale` is deviceScaleFactor (default 2), because a 1x shot of a small card
// is unreadable once it is scaled down for review.

import { chromium } from 'playwright';

const [url, selector, outFile, width = 1280, scale = 2] = process.argv.slice(2);

if (!url || !selector || !outFile) {
	console.error('Usage: node scripts/screenshot-element.mjs <url> <selector> <outFile> [width] [scale]');
	process.exit(1);
}

const browser = await chromium.launch();
const context = await browser.newContext({
	viewport: { width: +width, height: 1000 },
	deviceScaleFactor: +scale,
});
const page = await context.newPage();

const errors = [];
page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message.slice(0, 300)));

await page.goto(url, { waitUntil: 'networkidle', timeout: 40000 });

const el = page.locator(selector).first();
await el.waitFor({ state: 'visible', timeout: 10000 });
// Let fonts and any entry transition settle, or the shot catches a half-faded card.
await page.waitForTimeout(600);
await el.screenshot({ path: outFile });

console.log(`wrote ${outFile}`);
if (errors.length) console.log('console errors:\n' + errors.join('\n'));

await browser.close();

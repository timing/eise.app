// Proves the feedback pair works end to end: the black-stack detector fires on
// a dead stack and stays quiet on a real one, both buttons open the one shared
// form, and the attachment reaches the upload endpoint.
//
// Usage (dev server must be running):
//   node scripts/stack-report-verify.mjs [--real <file>] [--headed]
//                                        [--origin http://localhost:3000]
//                                        [--timeout 600] [--shots <dir>]
//
// Part A  a synthetic near-black image sequence -> reaches the post-processor,
//         logs the brightness line, fires stack_black with the measurement,
//         opens the report form by itself on the black copy, attaches the stack
//         by default, and fires stack_report with trigger=auto_*.
// Part B  a real Mars SER -> reaches the post-processor, logs a healthy
//         brightness line, and fires NOTHING by itself. A detector that only
//         ever fires is worthless, so this half is the one that matters. The
//         welcome screen does open here, and its button has to actually switch
//         Auto colors and Auto levels on; an export then has to record that it
//         did. Then both toolbar buttons are driven: Report (trigger=manual)
//         and Rate, which must leave the button showing the stars it was given.
// Part C  two files stacked separately -> the feedback buttons must still be
//         there. They were not: the batch queue has its own processFile and
//         never mints a stack_job_id, which is what the buttons used to key
//         off, so they vanished for exactly the runs most likely to need them.
//
// Every network side effect is stubbed: the analytics beacon, the upload token
// and POST /feedback-image. No run of this script writes to production.
import { chromium } from 'playwright';
import { encode } from 'fast-png';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
function flag(name, fallback) {
	const i = argv.indexOf(`--${name}`);
	if (i === -1) return fallback;
	const value = argv[i + 1];
	argv.splice(i, 2);
	return value;
}
const origin = flag('origin', 'http://localhost:3000');
const realFile = path.resolve(flag('real', 'Eise-test-files/2022-12-15-2112_9-TW-RGB-Mars.ser'));
const timeoutMs = Number(flag('timeout', '600')) * 1000;
const shotDir = flag('shots', null);
const headed = argv.includes('--headed');
if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

// The beacon posts one event per request as {event, props, ...}.
const eventsNamed = (events, name) => events.filter(e => e.event === name);
const propsOf = (e) => (e && e.props) || {};

const failures = [];
const check = (ok, what, detail = "") => {
	console.log(`${ok ? "ok  " : "FAIL"}  ${what}${detail ? `  ${detail}` : ""}`);
	if (!ok) failures.push(what);
};

// ── fixtures ────────────────────────────────────────────────────────────────
// Near-black rather than pure zero on purpose: that is what the real failures
// look like (a phone exposure of a dark sky), and a literally uniform frame can
// be rejected before stacking, which would test the wrong thing.
function writeNearBlackSequence(dir, count = 12, w = 800, h = 600) {
	const files = [];
	for (let n = 0; n < count; n++) {
		const data = new Uint8Array(w * h * 3);
		for (let i = 0; i < data.length; i++) {
			// Deterministic faint noise, 0-2/255. The peak stays under LIT_LEVEL,
			// so this must classify as near_black.
			data[i] = (i * 2654435761 + n * 97) % 3;
		}
		const file = path.join(dir, `black-${String(n).padStart(3, "0")}.png`);
		fs.writeFileSync(file, encode({ width: w, height: h, data, channels: 3, depth: 8 }));
		files.push(file);
	}
	return files;
}

// ── harness ─────────────────────────────────────────────────────────────────
const browser = await chromium.launch({
	headless: !headed,
	args: ["--enable-unsafe-webgpu", "--use-angle=metal", "--enable-features=Vulkan,WebGPU"],
});

async function newRun() {
	const page = await browser.newPage();
	const events = [];
	const uploads = [];

	// MANDATORY: never let a verification run write to production.
	await page.route("**/a/event", async (route) => {
		try { events.push(JSON.parse(route.request().postData() || "{}")); } catch { /* not JSON */ }
		await route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
	});
	await page.route("**/submissions/token", async (route) => {
		await route.fulfill({ status: 200, contentType: "application/json", body: '{"token":"test-token","expires_in":600}' });
	});
	await page.route("**/feedback-image", async (route) => {
		const req = route.request();
		// multipart, so read the parts off the raw body rather than parsing it.
		const raw = req.postData() || "";
		uploads.push({
			token: req.headers()["x-upload-token"] || null,
			kind: (raw.match(/name="kind"\r?\n\r?\n([^\r\n]*)/) || [])[1] || null,
			jobId: (raw.match(/name="stack_job_id"\r?\n\r?\n([^\r\n]*)/) || [])[1] || null,
			hasPng: raw.includes("PNG") || raw.includes("\x89PNG"),
			bytes: raw.length,
		});
		await route.fulfill({ status: 201, contentType: "application/json", body: '{"id":"t1","path":"feedback/2026-12-25/t1.png"}' });
	});

	page.on("pageerror", (e) => console.log("  [page exception]", e.message));
	page.on("dialog", async (d) => { await d.dismiss(); });
	await page.goto(origin, { waitUntil: "domcontentloaded" });
	return { page, events, uploads };
}

const shot = async (page, name) => {
	if (shotDir) await page.screenshot({ path: path.join(shotDir, `${name}.png`) });
};

async function stack(page, files, { surface = false, batch = false } = {}) {
	await page.waitForFunction(() => {
		const el = document.querySelector('input[type="radio"][value="percentage"]');
		return !!el && !el.disabled;
	}, null, { timeout: 30_000 });
	await page.waitForTimeout(2000);
	await page.check('input[type="radio"][value="percentage"]');
	// A uniformly dark frame has no compact bright target, so planet mode stops
	// it at "No planet or moon detected" before anything stacks. Surface mode is
	// the setting a Moon or Sun shooter is on anyway, and it is the only way to
	// drive a genuinely black capture through the whole pipeline.
	if (surface) await page.check('input[type="radio"][value="sun-moon"]');
	await page.setInputFiles("#file-upload", files);

	const hasDialog = await page.waitForSelector(".batch-choice-dialog", { timeout: 10_000 }).then(() => true).catch(() => false);
	if (hasDialog && batch) {
		// "Stack separately", then the queue needs its own Start press.
		await page.click(".batch-choice-buttons button.btn-primary");
		await page.waitForSelector(".batch-start", { timeout: 30_000 });
		await page.click(".batch-start");
	} else if (hasDialog) {
		await page.click(".batch-choice-buttons button.btn-secondary");
	} else {
		await page.waitForSelector(".selected-files .action-buttons .btn-primary", { timeout: 60_000 });
		await page.click(".selected-files .action-buttons .btn-primary");
	}

	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		const state = await page.evaluate(() => {
			const visible = (sel) => { const el = document.querySelector(sel); return !!el && !!el.offsetParent; };
			return {
				url: location.pathname,
				error: visible(".error-message") ? document.querySelector(".error-message p")?.textContent?.trim() : null,
				webgpuDialog: visible(".webgpu-dialog"),
				colorProfile: visible(".thumbnails .thumbnail-wrapper"),
				quality: visible(".quality-selector, .threshold-controls"),
				batchToolbar: visible(".canvas-topbar-actions"),
			};
		});
		if (state.webgpuDialog) { await page.click(".webgpu-dialog .continue-button"); await page.waitForTimeout(1000); continue; }
		if (state.colorProfile) {
			const auto = await page.$(".thumbnails .thumbnail-wrapper.autodetected") || await page.$(".thumbnails .thumbnail-wrapper");
			await auto.click();
			await page.waitForTimeout(1000);
			continue;
		}
		if (batch && state.batchToolbar) return "batch-post-processor";
		if (state.url.includes("post-processor")) return "post-processor";
		if (state.error) return `error: ${state.error}`;
		if (state.quality) return "waiting on the quality selector";
		await page.waitForTimeout(500);
	}
	return "timed out";
}

/**
 * The in-app log, read out of the Logger bar.
 *
 * Collapses it again before returning: expanded, the log bar paints over the
 * modal (both sit at z-index 20, see the note in PostProcessor.vue) and
 * swallows the clicks on its action row.
 */
async function readLog(page) {
	const btn = await page.$(".logger .expand-button");
	if (btn) await btn.click().catch(() => {});
	await page.waitForTimeout(300);
	const text = (await page.evaluate(() => document.querySelector(".logger-log")?.textContent || "")) || "";
	const collapse = await page.$(".logger.is-expanded .expand-button");
	if (collapse) await collapse.click().catch(() => {});
	await page.waitForTimeout(200);
	return text;
}

/**
 * The welcome screen opens by itself on the first finished stack of a run and
 * covers the toolbar until it is closed, so every part of this script that
 * clicks a toolbar button has to get past it first.
 */
async function dismissWelcome(page) {
	const el = await page.$(".welcome-popup");
	if (!el) return false;
	await page.click(".welcome-popup .popup-close-x");
	await page.waitForTimeout(400);
	return true;
}

const gpuProbe = await (async () => {
	const p = await browser.newPage();
	await p.goto(origin, { waitUntil: "domcontentloaded" });
	const r = await p.evaluate(async () => !!(navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null)));
	await p.close();
	return r;
})();
if (!gpuProbe) {
	console.error("No WebGPU adapter in this browser. Nothing was tested.");
	await browser.close();
	process.exit(1);
}
console.log(`running ${headed ? "headed" : "headless"} on ${process.platform}, WebGPU adapter present\n`);

// ── Part A: a dead stack must be caught ─────────────────────────────────────
console.log("=== Part A: synthetic near-black image sequence ===");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eise-black-"));
try {
	const files = writeNearBlackSequence(dir);
	const { page, events, uploads } = await newRun();
	const outcome = await stack(page, files, { surface: true });
	check(outcome === "post-processor", "a black sequence still finishes and reaches the post-processor", `(${outcome})`);

	if (outcome === "post-processor") {
		await page.waitForTimeout(3000);

		check(!!(await page.$(".canvas-topbar-actions")), "the action row is there, under the separator");
		const popup = await page.$("#feedback-category");
		check(!!popup, "the report form opened by itself");
		check(!(await page.$(".welcome-popup")), "the welcome screen stays away when the report form opens");
		if (popup) {
			const text = await page.textContent(".feedback-popup .popup-intro");
			check(/turned out (almost )?black/i.test(text), "it says the stack turned out black");
			check(/share \(some of\) your data/i.test(text), "it asks for the footage");
			check((await page.inputValue("#feedback-category")) === "black", "the category is preselected to black");
			check(await page.isChecked(".attach-row input"), "the attach checkbox is ticked by default");
			const attachText = await page.textContent(".attach-row");
			check(/won't be published/i.test(attachText), "the checkbox promises it will not be published");
			await shot(page, "auto-black");
		}

		const black = eventsNamed(events, "stack_black");
		check(black.length === 1, "exactly one stack_black event reached the beacon", `(${black.length})`);
		const props = propsOf(black[0]);
		check(["black", "near_black"].includes(props.verdict), "stack_black carries a verdict", `(${props.verdict})`);
		check(typeof props.peak === "number" && props.peak <= 24, "stack_black carries the measured peak", `(peak=${props.peak})`);
		check(!!props.stack_job_id, "stack_black joins to the rest of the job", `(${props.stack_job_id})`);
		check(Array.isArray(props.logs_tail) && props.logs_tail.some(l => /Stack brightness:/.test(l)),
			"the brightness line is in the log tail the event ships");

		check(/\[PostProcessor\] Stack brightness:/.test(await readLog(page)), "the brightness line is in the in-app log");

		if (popup) {
			await page.fill("#feedback-email", "tester@example.com");
			await page.fill("#feedback-message", "verification run");
			await page.click(".feedback-actions .btn-primary");
			await page.waitForTimeout(2000);

			check(uploads.length === 1, "the stack was uploaded with the report", `(${uploads.length})`);
			check(uploads[0]?.kind === "report", "the upload is tagged as a report", `(${uploads[0]?.kind})`);
			check(uploads[0]?.token === "test-token", "the upload carries the CSRF header");
			check(uploads[0]?.jobId === props.stack_job_id, "the upload joins to the same job", `(${uploads[0]?.jobId})`);

			const reports = eventsNamed(events, "stack_report");
			check(reports.length === 1, "submitting fires stack_report", `(${reports.length})`);
			const cp = propsOf(reports[0]);
			check(cp.trigger === "auto_black" || cp.trigger === "auto_near_black", "marked as automatically triggered", `(${cp.trigger})`);
			check(cp.category === "black", "it carries the category", `(${cp.category})`);
			check(cp.email === "tester@example.com", "the email address reaches the beacon");
			check(cp.image_state === "sent", "image_state says the stack was sent", `(${cp.image_state})`);
			check(!!cp.image_path, "the stored path reaches the beacon", `(${cp.image_path})`);
			check(/report is in/i.test(await page.textContent(".feedback-popup .popup-intro").catch(() => "")), "it acknowledges the submission");
			await shot(page, "submitted");
		}
	}
	await page.close();
} finally {
	fs.rmSync(dir, { recursive: true, force: true });
}

// ── Part B: a real stack must be left alone, and both buttons must work ─────
console.log("\n=== Part B: real footage ===");
if (!fs.existsSync(realFile)) {
	check(false, `real test file is missing: ${realFile}`);
} else {
	console.log(`  ${path.basename(realFile)}`);
	const { page, events, uploads } = await newRun();
	const outcome = await stack(page, [realFile]);
	check(outcome === "post-processor", "the real file stacks and reaches the post-processor", `(${outcome})`);
	if (outcome === "post-processor") {
		await page.waitForTimeout(3000);
		check(!(await page.$("#feedback-category")), "no form opens by itself on a real stack");
		check(eventsNamed(events, "stack_black").length === 0, "no stack_black event on a real stack");

		// ── the welcome screen ────────────────────────────────────────────
		// It opens by itself on a healthy stack, and its primary button has to
		// actually tick the two boxes it promises.
		check(!!(await page.$(".welcome-popup")), "the welcome screen opens on a healthy stack");
		await shot(page, "welcome");
		// Three boxes in this section, in order: auto RGB alignment, auto
		// colors, auto levels.
		const readAutoBoxes = () => page.$$eval(
			".color-balance-section .check-stack input[type=checkbox]",
			els => els.map(e => e.checked),
		);
		const before = await readAutoBoxes();
		check(before[1] === false && before[2] === false, "auto colors and auto levels start off", `(${JSON.stringify(before)})`);
		await page.click(".welcome-actions .btn-primary");
		await page.waitForTimeout(1500);
		check(!(await page.$(".welcome-popup")), "the welcome screen closes after enabling");
		const autoBoxes = await readAutoBoxes();
		check(autoBoxes[1] === true && autoBoxes[2] === true, "auto colors and auto levels are both on", `(${JSON.stringify(autoBoxes)})`);
		const wp = propsOf(eventsNamed(events, "post_welcome")[0]);
		check(eventsNamed(events, "post_welcome").length === 1, "closing it fires post_welcome once");
		check(wp.action === "enable", "the event says which button was pressed", `(${wp.action})`);
		check(wp.dont_show_again === false, "and whether it was told not to come back", `(${wp.dont_show_again})`);

		const log = await readLog(page);
		const line = (log.match(/\[PostProcessor\] Stack brightness:.*/) || [])[0] || "";
		check(!!line, "the brightness line is logged for healthy stacks too");
		const peak = Number((line.match(/peak (\d+)\/255/) || [])[1]);
		check(peak > 24, "the measured peak is nowhere near the threshold", `(peak=${peak}/255)`);
		console.log(`      ${line.trim()}`);

		// ── Report, from the toolbar ───────────────────────────────────────
		check(!!(await page.$(".btn-report")), "the toolbar offers Report bad stack");
		check(!(await page.$(".btn-report.needs-attention")), "it is not in the attention state on a healthy stack");
		await shot(page, "toolbar");
		await page.click(".btn-report");
		await page.waitForSelector("#feedback-category", { timeout: 5000 });
		check(!/turned out/i.test(await page.textContent(".feedback-popup .popup-intro")), "the manual form uses the neutral copy");
		check((await page.inputValue("#feedback-category")) === "", "it starts with no category chosen");
		check(eventsNamed(events, "report_open").length === 1, "opening it fires report_open");
		await shot(page, "manual-report");
		// Untick, to prove the opt-out is honoured.
		await page.uncheck(".attach-row input");
		await page.selectOption("#feedback-category", "misaligned");
		await page.fill("#feedback-message", "manual verification run");
		await page.click(".feedback-actions .btn-primary");
		await page.waitForTimeout(1500);
		const mp = propsOf(eventsNamed(events, "stack_report")[0]);
		check(mp.trigger === "manual", "the manual report is marked manual", `(${mp.trigger})`);
		check(mp.category === "misaligned", "the chosen category reaches the beacon", `(${mp.category})`);
		check(mp.has_email === false, "an empty email is sent as absent, not as junk");
		check(mp.image_state === "declined", "unticking the box is recorded as declined", `(${mp.image_state})`);
		check(uploads.length === 0, "and nothing was uploaded", `(${uploads.length})`);
		await page.click(".feedback-popup .popup-close-x");
		await page.waitForTimeout(500);

		// ── the export modal's inline stars ───────────────────────────────
		// A shortcut into the same form. The click must survive the trip: the
		// form opens with that many stars already selected, over an export
		// modal that is still there behind it.
		await page.click(".btn-export");
		await page.waitForSelector(".after-export", { timeout: 5000 });
		check((await page.$$(".after-export .star-btn-inline")).length === 5, "the export modal offers five stars");
		check(!!(await page.$('.after-export .btn-publish')), "and still offers Add to gallery");
		await shot(page, "export-promo");
		// The export event has to say what state the picture left in, or the
		// welcome screen cannot be graded: 'processed' alone does not mean
		// anything was changed. Auto colors and auto levels are on at this
		// point because the welcome screen's button put them there.
		const dl = page.waitForEvent("download", { timeout: 15000 }).catch(() => null);
		await page.click(".export-buttons .export-option:has-text(\"PNG 8-bit\")");
		await dl;
		await page.waitForTimeout(1000);
		const xp = propsOf(eventsNamed(events, "export").find(e => propsOf(e).bit_depth === 8));
		check(xp.post_applied === true, "the export says post-processing was applied", `(${xp.post_applied})`);
		check(xp.auto_colors === true && xp.auto_levels === true, "and names the two settings the welcome screen turned on", `(colors=${xp.auto_colors} levels=${xp.auto_levels})`);

		await page.click(".after-export .star-btn-inline:nth-child(3)");
		await page.waitForSelector(".feedback-popup .rating-stars", { timeout: 5000 });
		const prefilled = await page.$$eval(".feedback-popup .star-btn", els => els.filter(e => e.classList.contains("active")).length);
		check(prefilled === 3, "the form opens with those stars already filled", `(${prefilled})`);
		check(await page.isVisible(".export-popup"), "the export modal is still up behind it");
		check(eventsNamed(events, "rate_open").some(e => propsOf(e).source === "export_popup"), "rate_open records it came from the export modal");
		await shot(page, "export-prefilled");
		await page.click(".feedback-actions .btn-primary");
		await page.waitForTimeout(2000);
		const ep = propsOf(eventsNamed(events, "stack_rating")[0]);
		check(ep.rating === 3, "the prefilled rating is what gets sent", `(${ep.rating})`);
		check(ep.image_state === "sent", "the stack rides along with a rating too", `(${ep.image_state})`);
		check(uploads.some(u => u.kind === "rate"), "and the upload is tagged as a rating");
		await page.click(".feedback-popup .popup-close-x");
		await page.waitForTimeout(500);
		// Rated now, so the inline stars become a receipt with nothing to click.
		check((await page.$$(".after-export .star-btn-inline")).length === 0, "the stars stop being clickable once rated");
		check((await page.$$(".after-export-stars.is-rated .star-glyph.filled")).length === 3, "and show the three that were given");
		await page.click(".export-popup .popup-close-x");
		await page.waitForTimeout(500);

		// The point of the change: the button stays, showing what was given.
		const rated = await page.$(".btn-rate.is-rated");
		check(!!rated, "the Rate button stays visible once rated");
		if (rated) {
			check(await rated.isDisabled(), "and is disabled");
			const label = (await rated.textContent()).trim();
			check(/Rated/.test(label), "and reads Rated", `("${label.replace(/\s+/g, " ")}")`);
			check((label.match(/★/g) || []).length === 3, "showing the three stars that were given", `("${label.replace(/\s+/g, " ")}")`);
			await shot(page, "rated");
		}
	}
	await page.close();
}

// ── Part C: a batch keeps its feedback buttons ─────────────────────────────
console.log("\n=== Part C: two files stacked separately ===");
{
	const batchFiles = [
		path.resolve("Eise-test-files/2022-12-15-2112_9-TW-RGB-Mars.ser"),
		path.resolve("Eise-test-files/16bit-Jupiter__000008__23-06-53__data_trimmed_1-200.ser"),
	];
	if (!batchFiles.every(f => fs.existsSync(f))) {
		check(false, "batch test files are missing");
	} else {
		const { page, events } = await newRun();
		const outcome = await stack(page, batchFiles, { batch: true });
		check(outcome === "batch-post-processor", "the batch finishes and shows the post-processor", `(${outcome})`);
		if (outcome === "batch-post-processor") {
			await page.waitForTimeout(3000);
			check(!!(await page.$(".variant-nav")), "the set navigation is in the top row");
			check(!!(await page.$(".btn-rate")), "Rate is there in batch mode");
			check(!!(await page.$(".btn-report")), "Report is there in batch mode");
			await shot(page, "batch");

			// A batch result has no stack_job_id, so the filename is the only
			// handle on which stack the report is about. It has to be sent.
			await dismissWelcome(page);
			await page.click(".btn-report");
			await page.waitForSelector("#feedback-category", { timeout: 5000 });
			check(await page.isChecked(".attach-row input"), "the stack is attachable in batch mode too");
			await page.click(".feedback-actions .btn-primary");
			await page.waitForTimeout(2000);
			const bp = propsOf(eventsNamed(events, "stack_report")[0]);
			check(!!bp.filename, "the report names the file it is about", `(${bp.filename})`);
			check(bp.image_state === "sent", "and carries that stack, not a neighbour's", `(${bp.image_state})`);
			// Nothing was picked in this run, so the category must be absent
			// rather than a default nobody chose.
			check(bp.category === null, "an untouched category is sent as absent", `(${JSON.stringify(bp.category)})`);
		}
		await page.close();
	}
}

await browser.close();
console.log(failures.length ? `\n${failures.length} FAILED:\n  ${failures.join("\n  ")}` : "\nall checks pass");
process.exit(failures.length ? 1 : 0);

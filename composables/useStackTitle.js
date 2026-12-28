// Stack progress in the browser tab title.
//
// A stack runs for p50 24 s, p75 60 s and p90 137 s, so people switch away
// while it works — 1,824 jobs in 30 days had the tab hidden mid-run. Until now
// the tab said the same thing throughout, so the only way to know whether a
// stack was still going, finished, or waiting for an answer was to switch back
// and look.
//
// Two things matter more than the percentage:
//
//  - The WAITING states. A stack that finished will sit there; a stack that
//    needs a colour profile or a frame threshold picked waits forever. Those
//    get a leading dot so the tab reads as "come back" at a glance.
//  - Surviving the navigation. Reaching the post processor is a route change,
//    and the route sets its own title through useHead. A completed stack would
//    announce itself for one frame and then be overwritten. So the done state
//    is held until the person actually looks at the tab.
//
// How the base title is tracked: a MutationObserver watches <title>. Anything
// written that is not ours is what the app wants, and that is what gets
// restored on release. That keeps this from fighting useHead across
// navigation, without having to know the route's title in advance.

let baseTitle = '';
let ours = null;
let observer = null;
let state = null;
// Re-assert budget, reset whenever a new held state begins.
const MAX_REASSERTS = 3;
let reasserts = 0;

function titleEl() {
	return typeof document === 'undefined' ? null : document.querySelector('title');
}

function watchBase() {
	if (observer || typeof MutationObserver === 'undefined') return;
	const el = titleEl();
	if (!el) return;
	baseTitle = document.title;
	observer = new MutationObserver(() => {
		if (document.title === ours) return;
		// Anything we did not write is the app telling us what it wants.
		baseTitle = document.title;
		// Except while holding a finished or waiting state. Reaching the post
		// processor is a route change and useHead sets that page's title, which
		// would wipe "Stack ready" in the same frame it appeared. Re-assert it;
		// the write below re-enters here once and then matches `ours`, so this
		// settles rather than looping.
		// Capped on purpose. useHead writes the route title several times across
		// a navigation, and an unconditional re-assert turns that into a visible
		// flap: measured 2026-12-28, the tab alternated between "Stack ready"
		// and "Post Processing" three times over four seconds. A few attempts is
		// enough to win a settled navigation; past that the route has the better
		// claim and the person is looking at the post processor anyway.
		if (state && state.kind !== 'working' && reasserts < MAX_REASSERTS) {
			reasserts++;
			render();
		}
	});
	observer.observe(el, { childList: true, characterData: true, subtree: true });
}

function write(text) {
	ours = text;
	document.title = text;
}

function render() {
	if (!state) return;
	if (state.kind === 'working') {
		// No spinner. A tab title is set in a proportional font, so | / - \ are
		// four different widths and the whole string jitters on every tick.
		// The percentage, or the frame counter when there is no percentage, is
		// the liveness signal — and it moves because the pipeline moved, which
		// a spinner cannot claim.
		write(`${state.lead}${state.label} | Eise.app`);
		return;
	}
	write(`${state.mark} ${state.label} | Eise.app`);
}

/**
 * Progress. `pct` may be absent or -1 where the reader cannot know the total;
 * `current` then carries the frame number, which is still movement worth
 * showing. Called often, so it does nothing but build a string.
 */
export function titleWorking(label, pct, current) {
	watchBase();
	let lead = '';
	if (Number.isFinite(pct) && pct >= 0) lead = `${Math.min(99, Math.round(pct))}% `;
	else if (Number.isFinite(current) && current > 0) lead = `frame ${current} `;
	state = { kind: 'working', label, lead };
	render();
}

/**
 * The stack is waiting for a person. Holds until they come back to the tab,
 * because nothing else is going to move it along.
 */
export function titleWaiting(label) {
	watchBase();
	reasserts = 0;
	state = { kind: 'waiting', mark: '●', label };
	render();
	holdUntilSeen();
}

/** Finished, good or bad. Also held until seen, for the same reason. */
export function titleDone(ok, label) {
	watchBase();
	reasserts = 0;
	state = { kind: 'done', mark: ok ? '✓' : '✗', label };
	render();
	holdUntilSeen();
}

/** Give the title back to the app. */
export function titleIdle() {
	state = null;
	if (ours !== null && baseTitle) {
		const want = baseTitle;
		ours = null;
		document.title = want;
	}
	ours = null;
}

// A finished or waiting title is only useful while nobody is looking. Once the
// tab is visible again the person can see the real screen, so hand the title
// back rather than leaving a stale tick in the tab strip.
let holding = false;
function holdUntilSeen() {
	if (holding || typeof document === 'undefined') return;
	if (document.visibilityState === 'visible') {
		// Already looking: let it show briefly, then restore.
		setTimeout(() => { if (state && state.kind !== 'working') titleIdle(); }, 4000);
		return;
	}
	holding = true;
	const onVisible = () => {
		if (document.visibilityState !== 'visible') return;
		document.removeEventListener('visibilitychange', onVisible);
		holding = false;
		if (state && state.kind !== 'working') titleIdle();
	};
	document.addEventListener('visibilitychange', onVisible);
}

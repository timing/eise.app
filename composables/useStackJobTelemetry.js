// One stack attempt produces ONE terminal event, and its heartbeat stops when
// it does. This module owns both facts.
//
// WHY THIS EXISTS
//
// The terminal grew by accretion: whichever component noticed a failure fired
// its own beacon, and the "only once" rule was a `let` inside one of them,
// invisible to the others. A single reader give-up produced three beacons,
// because readers emit `upload-error` before `stack-failed`
// (useImageReader.js:1150-1152) and app.vue turned the first into a watchdog
// failure while two listeners answered the second:
//
//     upload-error  -> app.vue watchdog       -> stack_failed failed_in=watchdog
//     stack-failed  -> app.vue                -> stack_failed failed_in=event
//     stack-failed  -> FileUploader           -> stack_failed failed_in=useImageReader
//
// Measured over the 14 days to 2026-12-26 (gallery-api/scripts/terminal-hygiene.mjs):
// 138 jobs reported 408 stack_failed events. Outcome queries resolve per job and
// take the first terminal, so the funnel was never wrong — but every failed_in /
// reason table was, and so was the Sentry volume on a 5k/month quota.
//
// With the guard at module scope, first writer wins across the whole app. Two
// things fall out for free:
//
//   - The watchdog stops double-reporting. It still fires first on the
//     `upload-error` leg, which is the better beacon anyway: it runs before
//     anything tears the job trace down.
//   - Listener leaks stop mattering. FileUploader subscribes to the bus at
//     setup and never off()s, so returning from /post-processor leaves a dead
//     instance's listener registered next to the live one. Its call now loses.
//
// ORDERING RULE: every reporter captures its props as its FIRST statement, so
// the trace is read before stopHeartbeat() clears it via markStackStop().
// Callers must therefore report first and tear down afterwards, never the
// reverse. That is why stopping the heartbeat lives in here rather than in the
// callers: it cannot be got wrong from outside.

import { useTracking } from '@/composables/useTracking';
import {
	useProcessingState,
	resetUnhandledErrors,
	armStackTerminal,
	claimStackTerminal,
} from '@/composables/useProcessingState';
import { useStackLogTelemetry } from '@/composables/useStackLogTelemetry';
import { reportError } from '@/composables/useSentryReporting';
import { getDesktopBuildProps } from '@/composables/useDesktopSettings';

// stack_ping: 2s heartbeat emitted while a stack is in flight. Fills the blind
// spot between stack_step checkpoints, where a job can die after
// `crop_detected` and send nothing at all. It carries the last
// stack_step reached, time since that step, time since start, tab visibility
// (a hidden tab may be throttled and look "silent"), heap usage where the
// browser exposes it, and the running counts of unhandled errors.
const STACK_PING_INTERVAL_MS = 2000;
const STACK_PING_MAX = 300;  // Safety: cap at 10 minutes to prevent runaway.

// Module scope, not per-composable-call: app.vue, FileUploader and
// VideoFrameProcessor each call useStackJobTelemetry() separately and must all
// see the same timer. The one-shot guard itself lives in useProcessingState,
// next to startNewStackJob() which re-arms it — see the note there for why
// arming it at stack_start alone is not enough.
let pingTimer = null;
let pingCount = 0;

export function useStackJobTelemetry() {
	const { track } = useTracking();
	const { getStackSnapshotProps, markStackStart, markStackStop } = useProcessingState();
	const { resetLogCursor, getLogDelta, handleDeltaAckFailure, getLogTail } = useStackLogTelemetry();

	function pingSnapshot() {
		return { ...getStackSnapshotProps(), ping_seq: pingCount };
	}

	function emitPing() {
		// Telemetry must never be able to take down the run. The first ping is
		// emitted synchronously from startStackJob(), which is called straight
		// out of the stack_start bus handler, so a throw in here propagates into
		// the handler and kills the stack itself — found by
		// `stack-outcome-verify.mjs --fault degraded`, where a throwing
		// performance.memory getter stopped the whole job rather than just
		// costing it a prop. A dropped ping is a rounding error; a dropped stack
		// is the product.
		let snap, delta;
		try {
			snap = pingSnapshot();
			delta = getLogDelta();
			if (delta) Object.assign(snap, delta);
		} catch {
			pingCount++;
			return;
		}
		// track() returns Promise<boolean> from the eise beacon. On failure, push
		// this ping's log lines back into the retry buffer so the next successful
		// ping prepends them. Silent failures (network hiccup, throttled hidden
		// tab) used to lose those lines because getLogDelta advanced the cursor
		// eagerly.
		track('stack_ping', snap).then((ok) => {
			if (!ok && delta) handleDeltaAckFailure(delta);
		});
		pingCount++;
	}

	/**
	 * A genuinely new attempt begins: arm the terminal and start the heartbeat.
	 * Called from the three stack_start sites in app.vue.
	 */
	function startStackJob() {
		// Re-arm BEFORE the already-running check. A previous attempt that never
		// reached a terminal leaves its timer up, and the old code's early return
		// would then have left the guard set from that run, silencing this one's
		// terminal. Every terminal path stops the timer, so this only bites on
		// the pathological case — which is exactly the one that must stay
		// reportable.
		armStackTerminal();
		if (pingTimer) return;  // Already running.
		pingCount = 0;
		resetUnhandledErrors();
		resetLogCursor();  // Only ship logs from this run onward; drain the retry buffer too.
		markStackStart();
		// Fire once immediately so we can tell "processing started" from
		// "processing entered and instantly died" (first ping vs no ping).
		emitPing();
		pingTimer = setInterval(() => {
			if (pingCount >= STACK_PING_MAX) { stopHeartbeat(); return; }
			emitPing();
		}, STACK_PING_INTERVAL_MS);
	}

	function stopHeartbeat() {
		if (!pingTimer) return;
		clearInterval(pingTimer);
		pingTimer = null;
		markStackStop();
	}

	// Shared body for all three terminals. Props are captured before anything
	// is torn down; see the ORDERING RULE above.
	function fire(eventName, props) {
		if (!claimStackTerminal()) return false;
		// Everything below runs AFTER the claim, so a throw here loses this job's
		// only terminal: silently, permanently, and for every path at once, since
		// all three terminals funnel through this one function. The prop sources
		// are plain property reads today, but a future one that throws would take
		// the lot down, and a missing terminal is the failure this whole module
		// exists to prevent. A degraded beacon beats no beacon.
		let payload;
		try {
			// getLogTail: pre-death context even if the pings dropped.
			// getDesktopBuildProps rides the terminal but not the heartbeat: the
			// build cannot change mid-run, and attributing a failure to a shell
			// and bundle only needs it on the event that reports the failure.
			payload = { ...getStackSnapshotProps(), ...getDesktopBuildProps(), ...(getLogTail() || {}), ...(props || {}) };
		} catch (err) {
			payload = {
				...(props || {}),
				telemetry_degraded: String(err?.message || err).slice(0, 150),
			};
		}
		// Reported BEFORE the teardown so the event never depends on it, and so
		// that stopHeartbeat() throwing could not swallow the beacon either.
		track(eventName, payload);
		stopHeartbeat();
		return true;
	}

	/**
	 * @param reason  human-readable cause, shipped verbatim
	 * @param props   extra beacon props; `failed_in` identifies the reporter
	 * @param error   the real exception where one exists. Sentry gets it, once.
	 *                Omit for known user-facing conditions (an unsupported
	 *                FFmpeg shell is a browser limitation, not a bug).
	 * @param sentry  extra Sentry context (component / filename / logs)
	 * @returns true if this call was the one that reported
	 */
	function reportStackFailed(reason, props, error, sentry) {
		const fired = fire('stack_failed', {
			...(props || {}),
			reason: reason ? String(reason).slice(0, 200) : 'unknown',
		});
		if (!fired) return false;
		if (error) {
			reportError(error, {
				component: 'useStackJobTelemetry',
				action: props?.failed_in || 'stacking',
				...(sentry || {}),
			});
		}
		return true;
	}

	function reportStackFinished(props) {
		return fire('stack_finished', props);
	}

	function reportStackCancelled(reason, props) {
		return fire('stack_cancelled', {
			...(props || {}),
			reason: reason || 'user_click',
		});
	}

	return {
		startStackJob,
		stopHeartbeat,
		reportStackFailed,
		reportStackFinished,
		reportStackCancelled,
	};
}

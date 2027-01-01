<template>
	<NuxtLayout>
		<NuxtPage />
	</NuxtLayout>
</template>

<script setup>
import { ref, computed, provide, defineAsyncComponent, watch } from 'vue';
import { useEventBus } from '@/composables/eventBus';
import { titleWorking, titleWaiting, titleDone, titleIdle } from '@/composables/useStackTitle';
import { useStacker, WebGPUUnavailableError } from '@/composables/useStacker';
import { useTracking } from '@/composables/useTracking';
import { useProcessingState, bumpUnhandledError, resetUnhandledErrors } from '@/composables/useProcessingState';
import { reportError } from '@/composables/useSentryReporting';
import { useLiteMode } from '@/composables/useLiteMode';
import { useContinuousStacking } from '@/composables/useContinuousStacking';
import { useStackLogTelemetry } from '@/composables/useStackLogTelemetry';
import { useStackJobTelemetry } from '@/composables/useStackJobTelemetry';

const { on, emit: eventBusEmit, addLog } = useEventBus();
const { stackFramesLocally } = useStacker();
const {
	runContinuousStacking,
	cancel: cancelContinuous,
	results: continuousResults,
	isProcessing: isContinuousProcessing,
	currentPercentage: continuousPercentage,
	lastError: continuousError,
	wasCancelled: continuousCancelled
} = useContinuousStacking();

const { track, trackHumanInteraction } = useTracking();
const {
	getTrackingContext,
	getFrameBudgetProps,
	getStackSnapshotProps,
	getInputFilename,
	getSelectedFileContext,
	markStackStart,
	markStackStep,
	markStackStop,
	mergeStackSettings,
	clearStackSettings,
} = useProcessingState();
const { getLogTail } = useStackLogTelemetry();
const { getDesktopBuildProps, rememberDesktopBuild } = useDesktopSettings();
// Owns the one-shot terminal guard AND the stack_ping heartbeat, so a terminal
// can never be reported twice and can never leave the heartbeat running.
const {
	startStackJob,
	stopHeartbeat,
	reportStackFailed,
	reportStackFinished,
} = useStackJobTelemetry();

// Device baseline: iOS has no performance.memory, so mem_used_mb on stack_ping is
// null there. navigator.deviceMemory (GB, rounded) and hardwareConcurrency give a
// static device-class signal we can bucket iOS silents against. Read once at start
// and ship on stack_start; per-ping updates aren't useful (values never change).
function deviceBaselineProps() {
	if (typeof navigator === 'undefined') return {};
	const out = {};
	if (typeof navigator.deviceMemory === 'number') out.device_memory_gb = navigator.deviceMemory;
	if (typeof navigator.hardwareConcurrency === 'number') out.hardware_concurrency = navigator.hardwareConcurrency;
	return out;
}

function stackStartProps() {
	const filename = getInputFilename();
	return {
		...getTrackingContext(),
		filename: filename ? String(filename).slice(0, 200) : undefined,
		...deviceBaselineProps(),
		// max_frames / lite_mode: the frame budget in force, needed to size the
		// two competing memory allocations apart when a mobile tab is killed
		// mid-stack. See setFrameBudget in useProcessingState for why.
		...getFrameBudgetProps(),
		// Which shell and which web bundle. Null-free in the browser (the
		// helper returns {} there), so only desktop rows carry the keys.
		...getDesktopBuildProps(),
	};
}
const router = useRouter();

// Processing state
const frames = ref([]);
const currentFrame = ref(null);
const selectedFile = ref(null);
const stackedFloat32Data = ref(null);
const stackedImageDimensions = ref(null);
const isProcessing = ref(false);
const isSelectingColorProfile = ref(false);
const isSelectingQuality = ref(false);
const isShowingContinuousResults = ref(false);
const qualityFrames = ref([]);
const qualityWorkers = ref(null);
const qualityUseWebGPU = ref(false);
const qualityFrameReReader = ref(null);
const qualityDrizzleScale = ref(1.5);
const qualitySurfaceMode = ref(false);
const croppedSerData = ref(null);

// Batch processing state
const batchResults = ref([]);
const isBatchProcessing = ref(false);

// WebGPU state
const showWebGPUChoice = ref(false);
const webGPUChoiceData = ref(null);
const webGPUSupported = ref(null);
// Reason WebGPU isn't usable, so error messages can be specific:
//   'available'   — adapter obtained
//   'no_adapter'  — navigator.gpu present but requestAdapter() returned null
//                   (usually: browser hardware acceleration is off, or the
//                   GPU/driver is on Chrome's WebGPU blocklist, or remote desktop)
//   'lost'        — we HAD an adapter and a later probe found none. The GPU
//                   process crashed mid-session; nothing about the browser
//                   config is wrong, so the advice must differ from no_adapter.
//   'error'       — requestAdapter() threw
//   'unsupported' — navigator.gpu missing (Safari, older browsers, Firefox
//                   without dom.webgpu.enabled)
const webGPUStatus = ref(null);
const detectedBrowser = ref('Detecting...');
const forceLiteMode = ref(false);
const isMounted = ref(false);

// Computed
const isMobile = computed(() => {
	if (typeof navigator === 'undefined') return false;
	return /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
});

// Lite mode: only for mobile devices (memory constrained) or manual override
// Desktop without WebGPU uses CPU mode with full features
const liteMode = computed(() => forceLiteMode.value || isMobile.value);
const useGPU = computed(() => webGPUSupported.value === true);

// Sync liteMode to shared state so composables can access it
const { setLiteMode } = useLiteMode();
watch(liteMode, (newValue) => {
	setLiteMode(newValue);
}, { immediate: true });

// Provide state to pages
provide('frames', frames);
provide('currentFrame', currentFrame);
provide('selectedFile', selectedFile);
provide('stackedFloat32Data', stackedFloat32Data);
provide('stackedImageDimensions', stackedImageDimensions);
provide('isProcessing', isProcessing);
provide('isSelectingColorProfile', isSelectingColorProfile);
provide('isSelectingQuality', isSelectingQuality);
provide('isShowingContinuousResults', isShowingContinuousResults);
provide('continuousResults', continuousResults);
provide('isContinuousProcessing', isContinuousProcessing);
provide('continuousPercentage', continuousPercentage);
provide('qualityFrames', qualityFrames);
provide('qualityFrameReReader', qualityFrameReReader);
provide('qualityDrizzleScale', qualityDrizzleScale);
provide('qualitySurfaceMode', qualitySurfaceMode);
provide('qualityUseWebGPU', qualityUseWebGPU);
provide('showWebGPUChoice', showWebGPUChoice);
provide('croppedSerData', croppedSerData);
provide('batchResults', batchResults);
provide('isBatchProcessing', isBatchProcessing);

provide('liteMode', liteMode);
provide('useGPU', useGPU);
provide('isMobile', isMobile);
provide('webGPUSupported', webGPUSupported);
provide('webGPUStatus', webGPUStatus);
provide('refreshWebGpuStatus', () => probeWebGpu({ timeoutMs: ADAPTER_REPROBE_MS }));
provide('detectedBrowser', detectedBrowser);
provide('forceLiteMode', forceLiteMode);
provide('isMounted', isMounted);

// Provide handlers
provide('handlePostProcessing', handlePostProcessing);
provide('handleProcessingStarted', handleProcessingStarted);
provide('handleThresholdSelected', handleThresholdSelected);
provide('handleWebGPUContinueCPU', handleWebGPUContinueCPU);
provide('handleWebGPUCancel', handleWebGPUCancel);
provide('handleContinuousSelected', handleContinuousSelected);
provide('handleCancelContinuous', handleCancelContinuous);
provide('handleAbortContinuous', handleAbortContinuous);

// How long the RE-probe below waits for an answer. A GPU process that is
// restarting does not reject requestAdapter(), it simply never answers, and a
// re-probe exists precisely to stop the next attempt from running -- so it
// cannot itself be the thing that hangs.
//
// Deliberately NOT applied to the probe at mount. There, no answer yet means
// a cold driver as readily as a broken one, and calling a slow machine
// GPU-less would push a perfectly good one onto the CPU path. A re-probe only
// ever runs after a failure has already happened, so the same silence means
// something quite different.
const ADAPTER_REPROBE_MS = 3000;

// Ask the browser for a WebGPU adapter and record why we can or cannot use it.
// Run once at mount, and again after any GPU failure: the mount-time answer is
// only a snapshot. A machine that had a working adapter at page load can lose
// it when the GPU process crashes, and without a re-probe every later attempt
// runs 90 seconds deep before failing on a worker that can no longer init.
async function probeWebGpu({ timeoutMs = 0 } = {}) {
	if (!navigator.gpu) {
		webGPUSupported.value = false;
		webGPUStatus.value = 'unsupported';
		return webGPUStatus.value;
	}
	const hadAdapter = webGPUStatus.value === 'available';
	const TIMED_OUT = Symbol('adapter-probe-timeout');
	let timer;
	try {
		const pending = navigator.gpu.requestAdapter();
		// Once the race is lost this promise is nobody's: a late rejection
		// from it would surface as an unhandled rejection, and app.vue counts
		// those into the job's `errors` prop.
		if (timeoutMs) pending.catch(() => {});
		const adapter = timeoutMs
			? await Promise.race([pending, new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs); })])
			: await pending;
		if (adapter === TIMED_OUT) {
			webGPUSupported.value = false;
			webGPUStatus.value = hadAdapter ? 'lost' : 'error';
			return webGPUStatus.value;
		}
		webGPUSupported.value = !!adapter;
		// Losing an adapter we once had is a crashed GPU process, not a browser
		// setting. Keep the two apart so the error card can say the right thing.
		webGPUStatus.value = adapter ? 'available' : (hadAdapter ? 'lost' : 'no_adapter');
	} catch (e) {
		webGPUSupported.value = false;
		webGPUStatus.value = hadAdapter ? 'lost' : 'error';
	} finally {
		clearTimeout(timer);
	}
	return webGPUStatus.value;
}

// Browser detection
function detectBrowser() {
	const ua = navigator.userAgent;
	let browser = 'Unknown browser';

	if (/CriOS/.test(ua)) {
		const match = ua.match(/CriOS\/(\d+)/);
		browser = `Chrome on iOS ${match ? match[1] : ''}`;
	} else if (/FxiOS/.test(ua)) {
		const match = ua.match(/FxiOS\/(\d+)/);
		browser = `Firefox on iOS ${match ? match[1] : ''}`;
	} else if (/EdgiOS/.test(ua)) {
		const match = ua.match(/EdgiOS\/(\d+)/);
		browser = `Edge on iOS ${match ? match[1] : ''}`;
	} else if (/Edg\//.test(ua)) {
		const match = ua.match(/Edg\/(\d+)/);
		browser = `Edge ${match ? match[1] : ''}`;
	} else if (/Firefox\//.test(ua)) {
		const match = ua.match(/Firefox\/(\d+)/);
		browser = `Firefox ${match ? match[1] : ''}`;
	} else if (/Chrome\//.test(ua) && !/Chromium/.test(ua)) {
		const match = ua.match(/Chrome\/(\d+)/);
		browser = `Chrome ${match ? match[1] : ''}`;
	} else if (/Safari\//.test(ua) && /Version\//.test(ua)) {
		const match = ua.match(/Version\/(\d+)/);
		browser = `Safari ${match ? match[1] : ''}`;
	}

	if (/Android/.test(ua)) {
		const androidMatch = ua.match(/Android (\d+)/);
		browser += ` on Android ${androidMatch ? androidMatch[1] : ''}`;
	} else if (/iPhone|iPad|iPod/.test(ua)) {
		const iosMatch = ua.match(/OS (\d+)/);
		browser += ` on iOS ${iosMatch ? iosMatch[1] : ''}`;
	} else if (/Mac OS X/.test(ua)) {
		browser += ' on macOS';
	} else if (/Windows/.test(ua)) {
		browser += ' on Windows';
	} else if (/Linux/.test(ua)) {
		browser += ' on Linux';
	}

	return browser;
}

// Watchdog: promotes silent hangs during processing into stack_failed events
// so "stack_step then silence" sessions (see video_reader A/B analysis) stop
// looking like abandonment. Fires at most once per run.
//
// stackInFlight is a dedicated flag driven by explicit stack lifecycle events
// (start / finished / failed / cancelled) so cancel-then-hang doesn't emit a
// bogus stack_failed for the cancelled run. isProcessing.value would work most
// of the time, but a few code paths leave it true after cancel.
let stackInFlight = false;
// Set by `cancel-processing`, cleared when a new job starts. Readers check
// their own `cancelled` flag only at loop boundaries (useAviReader.js:509 and
// :1386, and the same shape in the other readers), so analysis that had already
// finished still emits `quality-selection-ready` after the user cancels — and
// the frame selector appeared on top of the "cancelled" message. Reproduced on
// production as well as locally, at every cancel time from 2s to 6s, by
// scripts/cancel-repro.mjs. This is the choke point that keeps a cancelled run
// off the screen; stopping the work itself is a reader-side fix.
let jobCancelled = false;
// One-shot guard for the pagehide/visibilitychange abandoned beacon (see the
// pagehide handler below). Reset on each stack start.
let stackAbandonedFired = false;

// Warm the post-processor chunks in the background while the stack runs. The
// stack takes seconds-to-minutes, so by the time we navigate on success the
// chunks are already cached against the currently-running bundle's hashes.
// Without this, a deploy that happens mid-stack invalidates the CDN hashes
// the running tab is about to request, defineAsyncComponent's import() at
// pages/post-processor.vue:17-18 gets undefined back, Vue reads `.default`
// on it, and the user sees "Cannot read properties of undefined (reading
// 'default')" right after their successful stack. Fire-and-forget: browser
// caches the module, navigation-time import reuses the cached response.
// Both components preloaded because batch mode can arrive at the same page.
function preloadPostProcessor() {
	if (typeof window === 'undefined') return;
	import('@/components/PostProcessor.vue').catch(() => {});
	import('@/components/BatchPostProcessor.vue').catch(() => {});
}

// Watchdog beacon. Readers emit `upload-error` before `stack-failed`, so for a
// reader give-up this is the FIRST reporter to run and therefore the one that
// wins — which is what we want: it runs before anything tears the job trace
// down, so it carries a live last_step. The explicit report that follows is a
// no-op, and that is the ~104 jobs/14d of duplicate stack_failed gone.
function trackWatchdogFailure(kind, message) {
	if (!stackInFlight) return;
	if (isBatchProcessing.value) return;  // Batch mode owns its own error tracking.
	stackInFlight = false;
	// filename matters here: with first-writer-wins, a job the watchdog reports
	// never reaches FileUploader's reporter, which is what used to attach the
	// filename. Without this the ~104 jobs/14d the watchdog wins would name no
	// file at all. file_count stays FileUploader's, it has no meaning up here.
	const filename = getInputFilename();
	reportStackFailed(`unhandled:${kind}:${String(message || '').slice(0, 150)}`, {
		failed_in: 'watchdog',
		filename: filename ? String(filename).slice(0, 200) : undefined,
	});
}

// Coarse buckets for file_rejected. The raw message is kept too, but messages
// are long, interpolated with filenames/dimensions, and get reworded — grouping
// the analytics on a stable category is what makes the report readable.
// Order matters: first match wins, so put the specific patterns first.
const REJECT_CATEGORIES = [
	[/mixed with|Multiple non-SER/i, 'bad_combination'],
	[/not supported|unsupported|already demosaiced|use SER or AVI/i, 'unsupported_format'],
	[/too large|exceeds|downscale below|ran out of memory|allocation failed/i, 'too_large'],
	// Must match the real copy in gpuRequiredError() (FileUploader.vue:1238): the
	// no-adapter card says "can't access the GPU", the CPU-toggle variant says
	// "needs GPU processing". Neither contains the literal "WebGPU", so the old
	// patterns never fired and every GPU block landed in `other`.
	[/access the GPU|needs GPU processing|GPU is required|requires GPU|WebGPU|Processing back to GPU/i, 'gpu_required'],
	[/corrupt|could not be read|failed to parse|no video frames|may be corrupted/i, 'unreadable'],
	[/couldn't open this image|failed to load any images|failed to load/i, 'decode_failed'],
];

let lastRejectKey = '';
// Pre-start rejection. Deliberately NOT a stack_* event: there is no job, so it
// must not join to stack_job_id or it would pollute the stack funnel. Deduped
// on category+ext because several sites emit twice for one user action.
function trackFileRejected(source, message) {
	const msg = String(message || '').slice(0, 200);
	const category = (REJECT_CATEGORIES.find(([re]) => re.test(msg)) || [null, 'other'])[1];
	const fileCtx = getSelectedFileContext() || {};
	// Signature includes the selection itself, so re-picking a different file
	// and hitting the same category still reports (only true double-emits for
	// one user action are suppressed).
	const key = `${category}|${fileCtx.file_ext || '?'}|${fileCtx.file_count || 0}|${fileCtx.file_mb || 0}`;
	if (key === lastRejectKey) return;
	lastRejectKey = key;
	// gpu_enabled comes from setTrackingContext(), which only runs once a reader
	// has been picked — i.e. always AFTER this point, so it is null on every
	// rejection. Ship the pre-start GPU facts instead: capability + the reason
	// it is unusable, which is exactly what the gpu_required category needs.
	track('file_rejected', {
		...fileCtx,
		category,
		source,
		reason: msg,
		gpu_enabled: getTrackingContext()?.gpu_enabled ?? null,
		gpu_available: webGPUSupported.value,
		gpu_status: webGPUStatus.value,
		lite_mode: liteMode.value,
		// Rejections have no stack_job_id to join a stack_start's version to,
		// so the build has to ride along here.
		...getDesktopBuildProps(),
	});
}

onMounted(async () => {
	isMounted.value = true;
	trackHumanInteraction();

	// Electron: emit launch + first-launch events with platform/arch/version so
	// we can slice DAU and installs by desktop build. No-op in the browser.
	if (typeof window !== 'undefined' && window.electronAPI?.getPlatformInfo) {
		try {
			const info = await window.electronAPI.getPlatformInfo();
			rememberDesktopBuild(info);
			track('electron_launch', info);
			const isFirst = await window.electronAPI.consumeFirstLaunch();
			if (isFirst) track('electron_first_launch', info);

			// The three moments of a self-update, none of which were visible
			// before: staged, applied on the launch after, or never downloaded
			// at all. The last one is the one that matters — a permanent abort
			// and "nothing to do" look identical from outside, which is how
			// auto-updating stayed broken from 2026-11-06 to 2026-12-18.
			if (info.applied_update) {
				track('electron_update_applied', { ...info, applied_update: info.applied_update });
			}
			window.electronAPI.onUpdateReady?.(() => {
				track('electron_update_ready', info);
			});
			window.electronAPI.onUpdateFailed?.((failure) => {
				track('electron_update_failed', { ...info, reason: String(failure?.reason || 'unknown').slice(0, 200) });
			});
		} catch (e) {
			console.warn('electron launch tracking failed:', e);
		}
	}

	const urlParams = new URLSearchParams(window.location.search);
	if (urlParams.get('lite') === '1' || urlParams.get('lite') === 'true') {
		forceLiteMode.value = true;
	}

	detectedBrowser.value = detectBrowser();

	await probeWebGpu();

	// Tab title. A stack outlives the user's attention — p90 is 137 s — so the
	// tab is the only surface still in front of them once they switch away.
	// Driven entirely off events that already exist; see useStackTitle.js.
	on('stacking-started', () => titleWorking('Stacking'));
	on('update-loading', (data) => {
		// Payload is inconsistent across readers: an object from most, a bare
		// number from useAviReader, and progress -1 where the total is unknown.
		if (typeof data !== 'object' || !data) return titleWorking('Working');
		titleWorking(data.total && data.current ? 'Analysing frames' : 'Working', data.progress, data.current);
	});
	on('show-color-profile-selector', () => titleWaiting('Pick a colour profile'));
	on('stacked-image-ready', () => titleDone(true, 'Stack ready'));
	on('upload-error', () => titleDone(false, 'Stack failed'));
	on('cancel-processing', () => titleIdle());

	on('postProcessing', handlePostProcessing);
	on('stacked-image-ready', handleStackedImageReady);
	on('batch-started', handleBatchStarted);
	on('batch-complete', handleBatchComplete);
	// Prevent OS from suspending the Electron app while a stack is in progress
	if (typeof window !== 'undefined' && window.electronAPI?.startPowerSaveBlocker) {
		on('stacking-started', () => { window.electronAPI.startPowerSaveBlocker(); });
		on('stacked-image-ready', () => { window.electronAPI.stopPowerSaveBlocker(); });
		on('upload-error', () => { window.electronAPI.stopPowerSaveBlocker(); });
	}
	on('show-color-profile-selector', () => {
		isSelectingColorProfile.value = true;
	});
	on('color-profile-selected', () => {
		isSelectingColorProfile.value = false;
		isProcessing.value = true;
		stackInFlight = true;
		// Emit start-loading immediately so VideoFrameProcessor shows loading state
		eventBusEmit('start-loading', 'Preparing to analyze...');
		track('stack_start', stackStartProps());
		preloadPostProcessor();
		stackAbandonedFired = false;  // Fresh job: allow one abandoned event again.
		jobCancelled = false;
		startStackJob();
	});
	on('debayer-processing-started', () => {
		// For SER files where color profile selector was skipped (e.g., forced pattern)
		isProcessing.value = true;
		stackInFlight = true;
		eventBusEmit('start-loading', 'Preparing to analyze...');
		track('stack_start', stackStartProps());
		preloadPostProcessor();
		stackAbandonedFired = false;  // Fresh job: allow one abandoned event again.
		jobCancelled = false;
		startStackJob();
	});
	on('quality-selection-ready', handleQualitySelectionReady);
	on('cropped-ser-ready', (data) => {
		croppedSerData.value = data;
	});
	on('stack-step', (step, props) => {
		// Mid-pipeline funnel checkpoint. Carries reader/gpu/job_id so we can
		// see how far each attempt gets before dropping to cancel/fail.
		// Optional second arg carries step-specific detail (the NCC dispatch
		// steps use it to ship AP count, search radius and dispatch timings).
		// Tracking context goes last so a step can never shadow reader/job id.
		markStackStep(step);  // Shared trace: every terminal site reads last_step from it.
		track('stack_step', { step, ...(props || {}), ...getTrackingContext() });
	});
	// Lifecycle only: flip the UI flags. The beacon, the Sentry report and the
	// heartbeat teardown all belong to useStackJobTelemetry, whichever reporter got
	// there first. This file used to fire its own stack_failed here as well,
	// which is why a reader give-up logged two or three times (138 jobs / 408
	// events per 14 days, gallery-api/scripts/terminal-hygiene.mjs).
	on('stack-failed', () => {
		// In batch mode, batch processing handles individual failures.
		if (isBatchProcessing.value) return;
		stackInFlight = false;  // Explicit failure, watchdog stays quiet.
		isProcessing.value = false;
	});
	on('cancel-processing', () => { stackInFlight = false; jobCancelled = true; stopHeartbeat(); });

	// Every `upload-error` bus emit paints a red banner in FileUploader.vue
	// (~15 catch-all failure sites, from FFmpeg OOM to worker-caught GPU faults).
	// Without this hook those never reach the analytics beacon — the user sees
	// the failure, we don't. Route them through the enriched stack_failed path.
	// Payload may be a plain string OR `{ message, alternatives }` (actionable
	// card variant) — unwrap so analytics doesn't log `[object Object]`.
	// When no stack is in flight the same emit means we turned the user away
	// BEFORE they ever got a job: unsupported format, bad file combination,
	// header parse failure, GPU required. Those used to return early here and
	// vanish, which is why the interacted -> stack_start funnel has a blind
	// 50%. Fire file_rejected instead so the pre-start drop-off is diagnosable.
	on('upload-error', (payload) => {
		const message = typeof payload === 'string' ? payload : (payload?.message || 'unknown');
		if (!stackInFlight) { trackFileRejected('upload_error', message); return; }
		trackWatchdogFailure('upload_error', message);
	});

	// Analytics-only channel for reject paths that never touch upload-error
	// (alert() + clearSelection sites). Paints no UI.
	on('file-rejected', (payload) => {
		trackFileRejected(payload?.source || 'unknown', payload?.message || 'unknown');
	});

	// Watchdog: catch unhandled rejections/errors during processing so the
	// "stack_step then silence" pattern we saw in the video_reader A/B test
	// surfaces as stack_failed instead of looking like abandonment. Only fires
	// while a stack is in flight (isProcessing) and only once per run.
	// Also increments the counters that ride along on stack_ping so we can
	// see WHEN in the ping timeline an error appeared, not just that one did.
	window.addEventListener('unhandledrejection', (ev) => {
		const msg = ev.reason?.message || String(ev.reason || '');
		if (stackInFlight) bumpUnhandledError(`rejection:${msg}`);
		trackWatchdogFailure('rejection', msg);
	});
	window.addEventListener('error', (ev) => {
		const msg = ev.message || 'error';
		if (stackInFlight) bumpUnhandledError(`error:${msg}`);
		trackWatchdogFailure('error', msg);
	});

	// Tab-close / navigation beacon. Silent jobs are dominated by "≤1 ping ever"
	// (60-90% per bucket) with ~50% of them showing the session was still alive
	// afterwards — meaning the ping stream broke, not the JS. On iOS Safari
	// specifically, keepalive:true fetches often don't survive real pagehide.
	// navigator.sendBeacon is the browser-guaranteed delivery for that exact
	// moment. One-shot per job: guarded by stackAbandonedFired so hidden->
	// visible->hidden doesn't double-fire.
	window.addEventListener('pagehide', () => fireStackAbandoned('pagehide'));
	// Plan-B: iOS Safari can freeze a hidden tab and kill it later without ever
	// running pagehide. Fire on hidden too — better to have an early snapshot
	// than nothing. If the user comes back visibility=visible we don't undo it,
	// but the guard keeps us from re-firing on the next hide.
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'hidden') fireStackAbandoned('hidden');
	});
});

function fireStackAbandoned(at) {
	if (!stackInFlight || stackAbandonedFired) return;
	if (typeof window === 'undefined' || !window.eise || typeof window.eise.sendBeacon !== 'function') return;
	stackAbandonedFired = true;
	// Not a terminal: the job may still be alive and finish normally after the
	// tab comes back, so this deliberately bypasses useStackJobTelemetry's guard.
	const snap = getStackSnapshotProps();
	const tail = getLogTail();
	// Fire-and-forget — sendBeacon queues the request even as the tab dies.
	window.eise.sendBeacon('stack_abandoned', {
		...snap,
		...(tail || {}),
		abandoned_at: at,  // 'pagehide' | 'hidden' — disambiguates silence-cause in analytics.
	});
}

const { getStackingMode, setContinuousResults } = useProcessingState();

function handleQualitySelectionReady(data) {
	// The user cancelled while this was in flight: don't put them in the frame
	// selector they just backed out of.
	if (jobCancelled) return;
	qualityFrames.value = data.frames;
	qualityWorkers.value = data.workers;
	qualityUseWebGPU.value = data.useWebGPU || false;
	qualityFrameReReader.value = data.frameReReader || null;
	qualityDrizzleScale.value = data.drizzleScale || 1.5;
	qualitySurfaceMode.value = data.surfaceMode || false;

	// Reset results when starting new selection
	setContinuousResults([]);

	if (getStackingMode() === 'continuous') {
		isShowingContinuousResults.value = true;
	} else {
		isSelectingQuality.value = true;
	}
	eventBusEmit('stop-loading');
}

// Watcher for starting continuous stacking process
// The two states that wait for a person rather than for the machine. Watched
// rather than hooked at each call site, because both flags are set from
// several places and a missed one would leave a percentage frozen in the tab
// on a stack that is actually just waiting for an answer.
watch([isSelectingQuality, isShowingContinuousResults], ([quality, continuous]) => {
	if (quality) titleWaiting('Pick your frames');
	else if (continuous) titleWaiting('Choose a stack');
});

watch(isShowingContinuousResults, (newValue) => {
	if (newValue && continuousResults.value.length === 0 && !isContinuousProcessing.value) {
		runContinuousStacking(qualityFrames.value, {
			drizzleScale: qualityDrizzleScale.value,
			useWebGPU: qualityUseWebGPU.value,
			frameReReader: qualityFrameReReader.value,
			surfaceMode: qualitySurfaceMode.value
		});
	}
});

// Auto-navigate when complete
watch(isContinuousProcessing, (isNowProcessing) => {
    // Nothing produced and the user didn't abort: the run died. Fire the
    // terminal here rather than in the composable so it carries the same ping
    // snapshot / job props every other terminal does.
    if (!isNowProcessing && isShowingContinuousResults.value && continuousResults.value.length === 0 && !continuousCancelled.value) {
        failContinuousJob(continuousError.value);
        return;
    }
    if (!isNowProcessing && isShowingContinuousResults.value && continuousResults.value.length > 0) {
        addLog('Continuous Stacking: Complete, transitioning to post-processor');
        
        // Find the result closest to 50%
        let targetResult = continuousResults.value[0];
        let minDiff = Math.abs(targetResult.percentage - 50);
        
        for (const res of continuousResults.value) {
            const diff = Math.abs(res.percentage - 50);
            if (diff < minDiff) {
                minDiff = diff;
                targetResult = res;
            }
        }
        
        addLog(`Continuous Stacking: Defaulting to ${targetResult.percentage}% stack`);
        handleContinuousSelected(targetResult);
    }
});

function handleContinuousSelected(result) {
	// Reachable from the completion watcher above OR from a user click on a
	// snapshot mid-run, so this is the one chokepoint both success routes pass
	// through. finishContinuousJob is one-shot.
	finishContinuousJob();
	isShowingContinuousResults.value = false;
    
    // Transform all results into the format used by the Batch Post Processor
    // Match the { id, name, result: { blob, float32Data, width, height } } structure
    const formattedResults = continuousResults.value.map(res => ({
        id: `continuous-${res.percentage}`,
        name: `${res.percentage}% Stack`,
        sharpness: res.sharpness,
        frameCount: res.frameCount,
        result: {
            blob: res.blob,
            float32Data: res.float32Data,
            width: res.width,
            height: res.height
        }
    }));

    // Sort by percentage so they appear in order in the selector
    formattedResults.sort((a, b) => {
        const pctA = parseInt(a.name);
        const pctB = parseInt(b.name);
        return pctA - pctB;
    });

    batchResults.value = formattedResults;
    isBatchProcessing.value = true;
    
    // Find the index of the clicked result to start there
    const selectedIndex = formattedResults.findIndex(r => r.id === `continuous-${result.percentage}`);
    const { setBatchStartIndex } = useProcessingState();
    setBatchStartIndex(selectedIndex >= 0 ? selectedIndex : 0);
    
    // Also set the current 'primary' file to the one the user clicked on
    stackedFloat32Data.value = result.float32Data || null;
    stackedImageDimensions.value = { width: result.width, height: result.height };
    
	navigateTo('/post-processor/');
}

function handleCancelContinuous() {
	isShowingContinuousResults.value = false;
	isProcessing.value = false;
	// Go back to main menu
	router.push('/');
}

function handleAbortContinuous() {
    addLog('Continuous Stacking: User requested abort');
    cancelContinuous();
}


async function handleThresholdSelected(data) {
	isSelectingQuality.value = false;

	const hasValidWorkers = qualityWorkers.value && qualityWorkers.value.length > 0;
	const isTwoPassMode = qualityFrameReReader.value !== null;
	const canStack = qualityUseWebGPU.value || hasValidWorkers;

	if (data.frames && data.frames.length > 0 && canStack) {
		eventBusEmit('start-loading', 'Stacking selected frames...');
		addLog(`Stacking ${data.frames.length} frames (${Math.round(data.percentage * 100)}% threshold)${isTwoPassMode ? ' (two-pass mode)' : ''}`);
		// The quality threshold is only known here; the stacker records the rest.
		mergeStackSettings({
			quality_percent: Math.round(data.percentage * 100),
			frames_available: qualityFrames.value?.length || data.frames.length,
		});

		// In two-pass mode, frames are re-read from file during stacking, so we can free the buffers now
		if (isTwoPassMode) {
			for (const frame of qualityFrames.value) {
				delete frame.uint8Buffer;
				delete frame.blob;
			}
		}

		const stackingWorker = hasValidWorkers ? qualityWorkers.value[0] : null;

		try {
			const stackResult = await stackFramesLocally(data.frames, stackingWorker, qualityDrizzleScale.value, qualityUseWebGPU.value, qualityFrameReReader.value);

			if (hasValidWorkers) {
				qualityWorkers.value.forEach(worker => worker.terminate());
			}
			qualityWorkers.value = null;
			qualityFrameReReader.value = null;

			if (stackResult && stackResult.blob) {
				addLog('Client-side stacking complete');
				eventBusEmit('stacked-image-ready', {
					blob: stackResult.blob,
					float32Data: stackResult.float32Data,
					width: stackResult.width,
					height: stackResult.height
				});
			} else {
				addLog('Client-side stacking failed - no valid frames');
				eventBusEmit('stop-loading');
				isProcessing.value = false;
			}
		} catch (error) {
			if (error instanceof WebGPUUnavailableError) {
				addLog(`WebGPU not available: ${error.message}`);
				eventBusEmit('stop-loading');
				webGPUChoiceData.value = {
					frames: data.frames,
					stackingWorker,
					hasValidWorkers,
					drizzleScale: qualityDrizzleScale.value,
					frameReReader: qualityFrameReReader.value
				};
				showWebGPUChoice.value = true;
			} else {
				addLog(`Stacking error: ${error.message}`);
				eventBusEmit('stop-loading');
				isProcessing.value = false;
				if (hasValidWorkers) {
					qualityWorkers.value.forEach(worker => worker.terminate());
				}
				qualityWorkers.value = null;
				qualityFrameReReader.value = null;
				reportError(error);
			}
		}
	} else {
		addLog('No frames selected for stacking');
		isProcessing.value = false;
	}
}

async function handleWebGPUContinueCPU() {
	showWebGPUChoice.value = false;
	const data = webGPUChoiceData.value;
	webGPUChoiceData.value = null;

	if (!data) return;

	addLog('Continuing with CPU stacking (slower but compatible)...');
	eventBusEmit('start-loading', 'Stacking with CPU...');

	try {
		const stackResult = await stackFramesLocally(
			data.frames,
			data.stackingWorker,
			data.drizzleScale,
			false,
			data.frameReReader
		);

		if (data.hasValidWorkers) {
			qualityWorkers.value?.forEach(worker => worker.terminate());
		}
		qualityWorkers.value = null;
		qualityFrameReReader.value = null;

		if (stackResult && stackResult.blob) {
			addLog('CPU stacking complete');
			eventBusEmit('stacked-image-ready', {
				blob: stackResult.blob,
				float32Data: stackResult.float32Data,
				width: stackResult.width,
				height: stackResult.height
			});
		} else {
			addLog('CPU stacking failed - no valid frames');
			eventBusEmit('stop-loading');
			isProcessing.value = false;
		}
	} catch (error) {
		addLog(`CPU stacking error: ${error.message}`);
		eventBusEmit('stop-loading');
		isProcessing.value = false;
		if (data.hasValidWorkers) {
			qualityWorkers.value?.forEach(worker => worker.terminate());
		}
		qualityWorkers.value = null;
		qualityFrameReReader.value = null;
		reportError(error);
	}
}

function handleWebGPUCancel() {
	showWebGPUChoice.value = false;
	const data = webGPUChoiceData.value;
	webGPUChoiceData.value = null;

	addLog('Stacking cancelled by user');
	eventBusEmit('cancel-processing');

	if (data?.hasValidWorkers) {
		qualityWorkers.value?.forEach(worker => worker.terminate());
	}
	qualityWorkers.value = null;
	qualityFrameReReader.value = null;
	isProcessing.value = false;
}

// Continuous mode has its own terminal path. handleStackedImageReady below
// returns early while isShowingContinuousResults is true, and the success
// route out of continuous mode is handleContinuousSelected -> navigateTo,
// which never touched the beacon. Combined with the swallowed catch in
// useContinuousStacking, that left continuous runs with no terminal event at
// all: 530 starts in the 30 days to 2026-12-25 produced 2 stack_finished and
// 324 silent jobs (61%, vs 27% for single mode), which is 13% of the entire
// silent bucket. These two functions close that.
function finishContinuousJob() {
	stackInFlight = false;
	reportStackFinished({ snapshot_count: continuousResults.value.length });
}

function failContinuousJob(reason) {
	stackInFlight = false;
	reportStackFailed(reason, { component: 'useContinuousStacking', failed_in: 'continuous' });
	isProcessing.value = false;
}

async function handleStackedImageReady(data) {
	// Skip if batch processing or continuous stacking is active
	if (isBatchProcessing.value || isShowingContinuousResults.value) {
		return;
	}
	// Same reason as handleQualitySelectionReady: a cancelled run whose stack
	// was already finishing must not navigate the user into the post-processor.
	if (jobCancelled) return;

	selectedFile.value = data.blob;
	stackedFloat32Data.value = data.float32Data || null;
	stackedImageDimensions.value = (data.width && data.height) ? { width: data.width, height: data.height } : null;
	isProcessing.value = false;
	stackInFlight = false;
	reportStackFinished();
	navigateTo('/post-processor/');
}

// Batch processing handlers
function handleBatchStarted() {
	isBatchProcessing.value = true;
}

function handleBatchComplete(data) {
	isBatchProcessing.value = false;
	batchResults.value = data.results || [];
	isProcessing.value = false;
	track('batch_stack_finished', {
		...getTrackingContext(),
		file_count: data.totalCount,
		success_count: data.successCount
	});
	navigateTo('/post-processor/');
}

function handleProcessingStarted() {
	isProcessing.value = true;
	stackInFlight = true;
	track('stack_start', stackStartProps());
	preloadPostProcessor();
	stackAbandonedFired = false;  // Fresh job: allow one abandoned event again.
	jobCancelled = false;
	startStackJob();
}

async function handlePostProcessing(data, float32Data = null, width = 0, height = 0) {
	if (isShowingContinuousResults.value) {
		return;
	}
	selectedFile.value = data;
	// These MUST be written on every route into the post processor, including
	// the ones that have no 16-bit data to offer.
	//
	// They live on app.vue, which never unmounts, so leaving them alone does
	// not mean "no float32 data" — it means "whatever the last stack put
	// there". This handler used to leave them alone, so opening a plain image
	// after any stack handed the post processor the new file together with the
	// OLD stack's float32 buffer at the OLD dimensions. It took the 16-bit
	// branch and rendered the wrong image at the wrong size.
	//
	// The null defaults do the clearing for the single-image, lone-RAW and
	// HEIC flows, which emit this event with the file alone.
	stackedFloat32Data.value = float32Data || null;
	stackedImageDimensions.value = (width && height) ? { width, height } : null;

	// ...and the stack SETTINGS have to go with them, for exactly the same
	// reason. PostProcessor.vue's "Load another image" flow already calls
	// clearStackSettings, and its comment says app.vue "clears both for the
	// homepage flows". It did not: it cleared the float32 pair and left the
	// settings standing.
	//
	// processFiles() records drizzle_requested / pixfrac_requested / lite_mode
	// the moment a file is selected, before it knows whether the file will be
	// stacked at all. A lone image, TIFF, HEIC or non-Bayer RAW goes straight
	// to the post processor and never stacks, but kept those three fields, so
	// the export stamped them as this image's provenance and the gallery stored
	// and displayed them. The post processor has no lite mode; nothing here was
	// stacked. Guarded on both, because this same handler is the route out of a
	// real stack, which arrives with float32 data while a stack is in flight.
	if (!float32Data && !stackInFlight) clearStackSettings();

	isProcessing.value = false;
	// Mirror handleStackedImageReady's terminal handling — but only when a
	// stack was actually in flight. `postProcessing` is also emitted from
	// FileUploader for the single-image "straight to post-processor" flow
	// (no stacking); in that case there's no stack_start to pair with, so
	// firing stack_finished would create a phantom terminal. When we DID
	// stack: clear stackInFlight so the watchdog stops classifying downstream
	// navigation errors as stack_failed (the stale-bundle chunk-load
	// "Cannot read properties of undefined (reading 'default')" hit us this
	// way right after a fresh deploy), and emit stack_finished so the
	// video-path terminal-outcome analytics reflect what actually happened
	// (the "0/74 mediabunny mobile finished" stat was an artifact of this
	// handler never emitting the completion event).
	if (stackInFlight) {
		stackInFlight = false;
		reportStackFinished();
	}
	navigateTo('/post-processor/');
}
</script>

<style>
html {
	/* Header palette, hoisted so all components can reference the same tokens.
	   Body/nav text, testimonials, footer, etc. all pull from --eise-on-dark
	   (or its rgb-triplet variant for translucent rgba use). */
	--eise-teal-900: #093442;
	--eise-teal-800: #0f4356;
	--eise-teal-600: #2b7a95;
	--eise-gilt:     #d9a94a;
	--eise-gilt-lt:  #eec36c;
	--eise-ink:      #14232a;
	--eise-on-dark:  #c2d6db;
	--eise-on-dark-rgb: 194, 214, 219;
	--eise-muted:    #7e9aa2;
	/* Panel surface (stack page + post processor settings column). */
	--eise-panel:        #11323f;
	--eise-panel-border: rgba(255, 255, 255, 0.14);
	--eise-panel-line:   rgba(255, 255, 255, 0.08);
	--eise-label:        #68808f;
	--eise-muted-2:      #97b1b8;
	--eise-body:         #bdd2d8;
	--eise-bright:       #eef5f7;
	--eise-link:         #8fcfe0;
	--eise-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;

	/* Live height of the sticky top bar (header, plus the desktop support
	   banner when it is up). Overlays pad by this so they open below it
	   rather than under it - see .export-popup-overlay. Measured by
	   layouts/default.vue; this value is the bare header. */
	--eise-topbar-h: 60px;
}
html,body {
	padding: 0;
	margin: 0;
	font-family: -apple-system,\.SFNSText-Regular,San Francisco,Roboto,Segoe UI,Helvetica Neue,Lucida Grande,sans-serif;
	/* Base size for anything that does not set its own. 14px is also the body
	   size across the app, so text that forgets a rule lands on the right size
	   instead of a stray 13px. rem values scale off this. */
	font-size: 14px;
	-moz-osx-font-smoothing: grayscale;
	-webkit-font-smoothing: antialiased;
	-webkit-min-device-pixel-ratio: 1.5;
	color: var(--eise-on-dark);
	min-height: 100%;
}
html {
	/* Page ground, straight from the design: a teal top-right glow over a
	   vertical teal ramp. Values are the --eise-teal-* tokens above. */
	background-color: var(--eise-teal-900);
	background-image:
		radial-gradient(1200px 600px at 78% -10%, var(--eise-teal-600) 0%, rgba(43, 122, 149, 0) 60%),
		linear-gradient(180deg, var(--eise-teal-800) 0%, var(--eise-teal-900) 100%);
}
a {
	color: #8fcfe0;
	text-decoration: none;
	border-bottom: 1px solid rgba(143, 207, 224, 0.35);
}
a:hover {
	color: #b7e4f2;
	border-bottom-color: rgba(150, 205, 220, 0.6);
}
body {
	padding-bottom: 80px;
}
.clearb {
	clear: both;
}
/* Section headings on the dark app chrome go pure white for contrast.
   Overridden by the ink-on-white rule under .content-card, which uses
   higher specificity so paper-style pages keep their dark headings. */
h2 {
	color: #ffffff;
}
button, a.button {
	background-color: #fefefe;
	border: none;
	color: #333;
	padding: 10px 20px;
	cursor: pointer;
	transition: background-color 0.3s;
	border-radius: 5px;
	text-decoration: none;
	font-size: 14px;
}
button:hover, a.button:hover {
	background-color: #70f1ec;
}
.page-layout {
	display: flex;
	flex-direction: column;
	padding: 20px;
	gap: 20px;
	max-width: 900px;
	margin: 0 auto;
	/* Keeps the footer pushed toward the bottom when the page content shrinks
	   (e.g. during stacking when the welcome copy is hidden). Reserves rough
	   space for header (~60px) + footer + Logger sticky. */
	min-height: calc(100vh - 200px);
}
.page-layout.page-layout-wide {
	max-width: none;
}
.page-layout.page-layout-wide .content {
	max-width: none;
}
.page-layout .card {
	width: auto;
	max-width: 100%;
}
.page-layout .content {
	width: 100%;
}
@media (min-width: 640px) {
	.page-layout {
		flex-direction: row;
		align-items: flex-start;
		flex-wrap: nowrap;
		gap: 40px;
	}
	.page-layout .card {
		width: 272px;
	}
	.page-layout .content {
		width: auto;
		min-width: 0;
	}
}
/* Two-column app layout: sticky settings panel + work area. Used by the stack
   page (.stack-layout) and the post processor (.pp-layout); they differ only
   in how wide the panel column is allowed to get. */
.page-layout.stack-layout,
.page-layout.pp-layout {
	display: grid;
	grid-template-columns: minmax(340px, 400px) minmax(0, 1fr);
	align-items: start;
	/* The column gap only has to read as a separation, not as a margin: both
	   columns are already bounded surfaces. 40 pushed the work area needlessly
	   far right on the post processor. Keep this and the 1120 step in step -
	   the gap must never GROW as the window narrows. */
	gap: 20px;
	width: 100%;
	max-width: 1560px;
	margin: 0 auto;
	padding: 32px 28px 96px;
	box-sizing: border-box;
}
.page-layout.pp-layout {
	grid-template-columns: minmax(320px, 380px) minmax(0, 1fr);
}
/* Inline in the page, not sticky: the panel sits at the top of its column,
   expands to its full height, and scrolls away with the rest of the page. */
.stack-layout > .panel,
.pp-layout > .panel {
	align-self: start;
}
.stack-layout > .content,
.pp-layout > .content {
	width: auto;
	min-width: 0;
	padding: 0;
}
.stack-layout > .content {
	max-width: 780px;
}
/* 1120 is the design's "md" breakpoint (where the header starts dropping
   items); the panel narrows there and only stacks once two columns stop
   working at all, at 760. */
@media (max-width: 1120px) {
	.page-layout.stack-layout,
	.page-layout.pp-layout {
		grid-template-columns: minmax(280px, 360px) minmax(0, 1fr);
		gap: 20px;
		padding: 28px 20px 80px;
	}
}
@media (max-width: 760px) {
	.page-layout.stack-layout,
	.page-layout.pp-layout {
		grid-template-columns: minmax(0, 1fr);
		/* One column here, so this is VERTICAL space between the panel and the
		   work area stacked under it. Different axis from the column gap above,
		   so it does not follow it down. */
		gap: 28px;
		padding: 20px 16px 64px;
	}
	.stack-layout > .panel,
	.pp-layout > .panel {
		position: static;
		/* Stacked above the content: keep the panel a panel, not a banner. */
		width: 100%;
		max-width: 420px;
		max-height: none;
		overflow-y: visible;
	}
}
.content {
	max-width: 500px;
	padding: 5px;
	line-height: 1.5;
	flex: 1;
}
/* Content-card: a white paper for text-heavy pages (about/*, download, comparison).
   Opt in by adding the `content-card` class to the inner .content div. */

/* Kill the flex layout on the parent when a content-card is present, so the card
   can center normally with margin: auto and its own max-width. Parent padding
   guarantees breathing room on the sides at all viewport widths. */
.page-layout:has(> .content.content-card) {
	display: block;
	padding: 0 12px;
	max-width: none;
	margin: 0;
}

.page-layout .content.content-card {
	background: #fefefe;
	color: #222;
	box-sizing: border-box;
	width: 100%;
	max-width: 820px;
	padding: 56px 72px;
	margin: 24px auto 48px;
	border-radius: 12px;
	box-shadow: 0 4px 24px rgba(0, 0, 0, 0.18);
	line-height: 1.7;
	font-size: 16px;
	flex: initial;
}
/* Dashboard variant: full-width, slim padding, no text-child cap. Use on
   pages like /admin where the card contains tables/forms, not prose. */
.page-layout .content.content-card.content-card-dashboard {
	max-width: none;
	padding: 24px 32px;
}
@media (max-width: 640px) {
	.page-layout .content.content-card.content-card-dashboard {
		padding: 16px 12px;
	}
}
.page-layout .content.content-card.content-card-dashboard > :is(h2, h3, h4, p, ul, ol, dl, blockquote) {
	max-width: none;
}
.page-layout .content.content-card h2 {
	font-size: 30px;
	color: #1a1a1a;
	margin: 0 0 20px;
	line-height: 1.2;
	letter-spacing: -0.01em;
	font-weight: 700;
}
.page-layout .content.content-card > h2 + .page-subtitle {
	margin: -12px 0 32px;
	font-size: 18px;
	line-height: 1.4;
	color: #555;
	font-weight: 400;
}
.page-layout .content.content-card h3 {
	font-size: 22px;
	color: #1a1a1a;
	margin: 40px 0 12px;
	line-height: 1.3;
	font-weight: 600;
}
.page-layout .content.content-card h4 {
	font-size: 17px;
	color: #1a1a1a;
	margin: 28px 0 8px;
	font-weight: 600;
}
.page-layout .content.content-card p {
	color: #333;
	margin: 0 0 16px;
}
.page-layout .content.content-card ul,
.page-layout .content.content-card ol {
	color: #333;
	margin: 0 0 16px;
	padding-left: 24px;
}
.page-layout .content.content-card li {
	margin-bottom: 8px;
}
.page-layout .content.content-card a:not(.btn-primary):not(.btn-secondary):not(.btn-danger):not(.button):not(.download-btn):not(.submit-btn):not(.cta-secondary):not(.bmc-btn),
.page-layout .content.content-card a:visited:not(.btn-primary):not(.btn-secondary):not(.btn-danger):not(.button):not(.download-btn):not(.submit-btn):not(.cta-secondary):not(.bmc-btn) {
	color: #1a5a99;
	text-decoration: none;
	border-bottom: 1px solid rgba(26, 90, 153, 0.3);
}
.page-layout .content.content-card a:hover:not(.btn-primary):not(.btn-secondary):not(.btn-danger):not(.button):not(.download-btn):not(.submit-btn):not(.cta-secondary):not(.bmc-btn) {
	color: #0d3d6e;
	border-bottom-color: #0d3d6e;
}
.page-layout .content.content-card code {
	background: #f4f4f4;
	color: #222;
	padding: 2px 6px;
	border-radius: 3px;
	font-size: 0.9em;
}
.page-layout .content.content-card strong {
	color: #1a1a1a;
}
@media (max-width: 700px) {
	.page-layout .content.content-card {
		padding: 28px 20px;
		margin: 12px auto 24px;
		border-radius: 10px;
		font-size: 15px;
	}
	.page-layout .content.content-card h2 { font-size: 24px; }
	.page-layout .content.content-card h3 { font-size: 19px; margin-top: 32px; }
	.page-layout .content.content-card h4 { font-size: 16px; }
}

/* ============================================================
   Content panel: the dark paper for text-heavy pages (about/*,
   the comparison pages, seestar, mac). It is the content-page
   counterpart of .panel, and replaces the white .content-card on
   those pages. .content-card itself stays for /admin, which is a
   dashboard full of light-themed controls, until that gets its
   own pass.
   ============================================================ */
.page-layout:has(> .content.content-panel) {
	display: block;
	padding: 0 12px;
	max-width: none;
	margin: 0;
}
.page-layout .content.content-panel {
	background: var(--eise-panel);
	color: var(--eise-body);
	border: 1px solid var(--eise-panel-border);
	box-sizing: border-box;
	width: 100%;
	max-width: 900px;
	padding: 48px 56px 44px;
	margin: 24px auto 48px;
	border-radius: 14px;
	box-shadow: 0 12px 40px rgba(3, 16, 22, 0.34);
	line-height: 1.65;
	font-size: 16px;
	flex: initial;
}
/* Wide variant for pages whose content is a table, not prose. */
.page-layout .content.content-panel.content-panel-wide {
	max-width: 1120px;
}
.page-layout .content.content-panel h2 {
	font-size: 30px;
	color: var(--eise-bright);
	margin: 0 0 10px;
	line-height: 1.2;
	letter-spacing: -0.02em;
	font-weight: 600;
}
.page-layout .content.content-panel > h2 + .page-subtitle {
	margin: 0 0 24px;
	font-size: 15px;
	line-height: 1.5;
	color: var(--eise-muted-2);
	font-weight: 400;
}
.page-layout .content.content-panel h3 {
	font-size: 22px;
	color: var(--eise-bright);
	margin: 0 0 14px;
	line-height: 1.3;
	font-weight: 600;
	letter-spacing: -0.01em;
}
.page-layout .content.content-panel h4 {
	font-size: 16px;
	color: var(--eise-bright);
	margin: 24px 0 8px;
	font-weight: 600;
}
.page-layout .content.content-panel p {
	color: var(--eise-body);
	margin: 0 0 16px;
	max-width: 68ch;
	text-wrap: pretty;
}
.page-layout .content.content-panel ul,
.page-layout .content.content-panel ol {
	color: var(--eise-body);
	margin: 0 0 16px;
	padding-left: 22px;
	max-width: 68ch;
}
.page-layout .content.content-panel li { margin-bottom: 8px; }
.page-layout .content.content-panel a:not(.btn-primary):not(.btn-secondary):not(.btn-danger):not(.button):not(.download-btn):not(.submit-btn):not(.cta-secondary):not(.bmc-btn):not(.pill-link),
.page-layout .content.content-panel a:visited:not(.btn-primary):not(.btn-secondary):not(.btn-danger):not(.button):not(.download-btn):not(.submit-btn):not(.cta-secondary):not(.bmc-btn):not(.pill-link) {
	color: var(--eise-link);
	text-decoration: none;
	border-bottom: 1px solid rgba(143, 207, 224, 0.32);
}
.page-layout .content.content-panel a:hover:not(.btn-primary):not(.btn-secondary):not(.btn-danger):not(.button):not(.download-btn):not(.submit-btn):not(.cta-secondary):not(.bmc-btn):not(.pill-link) {
	color: #b7e4f2;
	border-bottom-color: rgba(183, 228, 242, 0.6);
}
.page-layout .content.content-panel code {
	background: rgba(0, 0, 0, 0.3);
	color: var(--eise-gilt-lt);
	padding: 2px 6px;
	border-radius: 4px;
	font-family: var(--eise-mono);
	font-size: 0.88em;
}
.page-layout .content.content-panel strong { color: var(--eise-bright); }

/* --- Content-page primitives, shared by every page on the panel --- */

/* Lead paragraph: the one line that has to land. */
.content-panel .lead {
	font-size: 18px;
	line-height: 1.6;
	color: var(--eise-bright);
	margin: 22px 0 0;
}
/* Mono eyebrow above a section heading. */
.content-panel .eyebrow {
	font-family: var(--eise-mono);
	font-size: 11px;
	letter-spacing: 0.14em;
	text-transform: uppercase;
	color: var(--eise-label);
	margin: 0 0 10px;
}
/* One rule for every section break, so a long page keeps one rhythm. */
.content-panel .page-section {
	margin-top: 44px;
	padding-top: 26px;
	border-top: 1px solid var(--eise-panel-line);
}
.content-panel .page-section:first-of-type { margin-top: 32px; }
/* Inset card: the tinted box used for everything that is not prose. */
.content-panel .inset-card {
	background: rgba(255, 255, 255, 0.045);
	border: 1px solid rgba(255, 255, 255, 0.1);
	border-radius: 10px;
	padding: 20px;
	box-sizing: border-box;
}
.content-panel .inset-card.gilt {
	background: rgba(217, 169, 74, 0.08);
	border-color: rgba(217, 169, 74, 0.3);
}
/* A card's first child must not carry the shared heading/paragraph top margin,
   or every card opens with an empty band. Needs the full path to out-specify
   `.page-layout .content.content-panel h4`. */
.page-layout .content.content-panel .inset-card > :first-child { margin-top: 0; }
.page-layout .content.content-panel .inset-card > :last-child { margin-bottom: 0; }
/* Auto-fitting grid of cards. Set --card-min to change the break point. */
.content-panel .card-grid {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(var(--card-min, 280px), 1fr));
	gap: 14px;
	margin: 18px 0;
}
/* Callout: a bordered note. Gilt by default, teal for a positive state. */
.content-panel .callout {
	display: flex;
	gap: 10px;
	align-items: flex-start;
	padding: 12px 14px;
	border-radius: 8px;
	background: rgba(217, 169, 74, 0.1);
	border: 1px solid rgba(217, 169, 74, 0.32);
	margin: 14px 0;
	max-width: 68ch;
}
.content-panel .callout::before {
	content: '';
	width: 6px;
	height: 6px;
	border-radius: 50%;
	background: var(--eise-gilt);
	margin-top: 7px;
	flex: 0 0 auto;
}
.content-panel .callout.ok {
	background: rgba(138, 207, 170, 0.1);
	border-color: rgba(138, 207, 170, 0.3);
}
.content-panel .callout.ok::before { background: #8acfaa; }
.content-panel .callout strong { display: block; font-weight: 600; }
.content-panel .callout p { margin: 2px 0 0; font-size: 13px; color: var(--eise-muted-2); }
/* Data table: dark, scrollable, with a mono header row. */
.content-panel .table-wrapper {
	border: 1px solid rgba(255, 255, 255, 0.1);
	border-radius: 10px;
	overflow-x: auto;
	margin: 18px 0;
}
.content-panel .table-wrapper table {
	width: 100%;
	border-collapse: collapse;
	font-size: 14px;
}
.content-panel .table-wrapper th {
	text-align: left;
	font-family: var(--eise-mono);
	font-size: 11px;
	letter-spacing: 0.08em;
	text-transform: uppercase;
	color: var(--eise-muted-2);
	font-weight: 500;
	padding: 12px 14px;
	background: #143846;
	border-bottom: 1px solid var(--eise-panel-border);
	white-space: nowrap;
}
.content-panel .table-wrapper td {
	padding: 11px 14px;
	border-bottom: 1px solid var(--eise-panel-line);
	color: var(--eise-muted-2);
	vertical-align: top;
}
.content-panel .table-wrapper tbody tr:last-child td { border-bottom: none; }
.content-panel .table-wrapper tbody tr:hover td { background: rgba(255, 255, 255, 0.025); }
/* Pill link: a row of related pages. */
.content-panel .pill-link {
	display: inline-block;
	border: 1px solid var(--eise-panel-border);
	border-radius: 999px;
	padding: 7px 14px;
	font-size: 13px;
	color: var(--eise-bright);
	text-decoration: none;
}
.content-panel .pill-link:hover { background: rgba(255, 255, 255, 0.07); }
/* --- Comparison pages. These five pages each carried an identical copy of
   this block in page-scoped CSS; it lives here now so they stay in step. --- */
.content-panel .comparison-table {
	width: 100%;
	border-collapse: collapse;
	font-size: 14px;
}
.content-panel .comparison-table th,
.content-panel .comparison-table td {
	padding: 11px 14px;
	text-align: left;
	border-bottom: 1px solid var(--eise-panel-line);
	vertical-align: top;
}
.content-panel .comparison-table th {
	background: #143846;
	color: var(--eise-muted-2);
	font-family: var(--eise-mono);
	font-size: 11px;
	letter-spacing: 0.08em;
	text-transform: uppercase;
	font-weight: 500;
	border-bottom: 1px solid var(--eise-panel-border);
	white-space: nowrap;
}
.content-panel .comparison-table th:first-child { min-width: 160px; }
.content-panel .comparison-table td { color: var(--eise-muted-2); }
.content-panel .comparison-table td.feature-name { color: var(--eise-bright); font-weight: 500; }
/* A capability this tool actually has. Gilt reads as "yes" across the site. */
.content-panel .comparison-table td.highlight { color: var(--eise-gilt-lt); font-weight: 500; }
.content-panel .comparison-table tbody tr:hover td { background: rgba(255, 255, 255, 0.025); }
.content-panel .comparison-table tbody tr:last-child td { border-bottom: none; }
/* Our own column, tinted full height so the eye can follow it down the table
   without re-reading the header row. */
.content-panel .comparison-table .own {
	background: rgba(217, 169, 74, 0.07);
	border-left: 1px solid rgba(217, 169, 74, 0.22);
	border-right: 1px solid rgba(217, 169, 74, 0.22);
}
.content-panel .comparison-table th.own {
	background: rgba(217, 169, 74, 0.16);
	color: var(--eise-gilt-lt);
}
/* The one-line answer at the top of a vs page. */
.content-panel .verdict {
	background: rgba(217, 169, 74, 0.08);
	border: 1px solid rgba(217, 169, 74, 0.3);
	border-radius: 10px;
	padding: 16px 20px;
	margin: 22px 0;
	max-width: 68ch;
}
.content-panel .verdict p { margin: 0; }
.content-panel .cta-link {
	display: inline-block;
	background: var(--eise-gilt);
	color: var(--eise-ink) !important;
	padding: 10px 22px;
	border-radius: 7px;
	text-decoration: none !important;
	font-weight: 600;
	margin-top: 0.5rem;
	border: 1px solid var(--eise-gilt);
}
.content-panel .cta-link:hover { background: var(--eise-gilt-lt); }
.content-panel .vs-quicklinks { padding-left: 22px; }

/* Docs layout: a sticky table-of-contents rail beside the content panel, for
   the long reference pages. Needs to out-specify the :has() rule above, which
   makes a panel page display:block. */
.page-layout.docs-layout:has(> .content.content-panel) {
	display: grid;
	grid-template-columns: 220px minmax(0, 1fr);
	gap: 28px;
	align-items: start;
	max-width: 1180px;
	margin: 0 auto;
	padding: 0 12px;
}
.docs-layout .content.content-panel {
	max-width: none;
	margin: 24px 0 48px;
}
.docs-layout .toc-rail {
	position: sticky;
	top: 88px;
	margin: 24px 0 48px;
}
.docs-layout .toc-rail nav {
	display: flex;
	flex-direction: column;
	gap: 2px;
}
.docs-layout .toc-rail nav a {
	display: block;
	padding: 6px 10px;
	border-radius: 6px;
	font-size: 13px;
	color: var(--eise-muted-2);
	text-decoration: none;
	/* The global `a` rule underlines every link; a nav list is not prose. */
	border: none;
}
.docs-layout .toc-rail nav a:hover {
	color: var(--eise-bright);
	background: rgba(255, 255, 255, 0.05);
}
.docs-layout .toc-rail nav a.active {
	color: var(--eise-gilt-lt);
	background: rgba(217, 169, 74, 0.08);
}
@media (max-width: 900px) {
	.page-layout.docs-layout:has(> .content.content-panel) {
		display: block;
	}
	.docs-layout .toc-rail { display: none; }
}
@media (max-width: 700px) {
	.page-layout .content.content-panel {
		padding: 28px 20px;
		margin: 12px auto 24px;
		border-radius: 10px;
		font-size: 15px;
	}
	.page-layout .content.content-panel h2 { font-size: 24px; }
	.page-layout .content.content-panel h3 { font-size: 19px; }
	.content-panel .page-section { margin-top: 32px; padding-top: 20px; }
}
canvas {
	display: block;
	width: auto;
	height: auto;
}
.card {
	background-color: #fefefe;
	color: #333;
	border: 1px solid #ddd;
	border-radius: 10px;
	padding: 10px 20px 20px 20px;
	width: 272px;
	margin: 50px;
	flex-shrink: 0;
}
.page-layout .card {
	margin: 0;
}
.separator {
	border-top: 1px solid #ddd;
	margin: 10px 0;
}
.card .separator {
	margin-left: -20px;
	margin-right: -20px;
}
.card h4 {
	margin-bottom: 0;
}
/* Unified number input - replaces .percentage-input, .small-number-input, .inline-number, .repeats-input */
.number-input {
	width: 55px;
	padding: 4px 6px;
	border: 1px solid #ccc;
	border-radius: 4px;
	text-align: center;
}
.number-input:disabled {
	background: #eee;
	color: #999;
}

/* ============================================================
   Panel: the dark settings surface used by the stack page and
   the post processor (replaces the white `.card` on those two).
   Every control inside a .panel picks up the dark treatment
   automatically, so components only need structural classes.
   ============================================================ */
.panel {
	background: var(--eise-panel);
	color: var(--eise-body);
	border: 1px solid var(--eise-panel-border);
	border-radius: 12px;
	box-shadow: 0 8px 28px rgba(3, 11, 20, 0.32);
	box-sizing: border-box;
}
.panel-section {
	padding: 20px 22px;
}
/* Hairline BETWEEN sections only. Deliberately not `:first-child` + border-top:
   a non-section sibling (the absolutely positioned processing spinner) would
   then push the first section out of :first-child mid-render, popping a border
   in and shifting the whole panel by a pixel. */
.panel-section + .panel-section {
	border-top: 1px solid var(--eise-panel-line);
}
/* Content that continues the section above it (e.g. expanded Advanced). */
.panel-section.panel-section-flush,
.panel-section + .panel-section.panel-section-flush {
	border-top: none;
	padding-top: 4px;
}
/* Section caption. Also used on h3/h4 so the heading outline survives. */
.panel-label {
	display: flex;
	align-items: center;
	gap: 7px;
	margin: 0 0 12px;
	font-size: 11px;
	font-weight: 600;
	letter-spacing: 0.08em;
	text-transform: uppercase;
	color: var(--eise-label);
}
.panel-title {
	margin: 0 0 3px;
	font-size: 14px;
	font-weight: 600;
	letter-spacing: -0.005em;
	color: var(--eise-bright);
}
.panel-sub {
	margin: 0 0 16px;
	font-size: 12px;
	line-height: 1.5;
	color: var(--eise-muted-2);
}
.panel-note {
	font-size: 12px;
	line-height: 1.5;
	color: var(--eise-muted-2);
}
.panel-mono {
	font-family: var(--eise-mono);
	font-size: 11px;
	letter-spacing: 0.05em;
	color: var(--eise-muted-2);
}

/* Option rows: radio/checkbox choices rendered as selectable tiles. */
.opt-group {
	display: flex;
	flex-direction: column;
	gap: 8px;
}
.opt-row {
	display: flex;
	align-items: center;
	gap: 10px;
	padding: 9px 11px;
	border-radius: 7px;
	border: 1px solid rgba(255, 255, 255, 0.09);
	background: rgba(255, 255, 255, 0.04);
	color: var(--eise-body);
	font-size: 14px;
	line-height: 1.35;
	cursor: pointer;
	transition: background 110ms ease, border-color 110ms ease;
}
.opt-row:hover {
	background: rgba(255, 255, 255, 0.07);
}
.opt-row:has(input:checked) {
	border-color: rgba(217, 169, 74, 0.45);
	background: rgba(217, 169, 74, 0.14);
	color: #f4fafb;
}
/* Pill badge for "new", "beta" markers inside option rows. */
.opt-badge {
	display: inline-block;
	margin-left: 8px;
	padding: 1px 7px;
	border-radius: 999px;
	background: rgba(255, 255, 255, 0.08);
	border: 1px solid var(--eise-panel-border);
	font-family: var(--eise-mono);
	font-size: 10px;
	font-weight: normal;
	letter-spacing: 0.04em;
	color: #9ab3ba;
	vertical-align: middle;
}
.opt-badge.gilt {
	background: rgba(217, 169, 74, 0.14);
	border-color: rgba(217, 169, 74, 0.3);
	color: var(--eise-gilt-lt);
}
/* Same pill on a light panel (the gallery lightbox, the kebab dropdowns):
   the dark-theme fill and text disappear against #fefefe. */
.opt-badge.light {
	background: #f0f0f0;
	border-color: rgba(0, 0, 0, 0.08);
	color: #666;
}

/* Form controls inside a panel. */
.panel input[type="radio"] {
	appearance: none;
	-webkit-appearance: none;
	flex: 0 0 auto;
	width: 13px;
	height: 13px;
	margin: 0;
	box-sizing: border-box;
	border: 1.5px solid rgba(255, 255, 255, 0.3);
	border-radius: 50%;
	background: transparent;
	cursor: pointer;
}
.panel input[type="radio"]:checked {
	border: 4px solid var(--eise-gilt);
	background: var(--eise-panel);
}
.panel input[type="checkbox"] {
	flex: 0 0 auto;
	width: 15px;
	height: 15px;
	margin: 0;
	accent-color: var(--eise-gilt);
	cursor: pointer;
}
.panel input[type="range"] {
	width: 100%;
	height: 4px;
	accent-color: var(--eise-gilt);
	cursor: pointer;
}
.panel input[type="number"],
.panel input[type="text"],
.panel .number-input {
	width: 66px;
	padding: 4px 7px;
	background: rgba(255, 255, 255, 0.05);
	border: 1px solid var(--eise-panel-border);
	border-radius: 5px;
	color: var(--eise-bright);
	font-family: var(--eise-mono);
	font-size: 12px;
	text-align: right;
}
.panel input[type="number"]:disabled,
.panel .number-input:disabled {
	background: rgba(255, 255, 255, 0.02);
	color: var(--eise-label);
}
.panel label {
	cursor: pointer;
}
/* Checkbox/label line that is not a full option tile. */
.panel-check {
	display: flex;
	align-items: center;
	gap: 10px;
	font-size: 14px;
	color: var(--eise-body);
	cursor: pointer;
}
/* label | control | value readout */
.slider-row {
	display: grid;
	grid-template-columns: 74px 1fr 42px;
	align-items: center;
	gap: 10px 12px;
}
.slider-row > label,
.slider-row > .slider-label {
	font-size: 14px;
	color: var(--eise-body);
}
.panel-value {
	font-family: var(--eise-mono);
	font-size: 12px;
	color: var(--eise-bright);
	text-align: right;
}

/* Neutral button on the dark panel. */
.panel-btn {
	padding: 9px 12px;
	border-radius: 7px;
	background: rgba(255, 255, 255, 0.06);
	border: 1px solid var(--eise-panel-border);
	color: #dfeaed;
	font: inherit;
	font-size: 14px;
	cursor: pointer;
	transition: background 120ms ease;
}
.panel-btn:hover {
	background: rgba(255, 255, 255, 0.11);
	color: #ffffff;
}
.panel-btn.gilt {
	background: var(--eise-gilt);
	border-color: transparent;
	color: var(--eise-ink);
	font-weight: 600;
}
.panel-btn.gilt:hover {
	background: #f3d290;
	color: var(--eise-ink);
}

/* Stop/cancel/abort on a running job. Deliberately quiet: destructive, but
   never the thing to reach for, so it reads as a neutral panel button with a
   warm tint and only turns red on hover. Use this rather than .btn-danger
   anywhere the action interrupts work the user asked for. */
.cancel-btn {
	width: 100%;
	padding: 10px 16px;
	border-radius: 7px;
	background: rgba(255, 255, 255, 0.06);
	border: 1px solid rgba(255, 255, 255, 0.18);
	color: #f0d6d6;
	font: inherit;
	font-size: 14px;
	font-weight: 500;
	cursor: pointer;
	transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
}
.cancel-btn:hover {
	background: rgba(196, 92, 84, 0.22);
	border-color: rgba(226, 120, 110, 0.6);
	color: #ffdcd6;
}

/* Gilt call-to-action link. Lives here, not in the layout, so any page can
   drop <a class="eise-cta"> in and get the exact header button. */
.eise-cta {
	display: inline-block;
	padding: 7px 14px;
	border: 1px solid rgba(217, 169, 74, 0.55);
	border-radius: 6px;
	white-space: nowrap;
	flex-shrink: 0;
	font-size: 14px;
	color: var(--eise-gilt-lt);
	text-decoration: none;
	background: rgba(217, 169, 74, 0.08);
	transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}
/* A lift, not a flood. The solid gilt fill was the loudest thing on the page
   for a link nobody is obliged to click, and it swapped the text to dark ink
   mid-hover, which read as the button changing identity. Same delta as every
   other secondary button here: the surface brightens, the gilt border and
   lettering stay put. */
.eise-cta:hover {
	/* The surface lifts and nothing else moves, exactly like every other
	   secondary button here. Taking the border to solid gilt as well made the
	   outline jump out at you, which is the loudness this was meant to lose. */
	background: rgba(255, 255, 255, 0.11);
	/* Both of these repeat the base values, and neither is redundant: the bare
	   `a:hover` rule above claims every link on hover, setting a colour AND a
	   border-bottom-color. The old gilt-fill hover only escaped it by setting
	   both itself. Without these the lettering turns link-blue and the bottom
	   edge of the border goes blue with it, so the outline looks wrong on one
	   side only. */
	border-color: rgba(217, 169, 74, 0.55);
	color: var(--eise-gilt-lt);
}

/* Segmented control (sharpening method picker). */
.seg-group {
	display: flex;
	gap: 4px;
	padding: 3px;
	border-radius: 8px;
	background: rgba(0, 0, 0, 0.2);
	border: 1px solid rgba(255, 255, 255, 0.09);
}
.seg-btn {
	flex: 1 1 auto;
	padding: 7px 10px;
	border: none;
	border-radius: 6px;
	background: transparent;
	color: var(--eise-body);
	font: inherit;
	font-size: 14px;
	cursor: pointer;
}
.seg-btn:hover {
	background: rgba(255, 255, 255, 0.07);
	color: #ffffff;
}
/* Weight deliberately left alone: the fill and the ink colour already carry
   the selection, and bolding only the active tab reflows the row's widths
   every time you switch. */
.seg-btn.active,
.seg-btn.active:hover {
	background: var(--eise-gilt);
	color: var(--eise-ink);
}

/* Dashed file drop target. */
.drop-zone {
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	text-align: center;
	padding: 28px 18px;
	border-radius: 8px;
	border: 1px dashed rgba(255, 255, 255, 0.22);
	background: rgba(0, 0, 0, 0.16);
	cursor: pointer;
	transition: background 120ms ease, border-color 120ms ease;
}
.drop-zone:hover,
.drop-zone.is-hover {
	border-color: var(--eise-gilt);
	background: rgba(217, 169, 74, 0.1);
}

/* Inline help text revealed by the ⓘ icons. */
.panel .info-icon {
	color: var(--eise-label);
}
.panel .info-icon:hover {
	color: var(--eise-on-dark);
}
.panel .info-text {
	margin-top: 10px;
	padding: 10px 12px;
	border-radius: 6px;
	background: rgba(0, 0, 0, 0.2);
	border: 1px solid var(--eise-panel-line);
	font-size: 12px;
	line-height: 1.55;
	color: var(--eise-muted-2);
}
.panel .info-text strong {
	color: var(--eise-body);
}

/* Primary action button (green) */
.btn-primary {
	display: inline-block;
	background-color: #8CCF7E;
	color: #111;
	padding: 10px 20px;
	border: none;
	border-radius: 5px;
	cursor: pointer;
	font-weight: bold;
	text-decoration: none;
}
.btn-primary:hover {
	background-color: #7ABF6E;
	color: #111;
	text-decoration: none;
}
.btn-primary:disabled {
	background-color: #ccc;
	cursor: not-allowed;
}
/* Danger/cancel button (red) */
.btn-danger {
	background-color: #D9534F;
	color: white;
	padding: 10px 20px;
	border: none;
	border-radius: 5px;
	cursor: pointer;
	font-weight: bold;
}
.btn-danger:hover {
	background-color: #C9302C;
}
/* Secondary button (gray) */
.btn-secondary {
	background-color: #888;
	color: white;
	padding: 10px 20px;
	border: none;
	border-radius: 5px;
	cursor: pointer;
}
.btn-secondary:hover {
	background-color: #666;
}
/* File input */
.file-input-wrapper {
	position: relative;
	margin-bottom: 10px;
}
.file-input-wrapper input[type="file"] {
	position: absolute;
	opacity: 0;
	width: 100%;
	height: 100%;
	cursor: pointer;
	z-index: 2;
}
.file-label {
	display: block;
	padding: 10px 15px;
	background: #f5f5f5;
	border: 2px dashed #ccc;
	border-radius: 5px;
	text-align: center;
	cursor: pointer;
	transition: all 0.2s;
	color: #666;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.file-label:hover,
.file-input-wrapper:hover .file-label {
	border-color: #8CCF7E;
	background: #f0fff0;
}
/* Enhanced drop zone styling */
.file-input-wrapper:not(.has-files) .file-label {
	padding: 25px 15px;
	white-space: normal;
}
.drop-zone-content {
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 8px;
}
.drop-icon {
	font-size: 28px;
	line-height: 1;
}
.drop-text {
	font-size: 14px;
	color: #666;
}
.drop-button {
	display: inline-block;
	background-color: #8CCF7E;
	color: #111;
	padding: 8px 20px;
	border-radius: 5px;
	font-weight: bold;
	font-size: 14px;
	margin: 4px 0;
}
.file-input-wrapper:hover .drop-button {
	background-color: #7ABF6E;
}
.drop-formats {
	font-size: 12px;
	color: #888;
}
.drop-privacy {
	font-size: 11px;
	color: #999;
	font-style: italic;
}
.supported-formats {
	font-size: 12px;
	color: #888;
	margin-top: 5px;
}
#sentry-feedback {
	--inset: auto 0 80px auto;
}
/* Ensure Sentry feedback dialog appears above export popup */
[data-sentry-feedback] {
	z-index: 10000 !important;
}
.compat-table {
	border-collapse: collapse;
	margin: 10px 0;
	font-size: 0.95em;
}
.compat-table th, .compat-table td {
	border: 1px solid rgba(255,255,255,0.2);
	padding: 6px 12px;
	text-align: left;
}
.compat-table th {
	background: rgba(255,255,255,0.1);
}
.compat-status {
	margin: 15px 0;
	padding: 10px 15px;
	border-radius: 5px;
}
.compat-status.compatible {
	background: rgba(140, 207, 126, 0.2);
	border: 1px solid #8CCF7E;
}
.compat-status.incompatible {
	background: rgba(255, 193, 7, 0.2);
	border: 1px solid #ffc107;
}
.compat-status.checking {
	background: rgba(200, 200, 200, 0.2);
	border: 1px solid #999;
}
.lite-mode-banner {
	background: rgba(255, 193, 7, 0.2);
	border: 1px solid #ffc107;
	color: #fff;
	padding: 10px 15px;
	margin: 10px 20px 0px 20px;
	border-radius: 5px;
	font-size: 14px;
}
.home-testimonial {
	margin: 20px 0;
	padding: 14px 20px;
	background: rgba(255, 255, 255, 0.04);
	border-left: 3px solid #8CCF7E;
	border-radius: 4px;
	color: var(--eise-on-dark);
}
.home-testimonial-quote {
	margin: 0 0 6px;
	font-style: italic;
	font-size: 14px;
	line-height: 1.5;
}
.home-testimonial-cite {
	display: flex;
	justify-content: space-between;
	align-items: center;
	gap: 12px;
	margin: 0;
	font-size: 12px;
	color: rgba(var(--eise-on-dark-rgb), 0.65);
	flex-wrap: wrap;
}
.home-testimonial-cite a {
	white-space: nowrap;
}
.comparison-images {
	display: flex;
	align-items: center;
	justify-content: flex-start;
	gap: 20px;
	margin: 30px 0;
	flex-wrap: nowrap;
}
.comparison-images.vertical {
	flex-direction: column;
	flex-shrink: 0;
	width: 314px;
}
.comparison-images img {
	max-width: 150px;
	height: auto;
	border-radius: 8px;
	box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
}
.comparison-images .arrow {
	font-size: 24px;
}
.comparison-figure {
	margin: 0;
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 8px;
}
.comparison-figure figcaption {
	font-size: 12px;
	color: rgba(var(--eise-on-dark-rgb), 0.75);
	text-align: center;
}
.content.content-card .comparison-figure figcaption {
	color: #555;
}
.webgpu-dialog-overlay {
	position: fixed;
	top: 0;
	left: 0;
	right: 0;
	bottom: 0;
	background: rgba(0, 0, 0, 0.7);
	display: flex;
	align-items: center;
	justify-content: center;
	z-index: 1000;
}
.webgpu-dialog {
	background: #fefefe;
	color: #333;
	border-radius: 10px;
	padding: 25px 30px;
	max-width: 450px;
	margin: 20px;
	box-shadow: 0 10px 40px rgba(0, 0, 0, 0.3);
}
.webgpu-dialog h3 {
	margin: 0 0 15px 0;
	color: #d9534f;
}
.webgpu-dialog p {
	margin: 10px 0;
	line-height: 1.5;
}
.webgpu-dialog .browser-tip {
	font-size: 12px;
	color: #666;
	background: #f5f5f5;
	padding: 10px;
	border-radius: 5px;
	margin-top: 15px;
}
.webgpu-dialog-buttons {
	display: flex;
	gap: 10px;
	margin-top: 20px;
	flex-wrap: wrap;
}
.webgpu-dialog-buttons .continue-button {
	background-color: #8CCF7E;
	color: #111;
	font-weight: bold;
	flex: 1;
}
.webgpu-dialog-buttons .continue-button:hover {
	background-color: #7ABF6E;
}
</style>

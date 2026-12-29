// composables/useProcessingState.js
// Shared state for the current processing session

import { ref } from 'vue';
import { resetErrorBudget } from './sentryErrorBudget';

// FNV-1a 32-bit — synchronous, tiny, no crypto dependency. Base-36 keeps the
// output short. Not cryptographic, but we're deduping analytics events, not
// verifying signatures.
function shortJobHash(input) {
    let h = 2166136261;
    for (let i = 0; i < input.length; i++) {
        h ^= input.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    // Pad/truncate to 8 base-36 chars.
    return (h >>> 0).toString(36).padStart(8, '0').slice(0, 8);
}

const inputFilename = ref('');
const inputFilenameWithExt = ref('');
// Short per-attempt identifier that ties stack_start / stack_finished /
// stack_failed / stack_cancelled / stack_reader_fallback for the same run
// together in analytics. Rebuilt each time a file is selected so retries of
// the same file count as separate jobs.
const stackJobId = ref('');
// Sun/Moon ("surface") versus planet. This decides whether the reader crops at
// all, whether per-frame centres are pinned to the frame centre, and whether
// alignment searches +-8px or +-34px. It is the single most consequential
// setting in the pipeline.
//
// It lives here because it used to be a parameter, threaded by hand from
// FileUploader through the reader, stackFramesLocally and stackWithGpuPipelined
// into createAPGrid. Manual-threshold and continuous runs break that chain:
// the reader hands off through a `quality-selection-ready` event and the value
// has to be re-attached on the way back in. Seven of the eight emit sites did
// not attach it, so the reader skipped the crop for surface footage while the
// stacker aligned it as a planet, with no crop AND an 8px search radius. 114
// production runs in 30 days, and never the other way round.
const surfaceMode = ref(false);
const minApQuality = ref(0.3);
const apPatchSize = ref(20);
// Pause the workflow once the alignment point grid exists, so it can be
// inspected before any frame is matched against it.
const showApChecker = ref(false);
// Manual patch size, set from the AP checker. null means "measure it", which
// is the default and the only mode reachable without opening the checker:
// patch size is chosen by measurement, and overridden only by someone looking
// at the grid that choice produced.
const apPatchOverride = ref(null);
const apSpacingOverride = ref(null);
// Multiplier on the alignment-point grid spacing. 1 = current density.
// Higher = sparser grid = fewer APs. AP count falls with the SQUARE of this,
// so 2 is roughly a quarter of the alignment points. Same kind of quality-for-
// headroom dial as maxFrames, but aimed at GPU cost rather than memory.
// Driven by the Alignment detail slider in FileUploader; lite mode can floor it
// (see LITE_AP_SPACING_FLOOR there, currently 1 = no automatic reduction).
const apSpacingScale = ref(1);
// null = not yet read from the URL (see getApSliceLimit), 0 = slicing off.
const apSliceLimit = ref(null);
// The frame budget actually in force for this run, mirrored here purely so
// stack_start can report it. -1 means the cap is switched off (unlimited).
//
// Why it is worth reporting: when a memory-constrained browser kills the tab
// mid-stack, the two candidate allocations are both sized by this number but
// sized DIFFERENTLY. Pass 1 holds max(2, min(50, ceil(maxFrames / 10)))
// full-resolution RGBA samples for crop detection
// (useMediabunnyReader.js:465), while Pass 2 retains up to maxFrames of them.
// Without the cap recorded alongside the frame size, the two cannot be told
// apart afterwards, and the fix for one is not the fix for the other.
const frameBudget = ref(null);
const liteModeActive = ref(null);
const pixfrac = ref(1.0);

// Tracking context for analytics
const trackingContext = ref({
    file_type: null,     // 'ser', 'avi', 'video', 'images'
    reader: null,        // 'debayer', 'avi', 'ffmpeg', 'image' — current reader (rewritten on fallback)
    initial_reader: null,// First reader chosen for this job; never overwritten by fallback. Lets
                         // analytics tell "mediabunny failed then ffmpeg failed" from "ffmpeg failed".
    gpu_enabled: null    // true/false
});

// Set at file-selection time (before any stack job exists) so pre-start
// rejections can report what was rejected. Survives until the next selection.
const selectedFileContext = ref(null);

// The file this session is working from, shown as a card while selecting,
// while stacking, and in the post processor. Kept here rather than passed
// down because three unrelated components render it.
const sourceFile = ref(null); // { name, size, lastModified }
// Bayer pattern / colour format of that file, e.g. 'RGGB' or 'RGB'. Null until
// a reader has read the header, which is after selection - so every consumer
// must be able to render the card without it.
const sourceColorProfile = ref(null);

// What the stack that produced the current image was actually run with, or
// null when the post-processor is holding a file the user opened directly.
// Written once per completed stack (useStacker, or app.vue for the CPU path)
// and read by the exporters, so a downloaded PNG and a gallery upload can both
// say "stacked here, with these settings". Doubles as the in-session answer to
// "was this stacked in Eise?", which previously only analytics could guess at.
const stackSettings = ref(null);

const stackingMode = ref('single'); // 'single' or 'continuous'
// A FLOOR on the analysis downscale, not the on/off switch it used to be.
//
// The analyze worker now picks its own factor from the device's reported
// maxStorageBufferBindingSize (chooseAnalyzeFactor in public/gpu/analyzeScale.js):
// 1 when the frame fits at full resolution, 2, 4 or 8 when it does not. That is
// what stops a 12MP phone RAW dead-ending on "too large for this mobile GPU"
// when 43% of Android reports the 128MB WebGPU spec floor as its binding limit.
// This flag only says "never analyse at full resolution even if it would fit",
// i.e. the user trading a little analysis precision for speed.
//
// Trade-off at 2x: ~1 source-pixel error in the initial centroid, well inside
// the 8 px template-match search radius. Higher factors are only chosen when
// the alternative is not analysing the frame at all.
//
// Default is initialized in FileUploader based on isMobileDevice: on by default
// on mobile, off on desktop.
const lowResCropDetect = ref(false);
// Advanced opt-in: show the Bayer colour profile picker on every raw file,
// even when the file already names its pattern. Off by default so SER files
// that declare their colorID go straight to stacking; the picker still appears
// on its own when the pattern is not declared (see useDebayerReader).
const alwaysShowColorPicker = ref(false);
const continuousStackingResults = ref([]); // Stores [pct, blob, sharpness] for comparison
const batchStartIndex = ref(0); // Initial index for BatchPostProcessor

// Non-reactive telemetry for mediabunny pass 2 loop. Plain scalars so hot-path
// increments don't trigger Vue reactivity. Read once per stack_ping in app.vue
// so we can pin *which* await is stalling: packet iterator, decoder output
// callback, backpressure spin, or GPU analyze batch.
// `batch_ms` and `last_batch_end_ts` exist to answer one question the stall
// watchdog cannot answer on its own: time spent inside our OWN GPU analyze
// batch counts against `last_frame_ts`, because only decoder output bumps it.
// A full-frame 4K analyze running 4 frames per batch and a dead decoder both
// look like "no frame output in 25s". See EISE-Y8.
const EMPTY_PASS2 = () => ({
    packet_count: 0, frame_index: 0, batch_count: 0, last_frame_ts: 0,
    decode_queue_size: null, batch_ms: 0, last_batch_end_ts: 0,
});
let pass2Counters = EMPTY_PASS2();
export function resetPass2Counters() {
    pass2Counters = EMPTY_PASS2();
}
export function bumpPass2Packet() { pass2Counters.packet_count++; }
export function bumpPass2Frame() { pass2Counters.frame_index++; pass2Counters.last_frame_ts = Date.now(); }
export function bumpPass2Batch(ms = 0) {
    pass2Counters.batch_count++;
    pass2Counters.batch_ms += Math.max(0, Math.round(ms));
    pass2Counters.last_batch_end_ts = Date.now();
}
export function setPass2QueueSize(n) { pass2Counters.decode_queue_size = n; }
export function getPass2Counters() { return { ...pass2Counters }; }

// Trace state written by app.vue on start / stack-step / stop, read by any
// terminal fire site via getStackJobProps. Module-scoped (not per-composable-call)
// so that mark* from one component and read from another see the same jobTrace.
const jobTrace = { lastStep: null, lastStepTs: 0, startTs: 0 };

// One-shot terminal guard. It lives here, not in useStackJobTelemetry, because
// the hook that means "a genuinely new attempt begins" is startNewStackJob()
// below, and that fires on every attempt — including attempts that die BEFORE
// stack_start. Arming it only when a job starts loses the second of two
// consecutive pre-start failures, and 149 failures per 14 days have no
// stack_start at all (gallery-api/scripts/terminal-hygiene.mjs). Proven with
// `scripts/stack-outcome-verify.mjs --fault prestart`, which presses Stack
// twice on a file that cannot initialise the GPU.
let terminalFired = false;
export function armStackTerminal() { terminalFired = false; }
/** Claim the right to report this job's terminal. False means someone already did. */
export function claimStackTerminal() {
    if (terminalFired) return false;
    terminalFired = true;
    return true;
}

// Unhandled errors/rejections seen during the current run. Counted by app.vue's
// window listeners, read by getStackSnapshotProps below. Module-scoped for the
// same reason jobTrace is: one component observes them, another reports them.
let unhandledErrors = { count: 0, last: null };
export function bumpUnhandledError(message) {
    unhandledErrors.count++;
    unhandledErrors.last = message;
}
export function resetUnhandledErrors() {
    unhandledErrors = { count: 0, last: null };
}

export function useProcessingState() {
    // Set filename only (display / export). Does NOT mint a new stack_job_id
    // — post-processor Prev/Next navigation calls this to update the export
    // name and we don't want each click to spawn a phantom job in analytics.
    function setInputFilename(filename) {
        inputFilenameWithExt.value = filename;
        inputFilename.value = filename.replace(/\.[^/.]+$/, '');
    }

    // Call this at the start of a genuine new stack attempt (fresh file
    // selection). Sets filename AND mints a new stack_job_id so all
    // stack_start / stack_step / stack_ping / stack_finished events for this
    // attempt share one identifier. 8 base-36 chars ≈ 40 bits of entropy —
    // enough for uniqueness within a session without bloating props.
    function startNewStackJob(filename) {
        // A new attempt may report its own terminal, whatever the last one did.
        armStackTerminal();
        // Patch size overrides belong to the grid they were chosen on.
        apPatchOverride.value = null;
        // Likewise the recorded stack parameters: they describe the previous
        // file, and an abandoned attempt must not leave them attached to the
        // next image's exported metadata.
        stackSettings.value = null;
        setInputFilename(filename);
        // A different file deserves a fresh Sentry budget: the SPA never
        // reloads between attempts, so without this the second file of a visit
        // would be silent whenever the first one failed loudly.
        resetErrorBudget();
        stackJobId.value = shortJobHash(`${filename}|${Date.now()}|${Math.random()}`);
        // Reset initial_reader so the next setTrackingContext claims it. Without
        // this, a second attempt would inherit the previous job's initial_reader.
        trackingContext.value = { file_type: null, reader: null, initial_reader: null, gpu_enabled: null };
    }

    function getStackJobId() {
        return stackJobId.value || '';
    }

    // Numbers only, rounded, no buffers: this object is serialised into a PNG
    // text chunk and posted to the gallery, so it has to stay small and safe
    // to show a stranger.
    function setStackSettings(settings) {
        stackSettings.value = settings ? { ...settings } : null;
    }

    // Merge rather than set, because the parameters arrive from three places at
    // different moments: the quality selector knows the threshold, createAPGrid
    // knows the alignment grid, and the stacker knows the frame count and
    // output size. Each writes what it knows when it knows it, so a stack that
    // dies halfway still leaves an honest partial record.
    function mergeStackSettings(partial) {
        if (!partial) return;
        stackSettings.value = { ...(stackSettings.value || {}), ...partial };
    }

    function getStackSettings() {
        return stackSettings.value ? { ...stackSettings.value } : null;
    }

    // Called when the post-processor opens a file the user picked: whatever
    // stack came before it did not produce these pixels.
    function clearStackSettings() {
        stackSettings.value = null;
    }

    function getOutputFilename(suffix, extension) {
        const base = inputFilename.value || 'eise_app';
        return `${base}_${suffix}.${extension}`;
    }

    function getInputFilename() {
        return inputFilenameWithExt.value;
    }

    function setMinApQuality(value) {
        minApQuality.value = value;
    }

    // Authoritative for the stacking stage. FileUploader keeps it in step with
    // the Sun/Moon radio; nothing else should write it.
    function setSurfaceMode(value) {
        surfaceMode.value = !!value;
    }

    function getSurfaceMode() {
        return surfaceMode.value;
    }

    function getMinApQuality() {
        return minApQuality.value;
    }

    function setApPatchOverride(value) {
        const n = Number(value);
        apPatchOverride.value = Number.isFinite(n) && n > 0 ? Math.round(n) : null;
    }

    function getApPatchOverride() {
        return apPatchOverride.value;
    }

    // Spacing in PIXELS, set from the alignment-point editor. null means the
    // grid derives it from the patch size as usual. Mirrors the patch override
    // rather than reusing apSpacingScale: the scale is a multiplier on a derived
    // value, which is not a number anyone can read off the screen and type back.
    function setApSpacingOverride(value) {
        const n = Number(value);
        apSpacingOverride.value = Number.isFinite(n) && n > 0 ? Math.round(n) : null;
    }

    function getApSpacingOverride() {
        return apSpacingOverride.value;
    }

    function setShowApChecker(value) {
        showApChecker.value = !!value;
    }

    function getShowApChecker() {
        return showApChecker.value;
    }

    function setApPatchSize(value) {
        apPatchSize.value = value;
    }

    function getApPatchSize() {
        return apPatchSize.value;
    }

    function setFrameBudget(maxFrames, liteMode) {
        const n = Number(maxFrames);
        // -1 is meaningful (cap disabled), so only garbage becomes null.
        frameBudget.value = Number.isFinite(n) ? Math.round(n) : null;
        liteModeActive.value = typeof liteMode === 'boolean' ? liteMode : null;
    }

    // Spread onto stack_start only, never onto getTrackingContext: that rides
    // every stack_ping, and a 2s heartbeat does not need to repeat a setting
    // that cannot change mid-run.
    function getFrameBudgetProps() {
        const out = {};
        if (frameBudget.value !== null) out.max_frames = frameBudget.value;
        if (liteModeActive.value !== null) out.lite_mode = liteModeActive.value;
        return out;
    }

    function setApSpacingScale(value) {
        const n = Number(value);
        // Clamp: below 1 would densify past the tuned default (untested, and the
        // GPU cost is quadratic), above 3 leaves too few APs to de-warp with.
        apSpacingScale.value = Number.isFinite(n) ? Math.min(3, Math.max(1, n)) : 1;
    }

    function getApSpacingScale() {
        return apSpacingScale.value;
    }

    // Debug-only: force the NCC dispatch to cover the alignment-point grid in
    // slices of this many APs. Slicing only kicks in naturally above 65,535 APs
    // (roughly a 4000x4000 crop), which almost no test footage reaches, so this
    // is how the multi-slice path gets exercised on ordinary files. Read once
    // from ?apslice=N; 0 means "whole grid in one dispatch", the normal path.
    function getApSliceLimit() {
        if (apSliceLimit.value === null) {
            let n = 0;
            if (typeof window !== 'undefined') {
                n = Number(new URLSearchParams(window.location.search).get('apslice'));
            }
            apSliceLimit.value = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
        }
        return apSliceLimit.value;
    }

    function setPixfrac(value) {
        pixfrac.value = value;
    }

    function getPixfrac() {
        return pixfrac.value;
    }

    function setStackingMode(mode) {
        stackingMode.value = mode;
    }

    function getStackingMode() {
        return stackingMode.value;
    }

    function setAlwaysShowColorPicker(value) {
        alwaysShowColorPicker.value = !!value;
    }

    function getAlwaysShowColorPicker() {
        return alwaysShowColorPicker.value;
    }

    function setLowResCropDetect(value) {
        lowResCropDetect.value = !!value;
    }

    function getLowResCropDetect() {
        return lowResCropDetect.value;
    }

    function setContinuousResults(results) {
        continuousStackingResults.value = results;
    }

    function getContinuousResults() {
        return continuousStackingResults.value;
    }

    function setBatchStartIndex(index) {
        batchStartIndex.value = index;
    }

    function getBatchStartIndex() {
        return batchStartIndex.value;
    }

    // What the user picked, captured at selection time so a rejection that
    // happens BEFORE stack_start still knows what was rejected. Without this
    // the file_rejected event would only carry a message string, which tells
    // us nothing about which formats/sizes we're turning away.
    function setSelectedFileContext(files) {
        const list = Array.from(files || []);
        if (!list.length) { selectedFileContext.value = null; return; }
        const exts = [...new Set(list.map(f => (f.name.split('.').pop() || '').toLowerCase()).filter(Boolean))];
        selectedFileContext.value = {
            file_count: list.length,
            file_ext: exts.length === 1 ? exts[0] : exts.slice(0, 3).join('+'),
            file_mime: list[0].type || null,
            file_mb: Math.round(list.reduce((a, f) => a + (f.size || 0), 0) / (1024 * 1024)),
        };
    }

    function getSelectedFileContext() {
        return selectedFileContext.value;
    }

    // Remember the file itself for display. Clears the colour profile: the new
    // file's pattern is unknown until its reader reports one, and showing the
    // previous file's badge would be a lie.
    function setSourceFile(file) {
        sourceFile.value = file
            ? { name: file.name, size: file.size, lastModified: file.lastModified }
            : null;
        sourceColorProfile.value = null;
    }

    function setSourceColorProfile(profile) {
        sourceColorProfile.value = profile || null;
    }

    function setTrackingContext({ file_type, reader, gpu_enabled, codec, hw_accel }) {
        // initial_reader is sticky per job: whoever calls setTrackingContext first
        // owns it, and later fallback calls (mediabunny -> ffmpeg) only rewrite
        // `reader`. Lets analytics attribute silent/failed jobs to the real starting
        // reader instead of just the one active at terminal time.
        const prev = trackingContext.value;
        const next = {
            file_type,
            reader,
            initial_reader: prev.initial_reader || reader,
            gpu_enabled,
        };
        // codec / hw_accel describe the FILE, not whichever reader is active, so
        // they are sticky for the same reason initial_reader is: the mediabunny ->
        // ffmpeg rewrite must not erase what we learned during the probe. Omitted
        // entirely when unknown rather than written as null, so non-video paths
        // don't carry dead keys. Both reset with the rest of the context on the
        // next job (see newStackJob / clearTrackingContext).
        const stickyCodec = codec !== undefined ? codec : prev.codec;
        const stickyHwAccel = hw_accel !== undefined ? hw_accel : prev.hw_accel;
        if (stickyCodec !== undefined) next.codec = stickyCodec;
        if (stickyHwAccel !== undefined) next.hw_accel = stickyHwAccel;
        trackingContext.value = next;
    }

    function getTrackingContext() {
        // Always carry the job id so every stack_* event can be joined for
        // one attempt in analytics without extra plumbing at each call site.
        // stacking_mode rides along so we can filter continuous vs single
        // runs on any downstream event without joining back to stack_start.
        return {
            ...trackingContext.value,
            stack_job_id: stackJobId.value || null,
            stacking_mode: stackingMode.value || null,
        };
    }

    // Terminal-event helper. stack_job_id is the join key (already in tracking
    // context), so we don't repeat filename here — that lives on stack_start.
    // What terminals DO need beyond the base context: the trace state
    // (last_step, ms_since_step, ms_since_start) so a cancel or event-based
    // stack_failed carries the same "where did we die" signal that watchdog
    // stack_failed already has via stackPingSnapshot. app.vue writes trace
    // state on start / step / stop.
    function getStackJobProps() {
        const now = Date.now();
        return {
            ...getTrackingContext(),
            last_step: jobTrace.lastStep || 'none',
            ms_since_step: jobTrace.lastStepTs ? now - jobTrace.lastStepTs : null,
            ms_since_start: jobTrace.startTs ? now - jobTrace.startTs : null,
        };
    }

    // Everything a stack_ping carries except ping_seq, which only the heartbeat
    // itself knows. It lives here rather than in app.vue so that the component
    // which REPORTS a terminal can ship the same memory / visibility / error
    // context the pings were carrying, without the beacon having to be routed
    // through app.vue to get at it.
    function getStackSnapshotProps() {
        const now = Date.now();
        const snap = {
            ...getStackJobProps(),
            visibility: typeof document !== 'undefined' ? document.visibilityState : null,
            errors: unhandledErrors.count,
        };
        if (unhandledErrors.last) snap.last_error = String(unhandledErrors.last).slice(0, 150);
        // performance.memory is Chrome-only; noop elsewhere.
        if (typeof performance !== 'undefined' && performance.memory) {
            snap.mem_used_mb = Math.round(performance.memory.usedJSHeapSize / 1024 / 1024);
            snap.mem_limit_mb = Math.round(performance.memory.jsHeapSizeLimit / 1024 / 1024);
        }
        // Pass-2 telemetry: only once we've reached a mediabunny step AND at
        // least one counter has moved, so it pins the exact stall point instead
        // of riding along on every event as zeroes.
        if (jobTrace.lastStep && jobTrace.lastStep.startsWith('mediabunny_')) {
            const c = getPass2Counters();
            if (c.packet_count || c.frame_index || c.batch_count || c.decode_queue_size != null) {
                snap.pass2_packets = c.packet_count;
                snap.pass2_frames = c.frame_index;
                snap.pass2_batches = c.batch_count;
                if (c.decode_queue_size != null) snap.pass2_queue = c.decode_queue_size;
                if (c.last_frame_ts) snap.pass2_ms_since_frame = now - c.last_frame_ts;
                // Cumulative GPU analyze time. Read next to pass2_ms_since_frame:
                // if the two move together the pipeline is slow, not stalled.
                if (c.batch_ms) snap.pass2_batch_ms = c.batch_ms;
            }
        }
        return snap;
    }

    function markStackStart() { jobTrace.startTs = Date.now(); jobTrace.lastStep = null; jobTrace.lastStepTs = 0; }
    function markStackStep(step) { jobTrace.lastStep = step; jobTrace.lastStepTs = Date.now(); }
    function markStackStop() { jobTrace.startTs = 0; jobTrace.lastStep = null; jobTrace.lastStepTs = 0; }

    function clearTrackingContext() {
        trackingContext.value = { file_type: null, reader: null, initial_reader: null, gpu_enabled: null };
    }

    return {
        inputFilename,
        setInputFilename,
        startNewStackJob,
        getOutputFilename,
        getInputFilename,
        surfaceMode,
        setSurfaceMode,
        getSurfaceMode,
        minApQuality,
        setMinApQuality,
        getMinApQuality,
        apPatchSize,
        setApPatchSize,
        getApPatchSize,
        showApChecker,
        setShowApChecker,
        getShowApChecker,
        apPatchOverride,
        setApPatchOverride,
        getApPatchOverride,
        setApSpacingOverride,
        getApSpacingOverride,
        apSpacingScale,
        setApSpacingScale,
        getApSpacingScale,
        setFrameBudget,
        getFrameBudgetProps,
        getApSliceLimit,
        pixfrac,
        setPixfrac,
        getPixfrac,
        stackingMode,
        setStackingMode,
        getStackingMode,
        lowResCropDetect,
        setLowResCropDetect,
        getLowResCropDetect,
        alwaysShowColorPicker,
        setAlwaysShowColorPicker,
        getAlwaysShowColorPicker,
        continuousStackingResults,
        setContinuousResults,
        getContinuousResults,
        batchStartIndex,
        setBatchStartIndex,
        getBatchStartIndex,
        setSelectedFileContext,
        getSelectedFileContext,
        sourceFile,
        setSourceFile,
        sourceColorProfile,
        setSourceColorProfile,
        setTrackingContext,
        getTrackingContext,
        getStackJobProps,
        getStackSnapshotProps,
        markStackStart,
        markStackStep,
        markStackStop,
        clearTrackingContext,
        getStackJobId,
        stackSettings,
        setStackSettings,
        mergeStackSettings,
        getStackSettings,
        clearStackSettings,
    };
}

import { ref } from 'vue';
import { useStacker } from '@/composables/useStacker';
import { useEventBus } from '@/composables/eventBus';
import { useProcessingState } from '@/composables/useProcessingState';

// The snapshots a continuous run produces: 5%, 10%, ... 90%. Exported so the
// progress strip in ContinuousStackingResults can draw every step up front,
// including the ones not stacked yet, instead of guessing the range.
export const CONTINUOUS_START_PCT = 5;
export const CONTINUOUS_END_PCT = 90;
export const CONTINUOUS_STEP_PCT = 5;
export const CONTINUOUS_PERCENTAGES = Array.from(
    { length: Math.floor((CONTINUOUS_END_PCT - CONTINUOUS_START_PCT) / CONTINUOUS_STEP_PCT) + 1 },
    (_, i) => CONTINUOUS_START_PCT + i * CONTINUOUS_STEP_PCT
);

export function useContinuousStacking() {
    const { stackContinuousLocally, calculateSharpness } = useStacker();
    const { emit, addLog } = useEventBus();
    const { setContinuousResults } = useProcessingState();
    
    const results = ref([]);
    const isProcessing = ref(false);
    const currentPercentage = ref(0);
    // Why the last run ended, for the terminal analytics event app.vue fires
    // when isProcessing drops. Before this existed the catch below logged the
    // error and returned, so a continuous run that died (GPU device loss being
    // the common one) emitted no stack_failed and landed in analytics as a
    // silent job. Measured over the 30 days to 2026-12-25: 530 continuous
    // starts, 2 stack_finished, 324 silent (61%) against 27% for single mode.
    // See gallery-api/scripts/continuous-mode-silents.mjs.
    const lastError = ref(null);
    const wasCancelled = ref(false);
    let cancelled = false;

    function cancel() {
        cancelled = true;
        wasCancelled.value = true;
        isProcessing.value = false;
        addLog('Continuous Stacking: Cancellation requested');
    }

    /**
     * Run sequential stacking from startPct to endPct in steps of stepPct
     */
    async function runContinuousStacking(allFrames, options = {}) {
        const {
            startPct = CONTINUOUS_START_PCT,
            endPct = CONTINUOUS_END_PCT,
            stepPct = CONTINUOUS_STEP_PCT,
            drizzleScale = 1.5,
            useWebGPU = true,
            frameReReader = null,
            surfaceMode = false
        } = options;

        isProcessing.value = true;
        cancelled = false;
        wasCancelled.value = false;
        lastError.value = null;
        results.value = [];

        const snapshots = [];
        for (let p = startPct; p <= endPct; p += stepPct) {
            snapshots.push(p);
        }

        addLog(`Continuous Stacking: Starting incremental processing with ${snapshots.length} snapshots`);

        // If no frameReReader but frames have uint8Buffer (pre-loaded in memory),
        // create an in-memory wrapper. Frames are already cropped RGBA, so
        // srcWidth/srcHeight = frame size and crop is a no-op.
        let effectiveReReader = frameReReader;
        if (!effectiveReReader && allFrames.length > 0 && (allFrames[0].uint8Buffer || allFrames[0].float32Buffer)) {
            const frameMap = new Map();
            for (const f of allFrames) {
                frameMap.set(f.index, f);
            }
            const w = allFrames[0].width;
            const h = allFrames[0].height;
            effectiveReReader = {
                fileType: 'image',
                srcWidth: w,
                srcHeight: h,
                cropRegion: null,
                async getFrame(frameObj) {
                    const idx = frameObj.index ?? frameObj;
                    const frame = frameMap.get(idx);
                    if (!frame) return null;
                    const buffer = frame.uint8Buffer || frame.float32Buffer;
                    if (!buffer) return null;
                    return {
                        data: frame.uint8Buffer ? new Uint8Array(buffer) : new Float32Array(buffer),
                        width: frame.width,
                        height: frame.height,
                        centerX: frame.width / 2,
                        centerY: frame.height / 2
                    };
                }
            };
            addLog('Continuous Stacking: Using in-memory frames (no disk re-read needed)');
        }

        try {
            // We only take the number of frames needed for the largest percentage
            const maxPct = Math.max(...snapshots);
            const totalCount = Math.max(1, Math.ceil(allFrames.length * (maxPct / 100)));
            const framesToProcess = allFrames.slice(0, totalCount);

            await stackContinuousLocally(
                framesToProcess,
                effectiveReReader,
                drizzleScale,
                useWebGPU,
                surfaceMode,
                snapshots,
                async (snapshot) => {
                    if (cancelled) return;

                    addLog(`Continuous Stacking: Snapshot for ${snapshot.percentage}% ready`);
                    currentPercentage.value = snapshot.percentage;

                    // Create item immediately with N/A for sharpness
                    const itemIndex = results.value.length;
                    const item = {
                        percentage: snapshot.percentage,
                        frameCount: snapshot.frameCount,
                        blob: snapshot.blob,
                        float32Data: snapshot.float32Data,
                        width: snapshot.width,
                        height: snapshot.height,
                        sharpness: null
                    };

                    results.value.push(item);
                    setContinuousResults([...results.value]);

                    // Calculate sharpness asynchronously so UI shows the image immediately
                    const bufferCopy = snapshot.float32Data.slice(0).buffer;
                    addLog(`Continuous Stacking: Calculating sharpness for ${snapshot.percentage}%...`);
                    
                    calculateSharpness(bufferCopy, snapshot.width, snapshot.height)
                        .then(sharpness => {
                            if (cancelled) return;
                            addLog(`Continuous Stacking: Sharpness (Tenengrad) for ${snapshot.percentage}%: ${sharpness.sharpness.toFixed(4)}`);

                            // Update the item directly using the captured reference
                            item.sharpness = sharpness.sharpness;

                            // Trigger re-render by updating shared state with a FRESH array copy
                            const newResults = [...results.value];
                            setContinuousResults(newResults);
                        })

                        .catch(err => {
                            addLog(`Continuous Stacking: Sharpness calculation failed for ${snapshot.percentage}%: ${err.message}`);
                        });
                }
            );

        } catch (error) {
            if (!cancelled) {
                lastError.value = error?.message || String(error);
                addLog(`Continuous Stacking error: ${error.message}`);
                console.error(error);
            }
        }

        // A run can also finish without throwing and still have produced
        // nothing (every snapshot returned null). Same user-visible outcome as
        // a throw, so give it a reason too rather than letting it read as a
        // clean finish with zero results.
        if (!cancelled && !lastError.value && results.value.length === 0) {
            lastError.value = 'continuous stacking produced 0 stacks';
        }

        isProcessing.value = false;
        addLog(`Continuous Stacking complete. Produced ${results.value.length} stacks.`);
        return results.value;
    }

    return {
        runContinuousStacking,
        cancel,
        results,
        isProcessing,
        currentPercentage,
        lastError,
        wasCancelled
    };
}

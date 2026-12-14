import * as Sentry from '@sentry/vue';
import { logs } from '@/composables/eventBus';
import { useProcessingState } from '@/composables/useProcessingState';
import { classifyGpuCondition } from '@/composables/gpuConditions';
import { claimErrorBudget } from '@/composables/sentryErrorBudget';

// Small ring buffer of recent errors captured by Sentry. Attached to the
// User Feedback event via onFormOpen so submitters carry the last N JS
// errors + top stack frames with them.
const recentErrors = [];
const MAX_RECENT_ERRORS = 10;

function pushRecentError(event) {
    try {
        const exc = event.exception?.values?.[0];
        if (!exc) return;
        const frames = (exc.stacktrace?.frames || []).slice(-6).map(f => {
            const loc = `${f.filename || '?'}:${f.lineno || 0}:${f.colno || 0}`;
            return `${loc} ${f.function || '<anonymous>'}`;
        });
        recentErrors.push({
            ts: new Date().toISOString(),
            type: exc.type || 'Error',
            message: (exc.value || '').slice(0, 500),
            top_frames: frames,
        });
        while (recentErrors.length > MAX_RECENT_ERRORS) recentErrors.shift();
    } catch (_) { /* never break Sentry */ }
}

// Runs whenever the feedback form opens — from the widget button OR from
// `openFeedback()` in useFeedback.js. Both routes now enrich the event.
function attachFeedbackContext() {
    try {
        if (logs.value && logs.value.length > 0) {
            Sentry.setContext('session_logs', {
                logs: logs.value.slice(-100),
                total_log_count: logs.value.length,
            });
        }
        try {
            const { getInputFilename } = useProcessingState();
            const filename = getInputFilename?.();
            if (filename) Sentry.setTag('input_file', String(filename).slice(0, 200));
        } catch (_) { /* processing state not always accessible */ }
        if (recentErrors.length > 0) {
            Sentry.setContext('recent_errors', {
                count: recentErrors.length,
                errors: recentErrors,
            });
        }
    } catch (e) {
        console.warn('Failed to attach feedback context:', e);
    }
}

// Skip Sentry entirely for clients that only generate noise:
//   - Headless bots / crawlers (EISE-J8: Sentry feedback widget crashes when document.body isn't ready)
//   - Browsers missing modern JS features Sentry SDK itself uses (EISE-HR: Array.prototype.at on Chrome 87)
//   - Known problematic in-app WebViews (EISE-H8: TikTok/Doubao Chrome 103 WebView)
function shouldSkipSentry() {
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    if (typeof navigator !== 'undefined' && navigator.webdriver === true) return true;
    if (/HeadlessChrome|Puppeteer|Playwright|PhantomJS/i.test(ua)) return true;
    if (typeof [].at !== 'function' || typeof ''.matchAll !== 'function') return true;
    if (/BytedanceWebview|Falkon|QtWebEngine/i.test(ua)) return true;
    return false;
}

export default defineNuxtPlugin(async (nuxtApp) => {
    const router = useRouter();
    const release = useRuntimeConfig().public.sentryRelease;

    // Only include the feedback widget when the DOM is ready to receive it.
    // In pre-render / very early load the widget's setupOnce calls appendChild(null) and throws.
    const integrations = [Sentry.browserTracingIntegration({ router })];
    if (typeof document !== 'undefined' && document.body) {
        integrations.push(Sentry.feedbackIntegration({
            colorScheme: 'dark',
            triggerLabel: 'Send feedback',
            submitButtonLabel: 'Send Feedback',
            formTitle: 'Send Feedback',
            messagePlaceholder: 'What went wrong? Or any suggestions?',
            successMessageText: 'Thank you for your feedback!',
            showBranding: false,
            // Optional on purpose: this form is reached from the error and
            // cancel prompts, where a required email costs more reports than
            // the reply address is worth. The label and placeholder carry the
            // ask instead. Sentry only appends "(required)" when a field is
            // required, so an optional field needs its own wording.
            isEmailRequired: false,
            emailLabel: 'Email (optional)',
            emailPlaceholder: 'Add it if you want a reply',
            onFormOpen: attachFeedbackContext,
        }));
    }

    Sentry.init({
        app: nuxtApp.vueApp,
        dsn: 'https://334d6e6c9fb38f64b8405f6221dc9984@o4510708370571264.ingest.de.sentry.io/4510708376141904',
        release,
        integrations,
        tracesSampleRate: 1.0, // 100% of transactions
        replaysSessionSampleRate: 0,
        replaysOnErrorSampleRate: 0,

        // Only report errors in production, and never for bots / unsupported browsers.
        enabled: process.env.NODE_ENV === 'production' && !shouldSkipSentry(),

        // Drop errors that we already surface to the user in-app so they don't
        // dominate the Sentry dashboard.
        //   - abort(OOM): async FFmpeg-WASM pthread abort — handled via the
        //     streamed-extract fallback and shown to the user as a load error.
        //   - SharedArrayBuffer missing: known browser capability gap — user
        //     sees the "browser can't run FFmpeg" alternatives UI.
        //   - pthread sent an error: same underlying FFmpeg worker failure.
        beforeSend(event, hint) {
            const err = hint?.originalException;
            const msg = (err && (err.message || String(err))) || event?.message || '';
            if (typeof msg !== 'string') return event;
            if (/abort\(OOM\)|pthread sent an error/i.test(msg)) return null;
            if (/SharedArrayBuffer is not defined|Can't find variable: SharedArrayBuffer/i.test(msg)) return null;
            if (err && err.name === 'FFmpegUnsupportedError') return null;
            // Firefox reader-mode content scripts, not our code: EISE-QQ and
            // EISE-QR are their injected globals failing on pages we never
            // touch. No first-party file references __firefox__.
            if (/__firefox__/.test(msg)) return null;
            // Expected GPU conditions are routed to `gpu_condition` analytics by
            // reportError. This is the backstop for the paths that never go
            // through it: uncaught worker errors, the Vue error handler, and
            // WebGPUUnavailableError bubbling out of useStacker.
            if (classifyGpuCondition(msg)) return null;
            // Mirror the exception into the ring buffer so the NEXT feedback
            // submission carries it as recent_errors context. Feedback events
            // themselves have no exception.values — skip those. Done BEFORE the
            // budget check on purpose: a budget-dropped error still belongs in
            // the local context a feedback submission carries.
            if (event.exception?.values?.length) {
                pushRecentError(event);
                // Budget applies to errors only, never to user feedback, and
                // sits after every filter above so suppressed noise does not
                // spend it. See composables/sentryErrorBudget.js.
                const budget = claimErrorBudget();
                if (!budget.send) return null;
                if (budget.last) {
                    event.tags = { ...(event.tags || {}), error_budget: 'exhausted' };
                }
            }
            return event;
        },
    });

    // Set WebGPU support tag
    const hasWebGPU = !!navigator.gpu;
    Sentry.setTag('webgpu_support', hasWebGPU ? 'yes' : 'no');

    // Try to get adapter info for more detail
    if (hasWebGPU) {
        try {
            const adapter = await navigator.gpu.requestAdapter();
            if (adapter) {
                Sentry.setTag('webgpu_adapter', 'available');
            } else {
                Sentry.setTag('webgpu_adapter', 'no_adapter');
            }
        } catch (e) {
            Sentry.setTag('webgpu_adapter', 'error');
        }
    }
});

<template>
	<div class="feedback-overlay" @click.self="close">
		<div class="feedback-popup" role="dialog" :aria-label="heading">
			<PopupCloseButton :disabled="submitting" @click="close" />

			<template v-if="!submitted">
				<h3>{{ heading }}</h3>
				<p class="popup-intro">{{ intro }}</p>

				<!-- The one part that differs: stars for a rating, a category for
				     a report. Everything below this line is shared. -->
				<div v-if="kind === 'rate'" class="rating-stars" role="radiogroup" aria-label="Rating">
					<button v-for="n in 5" :key="n"
						type="button"
						class="star-btn"
						:class="{ active: n <= (hoverRating || rating) }"
						:aria-label="`${n} star${n === 1 ? '' : 's'}`"
						:aria-checked="rating === n"
						role="radio"
						@mouseenter="hoverRating = n"
						@mouseleave="hoverRating = 0"
						@click="rating = n">
						{{ n <= (hoverRating || rating) ? '★' : '☆' }}
					</button>
				</div>
				<template v-else>
					<label class="field-label" for="feedback-category">What went wrong? (optional)</label>
					<select
						id="feedback-category"
						v-model="category"
						class="field field-select"
						:class="{ 'is-empty': !category }"
						:disabled="submitting">
						<option value="">Choose one, or leave this blank</option>
						<option v-for="c in REPORT_CATEGORIES" :key="c.value" :value="c.value">{{ c.label }}</option>
					</select>
				</template>

				<label class="field-label" for="feedback-email">Your email address (optional)</label>
				<input
					id="feedback-email"
					v-model="email"
					class="field"
					type="email"
					inputmode="email"
					autocomplete="email"
					placeholder="you@example.com"
					:disabled="submitting"
				/>

				<label class="field-label" for="feedback-message">{{ messageLabel }}</label>
				<textarea
					id="feedback-message"
					v-model="message"
					class="field field-area"
					rows="4"
					:placeholder="messagePlaceholder"
					:disabled="submitting"
				></textarea>

				<label v-if="attachable" class="attach-row">
					<input type="checkbox" v-model="attach" :disabled="submitting" />
					<span>Send the resulted stack with the report. It won't be published.</span>
				</label>

				<p v-if="brightnessNote" class="feedback-detail">{{ brightnessNote }}</p>

				<div class="feedback-actions">
					<button class="btn-primary" :disabled="!canSubmit" @click="submit">
						{{ submitting ? 'Sending...' : submitLabel }}
					</button>
				</div>
			</template>

			<template v-else>
				<h3>Thank you</h3>
				<p class="popup-intro">{{ thanks }}</p>
				<div class="feedback-actions">
					<button class="btn-primary" @click="close">Close</button>
				</div>
			</template>
		</div>
	</div>
</template>

<script setup>
/**
 * One form behind both the Rate button and Report bad stack.
 *
 * They were two popups with two copies of the same email field, the same
 * message box, the same address validation and the same submit plumbing. The
 * only real difference is the control at the top (stars or a category) and the
 * event name, so that is all this component branches on.
 *
 * It owns its own submission: it uploads the attachment and fires the tracking
 * event itself, and tells the parent only what the parent has to remember (the
 * rating that was given). That keeps PostProcessor.vue out of the business of
 * knowing how feedback is sent.
 */
import { ref, computed } from 'vue';
import PopupCloseButton from '@/components/PopupCloseButton.vue';
import { useTracking } from '@/composables/useTracking';
import { useProcessingState } from '@/composables/useProcessingState';
import { useStackLogTelemetry } from '@/composables/useStackLogTelemetry';
import { uploadFeedbackImage } from '@/utils/feedbackUpload.js';
import { describeStackBrightness } from '@/utils/stackBrightness.js';

// Fixed rather than free text so reports group. The message box is where the
// detail goes.
const REPORT_CATEGORIES = [
	{ value: 'black', label: 'Black or almost black' },
	{ value: 'misaligned', label: 'Misaligned, doubled or smeared' },
	{ value: 'soft', label: 'Soft or noisy, worse than a single frame' },
	{ value: 'colour', label: 'Wrong colours or artifacts' },
	{ value: 'cropped', label: 'Wrong crop, subject cut off or missing' },
	{ value: 'other', label: 'Something else' },
];

const props = defineProps({
	kind: { type: String, required: true },      // 'rate' | 'report'
	// 'toolbar' | 'manual' | 'auto_black' | 'auto_near_black'
	trigger: { type: String, default: 'toolbar' },
	// Measurement from utils/stackBrightness.js, when one was taken.
	brightness: { type: Object, default: null },
	// Stars already picked before this opened (the export modal's inline row),
	// so the click that opened the form is not thrown away and the person lands
	// on a form that already says what they said.
	initialRating: { type: Number, default: 0 },
	// The stack PNG on screen, or null when there is nothing to attach.
	//
	// Passed in rather than read from useComparisonExport's `unstackedImage`:
	// that ref is module-scoped and holds whichever stack finished LAST, so in
	// batch mode it would quietly attach a different image from the one being
	// complained about. The parent knows which blob it is displaying; nothing
	// in here does.
	image: { type: Object, default: null },
});

const emit = defineEmits(['close', 'submitted']);

const { track } = useTracking();
const { getTrackingContext, getStackJobId, getInputFilename } = useProcessingState();
const { getLogTail } = useStackLogTelemetry();

const rating = ref(props.initialRating || 0);
const hoverRating = ref(0);
// Empty unless the app already knows the answer. Defaulting a manual report to
// 'other' put a value in the data that nobody chose, which is indistinguishable
// from someone who actually picked "Something else".
const category = ref(props.trigger.startsWith('auto') ? 'black' : '');
const email = ref('');
const message = ref('');
// Checked by default: the whole point is that the stack reaches me without the
// reporter having to think about it. They can still turn it off.
const attach = ref(true);
const submitting = ref(false);
const submitted = ref(false);

const isAuto = computed(() => props.trigger.startsWith('auto'));
// Only offered when there is actually a stack to send. An image opened
// straight into the post-processor has none, and a checkbox that would send
// nothing is worse than no checkbox.
const attachable = computed(() => !!props.image);

const heading = computed(() => {
	if (props.kind === 'rate') return 'Rate this stack';
	if (props.trigger === 'auto_black') return 'This stack came out black';
	if (props.trigger === 'auto_near_black') return 'This stack came out almost black';
	return 'Report bad stack';
});

const intro = computed(() => {
	if (props.kind === 'rate') return 'How happy are you with the result? Optional comment helps me improve.';
	if (isAuto.value) {
		return `It seems your stack turned out ${props.trigger === 'auto_black' ? '' : 'almost '}black. I want to fix this! `
			+ 'I would appreciate it if you could share (some of) your data? If you want, please enter your '
			+ 'email address and an optional message so I can discuss this further.';
	}
	return 'Something wrong with this result? Tell me what went wrong and I will look into it. '
		+ 'Leave an email address if you are willing to share the footage, which helps me a lot in fixing the issue.';
});

const messageLabel = computed(() => props.kind === 'rate'
	? 'Anything to add? (optional)'
	: 'Anything you can tell me about the capture (optional)');

const messagePlaceholder = computed(() => props.kind === 'rate'
	? 'What worked, what did not'
	: 'Camera, capture software, file format, anything you noticed');

const submitLabel = computed(() => props.kind === 'rate' ? 'Send rating' : 'Send report');

const thanks = computed(() => props.kind === 'rate'
	? 'Thanks for rating. If you left an email address I will come back to you.'
	: 'Your report is in. If you left an email address I will get in touch about sharing your footage so I can reproduce this.');

// Only when the measurement is the reason we are asking. On a misalignment
// report these numbers are jargon the reporter cannot act on; they ride on the
// event either way.
const brightnessNote = computed(() =>
	props.brightness?.verdict ? describeStackBrightness(props.brightness) : '');

// A rating needs a star. A report does not need anything: the category has a
// default and "it is broken, here is the stack" is already a useful report.
const canSubmit = computed(() => !submitting.value && (props.kind === 'report' || rating.value > 0));

function close() {
	if (submitting.value) return;
	emit('close');
}

async function submit() {
	if (!canSubmit.value) return;
	submitting.value = true;
	try {
		const text = message.value.trim().slice(0, 1000);
		// Only send something that looks like an address, so a stray keystroke
		// does not become a row I try to reply to.
		const raw = email.value.trim().slice(0, 254);
		const addr = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) ? raw : '';

		let upload = null;
		if (attach.value && attachable.value) {
			upload = await uploadFeedbackImage({
				blob: props.image,
				kind: props.kind,
				stackJobId: getStackJobId(),
			});
		}
		const imagePath = upload?.path || null;

		const stats = props.brightness;
		const shared = {
			...getTrackingContext(),
			// A batch result has no stack_job_id to join on, so the filename is
			// the only handle on which stack is being complained about. Cheap
			// enough to send on every report rather than only on those.
			filename: getInputFilename() || null,
			trigger: props.trigger,
			email: addr || null,
			has_email: addr.length > 0,
			image_path: imagePath,
			// Distinguishes "did not offer", "declined" and "tried and failed",
			// which look identical if only the path is recorded.
			image_state: !attachable.value ? 'unavailable'
				: !attach.value ? 'declined'
				: imagePath ? 'sent' : 'failed',
			// Only on the attempts, so the reports that never tried to attach
			// don't carry two dead keys. 'failed' on its own says an
			// attachment was lost but not whether to fix the origin list, the
			// size cap or nothing at all; image_error is that answer, and
			// image_bytes is what makes a size rejection readable.
			...(upload
				? { image_bytes: upload.bytes, ...(upload.reason ? { image_error: upload.reason } : {}) }
				: {}),
			verdict: stats?.verdict || null,
			peak: stats ? stats.max8 : null,
			mean: stats ? Math.round(stats.mean8 * 100) / 100 : null,
			// An automatic report already shipped the log tail with stack_black.
			...(isAuto.value ? {} : (getLogTail() || {})),
		};

		if (props.kind === 'rate') {
			await track('stack_rating', {
				...shared,
				rating: rating.value,
				comment: text || null,
				has_comment: text.length > 0,
			});
		} else {
			await track('stack_report', {
				...shared,
				// null, not '', so an unanswered select is absent in the data
				// rather than an empty string nobody can group on.
				category: category.value || null,
				message: text || null,
				has_message: text.length > 0,
			});
		}

		submitted.value = true;
		emit('submitted', { kind: props.kind, rating: rating.value });
	} finally {
		submitting.value = false;
	}
}
</script>

<style scoped>
/* Clears the sticky chrome rather than fighting it: layouts/default.vue puts
   .app-content in its own stacking context, so the header and the Logger bar
   paint over any overlay rendered inside it no matter how high its z-index.
   Sitting below the header instead of behind it is what the padding does. */
.feedback-overlay {
	position: fixed;
	top: 0;
	left: 0;
	right: 0;
	bottom: 0;
	padding: calc(var(--eise-topbar-h, 60px) + 12px) 16px 52px;
	box-sizing: border-box;
	background: rgba(3, 16, 22, 0.6);
	backdrop-filter: blur(3px);
	display: flex;
	justify-content: center;
	align-items: center;
	z-index: 1000;
}
.feedback-popup {
	position: relative;
	background: var(--eise-panel);
	border: 1px solid var(--eise-panel-border);
	color: var(--eise-body);
	border-radius: 14px;
	padding: 22px 24px 24px;
	max-width: 440px;
	width: 100%;
	max-height: 100%;
	overflow-y: auto;
	box-sizing: border-box;
	box-shadow: 0 24px 70px rgba(0, 0, 0, 0.5);
}
.feedback-popup h3 {
	margin: 0 0 6px;
	font-size: 18px;
	font-weight: 600;
	letter-spacing: -0.01em;
	color: var(--eise-bright);
}
.popup-intro {
	margin: 0;
	font-size: 13.5px;
	line-height: 1.55;
	color: var(--eise-muted-2);
}
/* Appearance comes from PopupCloseButton; this panel only says where it sits.
   Vue puts this component's scope attribute on the child's root, so the rule
   reaches it. */
.popup-close-x {
	position: absolute;
	top: 14px;
	right: 14px;
}

.rating-stars {
	display: flex;
	justify-content: center;
	gap: 4px;
	margin: 22px 0 18px;
}
.star-btn {
	background: transparent;
	border: none;
	cursor: pointer;
	font-size: 40px;
	line-height: 1;
	padding: 4px 6px;
	color: var(--eise-panel-border);
	transition: color 0.15s, transform 0.1s;
}
.star-btn:hover,
.star-btn.active {
	color: #ffc107;
}
.star-btn:hover {
	transform: scale(1.1);
}

.field-label {
	display: block;
	margin: 14px 0 6px;
	font-size: 13px;
	line-height: 1.5;
	color: var(--eise-muted-2);
	text-align: left;
}
.field {
	width: 100%;
	height: 38px;
	padding: 0 11px;
	background: rgba(255, 255, 255, 0.05);
	border: 1px solid var(--eise-panel-border);
	border-radius: 7px;
	color: var(--eise-bright);
	font-size: 14px;
	font-family: inherit;
	box-sizing: border-box;
}
.field::placeholder {
	color: var(--eise-muted);
}
.field:focus {
	outline: none;
	border-color: rgba(217, 169, 74, 0.6);
}
.field-area {
	height: auto;
	padding: 10px 11px;
	resize: vertical;
	min-height: 80px;
}
/* A select needs the arrow room and its own arrow: the native one does not
   follow the panel's colours. Stroke is --eise-muted (#7e9aa2) spelled out,
   because a data URI cannot read a custom property. */
.field-select {
	appearance: none;
	padding-right: 32px;
	background-image: url("data:image/svg+xml;charset=UTF-8,%3csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%237e9aa2' stroke-width='2.4' stroke-linecap='round'%3e%3cpath d='M6 9l6 6 6-6'/%3e%3c/svg%3e");
	background-repeat: no-repeat;
	background-position: right 10px center;
	background-size: 14px;
	cursor: pointer;
}
.field-select option {
	background: var(--eise-panel);
	color: var(--eise-bright);
}
/* Nothing chosen yet, so the placeholder reads as a prompt rather than as an
   answer already given. */
.field-select.is-empty {
	color: var(--eise-muted);
}

.attach-row {
	display: flex;
	align-items: flex-start;
	gap: 9px;
	margin: 16px 0 0;
	font-size: 13px;
	line-height: 1.5;
	color: var(--eise-muted-2);
	cursor: pointer;
}
.attach-row input {
	margin: 2px 0 0;
	accent-color: var(--eise-gilt);
	cursor: pointer;
	flex: 0 0 auto;
}

/* The measured numbers behind the popup's claim. Small and muted: it is there
   so a reply can quote it, not for the reporter to act on. */
.feedback-detail {
	margin: 14px 0 0;
	font-size: 12px;
	line-height: 1.5;
	color: var(--eise-muted);
	font-variant-numeric: tabular-nums;
}

.feedback-actions {
	display: flex;
	justify-content: flex-end;
	margin-top: 18px;
}
/* The export modal's primary CTA, not the global light-theme .btn-primary,
   which renders as a grey slab on this panel. */
.feedback-actions .btn-primary {
	height: 40px;
	padding: 0 18px;
	border-radius: 9px;
	border: 1px solid var(--eise-gilt);
	background: var(--eise-gilt);
	color: #11232a;
	font-size: 14px;
	font-weight: 600;
	font-family: inherit;
	cursor: pointer;
}
.feedback-actions .btn-primary:hover:not(:disabled) {
	background: var(--eise-gilt-lt);
	border-color: var(--eise-gilt-lt);
}
.feedback-actions .btn-primary:disabled {
	opacity: 0.5;
	cursor: default;
}
</style>

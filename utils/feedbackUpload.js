// Attach a stack to a rating or a bad-stack report.
//
// Goes to POST /feedback-image, which stores it under a `feedback/` prefix and
// records it in `feedback_images`. That is a different table from
// `submissions`, and every gallery read selects from `submissions`, so an
// attached stack cannot be published by any route that exists. The checkbox
// says "It won't be published"; this is the half of that sentence the client
// is responsible for.
//
// Best-effort by design. A report is worth more than its attachment, so every
// failure here resolves without a path and the caller sends the report anyway
// with image_state 'failed'. Nothing in this file ever throws at the caller.
//
// It does, however, say WHY. Returning a bare null made a rejected origin, an
// expired token, an oversized PNG and a dead network indistinguishable in
// analytics, which is how 2 of the first 4 attachments were lost without a
// trace. The reason is a short slug, not a stack trace: enough to tell apart
// the causes that need different fixes.
const API_BASE = 'https://gallery.eise.app';

// Server error bodies are already short and written for a person ("Rate limit:
// max 15 attachments per hour."), and a non-JSON response leaves the reason as
// a bare `http_<status>`. The cap is for the case neither of those covers: an
// edge or proxy that answers JSON with a long message. An analytics prop is
// not the place to find out how long.
const MAX_REASON = 120;

// Same reasoning as PublishModal: the token travels as a custom HEADER, which
// makes the POST a non-simple CORS request and forces a preflight that the
// origin list refuses for anyone else. Fetched immediately before the upload
// so its ten minute window covers the upload rather than the time a dialog sat
// open.
async function uploadToken() {
	try {
		const res = await fetch(`${API_BASE}/submissions/token`);
		if (!res.ok) return { token: null, reason: `token_http_${res.status}` };
		const token = (await res.json()).token || null;
		return { token, reason: token ? null : 'token_missing' };
	} catch {
		// Offline, DNS, CORS preflight refused - fetch does not distinguish.
		return { token: null, reason: 'token_network' };
	}
}

/**
 * @param {Object} opts
 * @param {Blob}   opts.blob        PNG of the stack
 * @param {'rate'|'report'} opts.kind
 * @param {string} opts.stackJobId  joins the image to the tracked event
 * @returns {Promise<{path: string|null, reason: string|null, bytes: number|null}>}
 *          `path` set on success; otherwise `reason` says what went wrong.
 */
export async function uploadFeedbackImage({ blob, kind, stackJobId }) {
	if (!blob) return { path: null, reason: 'no_blob', bytes: null };
	// Recorded even on success: the server cap is 20MB and a full-frame stack
	// from a modern sensor is the one thing likely to approach it, so knowing
	// the size of the ones that DID get through is what makes a future
	// 'http_400' legible.
	const bytes = typeof blob.size === 'number' ? blob.size : null;

	// Built in its own try so that a blob the FormData refuses cannot be
	// reported as a network failure. One catch around the whole function made
	// every cause read as 'network', which is the exact flattening this
	// helper was changed to stop doing.
	let fd;
	try {
		fd = new FormData();
		fd.set('image', blob, 'stack.png');
		fd.set('kind', kind);
		if (stackJobId) fd.set('stack_job_id', stackJobId);
	} catch {
		return { path: null, reason: 'bad_blob', bytes };
	}

	try {
		const { token, reason: tokenReason } = await uploadToken();
		// Sent anyway without a token: the server answers 403 with a message
		// worth having, and the token fetch failing for its own reason is
		// already recorded above.
		const res = await fetch(`${API_BASE}/feedback-image`, {
			method: 'POST',
			body: fd,
			headers: token ? { 'X-Upload-Token': token } : undefined,
		});
		const body = await res.json().catch(() => ({}));
		if (!res.ok) {
			const detail = typeof body.error === 'string' ? `: ${body.error}` : '';
			const reason = `http_${res.status}${detail}`;
			// A 403 that follows a failed token fetch is explained by the token
			// fetch, not by the origin list. Say so rather than making someone
			// guess from two separate failures. Capped after joining, not
			// before, or the prefix pushes the result back over the limit.
			const full = tokenReason ? `${tokenReason}/${reason}` : reason;
			return { path: null, reason: full.slice(0, MAX_REASON), bytes };
		}
		if (!body.path) return { path: null, reason: 'no_path', bytes };
		return { path: body.path, reason: null, bytes };
	} catch {
		return { path: null, reason: 'network', bytes };
	}
}

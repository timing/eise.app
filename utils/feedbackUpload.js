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
// failure here resolves to null and the caller sends the report anyway with
// has_image false. Nothing in this file ever throws at the caller.
const API_BASE = 'https://gallery.eise.app';

// Same reasoning as PublishModal: the token travels as a custom HEADER, which
// makes the POST a non-simple CORS request and forces a preflight that the
// origin list refuses for anyone else. Fetched immediately before the upload
// so its ten minute window covers the upload rather than the time a dialog sat
// open.
async function uploadToken() {
	try {
		const res = await fetch(`${API_BASE}/submissions/token`);
		if (!res.ok) return null;
		return (await res.json()).token || null;
	} catch {
		return null;
	}
}

/**
 * @param {Object} opts
 * @param {Blob}   opts.blob        PNG of the stack
 * @param {'rate'|'report'} opts.kind
 * @param {string} opts.stackJobId  joins the image to the tracked event
 * @returns {Promise<{path: string}|null>} null on any failure
 */
export async function uploadFeedbackImage({ blob, kind, stackJobId }) {
	if (!blob) return null;
	try {
		const fd = new FormData();
		fd.set('image', blob, 'stack.png');
		fd.set('kind', kind);
		if (stackJobId) fd.set('stack_job_id', stackJobId);
		const token = await uploadToken();
		const res = await fetch(`${API_BASE}/feedback-image`, {
			method: 'POST',
			body: fd,
			headers: token ? { 'X-Upload-Token': token } : undefined,
		});
		if (!res.ok) return null;
		const body = await res.json().catch(() => ({}));
		return body.path ? { path: body.path } : null;
	} catch {
		return null;
	}
}

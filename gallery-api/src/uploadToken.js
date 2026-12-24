import { hmacSha256, safeEqual } from './hmac.js';

// A short-lived token POST /submissions requires. It is NOT authentication:
// there is no account to authenticate, anyone may ask for one, and a script
// that asks for one first still gets in. What it buys is narrower than that,
// and worth stating so nobody later mistakes it for a wall:
//
//  - It travels in the X-Upload-Token HEADER, and that is the real point. A
//    multipart form POST is a CORS "simple" request: the browser sends it
//    with no preflight and only hides the RESPONSE from the calling page, so
//    a cross-site upload already landed in the table by the time CORS says
//    no. Requiring a custom header makes the upload non-simple, which forces
//    a preflight that the browser refuses for any origin not on the CORS
//    list. That is the CSRF fix, and it needs no server-rendered form.
//  - GET /submissions/token is itself behind the same CORS list, so a page on
//    another origin cannot read a token to attach to a forged post.
//  - It binds the upload to the IP that asked for it, inside a short window,
//    so one fetched token cannot be handed around or stockpiled.
//
// Stateless on purpose: verifying is one HMAC with no storage, so any edge
// isolate can check a token another one issued. The cost is that a token is
// replayable until it expires, which the per-IP submission rate limit in
// index.js already bounds.
export const UPLOAD_TOKEN_TTL_SEC = 10 * 60;

// The client fetches this immediately before posting, so the window only has
// to cover one upload, not the time a publish dialog sits open.
function payload(nonce, exp, ip) {
  return `upload.${nonce}.${exp}.${ip || ''}`;
}

function randNonce() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export async function signUploadToken(secret, ip, ttlSec = UPLOAD_TOKEN_TTL_SEC) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const nonce = randNonce();
  const sig = await hmacSha256(secret, payload(nonce, exp, ip));
  return `${nonce}.${exp}.${sig}`;
}

export async function verifyUploadToken(secret, token, ip) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [nonce, expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return false;
  // `exp` is inside the signature, so a client cannot extend its own token by
  // editing it; this only rejects one that has genuinely run out.
  const expected = await hmacSha256(secret, payload(nonce, exp, ip));
  return safeEqual(sig, expected);
}

// --- the desktop grace window ----------------------------------------------
//
// The desktop app runs web content it downloads separately from the
// installer, and it is SLOW to turn over. Measured on 2026-12-24 across 794
// launches in 30 days (scripts/electron-content-lag.mjs): the content a
// desktop app is running at launch has a median age of 14 days, p90 of 68
// days, and a third of all launches are on content more than 60 days old.
// The staged-update design is why - an update found at one launch applies at
// the next - so someone who opens Eise once a month is two launches, i.e. two
// months, behind.
//
// So a client-first deploy does not reach desktop users for months, and
// enforcing the token on them now would mean "publish is broken" for most of
// the installed base rather than for an afternoon. Until the date below, an
// upload that carries the desktop origin is accepted without a token.
//
// WHAT THIS COSTS, stated plainly so nobody has to re-derive it: a script can
// set any Origin it likes, so during the window any scripted caller can skip
// the token with one header. That is a smaller loss than it sounds, because
// the token never stopped scripts anyway - anyone can ask for one. The part
// that actually stops cross-site forgery is the Origin check, and that is
// untouched: a page on another site cannot forge `app://eise`, or any other
// origin, no matter what it does.
//
// HOW TO RETIRE IT: every row records which path let it in, in the
// submissions.upload_auth column. Run scripts/upload-auth-census.mjs before
// the date. If no desktop upload has needed the grace for a while, delete
// this block and the branch in index.js; if they still do, move the date and
// write down the new number.
export const ELECTRON_ORIGIN = 'app://eise';

// 2027-06-01, not the 2027-03-01 first considered: March is p90 of the lag
// measured above, which would still cut off a tenth of desktop launches.
// June clears p99 (84 days) with room for a user who launches twice a year.
export const ELECTRON_GRACE_UNTIL = Date.parse('2027-06-01T00:00:00Z');

export function electronGraceActive(origin, now = Date.now()) {
  return origin === ELECTRON_ORIGIN && now < ELECTRON_GRACE_UNTIL;
}

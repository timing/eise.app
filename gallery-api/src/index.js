import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { createDb, initSchema } from './db.js';
import { createStorage } from './storage.js';
import { adminAuth } from './auth.js';
import { makeSlugUnique, slugIdPrefix } from './slug.js';
import { createAnalyticsDb, initAnalyticsSchema } from './analytics/db.js';
import { createAnalyticsRoutes } from './analytics/routes.js';
import { createAnalyticsAdminRoutes } from './analytics/adminRoutes.js';
import { signRoleToken, roleCookieHeader } from './analytics/roleCookie.js';
import { signUploadToken, verifyUploadToken, electronGraceActive, UPLOAD_TOKEN_TTL_SEC } from './uploadToken.js';

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const WEBP_MAGIC_RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP_MAGIC_WEBP = [0x57, 0x45, 0x42, 0x50];

function isPng(bytes) {
  if (bytes.length < 8) return false;
  return PNG_MAGIC.every((b, i) => bytes[i] === b);
}

// Pixel size straight out of the PNG header. Read here rather than accepting
// it as a form field: the bytes are already in hand and validated as PNG, so
// there is nothing to trust and nothing to validate. IHDR is the first chunk,
// so width/height sit at a fixed offset after the 8-byte signature and the
// 4-byte length + 4-byte type that precede the chunk data.
function pngDimensions(bytes) {
  if (bytes.length < 24) return { width: null, height: null };
  const read32 = (o) => (bytes[o] << 24 | bytes[o + 1] << 16 | bytes[o + 2] << 8 | bytes[o + 3]) >>> 0;
  const width = read32(16);
  const height = read32(20);
  if (!width || !height) return { width: null, height: null };
  return { width, height };
}

function isWebp(bytes) {
  if (bytes.length < 12) return false;
  const riff = WEBP_MAGIC_RIFF.every((b, i) => bytes[i] === b);
  const webp = WEBP_MAGIC_WEBP.every((b, i) => bytes[8 + i] === b);
  return riff && webp;
}

function validAstrobinUrl(url) {
  if (!url) return true;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && /(^|\.)astrobin\.com$/.test(u.hostname);
  } catch { return false; }
}

function validCapturedAt(s) {
  if (!s) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.getTime() <= Date.now() + 24 * 60 * 60 * 1000;
}

// Mirrors PIPELINE in utils/eiseMetadata.js. An unrecognised value is stored
// as 'unknown' rather than rejected: a stale cached client posting a value we
// retired should still get its image published.
const PIPELINES = ['stacked+postprocessed', 'stacked', 'postprocessed', 'imported', 'unknown'];

// Every column publicRow() reads. One constant rather than four copies: the
// list is already repeated across /featured, /submissions and the single-image
// route, and a column missing from one of them is a null in the response that
// looks like missing data.
const PUBLIC_COLS = `id, name, title, description, astrobin_url, image_path, thumb_path,
  created_at, approved_at, captured_at, featured_at, top_pick_at, width, height,
  pipeline, provenance_source, stack_settings_json, post_settings_json, slug`;

// The floor on an uploaded image, in pixels on the short side. It can only
// sit this low: the gallery is planetary, and a tight crop of Neptune or
// Uranus is genuinely tiny. Measured against the 155 approved rows on
// 2026-12-24, the smallest ever approved is a 16x16 "Neptune and Triton", and
// a dozen more sit under 60px. So this is not a quality bar, it is a
// placeholder filter: it rejects the 1x1 and 4x4 PNGs a prober posts while
// touching nothing anyone has actually published.
//
// There is deliberately no minimum BYTE size to go with it. A real 16x16 PNG
// is a few hundred bytes, so any byte floor low enough to be safe would be
// too low to exclude anything.
const MIN_IMAGE_SIDE = 16;

// A row, not a second gallery. The admin picking more than this many is a
// mistake rather than an intent, and the first page already carries 60
// thumbnails before the picks are added to it.
const TOP_PICK_LIMIT = 12;

function validPipeline(value) {
  return PIPELINES.includes(value) ? value : 'unknown';
}

// Settings arrive as the JSON string that was written into the PNG. Parsed
// only to confirm it is a JSON object of a sane size, then stored verbatim.
function validSettingsJson(value, limit = 4000) {
  const str = (value || '').toString();
  if (!str || str.length > limit) return null;
  try {
    const parsed = JSON.parse(str);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return str;
  } catch {
    return null;
  }
}

function randId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function clientIp(c) {
  const xff = c.req.header('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  const xri = c.req.header('x-real-ip');
  if (xri) return xri.trim();
  return null;
}

// `deps.db` lets tests inject a client (the web libsql client used in
// production cannot open local file: URLs). Production callers pass env only.
export function createApp(env, deps = {}) {
  const app = new Hono();
  const db = deps.db || createDb(env);
  const storage = createStorage(env);
  const maxImageBytes = Number(env.MAX_IMAGE_BYTES || 20 * 1024 * 1024);
  const maxThumbBytes = 500 * 1024;
  const rateLimitMax = Number(env.RATE_LIMIT_MAX_PER_HOUR || 5);
  // Higher than the submission cap on purpose: someone fighting a broken stack
  // legitimately tries several files in an hour, and every one of those reports
  // is worth having. Still bounded, because this endpoint writes to storage.
  const feedbackImageMax = Number(env.FEEDBACK_IMAGE_MAX_PER_HOUR || 15);
  const rateLimitWindowMs = 60 * 60 * 1000;

  const envOrigins = (env.CORS_ORIGIN || 'http://localhost:3000,https://eise.app').split(',').map(s => s.trim());
  // Always accept the Electron custom-scheme origin so beacon/gallery calls from
  // installed desktop apps land regardless of what CORS_ORIGIN happens to be set
  // to on the deployed worker.
  const origins = [...new Set([...envOrigins, 'app://eise'])];
  app.use('*', cors({
    origin: origins,
    allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-Session-Id', 'X-Upload-Token'],
    credentials: true,
  }));

  // CORS alone does not protect a write. A multipart form POST is a "simple"
  // request, so a page on any origin can fire one at /submissions with no
  // preflight; the browser hides the reply from it, but the row is already
  // written. The two checks below are what actually refuse that, and neither
  // needs a server-rendered form - this site is statically generated, so
  // there is no per-request HTML to stamp a synchronizer token into.
  //
  // 1. Origin, checked here. Browsers set it on every cross-origin POST and
  //    page script cannot change it. A non-browser caller can send anything,
  //    or nothing, which is why it is only half the answer.
  // 2. The X-Upload-Token header, see src/uploadToken.js. Requiring a custom
  //    header is what forces the preflight that the origin list then fails.
  function originAllowed(c) {
    const origin = c.req.header('origin');
    // No Origin at all is a non-browser caller (the smoke script, curl). The
    // upload token is the only gate on those, by design.
    if (!origin) return true;
    return origins.includes('*') || origins.includes(origin);
  }

  const uploadSecret = env.ANALYTICS_SALT || 'change-me-in-production';

  const analyticsDb = createAnalyticsDb(env);
  if (analyticsDb) {
    app.route('/a', createAnalyticsRoutes({ db: analyticsDb, env }));
  }

  app.get('/health', c => c.json({ ok: true }));

  // Handed out to anyone who asks: there is no account to check it against.
  // Registered before GET /submissions/:slug so the slug route cannot swallow
  // it. See src/uploadToken.js for what this does and does not buy.
  app.get('/submissions/token', async c => {
    if (!originAllowed(c)) return c.json({ error: 'bad origin' }, 403);
    const token = await signUploadToken(uploadSecret, clientIp(c));
    return c.json({ token, expires_in: UPLOAD_TOKEN_TTL_SEC });
  });

  app.post('/submissions', async c => {
    // Both guards run before parseBody(): a rejected caller should not get to
    // make us buffer 20MB first.
    if (!originAllowed(c)) return c.json({ error: 'bad origin' }, 403);
    const ip = clientIp(c);
    // Which guard let this through, recorded on the row. A desktop client
    // older than the token gets in on its origin alone until the grace window
    // in uploadToken.js closes; everyone else needs a token.
    const uploadAuth = await verifyUploadToken(uploadSecret, c.req.header('x-upload-token'), ip)
      ? 'token'
      : electronGraceActive(c.req.header('origin')) ? 'electron-grace' : null;
    if (!uploadAuth) {
      return c.json({ error: 'Upload token missing or expired. Reload the page and try again.' }, 403);
    }

    const body = await c.req.parseBody();
    const name = (body.name || '').toString().trim();
    const title = (body.title || '').toString().trim();
    const description = (body.description || '').toString().trim();
    const astrobinUrl = (body.astrobin_url || '').toString().trim();
    const capturedAt = (body.captured_at || '').toString().trim();
    const pipeline = validPipeline((body.pipeline || '').toString().trim());
    const stackSettings = validSettingsJson(body.stack_settings);
    const postSettings = validSettingsJson(body.post_settings);
    const image = body.image;
    const thumb = body.thumb;

    if (name.length < 1 || name.length > 80) return c.json({ error: 'name must be 1-80 chars' }, 400);
    if (title.length > 120) return c.json({ error: 'title too long' }, 400);
    if (description.length > 2000) return c.json({ error: 'description too long' }, 400);
    if (!validAstrobinUrl(astrobinUrl)) return c.json({ error: 'invalid astrobin url' }, 400);
    if (!validCapturedAt(capturedAt)) return c.json({ error: 'invalid capture date (use YYYY-MM-DD, not in the future)' }, 400);
    if (!(image instanceof File) || !(thumb instanceof File)) return c.json({ error: 'image and thumb required' }, 400);
    if (image.size > maxImageBytes) return c.json({ error: 'image too large' }, 400);
    if (thumb.size > maxThumbBytes) return c.json({ error: 'thumb too large' }, 400);

    if (ip) {
      const since = Date.now() - rateLimitWindowMs;
      const recent = await db.execute({
        sql: `SELECT COUNT(*) AS cnt FROM submissions WHERE ip = ? AND created_at > ?`,
        args: [ip, since],
      });
      const count = Number(recent.rows[0]?.cnt || 0);
      if (count >= rateLimitMax) {
        return c.json({ error: `Rate limit: max ${rateLimitMax} submissions per hour. Try again later.` }, 429);
      }
    }

    const imageBytes = new Uint8Array(await image.arrayBuffer());
    const thumbBytes = new Uint8Array(await thumb.arrayBuffer());
    if (!isPng(imageBytes)) return c.json({ error: 'image must be PNG' }, 400);
    if (!isWebp(thumbBytes)) return c.json({ error: 'thumb must be WebP' }, 400);

    const { width, height } = pngDimensions(imageBytes);
    if (!width || !height) return c.json({ error: 'could not read image dimensions' }, 400);
    if (width < MIN_IMAGE_SIDE || height < MIN_IMAGE_SIDE) {
      return c.json({ error: `image must be at least ${MIN_IMAGE_SIDE}x${MIN_IMAGE_SIDE} pixels` }, 400);
    }

    const id = randId();
    const imagePath = `${id}/full.png`;
    const thumbPath = `${id}/thumb.webp`;
    await storage.put(imagePath, imageBytes, 'image/png');
    await storage.put(thumbPath, thumbBytes, 'image/webp');

    const createdAt = Date.now();
    // Minted at publish, not at approval: the URL is then fixed from the moment
    // the row exists, so nothing that links to it can ever point at a slug the
    // row later changes out from under.
    const slug = await makeSlugUnique({ id, title, name }, async candidate => {
      const hit = await db.execute({ sql: `SELECT 1 FROM submissions WHERE slug = ?`, args: [candidate] });
      return hit.rows.length > 0;
    });
    await db.execute({
      sql: `INSERT INTO submissions (id, name, title, description, astrobin_url, status, image_path, thumb_path, created_at, captured_at, ip, width, height, pipeline, provenance_source, stack_settings_json, post_settings_json, slug, upload_auth)
            VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, 'client', ?, ?, ?, ?)`,
      args: [id, name, title || null, description || null, astrobinUrl || null, imagePath, thumbPath, createdAt, capturedAt || null, ip, width, height, pipeline, stackSettings, postSettings, slug, uploadAuth],
    });

    return c.json({ id, status: 'pending' }, 201);
  });

  // The stack a person chose to attach to a rating or a bad-stack report.
  //
  // Not a submission, and the separation is structural: the bytes go under a
  // `feedback/` prefix and the row goes in `feedback_images`, while every
  // gallery read selects FROM submissions. Nothing that exists can approve,
  // feature, list or serve one of these. See the note on the table in db.js.
  //
  // Same two guards as POST /submissions, for the same reason: a multipart
  // POST is a CORS-simple request, so the custom header is what forces the
  // preflight that the origin list then fails.
  app.post('/feedback-image', async c => {
    if (!originAllowed(c)) return c.json({ error: 'bad origin' }, 403);
    const ip = clientIp(c);
    const authed = await verifyUploadToken(uploadSecret, c.req.header('x-upload-token'), ip)
      || electronGraceActive(c.req.header('origin'));
    if (!authed) {
      return c.json({ error: 'Upload token missing or expired. Reload the page and try again.' }, 403);
    }

    // Counted before parseBody, so a caller over the cap never makes us buffer
    // the image first.
    if (ip) {
      const recent = await db.execute({
        sql: `SELECT COUNT(*) AS cnt FROM feedback_images WHERE ip = ? AND created_at > ?`,
        args: [ip, Date.now() - rateLimitWindowMs],
      });
      if (Number(recent.rows[0]?.cnt || 0) >= feedbackImageMax) {
        return c.json({ error: `Rate limit: max ${feedbackImageMax} attachments per hour.` }, 429);
      }
    }

    const body = await c.req.parseBody();
    const kind = (body.kind || '').toString().trim();
    if (kind !== 'rate' && kind !== 'report') return c.json({ error: 'kind must be rate or report' }, 400);
    const jobId = (body.stack_job_id || '').toString().trim().slice(0, 32) || null;

    const image = body.image;
    if (!(image instanceof File)) return c.json({ error: 'image required' }, 400);
    if (image.size > maxImageBytes) return c.json({ error: 'image too large' }, 400);
    const bytes = new Uint8Array(await image.arrayBuffer());
    if (!isPng(bytes)) return c.json({ error: 'image must be PNG' }, 400);

    // No MIN_IMAGE_SIDE check, unlike /submissions. A broken stack is evidence
    // at any size, and a black 126x126 result is exactly the kind of thing
    // worth receiving.
    const { width, height } = pngDimensions(bytes);

    const id = randId();
    // Date-prefixed so a month of reports reads as one folder in the storage UI.
    const day = new Date().toISOString().slice(0, 10);
    const path = `feedback/${day}/${id}.png`;
    await storage.put(path, bytes, 'image/png');
    await db.execute({
      sql: `INSERT INTO feedback_images (id, kind, stack_job_id, path, bytes, width, height, ip, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [id, kind, jobId, path, bytes.length, width || null, height || null, ip, Date.now()],
    });

    return c.json({ id, path }, 201);
  });

  // Homepage card. Returns the admin-picked stack, falling back to the newest
  // approved one so the card is never empty before anything is featured.
  app.get('/featured', async c => {
    let res = await db.execute({
      sql: `SELECT ${PUBLIC_COLS} FROM submissions
            WHERE status = 'approved' AND featured_at IS NOT NULL
            ORDER BY featured_at DESC LIMIT 1`,
    });
    if (!res.rows[0]) {
      res = await db.execute({
        sql: `SELECT ${PUBLIC_COLS} FROM submissions WHERE status = 'approved'
              ORDER BY approved_at DESC LIMIT 1`,
      });
    }
    const row = res.rows[0];
    return c.json({ item: row ? publicRow(row, storage) : null });
  });

  // The gallery grid, plus the top-picks row on the first page.
  //
  // Deliberately ADDITIVE: picks stay in `items`, and the client drops them
  // from the grid itself using the `top_pick` flag on each row. Filtering
  // them out here instead looked tidier and shipped for about ten minutes on
  // 2026-12-23, during which the eight picked images disappeared from
  // eise.app altogether - the API and the static frontend deploy separately,
  // so a response that only the new frontend understands silently deletes
  // cards from the old one. The same applies to any tab still running the
  // previous bundle after a frontend deploy, so this is a standing
  // constraint and not a one-off ordering mistake.
  //
  // `top_picks` only rides along on the first page. Later pages are the rest
  // of the archive, and the client does not render the row there; the
  // `top_pick` flag is on every row, so the client can still filter there.
  app.get('/submissions', async c => {
    const limit = Math.min(Number(c.req.query('limit') || 60), 200);
    const offset = Math.max(Number(c.req.query('offset') || 0), 0);
    const res = await db.execute({
      sql: `SELECT ${PUBLIC_COLS}
            FROM submissions WHERE status = 'approved'
            ORDER BY approved_at DESC LIMIT ? OFFSET ?`,
      args: [limit, offset],
    });
    const body = { items: res.rows.map(row => publicRow(row, storage)) };
    if (offset === 0) {
      const picks = await db.execute({
        sql: `SELECT ${PUBLIC_COLS}
              FROM submissions WHERE status = 'approved' AND top_pick_at IS NOT NULL
              ORDER BY top_pick_at DESC LIMIT ?`,
        args: [TOP_PICK_LIMIT],
      });
      body.top_picks = picks.rows.map(row => publicRow(row, storage));
    }
    return c.json(body);
  });

  // One image, for its own page. Approved only: this is the public route, and
  // a pending or rejected row having a URL would publish it early.
  //
  // Resolution is two-step on purpose. The exact slug is tried first, then the
  // hex id prefix the slug ends in, so a link shared before a title was fixed
  // still lands on the right image instead of 404ing. When the two disagree the
  // response says so, and the page canonicals to `item.slug`.
  app.get('/submissions/:slug', async c => {
    const requested = c.req.param('slug');

    let res = await db.execute({
      sql: `SELECT ${PUBLIC_COLS} FROM submissions WHERE slug = ? AND status = 'approved'`,
      args: [requested],
    });
    if (!res.rows[0]) {
      const prefix = slugIdPrefix(requested);
      if (prefix) {
        res = await db.execute({
          sql: `SELECT ${PUBLIC_COLS} FROM submissions WHERE id LIKE ? AND status = 'approved' LIMIT 2`,
          args: [`${prefix}%`],
        });
        // Two hits means the prefix is ambiguous, which the UNIQUE slug index
        // cannot happen for a stored slug but could for a hand-shortened one.
        if (res.rows.length !== 1) res = { rows: [] };
      }
    }
    const row = res.rows[0];
    if (!row) return c.json({ error: 'not found' }, 404);

    // Neighbours in the grid's own order (approved_at DESC), so the arrows on
    // the page walk the gallery exactly as it reads. Ties break by id so the
    // walk is stable and cannot loop between two rows approved in the same ms.
    const neighbour = async (op, dir) => {
      const r = await db.execute({
        sql: `SELECT id, name, title, thumb_path, slug FROM submissions
              WHERE status = 'approved'
                AND (approved_at, id) ${op} (?, ?)
              ORDER BY approved_at ${dir}, id ${dir} LIMIT 1`,
        args: [row.approved_at, row.id],
      });
      return r.rows[0] ? neighbourRow(r.rows[0], storage) : null;
    };
    return c.json({
      item: publicRow(row, storage),
      // Newer is up the grid, older is down it.
      prev: await neighbour('>', 'ASC'),
      next: await neighbour('<', 'DESC'),
      canonical: row.slug !== requested,
    });
  });

  const admin = new Hono();
  admin.use('*', adminAuth(env));
  admin.use('*', async (c, next) => {
    if (env.ANALYTICS_SALT) {
      const token = await signRoleToken(env.ANALYTICS_SALT, 'admin');
      c.header('Set-Cookie', roleCookieHeader(token, { domain: env.ADMIN_COOKIE_DOMAIN || null }));
    }
    await next();
  });

  admin.get('/submissions', async c => {
    const status = c.req.query('status');
    const sql = status
      ? `SELECT * FROM submissions WHERE status = ? ORDER BY created_at DESC`
      : `SELECT * FROM submissions ORDER BY created_at DESC`;
    const res = await db.execute({ sql, args: status ? [status] : [] });
    return c.json({ items: res.rows.map(row => adminRow(row, storage)) });
  });

  admin.post('/submissions/:id/approve', async c => {
    const id = c.req.param('id');
    await db.execute({
      sql: `UPDATE submissions SET status = 'approved', approved_at = ? WHERE id = ?`,
      args: [Date.now(), id],
    });
    return c.json({ ok: true });
  });

  admin.post('/submissions/:id/reject', async c => {
    const id = c.req.param('id');
    await db.execute({
      sql: `UPDATE submissions SET status = 'rejected', approved_at = NULL WHERE id = ?`,
      args: [id],
    });
    return c.json({ ok: true });
  });

  // Exactly one featured stack at a time: picking a new one clears the rest.
  admin.post('/submissions/:id/feature', async c => {
    const id = c.req.param('id');
    const row = await db.execute({ sql: `SELECT status FROM submissions WHERE id = ?`, args: [id] });
    if (!row.rows[0]) return c.json({ error: 'not found' }, 404);
    if (row.rows[0].status !== 'approved') {
      return c.json({ error: 'only approved submissions can be featured' }, 400);
    }
    await db.execute({ sql: `UPDATE submissions SET featured_at = NULL WHERE featured_at IS NOT NULL` });
    await db.execute({ sql: `UPDATE submissions SET featured_at = ? WHERE id = ?`, args: [Date.now(), id] });
    return c.json({ ok: true });
  });

  // The admin's own verdict on how an image was made. The client's report is
  // right whenever it exists, but most rows are backfilled guesses or predate
  // provenance entirely, and the admin sometimes simply knows better - a
  // regular who published through the gallery picker still stacked it here.
  // Marked provenance_source='admin' so it outranks both: the backfill skips
  // these rows, and the gallery drops its "reconstructed" caveat.
  //
  // Only the pipeline is editable. Stored settings are left alone, since
  // nothing here can reconstruct parameters nobody recorded, and the rows
  // worth correcting are exactly the ones that never had any.
  admin.post('/submissions/:id/pipeline', async c => {
    const id = c.req.param('id');
    let body = {};
    try { body = await c.req.json(); } catch { /* handled by the check below */ }
    const pipeline = (body?.pipeline || '').toString();
    // Unlike the publish path, an unrecognised value is an error rather than
    // 'unknown': this comes from our own select, so a bad one is a bug and
    // silently storing 'unknown' would look like a successful edit.
    if (!PIPELINES.includes(pipeline)) return c.json({ error: 'invalid pipeline' }, 400);
    const res = await db.execute({
      sql: `UPDATE submissions SET pipeline = ?, provenance_source = 'admin' WHERE id = ?`,
      args: [pipeline, id],
    });
    if (!res.rowsAffected) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true, pipeline });
  });

  admin.post('/submissions/:id/unfeature', async c => {
    const id = c.req.param('id');
    await db.execute({ sql: `UPDATE submissions SET featured_at = NULL WHERE id = ?`, args: [id] });
    return c.json({ ok: true });
  });

  // Top picks: the row of stacks the gallery leads with. Unlike /feature this
  // is a set, not a slot, so picking one leaves the others alone. The
  // timestamp orders them, newest pick first.
  admin.post('/submissions/:id/pick', async c => {
    const id = c.req.param('id');
    const row = await db.execute({ sql: `SELECT status FROM submissions WHERE id = ?`, args: [id] });
    if (!row.rows[0]) return c.json({ error: 'not found' }, 404);
    if (row.rows[0].status !== 'approved') {
      return c.json({ error: 'only approved submissions can be a top pick' }, 400);
    }
    await db.execute({ sql: `UPDATE submissions SET top_pick_at = ? WHERE id = ?`, args: [Date.now(), id] });
    return c.json({ ok: true });
  });

  admin.post('/submissions/:id/unpick', async c => {
    const id = c.req.param('id');
    await db.execute({ sql: `UPDATE submissions SET top_pick_at = NULL WHERE id = ?`, args: [id] });
    return c.json({ ok: true });
  });

  admin.delete('/submissions/:id', async c => {
    const id = c.req.param('id');
    const row = await db.execute({ sql: `SELECT image_path, thumb_path FROM submissions WHERE id = ?`, args: [id] });
    if (row.rows[0]) {
      await storage.delete(row.rows[0].image_path);
      await storage.delete(row.rows[0].thumb_path);
    }
    await db.execute({ sql: `DELETE FROM submissions WHERE id = ?`, args: [id] });
    return c.json({ ok: true });
  });

  if (analyticsDb) {
    admin.route('/analytics', createAnalyticsAdminRoutes({ db: analyticsDb, storage }));
  }

  app.route('/admin', admin);

  app.__init = async () => {
    await initSchema(db);
    if (analyticsDb) await initAnalyticsSchema(analyticsDb);
  };
  return app;
}

function publicRow(row, storage) {
  return {
    id: row.id,
    name: row.name,
    title: row.title,
    description: row.description,
    astrobin_url: row.astrobin_url,
    captured_at: row.captured_at,
    image_url: storage.publicUrlFor(row.image_path),
    thumb_url: storage.publicUrlFor(row.thumb_path),
    // Null for rows predating the dimension columns that the backfill has not
    // reached; the gallery falls back to the thumb alone when either is missing.
    width: row.width ?? null,
    height: row.height ?? null,
    approved_at: row.approved_at,
    featured: !!row.featured_at,
    top_pick: !!row.top_pick_at,
    // Null on rows published before provenance existed and not reached by the
    // backfill. The gallery renders nothing at all rather than guessing.
    pipeline: row.pipeline ?? null,
    provenance_source: row.provenance_source ?? null,
    stack_settings: parseSettings(row.stack_settings_json),
    post_settings: parseSettings(row.post_settings_json),
    // Null only on rows the backfill has not reached; the gallery falls back to
    // linking by id so no card is ever unclickable.
    slug: row.slug ?? null,
  };
}

// Stored as text, served as an object so the gallery does not parse JSON in a
// template. A row that somehow holds invalid JSON renders as no settings.
function parseSettings(json) {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Just enough for a prev/next link: a label and a thumbnail to preview it.
function neighbourRow(row, storage) {
  return {
    id: row.id,
    slug: row.slug ?? null,
    title: row.title,
    name: row.name,
    thumb_url: storage.publicUrlFor(row.thumb_path),
  };
}

function adminRow(row, storage) {
  return {
    ...publicRow(row, storage),
    status: row.status,
    created_at: row.created_at,
    featured_at: row.featured_at,
    top_pick_at: row.top_pick_at ?? null,
  };
}

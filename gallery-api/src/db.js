import { createClient } from '@libsql/client/web';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS submissions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    astrobin_url TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    image_path TEXT NOT NULL,
    thumb_path TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    approved_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_submissions_status ON submissions(status)`,
  `CREATE INDEX IF NOT EXISTS idx_submissions_created ON submissions(created_at DESC)`,
];

const MIGRATIONS = [
  `ALTER TABLE submissions ADD COLUMN captured_at TEXT`,
  `ALTER TABLE submissions ADD COLUMN title TEXT`,
  `ALTER TABLE submissions ADD COLUMN ip TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_submissions_ip_created ON submissions(ip, created_at)`,
  // When the admin picked this stack for the homepage. NULL = not featured.
  // A timestamp rather than a boolean so the newest pick wins if more than one
  // ever ends up set.
  `ALTER TABLE submissions ADD COLUMN featured_at INTEGER`,
  `CREATE INDEX IF NOT EXISTS idx_submissions_featured ON submissions(featured_at DESC)`,
  // Pixel size of the full image. Needed for srcset `w` descriptors and for
  // width/height attributes on the gallery grid; without them Google Images
  // only ever sees the 400px thumbnail. Backfilled for pre-existing rows by
  // scripts/backfill-image-dims.mjs.
  `ALTER TABLE submissions ADD COLUMN width INTEGER`,
  `ALTER TABLE submissions ADD COLUMN height INTEGER`,
  // How the image was made: 'stacked+postprocessed' | 'stacked' |
  // 'postprocessed' | 'imported' | 'unknown'. Sent by the client at publish
  // time, which is the only moment anything knows the answer for certain: both
  // publish paths encode through the same canvas.toBlob, so the stored PNG
  // cannot be told apart after the fact. Rows predating this are backfilled
  // from analytics by scripts/backfill-provenance.mjs, which can only guess
  // from event timing — hence provenance_source recording which it was.
  `ALTER TABLE submissions ADD COLUMN pipeline TEXT`,
  `ALTER TABLE submissions ADD COLUMN provenance_source TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_submissions_pipeline ON submissions(pipeline)`,
  // The parameters behind the image, as JSON exactly as it was written into
  // the PNG's text chunks. Stored as text rather than parsed columns: the
  // settings vocabulary changes with the app, and the gallery only ever
  // renders them.
  `ALTER TABLE submissions ADD COLUMN stack_settings_json TEXT`,
  `ALTER TABLE submissions ADD COLUMN post_settings_json TEXT`,
  // The image's own URL: `<title>-by-<author>-<6 hex of id>`, built by
  // src/slug.js. Stored rather than derived so it is stable once published and
  // can be corrected by hand, and UNIQUE so two rows can never claim one page.
  // Rows predating it are filled in by scripts/backfill-slugs.mjs.
  `ALTER TABLE submissions ADD COLUMN slug TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_submissions_slug ON submissions(slug)`,
  // When the admin promoted this stack to the gallery's "Top picks" row.
  // NULL = an ordinary card. Separate from featured_at, which is the single
  // homepage card: a stack can be one, both or neither. A timestamp rather
  // than a boolean so the row has a defined order (newest pick first) without
  // needing a hand-maintained rank column.
  `ALTER TABLE submissions ADD COLUMN top_pick_at INTEGER`,
  `CREATE INDEX IF NOT EXISTS idx_submissions_top_pick ON submissions(top_pick_at DESC)`,
  // Which guard let this upload through: 'token' for the normal path, or
  // 'electron-grace' for a desktop client too old to send one. The only way
  // to know when the grace window in src/uploadToken.js can be deleted;
  // read it with scripts/upload-auth-census.mjs. NULL on rows predating the
  // guards entirely.
  `ALTER TABLE submissions ADD COLUMN upload_auth TEXT`,
  // Stacks people attach to a rating or a bad-stack report. Deliberately its
  // own table and its own storage prefix rather than a `submissions` row with
  // a flag: every gallery read in index.js selects FROM submissions, so an
  // attached stack cannot be approved, featured, listed or served as a
  // published image by any code path that exists. That is what makes "It won't
  // be published" a property of the schema instead of a promise in the copy.
  //
  // The row carries no title, name or description, because the form collects
  // none: this is evidence, not a submission.
  `CREATE TABLE IF NOT EXISTS feedback_images (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    stack_job_id TEXT,
    path TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    width INTEGER,
    height INTEGER,
    ip TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_feedback_images_created ON feedback_images(created_at DESC)`,
  // Backs the per-IP hourly cap in POST /feedback-image.
  `CREATE INDEX IF NOT EXISTS idx_feedback_images_ip ON feedback_images(ip, created_at)`,
  // Joins an attachment back to the stack_report / stack_rating event that
  // describes it.
  `CREATE INDEX IF NOT EXISTS idx_feedback_images_job ON feedback_images(stack_job_id)`,
];

export function createDb(env) {
  const url = env.BUNNY_DATABASE_URL || 'file:./gallery.db';
  const authToken = env.BUNNY_DATABASE_AUTH_TOKEN || undefined;
  return createClient({ url, authToken });
}

// Bumped automatically by appending to MIGRATIONS, which is why that list is
// append-only: deleting an entry would renumber the schema backwards and make
// a current database look stale. Editing an existing entry does not bump it, so
// a changed migration still needs a new entry appended.
const SCHEMA_VERSION = MIGRATIONS.length;

/**
 * Apply the schema, skipping the work when the database is already current.
 *
 * This runs once per edge isolate, before that isolate answers its first
 * request, so its cost is paid by a real visitor every time Bunny spins up a
 * fresh one. Replaying all 22 statements took 1266ms against the production
 * database - each is its own HTTP round trip - which was the whole of the
 * ~1.3s cold response the gallery was showing. The version probe below is one
 * round trip, so a warm schema now costs about 70ms instead.
 *
 * The probe is an optimisation and never an authority: if the table is
 * missing, unreadable, or behind, the full idempotent run happens exactly as
 * before. The worst case of a failed write below is that the next cold start
 * does the long run again.
 */
export async function initSchema(db) {
  try {
    const res = await db.execute(`SELECT version FROM schema_version WHERE id = 1`);
    if (Number(res.rows[0]?.version) >= SCHEMA_VERSION) return;
  } catch { /* no schema_version table yet: fall through and build it */ }

  for (const stmt of SCHEMA) await db.execute(stmt);
  for (const stmt of MIGRATIONS) {
    try { await db.execute(stmt); } catch { /* column likely exists */ }
  }

  try {
    await db.execute(`CREATE TABLE IF NOT EXISTS schema_version (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)`);
    await db.execute({
      sql: `INSERT INTO schema_version (id, version) VALUES (1, ?)
            ON CONFLICT(id) DO UPDATE SET version = excluded.version`,
      args: [SCHEMA_VERSION],
    });
  } catch { /* the schema is applied either way; only the shortcut is lost */ }
}

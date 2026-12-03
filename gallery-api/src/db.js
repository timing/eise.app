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
];

export function createDb(env) {
  const url = env.BUNNY_DATABASE_URL || 'file:./gallery.db';
  const authToken = env.BUNNY_DATABASE_AUTH_TOKEN || undefined;
  return createClient({ url, authToken });
}

export async function initSchema(db) {
  for (const stmt of SCHEMA) await db.execute(stmt);
  for (const stmt of MIGRATIONS) {
    try { await db.execute(stmt); } catch { /* column likely exists */ }
  }
}

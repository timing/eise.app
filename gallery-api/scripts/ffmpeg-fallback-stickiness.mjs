// Report: is the mediabunny -> ffmpeg fallback a STICKY property of the device,
// or a per-file accident?
//
// The question behind it: if a visitor needed the fallback once, should we
// remember that and skip mediabunny's 10-20s Pass 1 probe next time? That is
// only worth building if falling back once actually predicts falling back
// again. If the trigger is really the FILE's codec rather than the DEVICE's
// decoder, a sticky per-device flag would send H.264 clips down the slow
// 25MB-wasm path for no reason.
//
// Fallback is already gated hard in FileUploader.vue:
//   - mobile never falls back (0/39 finished over 14d)
//   - desktop falls back only when fail_stage === 'decoder' (too slow)
// so the population here is desktop + decoder-stage only.
//
// IDENTITY: two keys exist and they are NOT interchangeable.
//   visitor_hash - SHA-256 of secret|UTC-date|ip|ua (analytics/session.js:34).
//     Rotates at midnight. It is the cookieless daily-uniques counter and
//     CANNOT follow anyone across days.
//   session_id   - the _eise_sid cookie, Max-Age ~13 months (session.js:2).
//     Despite the name this is a visitor id: it is what the admin
//     "returning visitors" metric keys on (adminRoutes.js:345).
// This report runs the same analysis under both. visitor_hash is the
// conservative within-a-day floor; session_id is the one that answers whether
// the memo would still be right tomorrow.
//
// Usage:
//   cd gallery-api && node --env-file=.env scripts/ffmpeg-fallback-stickiness.mjs [days]
import { createClient } from '@libsql/client';

const url = process.env.ANALYTICS_DB_URL;
const authToken = process.env.ANALYTICS_DB_TOKEN;
if (!url) { console.error('ANALYTICS_DB_URL not set'); process.exit(1); }
const db = createClient({ url, authToken });

const days = Number(process.argv[2] || 30);
const sinceMs = Date.now() - days * 86400_000;
const q = async (sql, args = []) => (await db.execute({ sql, args })).rows;

const GUARD = `
  AND e.site_id='eise-prod'
  AND COALESCE(e.role,'')!='admin'
  AND e.bot IS NULL
  AND NOT EXISTS(SELECT 1 FROM events t WHERE t.session_id=e.session_id AND t.event_name='try_sample')
`;

// ---------------------------------------------------------------- 1. outcomes
console.log(`\n=== stack_reader_fallback outcomes (last ${days}d, own footage) ===`);
const outcomes = await q(`
  SELECT
    COALESCE(json_extract(e.props_json,'$.to'),'?')         AS dest,
    COALESCE(json_extract(e.props_json,'$.fail_stage'),'?') AS stage,
    CASE WHEN json_extract(e.props_json,'$.is_mobile') IN (1,'true') THEN 'mobile' ELSE 'desktop' END AS device,
    COUNT(*) n
  FROM events e
  WHERE e.event_name='stack_reader_fallback' AND e.ts >= ? ${GUARD}
  GROUP BY dest, stage, device
  ORDER BY n DESC
`, [sinceMs]);
for (const r of outcomes) {
  console.log(`  n=${String(r.n).padStart(4)}  to=${r.dest.padEnd(8)} stage=${r.stage.padEnd(16)} ${r.device}`);
}

// --------------------------------------------- 2. did the fallback itself pay?
console.log(`\n=== Terminal outcome of jobs that actually fell back to ffmpeg ===`);
const paid = await q(`
  WITH fb AS (
    SELECT DISTINCT json_extract(e.props_json,'$.stack_job_id') AS job, e.session_id AS sid, e.ts AS ts
    FROM events e
    WHERE e.event_name='stack_reader_fallback' AND e.ts >= ?
      AND json_extract(e.props_json,'$.to')='ffmpeg' ${GUARD}
  )
  SELECT COALESCE((
      SELECT x.event_name FROM events x
      WHERE x.session_id=fb.sid AND x.ts>=fb.ts
        AND x.event_name IN ('stack_finished','stack_failed','stack_cancelled')
      ORDER BY x.ts ASC LIMIT 1
    ),'silent') AS terminal,
    COUNT(*) n
  FROM fb WHERE fb.job IS NOT NULL
  GROUP BY terminal ORDER BY n DESC
`, [sinceMs]);
const paidTotal = paid.reduce((a, r) => a + r.n, 0);
for (const r of paid) {
  console.log(`  ${r.terminal.padEnd(20)} ${String(r.n).padStart(4)}  ${(100 * r.n / (paidTotal || 1)).toFixed(1)}%`);
}

// ------------------------------------------------- 3. stickiness within a day
// One row per video stack_start, flagged with whether that job fell back.
console.log(`\n=== Stickiness: does falling back predict falling back again? ===`);
const jobs = await q(`
  SELECT
    e.visitor_hash AS vh,
    e.session_id   AS persistent,
    COALESCE(ss.ua_os,'?') AS os,
    e.ts           AS ts,
    e.session_id   AS sid,
    json_extract(e.props_json,'$.stack_job_id') AS job,
    COALESCE(json_extract(e.props_json,'$.filename'),'?') AS fname,
    CASE WHEN EXISTS(
      SELECT 1 FROM events f
      WHERE f.event_name='stack_reader_fallback'
        AND f.session_id=e.session_id
        AND json_extract(f.props_json,'$.stack_job_id')=json_extract(e.props_json,'$.stack_job_id')
        AND json_extract(f.props_json,'$.to')='ffmpeg'
    ) THEN 1 ELSE 0 END AS fell_back
  FROM events e
  JOIN sessions ss ON ss.id = e.session_id
  WHERE e.event_name='stack_start' AND e.ts >= ?
    AND json_extract(e.props_json,'$.file_type')='video'
    AND e.visitor_hash IS NOT NULL
    ${GUARD}
  ORDER BY e.ts
`, [sinceMs]);

const pct = (a, b) => b ? `${(100 * a / b).toFixed(1)}%` : 'n/a';

function analyse(keyField, label) {
  const by = new Map();
  for (const j of jobs) {
    const k = j[keyField];
    if (k == null) continue;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(j);
  }
  for (const list of by.values()) list.sort((a, b) => a.ts - b.ts);

  let total = 0, fellBack = 0, sameFileTransitions = 0, spanDays = 0, crossDay = [0, 0, 0, 0];
  const T = { all: [0, 0, 0, 0], diff: [0, 0, 0, 0] }; // [ff, fn, nf, nn]
  const sizeHist = new Map();
  for (const list of by.values()) {
    total += list.length;
    fellBack += list.filter(j => j.fell_back).length;
    sizeHist.set(list.length, (sizeHist.get(list.length) || 0) + 1);
    const days = new Set(list.map(j => new Date(j.ts).toISOString().slice(0, 10)));
    if (days.size > 1) spanDays++;
    for (let i = 1; i < list.length; i++) {
      const p = list[i - 1].fell_back, c = list[i].fell_back;
      const idx = p && c ? 0 : p && !c ? 1 : !p && c ? 2 : 3;
      T.all[idx]++;
      // Re-stacking the same clip is the obvious confound: an HEVC file that
      // fell back will of course fall back again. Only the different-file
      // column answers "is this a property of the device".
      const sameFile = list[i].fname !== '?' && list[i].fname === list[i - 1].fname;
      if (sameFile) sameFileTransitions++; else T.diff[idx]++;
      // Strictest test available: different file AND a different calendar day.
      const dayA = new Date(list[i - 1].ts).toISOString().slice(0, 10);
      const dayB = new Date(list[i].ts).toISOString().slice(0, 10);
      if (!sameFile && dayA !== dayB) crossDay[idx]++;
    }
  }

  console.log(`\n--- keyed on ${label} ---`);
  console.log(`  video jobs: ${total}   distinct ${label}: ${by.size}   spanning >1 day: ${spanDays}`);
  console.log(`  base rate P(fallback) = ${pct(fellBack, total)}  (${fellBack}/${total})`);
  const rows = [
    ['all consecutive pairs', T.all],
    ['different file only', T.diff],
    ['different file AND different day', crossDay],
  ];
  for (const [name, [ff, fn, nf, nn]] of rows) {
    console.log(`  ${name}`);
    console.log(`    P(fallback | prev fell back) = ${pct(ff, ff + fn)}  (${ff}/${ff + fn})`);
    console.log(`    P(fallback | prev did not)   = ${pct(nf, nf + nn)}  (${nf}/${nf + nn})`);
  }
  console.log(`  (${sameFileTransitions} of ${T.all.reduce((a, b) => a + b, 0)} pairs were a re-stack of the same filename)`);
  const multi = [...sizeHist.entries()].filter(([n]) => n >= 2).reduce((a, [, c]) => a + c, 0);
  console.log(`  with >=2 video jobs: ${multi} / ${by.size} (${pct(multi, by.size)})`);
}

analyse('vh', 'visitor_hash (within one day, conservative floor)');
analyse('persistent', 'session_id (_eise_sid cookie, ~13 months)');

// -------------------------------- 3b. does the rule key on extension and OS?
// The proposed rule is "if Windows AND mp4 AND mediabunny failed once, always
// use ffmpeg for mp4 on this machine". Two things have to be true for that to
// beat a plain per-device flag:
//   (a) a repeat on the SAME extension must be likelier than on a different one
//   (b) the 20% that did NOT repeat must be explained by a different extension
// If same-ext and different-ext repeat at the same rate, the extension carries
// no information and the honest key is the device alone. Note .mp4 is a
// CONTAINER: it holds H.264 (decodes fine) or HEVC (does not), so extension is
// a priori a poor proxy for the thing that actually breaks.
const ext = (f) => {
  if (!f || f === '?') return '?';
  const m = String(f).toLowerCase().match(/\.([a-z0-9]{2,5})$/);
  return m ? m[1] : '?';
};

const byPersist = new Map();
for (const j of jobs) {
  if (j.persistent == null) continue;
  if (!byPersist.has(j.persistent)) byPersist.set(j.persistent, []);
  byPersist.get(j.persistent).push(j);
}
for (const list of byPersist.values()) list.sort((a, b) => a.ts - b.ts);

console.log(`\n=== After a fallback, what happens on the NEXT different file? ===`);
const buckets = { sameExt: [0, 0], diffExt: [0, 0] }; // [fellBack, didNot]
const nonRepeat = new Map();   // ext-pair -> count, for the ones that did NOT repeat
for (const list of byPersist.values()) {
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1], cur = list[i];
    if (!prev.fell_back) continue;
    if (cur.fname !== '?' && cur.fname === prev.fname) continue; // same clip
    const same = ext(prev.fname) !== '?' && ext(prev.fname) === ext(cur.fname);
    const b = same ? buckets.sameExt : buckets.diffExt;
    if (cur.fell_back) b[0]++; else {
      b[1]++;
      const k = `${ext(prev.fname)} -> ${ext(cur.fname)}`;
      nonRepeat.set(k, (nonRepeat.get(k) || 0) + 1);
    }
  }
}
const rate = (b) => b[0] + b[1] ? `${(100 * b[0] / (b[0] + b[1])).toFixed(1)}%  (${b[0]}/${b[0] + b[1]})` : 'n/a';
console.log(`  next file has the SAME extension      -> falls back ${rate(buckets.sameExt)}`);
console.log(`  next file has a DIFFERENT extension   -> falls back ${rate(buckets.diffExt)}`);
console.log(`\n  The non-repeats (prev fell back, next did not), by extension pair:`);
for (const [k, n] of [...nonRepeat.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`    ${k.padEnd(22)} ${n}`);
}

console.log(`\n=== Fallback rate by extension (all video jobs) ===`);
const perExt = new Map();
for (const j of jobs) {
  const e = ext(j.fname);
  if (!perExt.has(e)) perExt.set(e, [0, 0]);
  perExt.get(e)[j.fell_back ? 0 : 1]++;
}
for (const [e, b] of [...perExt.entries()].sort((a, c) => (c[1][0] + c[1][1]) - (a[1][0] + a[1][1])).slice(0, 10)) {
  console.log(`  ${e.padEnd(8)} ${String(b[0] + b[1]).padStart(5)} jobs   fallback ${rate(b)}`);
}

console.log(`\n=== Fallback rate and stickiness by OS ===`);
const perOs = new Map();
for (const list of byPersist.values()) {
  for (let i = 0; i < list.length; i++) {
    const j = list[i];
    if (!perOs.has(j.os)) perOs.set(j.os, { base: [0, 0], after: [0, 0] });
    const o = perOs.get(j.os);
    o.base[j.fell_back ? 0 : 1]++;
    if (i > 0) {
      const prev = list[i - 1];
      if (prev.fell_back && !(j.fname !== '?' && j.fname === prev.fname)) o.after[j.fell_back ? 0 : 1]++;
    }
  }
}
for (const [o, v] of [...perOs.entries()].sort((a, c) => (c[1].base[0] + c[1].base[1]) - (a[1].base[0] + a[1].base[1])).slice(0, 8)) {
  console.log(`  ${o.padEnd(10)} ${String(v.base[0] + v.base[1]).padStart(5)} jobs   base ${rate(v.base).padEnd(22)} after a fallback ${rate(v.after)}`);
}

// ------------------------- 3c. where could a STATIC rule replace the attempt?
// Joins each stack_reader_fallback back to its stack_start to recover the
// filename (fallback events carry no file_type/reader of their own). The
// question: is there an (extension, OS) combination that fails so reliably
// that trying mediabunny at all is just wasted time?
console.log(`\n=== fail_stage by extension and OS (candidates for a static rule) ===`);
const joined = await q(`
  SELECT
    COALESCE(json_extract(f.props_json,'$.fail_stage'),'?') AS stage,
    COALESCE(json_extract(f.props_json,'$.to'),'?')         AS dest,
    LOWER(COALESCE(json_extract(st.props_json,'$.filename'),'?')) AS fname,
    COALESCE(ss.ua_os,'?') AS os,
    COUNT(*) n
  FROM events f
  JOIN events st ON st.event_name='stack_start'
       AND st.session_id=f.session_id
       AND json_extract(st.props_json,'$.stack_job_id')=json_extract(f.props_json,'$.stack_job_id')
  JOIN sessions ss ON ss.id=f.session_id
  WHERE f.event_name='stack_reader_fallback' AND f.ts >= ? ${GUARD.replace(/e\./g,'f.')}
  GROUP BY stage, dest, fname, os
`, [sinceMs]);
const extOf = (f) => { const m = String(f).match(/\.([a-z0-9]{2,5})$/); return m ? m[1] : '?'; };
const agg = new Map();
for (const r of joined) {
  const k = `${extOf(r.fname)}|${r.os}|${r.stage}|${r.dest}`;
  agg.set(k, (agg.get(k) || 0) + r.n);
}
const rows = [...agg.entries()].map(([k, n]) => { const [e, os, stage, dest] = k.split('|'); return { e, os, stage, dest, n }; })
  .sort((a, b) => b.n - a.n).slice(0, 20);
for (const r of rows) {
  console.log(`  n=${String(r.n).padStart(4)}  ${r.e.padEnd(6)} ${r.os.padEnd(9)} stage=${r.stage.padEnd(16)} to=${r.dest}`);
}

console.log(`\n=== Of all video jobs, how many of each (ext, OS) fall back at all? ===`);
const denom = new Map();
for (const j of jobs) {
  const m = String(j.fname || '').toLowerCase().match(/\.([a-z0-9]{2,5})$/);
  const k = `${m ? m[1] : '?'}|${j.os}`;
  if (!denom.has(k)) denom.set(k, [0, 0]);
  denom.get(k)[j.fell_back ? 0 : 1]++;
}
for (const [k, b] of [...denom.entries()].sort((a, c) => (c[1][0] + c[1][1]) - (a[1][0] + a[1][1])).slice(0, 12)) {
  const [e, os] = k.split('|');
  const tot = b[0] + b[1];
  console.log(`  ${e.padEnd(6)} ${os.padEnd(9)} ${String(tot).padStart(5)} jobs   fallback ${(100 * b[0] / tot).toFixed(1)}%  (${b[0]}/${tot})`);
}

// -------------------------------------------------------- 4. is codec tracked?
console.log(`\n=== Is a codec recorded anywhere? (needed for a per-codec memo) ===`);
const codec = await q(`
  SELECT e.event_name, COUNT(*) n
  FROM events e
  WHERE e.ts >= ? AND e.props_json LIKE '%codec%' ${GUARD}
  GROUP BY e.event_name ORDER BY n DESC LIMIT 10
`, [sinceMs]);
if (!codec.length) console.log('  no event carries a codec prop.');
for (const r of codec) console.log(`  ${r.event_name.padEnd(28)} ${r.n}`);
console.log(`  (no dedicated codec prop exists; it is only ever embedded in a reason string)`);

console.log(`\n=== Fallback reasons by stage (can we key a memo on the codec?) ===`);
const reasons = await q(`
  SELECT COALESCE(json_extract(e.props_json,'$.fail_stage'),'?') AS stage,
         SUBSTR(COALESCE(json_extract(e.props_json,'$.reason'),'?'),1,70) AS reason,
         COUNT(*) n
  FROM events e
  WHERE e.event_name='stack_reader_fallback' AND e.ts >= ?
    AND json_extract(e.props_json,'$.to')='ffmpeg' ${GUARD}
  GROUP BY stage, reason ORDER BY n DESC LIMIT 15
`, [sinceMs]);
for (const r of reasons) console.log(`  n=${String(r.n).padStart(4)}  ${r.stage.padEnd(12)} ${r.reason}`);

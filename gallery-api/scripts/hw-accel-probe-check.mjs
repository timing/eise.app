// Report: does the `prefer-hardware` probe actually predict a slow decode?
//
// Shipped 2026-12-21 as telemetry only. canHandle now runs a second
// VideoDecoder.isConfigSupported() with hardwareAcceleration:'prefer-hardware'
// and reports the answer as `hw_accel` on every stack_* event for the job
// (sticky in the tracking context, so it survives the mediabunny -> ffmpeg
// reader rewrite).
//
// The decision this is meant to inform: can we route hw_accel=false straight
// to ffmpeg and skip the 10-20s Pass 1 crawl? That is only safe if
//   - hw_accel=false fell back at fail_stage='decoder' most of the time, AND
//   - hw_accel=true almost never did (otherwise we are not catching the cases)
// If Chrome just answers `true` for everything, that shows up here as a single
// row and the idea is dead — which is the honest outcome to want to see early.
//
// hw_accel is tri-state on purpose: true / false / null, where null means the
// implementation rejected the unknown field. Do not collapse null into false.
//
// Usage:
//   cd gallery-api && node --env-file=.env scripts/hw-accel-probe-check.mjs [days]
import { openAnalyticsDb } from './lib/db.mjs';

const { db, q, qAll } = openAnalyticsDb();

const days = Number(process.argv[2] || 14);
const sinceMs = Date.now() - days * 86400_000;

const rows = await q(`
  SELECT
    json_extract(e.props_json,'$.hw_accel') AS hw,
    COALESCE(json_extract(e.props_json,'$.codec'),'?') AS codec,
    COALESCE(ss.ua_os,'?') AS os,
    COALESCE(ss.ua_device,'?') AS device,
    COALESCE(e.site_id,'?') AS site,
    COALESCE((
      SELECT json_extract(f.props_json,'$.fail_stage') FROM events f
      WHERE f.event_name='stack_reader_fallback' AND f.session_id=e.session_id
        AND json_extract(f.props_json,'$.stack_job_id')=json_extract(e.props_json,'$.stack_job_id')
      ORDER BY f.ts ASC LIMIT 1
    ),'none') AS stage
  FROM events e
  JOIN sessions ss ON ss.id=e.session_id
  WHERE e.event_name='stack_start' AND e.ts >= ?
    AND json_extract(e.props_json,'$.file_type')='video'
    AND COALESCE(e.role,'')!='admin' AND e.bot IS NULL
    AND NOT EXISTS(SELECT 1 FROM events t WHERE t.session_id=e.session_id AND t.event_name='try_sample')
`, [sinceMs]);

const withProp = rows.filter(r => r.hw !== null && r.hw !== undefined);
console.log(`\nvideo stack_starts in last ${days}d: ${rows.length}   carrying hw_accel: ${withProp.length}`);
if (!withProp.length) {
  console.log('\nNo hw_accel data yet — the probe ships with the next deploy.');
  console.log('Re-run roughly two weeks after it is live.');
  process.exit(0);
}

const label = (v) => v === 1 || v === true ? 'hw_accel=true' : v === 0 || v === false ? 'hw_accel=false' : 'hw_accel=null';
const tally = new Map();
for (const r of withProp) {
  const k = `${label(r.hw)}|${r.stage === 'decoder' ? 'decoder-slow' : r.stage === 'none' ? 'no fallback' : `other (${r.stage})`}`;
  tally.set(k, (tally.get(k) || 0) + 1);
}
const buckets = new Map();
for (const [k, n] of tally) {
  const [hw, outcome] = k.split('|');
  if (!buckets.has(hw)) buckets.set(hw, new Map());
  buckets.get(hw).set(outcome, n);
}
console.log(`\n=== Probe answer vs what actually happened ===`);
for (const [hw, outcomes] of buckets) {
  const total = [...outcomes.values()].reduce((a, b) => a + b, 0);
  const slow = outcomes.get('decoder-slow') || 0;
  console.log(`\n  ${hw}  (n=${total})   decoder-slow rate: ${(100 * slow / total).toFixed(1)}%`);
  for (const [o, n] of [...outcomes.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`    ${o.padEnd(24)} ${String(n).padStart(5)}  ${(100 * n / total).toFixed(1)}%`);
  }
}
console.log(`\n  Gate on it only if hw_accel=false is mostly decoder-slow AND`);
console.log(`  hw_accel=true is almost never decoder-slow. Otherwise it is noise.`);

// ---------------------------------------------------------------------------
// THE CONTROL. Everything above asks "does hw_accel predict a FALLBACK". That
// is circular if the fallback trigger is itself mislabelled, and there is good
// reason to think it might be: the Pass 1 error string asserts "this is
// usually a software-decode fallback" as an assumption, not a measurement, and
// "only 1 keyframe(s) in 5s" is a stall, not a slow decode.
//
// It also has to answer the obvious objection: ffmpeg-WASM is ALSO software
// decode, and WASM at that, so it should be slower than Chrome's native
// software decoder, not faster. If "no hardware" really meant "slow", routing
// those jobs to ffmpeg would make them worse.
//
// So compare decode speed directly, on jobs that NEVER fell back and finished
// on mediabunny either way. If hw_accel=false is genuinely slower there, the
// signal measures what we think. If the two are the same speed, hw_accel is
// measuring hardware availability while the real failure is something else
// (a stall, a seek pattern), and gating on it would be wrong.
console.log(`\n=== CONTROL: time to finish on mediabunny, no fallback, by hw_accel ===`);
const durations = await q(`
  SELECT
    json_extract(st.props_json,'$.hw_accel') AS hw,
    (f.ts - st.ts) AS ms
  FROM events f
  JOIN events st ON st.event_name='stack_start'
       AND st.session_id=f.session_id
       AND json_extract(st.props_json,'$.stack_job_id')=json_extract(f.props_json,'$.stack_job_id')
  WHERE f.event_name='stack_finished' AND f.ts >= ?
    AND json_extract(st.props_json,'$.file_type')='video'
    AND json_extract(f.props_json,'$.reader')='mediabunny'
    AND json_extract(st.props_json,'$.hw_accel') IS NOT NULL
    AND COALESCE(f.role,'')!='admin' AND f.bot IS NULL
    AND NOT EXISTS(SELECT 1 FROM events t WHERE t.session_id=f.session_id AND t.event_name='try_sample')
    AND NOT EXISTS(
      SELECT 1 FROM events x WHERE x.event_name='stack_reader_fallback'
        AND x.session_id=f.session_id
        AND json_extract(x.props_json,'$.stack_job_id')=json_extract(f.props_json,'$.stack_job_id'))
`, [sinceMs]);
const pctl = (a, p) => { if (!a.length) return null; const z = [...a].sort((x, y) => x - y); return z[Math.min(z.length - 1, Math.floor(p * z.length))]; };
const fmtMs = (m) => m == null ? 'n/a' : m >= 60000 ? `${(m / 60000).toFixed(1)}m` : `${(m / 1000).toFixed(0)}s`;
const dBuckets = new Map();
for (const r of durations) {
  if (!(r.ms > 0) || r.ms > 4 * 3600_000) continue;
  const k = label(r.hw);
  if (!dBuckets.has(k)) dBuckets.set(k, []);
  dBuckets.get(k).push(r.ms);
}
if (!dBuckets.size) console.log('  (no completed no-fallback jobs carrying hw_accel yet)');
for (const [k, v] of dBuckets) {
  console.log(`  ${k.padEnd(16)} n=${String(v.length).padStart(5)}   p50 ${fmtMs(pctl(v, 0.5)).padStart(6)}   p75 ${fmtMs(pctl(v, 0.75)).padStart(6)}   p90 ${fmtMs(pctl(v, 0.9)).padStart(6)}`);
}
console.log(`  If false is not clearly slower than true here, hw_accel is NOT measuring`);
console.log(`  decode speed, and routing on it would be unjustified.`);

// The view that matters once hw_accel turns out to be mostly/entirely true:
// which codecs are actually crawling? If the slow jobs are ordinary 8-bit
// H.264 that the probe correctly calls hardware-decodable, then "software
// decode" was never the mechanism and the error string's claim is simply
// wrong — the decoder is stalling for some other reason.
console.log(`\n=== decoder-slow rate by codec and OS (regardless of hw_accel) ===`);
const perCodec = new Map();
for (const r of withProp) {
  const k = `${r.codec}|${r.os}|${label(r.hw)}`;
  if (!perCodec.has(k)) perCodec.set(k, [0, 0]);
  perCodec.get(k)[r.stage === 'decoder' ? 0 : 1]++;
}
console.log(`  ${'codec'.padEnd(18)} ${'os'.padEnd(9)} ${'probe'.padEnd(14)} ${'jobs'.padStart(5)}  decoder-slow`);
for (const [k, b] of [...perCodec.entries()].sort((a, c) => (c[1][0] + c[1][1]) - (a[1][0] + a[1][1]))) {
  const [codec, os, hw] = k.split('|');
  const tot = b[0] + b[1];
  console.log(`  ${codec.padEnd(18)} ${os.padEnd(9)} ${hw.padEnd(14)} ${String(tot).padStart(5)}  ${b[0]} (${(100 * b[0] / tot).toFixed(0)}%)`);
}

// An avc1 string is avc1.PPCCLL in hex: profile_idc, constraint flags,
// level_idc. The LEVEL is the resolution/bitrate class (0x28 = 40 = L4.0 =
// 1080p, 0x33 = 51 = L5.1 = 4K), and it is already in hand at probe time —
// no new telemetry needed. HEVC strings carry a tier letter plus level
// instead (L = Main tier, H = High tier = high bitrate).
function levelOf(codec) {
  const avc = /^avc1\.([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(codec || '');
  if (avc) {
    const lvl = parseInt(avc[3], 16);
    return `H.264 L${Math.floor(lvl / 10)}.${lvl % 10}`;
  }
  const hev = /^he[vr]1\.[^.]*\.[^.]*\.([LH])(\d+)/i.exec(codec || '');
  if (hev) {
    const lvl = Math.round(Number(hev[2]) / 3);
    return `HEVC ${hev[1] === 'H' ? 'High' : 'Main'} tier L${Math.floor(lvl / 10)}.${lvl % 10}`;
  }
  return codec || '?';
}
console.log(`\n=== decoder-slow rate by OS ===`);
const perOs2 = new Map();
for (const r of withProp) {
  if (!perOs2.has(r.os)) perOs2.set(r.os, [0, 0]);
  perOs2.get(r.os)[r.stage === 'decoder' ? 0 : 1]++;
}
for (const [o, b] of [...perOs2.entries()].sort((a, c) => (c[1][0] + c[1][1]) - (a[1][0] + a[1][1]))) {
  const tot = b[0] + b[1];
  console.log(`  ${o.padEnd(10)} ${String(tot).padStart(4)} jobs   decoder-slow ${String(b[0]).padStart(3)}  ${(100 * b[0] / tot).toFixed(0).padStart(3)}%`);
}

// The cleanest control this dataset offers: hold the codec string fixed and
// vary only the OS. Same profile, same level, same probe answer.
// Electron beacons to its own site_id and bundles its OWN Chromium, pinned to
// a version we control and launched with our own flags. So splitting Windows
// by site separates two very different explanations:
//   same rate  -> the fault is in Chromium/Windows media generally
//   different  -> it is the user's Chrome install: its version, its GPU
//                 blocklist entry, or a flag we happen to set in Electron
console.log(`\n  Windows split by site (browser vs desktop app):`);
const winSite = new Map();
for (const r of withProp) {
  if (r.os !== 'Windows') continue;
  if (!winSite.has(r.site)) winSite.set(r.site, [0, 0]);
  winSite.get(r.site)[r.stage === 'decoder' ? 0 : 1]++;
}
if (!winSite.size) console.log('    (no Windows rows yet)');
for (const [site, b] of winSite) {
  const tot = b[0] + b[1];
  console.log(`    ${site.padEnd(16)} ${String(tot).padStart(4)} jobs   decoder-slow ${String(b[0]).padStart(3)}  ${(100 * b[0] / tot).toFixed(0).padStart(3)}%`);
}
console.log(`\n  Every OS by site, for context:`);
const osSite = new Map();
for (const r of withProp) {
  const k = `${r.os}|${r.site}`;
  if (!osSite.has(k)) osSite.set(k, [0, 0]);
  osSite.get(k)[r.stage === 'decoder' ? 0 : 1]++;
}
for (const [k, b] of [...osSite.entries()].sort((a, c) => (c[1][0] + c[1][1]) - (a[1][0] + a[1][1]))) {
  const [o, site] = k.split('|');
  const tot = b[0] + b[1];
  console.log(`    ${o.padEnd(9)} ${site.padEnd(16)} ${String(tot).padStart(4)} jobs   slow ${String(b[0]).padStart(3)}  ${(100 * b[0] / tot).toFixed(0).padStart(3)}%`);
}

console.log(`\n  Same codec string, Windows vs not (the controlled comparison):`);
const pivot = new Map();
for (const r of withProp) {
  if (!pivot.has(r.codec)) pivot.set(r.codec, { win: [0, 0], other: [0, 0] });
  const side = r.os === 'Windows' ? 'win' : 'other';
  pivot.get(r.codec)[side][r.stage === 'decoder' ? 0 : 1]++;
}
for (const [codec, v] of [...pivot.entries()].sort((a, c) => (c[1].win[0] + c[1].win[1] + c[1].other[0] + c[1].other[1]) - (a[1].win[0] + a[1].win[1] + a[1].other[0] + a[1].other[1]))) {
  const wTot = v.win[0] + v.win[1], oTot = v.other[0] + v.other[1];
  if (!wTot || !oTot) continue; // only codecs seen on BOTH sides are informative
  console.log(`    ${codec.padEnd(18)} Windows ${v.win[0]}/${wTot}   other ${v.other[0]}/${oTot}`);
}

console.log(`\n=== decoder-slow rate by codec LEVEL (resolution/bitrate class) ===`);
const perLevel = new Map();
for (const r of withProp) {
  const k = levelOf(r.codec);
  if (!perLevel.has(k)) perLevel.set(k, [0, 0]);
  perLevel.get(k)[r.stage === 'decoder' ? 0 : 1]++;
}
for (const [k, b] of [...perLevel.entries()].sort((a, c) => (c[1][0] + c[1][1]) - (a[1][0] + a[1][1]))) {
  const tot = b[0] + b[1];
  console.log(`  ${k.padEnd(26)} ${String(tot).padStart(4)} jobs   decoder-slow ${String(b[0]).padStart(3)}  ${(100 * b[0] / tot).toFixed(0).padStart(3)}%`);
}

console.log(`\n=== hw_accel=false by codec and OS (where a static rule would live) ===`);
const byCodec = new Map();
for (const r of withProp) {
  if (!(r.hw === 0 || r.hw === false)) continue;
  const k = `${r.codec}|${r.os}`;
  if (!byCodec.has(k)) byCodec.set(k, [0, 0]);
  byCodec.get(k)[r.stage === 'decoder' ? 0 : 1]++;
}
if (!byCodec.size) console.log('  (no hw_accel=false rows yet)');
for (const [k, b] of [...byCodec.entries()].sort((a, c) => (c[1][0] + c[1][1]) - (a[1][0] + a[1][1])).slice(0, 15)) {
  const [codec, os] = k.split('|');
  const tot = b[0] + b[1];
  console.log(`  ${codec.padEnd(20)} ${os.padEnd(9)} ${String(tot).padStart(4)} jobs   decoder-slow ${(100 * b[0] / tot).toFixed(1)}%`);
}

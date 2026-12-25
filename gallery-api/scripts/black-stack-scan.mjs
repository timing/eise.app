// Can we tell, from the logs a finished job shipped, that its output was black?
//
// There is no direct answer in telemetry: the one line that settles it,
// `[Finalize] Accumulator stats` (public/webgpu_stacking_worker.js), is a
// console.log inside the stacking worker and never reaches addLog, so it is
// not in `logs` / `logs_tail`. This script scores the proxies that ARE
// shipped, per finished job:
//
//   out_kb_per_mpx  "Stacked image: WxH, N KB" -> PNG bytes per megapixel.
//                   A uniformly black PNG compresses to near nothing, so a
//                   very low value is the only OUTPUT-side evidence we have.
//                   Only the non-pipelined paths log it (stackWithWebGPU /
//                   stackWithCPU); stackWithGpuPipelined logs size-less
//                   "Stacking complete: WxH", which is why coverage is partial.
//   ref_mean/ref_max  "img A-B/255, mean M, sd S" from apLocalizabilitySummary.
//                   This is the INPUT reference frame's greyscale, not the
//                   stack. Black in -> black out, but it cannot see an output
//                   that went black on its own (NaN weights, dropped float32).
//   zero_sharp      "Sharpness weighting unavailable (all N frames scored zero)"
//   all_unusable    "N/M frames have no usable sharpness" with N == M
//
// Usage:
//   cd gallery-api && node --env-file=.env scripts/black-stack-scan.mjs [days=30]
import { openAnalyticsDb } from './lib/db.mjs';

const days = Number(process.argv[2] || 30);
const since = Date.now() - days * 864e5;
const { q } = openAnalyticsDb();

// Chunked by time: one 30-day pull of every job's whole log tail trips the
// libsql RESPONSE_TOO_LARGE ceiling. 3-day windows stay well under it.
const SQL = `
  SELECT e.ts, e.session_id sid,
         json_extract(e.props_json,'$.reader')        rdr,
         json_extract(e.props_json,'$.stack_job_id') jid,
         json_extract(e.props_json,'$.file_type')    ft,
         json_extract(e.props_json,'$.logs_tail')    tail,
         (SELECT group_concat(json_extract(p.props_json,'$.logs'), '')
            FROM events p
           WHERE p.session_id = e.session_id
             AND p.event_name = 'stack_ping'
             AND json_extract(p.props_json,'$.stack_job_id') =
                 json_extract(e.props_json,'$.stack_job_id')) pings
  FROM events e
  WHERE e.ts >= ? AND e.ts < ? AND e.site_id = 'eise-prod' AND e.event_name = 'stack_finished'
`;
const CHUNK_MS = 3 * 864e5;
const rows = [];
for (let from = since; from < Date.now(); from += CHUNK_MS) {
  rows.push(...await q(SQL, [from, Math.min(from + CHUNK_MS, Date.now())]));
}

const parse = (s) => { try { return JSON.parse(s || '[]'); } catch { return []; } };

const RE_OUT   = /Stacked image: (\d+)x(\d+), ([\d.]+) KB/;
const RE_DIMS  = /Stacking complete: (\d+)x(\d+)/;
const RE_IMG   = /img (\d+)-(\d+)\/255, mean ([\d.]+), sd ([\d.]+)/;
const RE_ZERO  = /all (\d+) frames scored zero/;
const RE_UNUSE = /(\d+)\/(\d+) frames have no usable sharpness/;
const RE_NCC   = /NCC ([\d.]+), dropped<[\d.]+ ([\d.]+)%/;
const RE_WARN  = /brightest 1% of the frame is only ([\d.]+)% of full scale/;
const RE_LVL   = /Frame levels \(16-bit\): median \d+ \(([\d.]+)%\) p99 \d+ \(([\d.]+)%\)/;

const jobs = [];
for (const r of rows) {
  // Ping `logs` arrays are concatenated JSON texts; split them back apart.
  const pingLines = (r.pings || '').split('][').join(']|[').split('|').flatMap(parse);
  const lines = [...pingLines, ...parse(r.tail)].map(String);
  const j = { jid: r.jid, ft: r.ft, rdr: r.rdr, sid: r.sid, ts: Number(r.ts), lines: lines.length };
  for (const l of lines) {
    let m;
    if ((m = RE_OUT.exec(l)))   { j.outKbPerMpx = +m[3] / ((+m[1] * +m[2]) / 1e6); j.dims = `${m[1]}x${m[2]}`; }
    else if ((m = RE_DIMS.exec(l)))  j.dims ||= `${m[1]}x${m[2]}`;
    if ((m = RE_IMG.exec(l)))   { j.refMax = +m[2]; j.refMean = +m[3]; j.refSd = +m[4]; }
    if ((m = RE_NCC.exec(l)))   { j.ncc = +m[1]; j.nccDropped = +m[2]; }
    if ((m = RE_WARN.exec(l)))    j.lowScalePct = +m[1];
    if ((m = RE_LVL.exec(l)))     j.p99Pct = +m[2];
    if (RE_ZERO.test(l))          j.zeroSharp = true;
    if ((m = RE_UNUSE.exec(l)) && m[1] === m[2]) j.allUnusable = true;
  }
  jobs.push(j);
}

const n = jobs.length;
const pct = (x) => `${((x / n) * 100).toFixed(1)}%`;
const withOut = jobs.filter(j => j.outKbPerMpx != null);
const withRef = jobs.filter(j => j.refMean != null);

console.log(`=== stack_finished in last ${days}d: ${n} ===\n`);
console.log(`coverage`);
console.log(`  output size line ("Stacked image: .. KB"): ${withOut.length}  ${pct(withOut.length)}`);
console.log(`  ref-frame img stats line:                  ${withRef.length}  ${pct(withRef.length)}`);
console.log(`  neither (no blackness evidence at all):    ${jobs.filter(j => j.outKbPerMpx == null && j.refMean == null).length}`);

const quant = (arr, p) => arr.length ? arr.slice().sort((a, b) => a - b)[Math.floor((arr.length - 1) * p)] : NaN;
if (withOut.length) {
  const v = withOut.map(j => j.outKbPerMpx);
  console.log(`\noutput PNG KB per megapixel (n=${v.length})`);
  for (const p of [0.01, 0.05, 0.25, 0.5, 0.95]) console.log(`  p${String(p * 100).padStart(2)}: ${quant(v, p).toFixed(1)}`);
  const tiny = withOut.filter(j => j.outKbPerMpx < 20);
  console.log(`  < 20 KB/Mpx (black-ish):  ${tiny.length}`);
  for (const j of tiny.slice(0, 12)) console.log(`    ${j.jid} ${j.ft} ${j.dims} ${j.outKbPerMpx.toFixed(1)} KB/Mpx ref_mean=${j.refMean ?? '-'}`);
}
if (withRef.length) {
  const v = withRef.map(j => j.refMean);
  console.log(`\nreference-frame grey mean (n=${v.length})`);
  for (const p of [0.01, 0.05, 0.25, 0.5]) console.log(`  p${String(p * 100).padStart(2)}: ${quant(v, p).toFixed(1)}`);
  const dark = withRef.filter(j => j.refMax <= 16);
  console.log(`  ref_max <= 16/255 (input essentially black): ${dark.length}`);
  for (const j of dark.slice(0, 12)) console.log(`    ${j.jid} ${j.ft} ${j.dims ?? '-'} max=${j.refMax} mean=${j.refMean} sd=${j.refSd}`);
}
// Composite verdict. "certain" needs evidence the pixels themselves are dead;
// "likely" is a pile of symptoms that no healthy stack produces together.
for (const j of jobs) {
  const certain = j.refMax === 0 || (j.outKbPerMpx != null && j.outKbPerMpx < 20);
  const likely  = !certain && (
    (j.lowScalePct != null && j.lowScalePct < 5) ||
    (j.zeroSharp && j.ncc != null && j.ncc < 0.05) ||
    (j.refMax != null && j.refMax <= 8)
  );
  j.verdict = certain ? 'certain' : likely ? 'likely' : null;
}
const flagged = jobs.filter(j => j.verdict);
console.log(`\n=== verdict: finished jobs whose output was black ===`);
console.log(`  certain: ${jobs.filter(j => j.verdict === 'certain').length}`);
console.log(`  likely:  ${jobs.filter(j => j.verdict === 'likely').length}`);
console.log(`  total:   ${flagged.length}  ${pct(flagged.length)} of all finished stacks`);
const byFt = new Map();
for (const j of flagged) byFt.set(j.ft || '?', (byFt.get(j.ft || '?') || 0) + 1);
console.log(`  by file_type: ${[...byFt].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(' ')}`);
console.log(`  explicit low-signal WARNING already logged for ${jobs.filter(j => j.lowScalePct != null).length} of them`);

// ── "no data at all": the output image carries no signal, as opposed to
// carrying a real but dim subject. Two independent ways to see it:
//   E1  the reference greyscale is identically zero, so nothing was ever fed in
//   E2  the output PNG is under 20 KB/Mpx, which only a near-uniform image hits
const isE1 = (j) => j.refMax === 0;
const isE2 = (j) => j.outKbPerMpx != null && j.outKbPerMpx < 20;
const empty = jobs.filter(j => isE1(j) || isE2(j));
const e1 = jobs.filter(isE1), e2 = jobs.filter(isE2);
console.log(`\n=== finished stacks with NO data at all (last ${days}d) ===`);
console.log(`  E1 reference grey identically zero (img 0-0/255):  ${e1.length}`);
console.log(`  E2 output PNG < 20 KB/Mpx:                         ${e2.length}`);
console.log(`     both:                                           ${jobs.filter(j => isE1(j) && isE2(j)).length}`);
console.log(`  union:                                             ${empty.length}  ${pct(empty.length)} of ${n} stack_finished`);
const tally = (arr, key) => {
  const m = new Map();
  for (const j of arr) m.set(j[key] || '?', (m.get(j[key] || '?') || 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1]);
};
const rateLine = ([k, v], key) => `    ${String(k).padEnd(10)} ${String(v).padStart(4)}  of ${String(jobs.filter(j => (j[key] || '?') === k).length).padStart(4)} finished  ${((v / jobs.filter(j => (j[key] || '?') === k).length) * 100).toFixed(1)}%`;
console.log(`  by file_type:`);
for (const e of tally(empty, 'ft')) console.log(rateLine(e, 'ft'));
console.log(`  by reader:`);
for (const e of tally(empty, 'rdr')) console.log(rateLine(e, 'rdr'));
const wk = new Map();
for (const j of empty) {
  const d = new Date(j.ts).toISOString().slice(0, 10);
  wk.set(d, (wk.get(d) || 0) + 1);
}
const sids = new Map();
for (const j of empty) sids.set(j.sid, (sids.get(j.sid) || 0) + 1);
const perVisit = [...sids.values()].sort((a, b) => b - a);
console.log(`  distinct sessions: ${sids.size}  (${(empty.length / sids.size).toFixed(1)} black stacks per affected visit; worst ${perVisit.slice(0, 5).join(', ')})`);
console.log(`  busiest days: ${[...wk].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([d, c]) => `${d}:${c}`).join('  ')}`);
if (process.argv.includes('--jobs')) {
  console.log(`  jobs:`);
  for (const j of empty.sort((a, b) => a.ts - b.ts)) {
    console.log(`    ${new Date(j.ts).toISOString().slice(0, 16)} ${j.jid} ${String(j.ft).padEnd(7)} ${String(j.rdr).padEnd(10)} ${j.dims ?? '-'} sess=${String(j.sid).slice(0, 8)}`);
  }
}
// Sanity check on E1: if refGray were simply never populated on some lane,
// zero would be a reader bug rather than a black image. Compare each reader's
// zero rate against its own median.
console.log(`  refGray health by reader (jobs carrying the img line):`);
const byR = new Map();
for (const j of withRef) {
  if (!byR.has(j.rdr || '?')) byR.set(j.rdr || '?', []);
  byR.get(j.rdr || '?').push(j);
}
for (const [r, arr] of [...byR].sort((a, b) => b[1].length - a[1].length)) {
  const zeros = arr.filter(j => j.refMax === 0).length;
  const med = quant(arr.map(j => j.refMax), 0.5);
  console.log(`    ${r.padEnd(10)} n=${String(arr.length).padStart(4)}  median ref_max=${String(med).padStart(3)}/255  zero=${zeros} (${((zeros / arr.length) * 100).toFixed(1)}%)`);
}
console.log(`  (for contrast, dim-but-real stacks flagged "likely" above: ${jobs.filter(j => j.verdict === 'likely').length})`);

console.log(`\nindirect flags`);
console.log(`  all frames scored zero sharpness: ${jobs.filter(j => j.zeroSharp).length}`);
console.log(`  every frame unusable sharpness:   ${jobs.filter(j => j.allUnusable).length}`);

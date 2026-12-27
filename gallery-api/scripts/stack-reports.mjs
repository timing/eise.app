// Bad-stack reports, and the black stacks the app detected by itself.
//
// `stack_report` is the "Report bad stack" form in the post-processor: a
// category, an optional email and message. `trigger` says which door it came
// through - 'manual' from the kebab menu, 'auto_black' / 'auto_near_black' from
// the popup that opens by itself.
//
// `stack_black` is that automatic detection, fired by PostProcessor.vue when
// the float32 buffer it was just handed has no signal in it
// (utils/stackBrightness.js). It fires whether or not the user replies, and
// carries the measurement plus the run's log tail.
//
// A report can carry the stack itself: the form offers "Send the resulted
// stack with the report", ticked by default. The bytes go to Bunny Storage
// under the path printed below and a row lands in the gallery DB's
// `feedback_images`. They are NOT submissions and no gallery route reads them;
// see the note on the table in src/db.js.
//
// This is where the emails surface. They are not on the admin ratings page,
// which only reads stack_rating. They are hidden unless you pass --emails, so
// that a routine run of this script does not spray reporters' addresses across
// a terminal or an agent's transcript; the count and the has-one/has-not marker
// are always shown.
//
// Usage:
//   cd gallery-api
//   node --env-file=.env scripts/stack-reports.mjs [days=30] [--logs] [--emails]
import { openAnalyticsDb } from './lib/db.mjs';

const args = process.argv.slice(2);
const showLogs = args.includes('--logs');
const showEmails = args.includes('--emails');
const days = Number(args.find(a => !a.startsWith('--')) || 30);
const since = Date.now() - days * 864e5;
const { qAll } = openAnalyticsDb();

const [detected, contacts] = await qAll([
  [`SELECT ts,
           json_extract(props_json,'$.stack_job_id') jid,
           json_extract(props_json,'$.verdict')      verdict,
           json_extract(props_json,'$.peak')         peak,
           json_extract(props_json,'$.mean')         mean,
           json_extract(props_json,'$.lit_fraction') lit,
           json_extract(props_json,'$.file_type')    ft,
           json_extract(props_json,'$.reader')       rdr,
           json_extract(props_json,'$.output_width')  w,
           json_extract(props_json,'$.output_height') h,
           json_extract(props_json,'$.logs_tail')    tail
     FROM events
    WHERE site_id='eise-prod' AND event_name='stack_black' AND ts >= ?
    ORDER BY ts DESC`, [since]],
  [`SELECT ts,
           json_extract(props_json,'$.stack_job_id') jid,
           json_extract(props_json,'$.trigger')      trigger,
           json_extract(props_json,'$.category')     category,
           json_extract(props_json,'$.verdict')      verdict,
           json_extract(props_json,'$.peak')         peak,
           json_extract(props_json,'$.email')        email,
           json_extract(props_json,'$.message')      message,
           json_extract(props_json,'$.image_state')  image_state,
           json_extract(props_json,'$.image_path')   image_path,
           json_extract(props_json,'$.file_type')    ft,
           json_extract(props_json,'$.reader')       rdr
     FROM events
    WHERE site_id='eise-prod' AND event_name='stack_report' AND ts >= ?
    ORDER BY ts DESC`, [since]],
]);

const when = (ts) => new Date(Number(ts)).toISOString().slice(0, 16).replace('T', ' ');

console.log(`=== stack_black detections, last ${days}d: ${detected.length} ===`);
const byVerdict = new Map();
for (const r of detected) byVerdict.set(r.verdict, (byVerdict.get(r.verdict) || 0) + 1);
console.log(`  ${[...byVerdict].map(([k, v]) => `${k}=${v}`).join('  ') || '(none)'}\n`);
for (const r of detected) {
  console.log(`${when(r.ts)}  ${String(r.verdict).padEnd(10)} ${String(r.jid).padEnd(9)} ${String(r.ft).padEnd(7)} ${String(r.rdr).padEnd(10)} ${r.w}x${r.h}  peak=${r.peak}/255 mean=${r.mean} lit=${r.lit}`);
  if (showLogs && r.tail) {
    try { for (const l of JSON.parse(r.tail)) console.log(`      ${l}`); } catch { /* malformed */ }
  }
}

console.log(`\n=== stack_report (bad-stack reports), last ${days}d: ${contacts.length} ===`);
const withEmail = contacts.filter(c => c.email);
console.log(`  ${withEmail.length} left an email address${withEmail.length && !showEmails ? ' (pass --emails to show them)' : ''}`);
const byTrigger = new Map(), byCategory = new Map();
for (const c of contacts) {
  byTrigger.set(c.trigger, (byTrigger.get(c.trigger) || 0) + 1);
  byCategory.set(c.category, (byCategory.get(c.category) || 0) + 1);
}
console.log(`  trigger:  ${[...byTrigger].map(([k, v]) => `${k}=${v}`).join('  ') || '(none)'}`);
console.log(`  category: ${[...byCategory].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join('  ') || '(none)'}\n`);
for (const c of contacts) {
  console.log(`${when(c.ts)}  ${String(c.trigger).padEnd(15)} ${String(c.category).padEnd(11)} ${String(c.jid).padEnd(9)} ${String(c.ft).padEnd(7)} ${c.email ? (showEmails ? c.email : '(email withheld)') : '(no email)'}${c.peak != null ? `  peak=${c.peak}/255` : ''}`);
  if (c.image_state === 'sent' && c.image_path) console.log(`      stack: ${c.image_path}`);
  else if (c.image_state && c.image_state !== 'sent') console.log(`      stack: ${c.image_state}`);
  if (c.message) console.log(`      ${String(c.message).replace(/\n/g, '\n      ')}`);
}
const sent = contacts.filter(c => c.image_state === 'sent').length;
const failed = contacts.filter(c => c.image_state === 'failed').length;
console.log(`\n  attachments: ${sent} sent, ${contacts.filter(c => c.image_state === 'declined').length} declined, ${failed} failed to upload`);
if (failed) console.log('  (failed = the reporter ticked the box and the upload did not land; worth checking /feedback-image)');

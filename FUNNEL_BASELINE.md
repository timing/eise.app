# Stack funnel baseline and growth analysis

**Date:** 2026-12-10
**Branch/HEAD:** `826571c`
**Author of this doc:** analysis session between Tijmen and Claude Code.

The reference for "how many stacks complete, where the rest go, and is growth
traffic or behaviour". Read section 1 before quoting any funnel number
anywhere: three measurement bugs were found here, and every figure produced
before 2026-12-10 is affected by at least one of them.

---

## 1. Measurement corrections (read first)

Numbers from before 2026-12-10 are **not comparable** with numbers after it.

**1.1 Outcomes were resolved per SESSION, not per job.** Every query matched
"the first terminal event later in the same session". In a session that fails
then retries successfully, the failed attempt inherited the retry's
`stack_finished`. Over 21 days that mis-credited 531 starts, 325 of them with a
success. Every `stack_*` event carries `stack_job_id`; coverage is 0.00% null
on terminal events and 0.14% on starts, so joining on it is safe.

**1.2 `stack_abandoned` was in no outcome query.** The client has always fired
it on pagehide/visibilitychange mid-run, carrying `last_step`,
`ms_since_start`, `visibility`, `mem_used_mb`/`mem_limit_mb` and a log tail.
Excluding it made ~1135 explained outcomes over 21 days look like unexplained
silence. It must be resolved at LOWER precedence than
finished/failed/cancelled: `abandoned_at` is often `hidden`, which is a user
switching tabs on a job that then completes, and taking the earliest of all
four would delete real successes.

**1.3 Absolute failure counts are unreadable while traffic moves.** Sessions
fell 24% across this window. Flat OOM counts against falling starts would be a
RISING rate. Always report per start.

All three are encoded in `gallery-api/scripts/lib/stack-outcome.mjs`. Use it
rather than hand-writing the subquery again.

The admin dashboard tile is **not** fixed. It is a raw
`count(stack_finished) / count(stack_start)` ratio over the window
(`pages/admin/analytics.vue:688`) with its own window-edge bias. Making it
job-accurate needs a server-side per-job aggregation.

---

## 2. Baseline, frozen 2026-12-10 (21 days, n=3899 own-footage starts)

| Outcome | Share of starts |
|---|---|
| finished (any path) | 47.1% |
| finished on first reader | 44.2% |
| failed | 18.9% |
| silent (nothing reported at all) | 21.8% |
| abandoned (page hidden/unloaded) | 7.8% |
| cancelled | 4.4% |

### Loss ledger, share of all starts

| Bucket | Share |
|---|---|
| silent: non-iOS | 12.2% |
| silent: iOS | 9.6% |
| abandoned: page hidden/unloaded | 7.8% |
| cancelled: user stopped | 4.4% |
| failed: gpu_device_lost | 3.8% |
| failed: other | 3.2% |
| failed: oom | 2.7% |
| failed: input_too_large | 2.7% |
| failed: gpu_buffer_limit | 2.1% |
| failed: gpu_init_or_crash | 1.7% |
| failed: decoder_too_slow | 0.9% |
| failed: generic_stacking_failed | 0.8% |
| failed: decode_failed | 0.6% |
| failed: no_target_found | 0.4% |

### Desktop only (n=1913, 49% of starts)

| Outcome | Share |
|---|---|
| finished | 49.8% |
| failed | 19.7% |
| abandoned | 12.1% |
| silent | 12.2% |
| cancelled | 6.3% |

Desktop abandonment is HIGHER than the global rate, so this is not a mobile
artefact. But on desktop it is survivable and on mobile it is not:

| fired the hide beacon | finished | failed | never reported |
|---|---|---|---|
| desktop, at `hidden` (n=452) | 41.6% | 18.6% | 33.4% |
| desktop, at `pagehide` (n=118) | 0.0% | 32.2% | 67.8% |
| mobile, at `hidden` (n=155) | 12.9% | 51.6% | 31.6% |
| mobile, at `pagehide` (n=64) | 0.0% | 64.1% | 35.9% |

So on desktop the loss is attention, not execution: the job usually keeps
running and the user does not come back. On mobile the OS reclaims the tab.
Nothing in the pipeline is throttle-sensitive (every `setTimeout` in the
stacker and readers is a rejection guard, not a scheduler; the only
`requestAnimationFrame` is in file selection), which matches the 41.6%.

### Where the wall clock goes (finished jobs only)

median first-to-last step 15.5s, p90 149.4s.

| transition | n | median | p90 | total |
|---|---|---|---|---|
| crop_detected -> stack_ap_grid_built | 1264 | 12.0s | 134.8s | 1145m |
| mediabunny_pass2_started -> drained | 1105 | 6.4s | 27.4s | 291m |
| stack_ap_grid_built -> stack_accumulated | 934 | 2.5s | 20.5s | 245m |
| stack_ap_grid_built -> stack_template_matched | 1394 | 0.6s | 10.6s | 172m |
| stack_accumulated -> stack_finalized | 2526 | 0.3s | 4.2s | 164m |

One stage holds four times more wall clock than the next, and it is the same
stage users abandon in (`crop_detected` is the last step for 46.3% of desktop
abandons). It is a tail problem: median 12s is fine, p90 135s is not.

### Memory headroom at last ping, by outcome (Chromium only, 70% of starts)

| outcome | n | median used% | over 90% |
|---|---|---|---|
| finished | 1393 | 15.3% | 6.5% |
| SILENT | 362 | 24.5% | 13.5% |
| abandoned | 233 | 11.1% | 14.2% |

Silent jobs run about double the memory pressure of finished ones, but 81% were
under 70% when they went quiet, so memory is a contributor and not the main
story. iOS reports nothing here and is the highest-silence platform, so this
evidence cannot speak for iOS at all.

---

## 3. Growth: traffic or behaviour? (28 days to 2026-12-10)

| | sessions | starts | start/sess | fin/start | oom/start | buflim/start |
|---|---|---|---|---|---|---|
| first half | 2333 | 4133 | 1.772 | 47.1% | 2.1% | 2.2% |
| second half | 1783 | 3068 | 1.721 | 50.7% | 1.9% | 2.2% |

**The decline is traffic, not behaviour.** Sessions -24%, starts -26%, but
starts per session is flat. Completion improved. OOM and buffer-limit rates are
flat once normalised.

Weekend peaks persist throughout (Sat 11-21: 409, Sun 11-22: 433, Sat 11-28:
391) at lower amplitude (Sat 12-05: 190, Sun 12-06: 151), so it is not a
day-of-week artefact.

Caveats: 2026-11-14 is missing entirely (the 11-13 to 11-15 analytics outage),
so the first half is understated and the real decline may be steeper; 2026-11-12
is a partial day at the window edge.

**Open question this data cannot answer:** demand or ranking. Astronomy traffic
is seasonal and weather-bound, so a December dip in the northern hemisphere is
unremarkable, but a ranking loss looks identical from here. GSC impressions
separate them (impressions down with position steady = fewer searchers;
position down with impressions steady = lost ground), and GSC was unaffected by
the November outage. Run the `seo-report` skill against this window.

---

## 4. Script index

All in `gallery-api/scripts/`, run as
`cd gallery-api && node --env-file=.env scripts/<name> [args]`.

| script | answers |
|---|---|
| `lib/stack-outcome.mjs` | shared outcome SQL — use it, do not re-hand-write |
| `completion-ledger.mjs` | the loss ledger. `[days] [--os=] [--device=desktop\|mobile]` |
| `start-volume-trend.mjs` | traffic vs behaviour, everything per start. `[days]` |
| `stage-timings.mjs` | where wall clock goes, finished jobs only. `[days] [--os=]` |
| `silent-jobs.mjs` | dissects the silent cohort. `[days] [--os=] [--before-hour=]` |
| `silent-memory-test.mjs` | memory headroom by outcome. `[days]` |
| `stack-daily-trend.mjs` | per-day outcome trend (job-keyed since 2026-12-10) |
| `stack-conversion-check.mjs` | reproduces the admin tile, plus job-level detail |
| `drizzle-usage.mjs` | which stacking mode gallery submitters used |

---

## 5. What the baseline implies, ranked

1. **Checkpoint and resume.** Continuous Stacking already snapshots the
   accumulators; persisting that plus job state attacks `gpu_device_lost`
   (3.8%), backgrounded abandons, iOS tab kills, and converts silence into
   measurement. In-session recovery needs no persistence at all: the page is
   alive and the `File` is still in memory.
2. **Raise the image-path resolution ceiling.** Every device that appears in
   our buffer-limit failures, desktop included, reports
   `maxStorageBufferBindingSize=128MB` even alongside 1-4GB `maxBufferSize`. At
   24 B/px for `momentsPixelBuffer` that is a **~4.7MP ceiling**, which 12MP
   phone photos and all DSLR output exceed. Mind the sampling bias: only
   devices that FAILED appear there, and we have no adapter-limit telemetry for
   healthy ones (`gpu_condition` fires on problems only). Shipping
   `maxStorageBufferBindingSize` on `stack_start` would settle how common the
   128MB ceiling actually is, and is a few lines. The low-res analyze path quarters that buffer and moves
   the ceiling to ~21MP; it defaults to off (`useProcessingState.js:86`).
   Turning it on, or tiling the moments reduction, is worth more than every
   gate fix combined.
3. **Never refuse on capacity** (~7.5% of starts). `oom` + `input_too_large` +
   `gpu_buffer_limit` are all cases where the code prints the exact number it
   needs and refuses anyway. One instance of this was fixed on 2026-12-10 (see
   `useImageReader.js`, the 256MB constant); the pattern is wider. Note that
   gate covers ANALYZE buffers only: over the same window 50 mobile image jobs
   died on `stacking.frameBuffer` instead, which scales with crop size and
   drizzle and blows up much later. That is the largest single buffer-limit
   cluster and still needs its own check.
4. **Cut the tail of `crop_detected -> stack_ap_grid_built`.** Analyze at
   reduced resolution, bound the work visibly, show progress.
5. **Bring desktop users back.** 41.6% of hidden desktop jobs still finish, and
   18.4% of desktop starts are attention losses. A tab-title change and a
   completion Notification converts part of that with no pipeline work.

# Stack job telemetry: make one job produce one outcome event

Status: steps 1-4 done (2026-12-26). Step 5 open, and it is a product call.

## Why

A stack attempt should produce exactly one outcome event (`stack_finished` /
`stack_failed` / `stack_cancelled`) and should stop its 2s `stack_ping`
heartbeat when it ends. The analytics side calls that event the job's
"terminal" (`terminalSql` in `gallery-api/scripts/lib/stack-outcome.mjs`), and
the scripts under gallery-api keep using that word; the client-side code says
outcome. Neither was true. The reporting grew by accretion:
whichever component happened to notice a failure fired its own beacon, and the
"only once" rule was a `let` inside one of them, invisible to the others.

Everything below is measured over the 14 days to 2026-12-26, own footage only,
by `gallery-api/scripts/terminal-hygiene.mjs`. Re-run it after each step.

## What was wrong

### a. The heartbeat outlived the job (FIXED)

`app.vue` owns the heartbeat and stopped it when it saw a job end. A failure
that FileUploader caught and reported itself never reached it: the
`processFiles` catch paints its banner with `show-error`, not `upload-error`,
which was the only channel app.vue was listening on. The heartbeat then ran to
its 300-ping / 10-minute cap.

    844 jobs leaked 21,794 ping rows (processFiles 833, loadFFmpeg 11)
    worst individual jobs rode the cap: 280-296 pings after the terminal
    failed_in='event' and 'watchdog' leaked none - those already passed through app.vue

Job `00iboeg2` is the example: a Nikon Z6III HE NEF that LibRaw 0.22.1 cannot
decode, dead 52ms after `stack_start`, then ~160 pings of `last_step="none"`.

### b. Two reporters answered the same event (FIXED)

Both `app.vue` and `FileUploader` subscribed to the bus `stack-failed` and both
fired a beacon, under different `failed_in` values.

Step 1 made `FileUploader.trackStackFailed` the single reporter (analytics and
Sentry), reduced app.vue's handler to lifecycle only, moved the ping snapshot
into `getStackSnapshotProps()` in `useProcessingState` so the reporter ships the
same memory/visibility/error context the pings carried, and had the reporter
emit `stack-failed` so a `processFiles` throw reaches the heartbeat.

### c. A reader give-up still fires TWO beacons (FIXED, step 3)

Readers emit `upload-error` **before** `stack-failed` (`useImageReader.js:1150-1152`,
same in the FFmpeg/AVI/debayer readers). app.vue turns `upload-error` into
`trackWatchdogFailure` when a stack is in flight. So one "no valid frames"
produced three beacons, of which step 1 removed the middle one:

| # | trigger | reporter | failed_in | after step 1 |
|---|---------|----------|-----------|--------------|
| 1 | `upload-error` | app.vue watchdog | `watchdog` | still fires |
| 2 | `stack-failed` | app.vue | `event` | removed |
| 3 | `stack-failed` | FileUploader | `useImageReader` etc. | still fires |

    before step 1:  138 jobs, 408 stack_failed events
    after step 1:  ~135 jobs, ~304 events   (one 'event' copy removed from 104 jobs)

The pair survives because the "report once" guard is `let stackFailedFired`
inside FileUploader. app.vue's watchdog cannot see it.

### d. The job trace is torn down before the beacon is built (FIXED, step 4)

`stopStackPing()` calls `markStackStop()`, which zeroes `jobTrace`. In the
sequence above, #1 stops the heartbeat and clears the trace, then #3 builds its
beacon from the cleared trace and reports `last_step='none'`,
`ms_since_start=null`. Pre-existing, not introduced by step 1 (both old beacons
had it), and worked around there with a `queueMicrotask` in app.vue's own
handler — which does not help when the clearing comes from a different handler.

### e. Bus listeners are never removed (MOOT, step 2)

`FileUploader` subscribes at setup and never `off()`s. `index.vue` keeps it
alive with `v-show`, but navigating to `/post-processor` and back mounts a
second instance, so the dead instance's listener stays registered alongside the
new one — each with its own guard, so each reports.

    one reporter, twice: 3 jobs / 6 events

### f. Terminals with no start (OPEN - decide, don't fix blindly)

    failed_in              no job_id   no start      total
    processFiles                 0        149        874
    watchdog                     0         20        414
    useImageReader               0          2        133

Batch mode never fires `stack_start` (see the "Batch stacks are untracked"
note), so its failures arrive as terminals with no opening event. app.vue's
handlers early-return in batch mode; FileUploader's reporter does not. Either
batch gets a real `stack_start` or those 149 should stop being emitted; the
current state is the worst of both.

## Target design

One composable owns the whole terminal, and nothing else reports:

    composables/useStackJobTelemetry.js
      module-level state:
        terminalFired   - one-shot per job, re-armed by startStackJob()
        pingTimer       - the heartbeat, stopped by whichever terminal fires
        (jobTrace + unhandled-error counters live in useProcessingState)

      startStackJob()                                  arms both
      reportStackFailed(reason, props, error, sentry)  first writer wins
      reportStackFinished(props)
      reportStackCancelled(reason, props)

Call sites, all of which used to report for themselves:

| caller | today | after |
|---|---|---|
| `FileUploader.trackStackFailed` | the reporter | calls `reportStackFailed` |
| `app.vue` `trackWatchdogFailure` | own beacon | calls `reportStackFailed`, loses to an explicit one |
| `app.vue` `failContinuousJob` / `finishContinuousJob` | own beacons + own guard | call the shared ones, drop `continuousTerminalFired` |
| `app.vue` `handleStackedImageReady` | own beacon | `reportStackFinished` |
| `FileUploader` / `VideoFrameProcessor` cancel | own beacons | `reportStackCancelled` |

Two properties fall out for free:

- The watchdog stops double-reporting (c), because the guard is now global.
- The listener leak (e) stops mattering, because a second listener's call loses
  to the first.

## Steps

1. **DONE** — single reporter for `stack-failed`, shared ping snapshot,
   heartbeat stopped on every failure path.
2. **DONE — extracted `useStackJobTelemetry`.** Move the beacon + guard out of
   `FileUploader.trackStackFailed` unchanged, so the props stay byte-identical;
   FileUploader keeps only `reason` / `filename` / `file_count` / `failed_in`
   assembly. Reset the guard in `startNewStackJob()`, which is already the
   "a genuinely new attempt begins" hook.
3. **DONE — routed the watchdog and the continuous terminals through it.** This is the
   one that changes analytics: the `watchdog` copy of a reader give-up
   disappears (~104 jobs/14d) and `failed_in` for those jobs becomes the
   component name alone. Re-baseline any saved `failed_in` comparisons.
4. **DONE — fixed the trace teardown (d).** Snapshot the trace into the terminal event
   before `stopStackPing()` can clear it — simplest is for `reportStackFailed`
   to capture `getStackSnapshotProps()` as its first statement and for
   `markStackStop()` to stay where it is. Then delete the `queueMicrotask`
   workaround in app.vue, which exists only to paper over the ordering.
5. **OPEN — decide (f).** Either emit `stack_start` for batch jobs, or stop emitting
   their terminals. Needs a call on whether batch belongs in the stack funnel
   at all; it is a product question, not a cleanup.

Not in scope: the `upload-error`-then-`stack-failed` emit pattern in the
readers. It is odd (two events for one condition, order-dependent), but once
the terminal is global the order stops mattering, and changing ~15 reader call
sites buys nothing extra.

## Adjacent bug found while testing (FIXED, UI half)

Reported 2026-12-26: "Try a sample Jupiter clip", then Cancel, and the run
carried on into the frame selector. Reproduced on production as well as
locally, at every cancel time from 2s to 6s, so it predates all of the above.

Readers check their own `cancelled` flag only at loop boundaries
(`useAviReader.js:509` and `:1386`, same shape in the other readers). Analysis
that had already finished still emits `quality-selection-ready`, and nothing
between the reader and the screen asked whether the user had cancelled.

Fixed at the choke point: app.vue sets `jobCancelled` on `cancel-processing`,
clears it when a job starts, and both `handleQualitySelectionReady` and
`handleStackedImageReady` return early when it is set. One guard covers all six
readers' emit sites.

Still open, reader-side: a cancelled run keeps doing the work. The pings stop
and the UI is now correct, but the CPU/GPU carries on until the pipeline hits
its next cancellation checkpoint. Worth a pass over the readers if cancel
latency on big files ever matters.

`scripts/cancel-repro.mjs` drives the real sample-clip flow and covers both
directions: cancel must stop it, `--no-cancel` must still reach the selector.
Beware a bare `.cancel-btn:visible` there — QualitySelector has its own, so an
unscoped click silently hits that one and reads as "cancel did nothing".

## Audit: every failure path production actually produces

30 days to 2026-12-26, from `terminal-hygiene.mjs` section 5. The point of the
census is that a refactor of the reporting path gets checked against reality
rather than against whichever call sites someone remembered.

| failed_in | n | reporter now | runtime-verified |
|---|---|---|---|
| `processFiles` | 1317 | FileUploader -> `reportStackFailed` | yes (`--fault worker`, `--fault prestart`) |
| `watchdog` | 601 | app.vue watchdog -> `reportStackFailed` | yes (`--fault watchdog-race`) |
| `useImageReader` +3 readers | 169 | bus `stack-failed` -> FileUploader listener | NO |
| `event` | 127 | removed on purpose (app.vue's duplicate copy) | n/a |
| `loadFFmpeg` | 11 | FileUploader, no Sentry | NO |
| `continuous` | 2 | `failContinuousJob` | NO |

`post_failed` (HEIC/RAW decode in the post-processor, `useDirectImageLoad.js`)
and `file_rejected` are separate events and were not touched.

### The hole this audit found

A module-level one-shot guard armed only at `stack_start` swallows the SECOND
of two consecutive failures that happen BEFORE `stack_start` — and 149 failures
per 14 days have no `stack_start`. The retry is a realistic click: after a
failure the file stays in the list and `#file-upload` is not even rendered, so
"try again" is pressing Stack a second time.

Fixed by moving the guard to `useProcessingState` and arming it in
`startNewStackJob()`, which already means "a genuinely new attempt begins" and
fires on attempts that never reach `stack_start`. `--fault prestart` is the
regression test: it presses Stack twice on a file that cannot initialise the
GPU and demands two reports.

## Can a missing event be detected? Frozen pre-deploy baseline

A terminal that stops being emitted leaves no row to find, so it can only be
caught against something the refactor did not touch. `stack_start` is that
anchor: it is still a direct `track()` call at app.vue's three start sites.

FROZEN 2026-12-26, 14 days, own footage (`terminal-hygiene.mjs 14`, section 6):

    terminal coverage (jobs with a start that reached a terminal)
      14-day total    5076 starts -> 3547 resolved = 69.9%
      daily range     62.0% .. 77.5%

    failures with no stack_start (the blind spot, no per-job anchor)
      14-day total    174
      daily rate      5.1 .. 100.5 per 1000 sessions

    per-reporter census (30d) is in the audit table above: processFiles 1317,
    watchdog 601, readers 169, loadFFmpeg 11, continuous 2.

WHAT THIS CAN AND CANNOT CATCH:

  CAN: a whole class going silent. If a reporter is wired wrong, its failed_in
  disappears from the census — 1317, 601 or 169 going to 0 is unmissable, and
  that is the realistic failure mode of this refactor (a call site wired wrong,
  not a 2% leak). Coverage would also drop by double digits.

  CANNOT: a small or racy leak. Daily coverage already swings 62-77%, which is
  far wider than binomial noise on ~300 starts/day, so composition changes with
  traffic. A few percent of terminals going missing would sit inside that band.
  Week-over-week aggregates narrow it to ~1-2 points, no better.

  CANNOT AT ALL: pre-start failures disappearing. 5-100 per 1000 sessions is
  too noisy for anything but "it went to zero and stayed there". This is why
  the pre-start guard hole above had to be found by testing rather than by
  watching a dashboard — and it is the strongest argument for keeping
  `--fault prestart` in the suite.

If zero chance of loss is wanted instead, the alternative is to stop
suppressing the second report and instead mark it (`terminal_dup: true`) so
reports filter it out server-side. That trades ~270 duplicate rows per 14 days
for a system that can never lose a terminal. Not done, because the duplicates
were the thing being fixed — but it is the right trade if a silent loss is ever
judged worse than a noisy row.

## Post-deploy check

This refactor touches the system that reports whether everything else is
broken, and its failure mode is silence, so the numbers have to be read back
after release rather than assumed. Within 24h of deploying, run
`terminal-hygiene.mjs 1` and expect:

    pings after a terminal      ~0 beyond stack_finished races
    duplicate stack_failed      0 jobs
    failed_in='event'           0 (folded into the component name)
    total stack_failed          DOWN ~25% - duplicates removed, not failures lost
    stack_finished              UNCHANGED - if this drops, the guard is eating successes
    stack_cancelled             UNCHANGED

The one to watch is `stack_finished`. A drop there means a terminal is being
claimed by something that fires earlier, which is exactly how this change could
go wrong without anyone noticing.

## How to verify

    node scripts/cancel-repro.mjs                            # cancel stops the run
    node scripts/cancel-repro.mjs --no-cancel                # and doesn't block normal ones
    node scripts/stack-outcome-verify.mjs                      # throw -> processFiles
    node scripts/stack-outcome-verify.mjs --fault watchdog-race  # watchdog races it
    node scripts/stack-outcome-verify.mjs --fault prestart       # two pre-start failures
    node scripts/stack-outcome-verify.mjs --expect finished      # success terminal
    node scripts/continuous-terminal-verify.mjs                # continuous success
    node scripts/stack-smoke.mjs <file> --expect post-processor
    cd gallery-api && node --env-file=.env scripts/terminal-hygiene.mjs 14

`continuous-terminal-verify.mjs --fault` cannot be used as a gate: destroying a
GPUDevice kills the renderer in headless Chromium on macOS, and it does so on
unmodified `main` too (checked by stashing, 2026-12-26). That is the harness,
not the app.

The second one is the acceptance test for each step. Targets:

    pings after terminal:     22,119  ->  ~320 (stack_finished races only)
    duplicate stack_failed:   138 jobs / 408 events  ->  0
    terminals with no start:  171  ->  0 or explained

## What steps 2-4 actually changed

`composables/useStackJobTelemetry.js` now owns the one-shot guard, the heartbeat and
all three terminals. Everything else assembles props and calls it:

    app.vue      trackWatchdogFailure    -> reportStackFailed(failed_in='watchdog')
                 failContinuousJob       -> reportStackFailed(failed_in='continuous')
                 finishContinuousJob     -> reportStackFinished({snapshot_count})
                 handleStackedImageReady -> reportStackFinished()
                 postProcessing handler  -> reportStackFinished()
    FileUploader trackStackFailed        -> reportStackFailed(filename, file_count, failed_in)
                 cancelProcessing        -> reportStackCancelled()
    VideoFrame…  cancelProcessing        -> reportStackCancelled()

Deleted along the way: `stackFailedFired` (FileUploader), `continuousTerminalFired`
(app.vue), `startStackPing` / `stopStackPing` / `stackPingSnapshot` / `emitStackPing`
(app.vue), and the `queueMicrotask` ordering workaround, which the shared guard
makes unnecessary — whoever reports first reads the trace before it is cleared.

One trap worth remembering, caught by the verifier rather than by review:
`trackStackFailed` emits the bus `stack-failed` so app.vue can clear its own UI
flags, and FileUploader's own listener answers that event. With the guard gone
from the component, emitting unconditionally recursed until "Maximum call stack
size exceeded". It now emits only when its call was the one that reported.

Terminal props are a superset of before: `stack_finished` and `stack_cancelled`
now carry the same memory / visibility / error context the pings and failures
carried (`getStackSnapshotProps`). `ping_seq` stays on the heartbeat alone.

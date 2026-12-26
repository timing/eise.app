# Band sharpening for the post processor

Status: **built** 2026-12-26, vertical sliders. Written 2026-12-25.

Shipped: `wasm/wavelet.c` (new `wavelet_bands` entry point, legacy
`wavelet_sharpen` kept and proven identical), both workers, the Advanced block
in `PostProcessor.vue`, metadata. Verified in the real app against
`Eise-test-files/2022-12-15-2112_9-TW-RGB-Mars_pss.png`.

GPU migration landed the same day (section 9): WGSL is now the primary path,
2x to 5x faster, with the WASM kept as a device-loss fallback.

Not built yet: the band preview on the main canvas, and
`BatchPostProcessor.vue`.

Interactive design spec and working prototype:
**https://claude.ai/code/artifact/016dd178-9936-4a3b-88a3-39bd88250b0e**

The prototype runs the real a-trous decomposition from `wasm/wavelet.c` on a
synthetic Jupiter, five levels, recombined live. Everything below was tried
there first.

---

## 1. Why

`wasm/wavelet.c` decomposes into **5 fixed scales** and the UI exposes two
numbers that generate all five gains at once:

```c
amt = amount * exp (-(lev - radius) * (lev - radius) / 1.5) + 1;
```

`radius` is not a blur radius. It is the centre of a Gaussian weighting over the
**level index**, so it picks which scale gets boosted. Three consequences fall
out of the formula and none are discoverable from the UI:

- **Gain can never go below 1x.** `amount` is non-negative and the exponential
  is positive. The control can only ever add. Suppressing a noisy band is not
  expressible, which is why the separate Denoise slider exists at all: it blurs
  the finished image to paper over the gap.
- **One scale at a time.** One peak means fine detail and coarse contrast
  cannot both be boosted in a single pass.
- **The last fifth of the Radius slider is dead.** There is no band 5. At
  amount 4, radius 4 gives band 4 a gain of 5.00; radius 4.5 gives 4.39 and
  radius 5 gives 3.05. The top 20% of the travel only weakens the result.

The motivating case: grey festoons in Jupiter's equatorial zone are low-contrast
features roughly 20 px across on a 900 px disc, so they live in bands 3 and 4.
Lifting them while holding band 0 (sensor noise) down is not reachable today.

### The output is a sum, not a chain

```
output = residual + g0*d0 + g1*d1 + g2*d2 + g3*d3 + g4*d4
       = original + (g0-1)*d0 + ... + (g4-1)*d4
```

The blur cascade runs on clean data and the gains are applied on the way out, so
bands never feed each other and order does not exist. All gains at 1.0
reconstructs the stack pixel for pixel. This is the "unlinked" scheme; Registax
also offers a linked one where layers do chain, which is where the confusion
usually comes from.

Because it is a sum, "how much of this layer is shown" is already on screen: it
is `g - 1`. A separate per-band opacity would multiply into the same single
number, so it adds nothing.

---

## 2. What the other two sharpeners actually are

Measured, not assumed. `scratchpad/usm-vs-bands.mjs` drives the real a-trous
decomposition and the real combine from `public/usm_worker.js:219` with white
noise, so the numbers are the filter's transfer function.

**Unsharp mask is a low-shelf over the same five bands**, not a band operation:

```
USM amount 1.0, effective gain per band (1.00 = untouched)
                 band0   band1   band2   band3   band4
                 1-2px   2-4px   4-8px  8-16px 16-32px
USM radius  0.8 :  1.88    1.48    1.16    1.05    1.01
USM radius  1.6 :  1.99    1.87    1.46    1.16    1.05
USM radius  3.2 :  2.00    1.99    1.85    1.45    1.17
USM radius  6.4 :  2.00    2.00    1.99    1.86    1.48
USM radius 12.8 :  2.00    2.00    2.00    1.99    1.85
```

It saturates at `1 + amount` for everything finer than the radius and sits at
1.00 for everything coarser. Radius slides the edge of the shelf. That is why
large-radius USM amplifies grain: ask for 16-32 px structure and band 0 gets the
full 2.00x along with it.

So both existing sharpeners are restricted shapes over the same five gains. The
wavelet pair draws a Gaussian bump, USM draws a shelf, and both are pinned at or
above 1x.

**Chaining them multiplies the profiles** (verified to within 1.9%, and the two
orderings agree to 0.2%), so no sequence of passes reaches anything the band
control cannot set in one. A product of numbers >= 1 is still >= 1.

Conclusion: **USM is subsumed.** The only thing it has is continuous radius
against the dyadic steps. If that ever matters the fix is more bands, not a
parallel tool.

**Deconvolution is not subsumed.** Richardson-Lucy inverts a known PSF using a
forward model; its power is the non-linearity (multiplicative update plus
non-negativity), which recovers structure a gain cannot. A linear deconvolution
(Wiener) really would be a per-frequency gain, but RL is not.

Per-band deconvolution does not work, for two reasons worth recording so nobody
tries it later:

1. RL requires a non-negative image. A detail plane is zero-mean and signed by
   construction, so RL on a band is undefined without inventing an offset.
2. The PSF acts on all scales at once, and the band split happens on the already
   blurred image. The blur mixed information across bands before the
   decomposition existed, so inverting it one band at a time does not match the
   forward model that makes RL correct.

---

## 3. The one parameter a gain cannot imitate

Bands 0 and 1 hold sensor noise **and** real fine structure at the same scale. A
gain multiplies both equally, so it can never separate them. A **noise floor**
(soft threshold, applied before the gain) can, because it is non-linear:

```
v  ->  v > t ? v - t : (v < -t ? v + t : 0)      with t = floor * rms(band)
```

Units are that band's own standard deviation, because band 0's coefficients are
far smaller than band 4's and a shared absolute number would be meaningless.

Proof it is a second dimension rather than a repackaged first one: set a fader
to exactly 1.0, a guaranteed no-op, raise its floor, and the image still
changes. The prototype asserts this.

This also makes the existing Denoise slider redundant **for real** rather than
approximately, and it is what lets band 0 be boosted at all. In the prototype's
Fine detail preset band 0 sits at 2.2x with a 1.1 sigma floor, which would be
pure grain amplification without it.

---

## 4. Pipeline order

**Deconvolution first, then the band control.** This is the one place in the
chain where order genuinely matters, because deconvolution is non-linear.

RL assumes `observed = PSF (*) object`. Sharpen first and that model is false:
the frequency content has already changed, so RL inverts a blur that is no
longer there and chases its own artifacts.

They also pair well now. Deconvolution's main side effect is amplified
fine-scale noise, which is exactly what a floor on bands 0 and 1 removes. The
comment in `PostProcessor.vue` that justifies keeping them mutually exclusive
("running it into a sharpener mostly amplifies the ringing a too-large PSF
leaves") predates the floor. It is an argument for a conservative PSF default,
not against ordering.

So they stop being radio buttons and become two stages:

- **Deconvolution**: undo the blur the atmosphere and optics added. Physical,
  has a right answer.
- **Band sharpening**: decide which scales get emphasised. Presentational, has a
  taste answer.

---

## 5. UI: constraints settled, layout still open

### 5a. Hard constraints from the existing app

| Thing | Value | Where |
|---|---|---|
| Sidebar column | `minmax(320px, 380px)` | `app.vue` `.pp-layout` |
| ...at <= 1120px | `minmax(280px, 360px)` | media query |
| ...at <= 760px | full width, single column | media query |
| Section padding | `20px 22px` | `.panel-section` |
| **Narrowest content width** | **236px** | 280 - 44 |
| Sliders | native `input[type=range]`, `height: 4px`, `accent-color: var(--eise-gilt)` | `.panel input[type="range"]` |
| Standard row | `.slider-row`, grid `74px 1fr 42px` | `app.vue` |

Settled, and all of them departures from the prototype:

- **No preview panel inside the control.** Eise already has the canvas on the
  right. The prototype's left-hand preview exists only because the artifact had
  no canvas of its own.
- **No custom faders.** The prototype's DAW-style caps, tracks and detents are
  not Eise. Native `input[type=range]` with the existing `accent-color`
  treatment, same as every other slider in the panel.
- **No 80px band thumbnails.** They do not fit, whichever layout wins.
- Everything lives inside the existing `Sharpening` panel-section behind an
  **Advanced** toggle. Advanced off is today's behaviour, untouched. Deconv
  block above, band block below.

### 5b. Layout options, still being brainstormed

**Option A, five vertical sliders in a row.** ~41px per band at the narrowest
sidebar. Enough for a vertical range plus a `2.2x` readout in 12px mono.

- Shows the gain *profile* as a shape at a glance, which is most of the argument
  for the redesign: you can see a bump, a shelf, or a curve neither can draw.
- Reads as parallel channels rather than a sequence of steps, which is true and
  is the thing people get wrong about wavelet layers.
- But 41px of travel is poor resolution, `writing-mode: vertical-rl` on a range
  input is the newest part of the CSS surface here, and it is the layout that
  invites DAW styling back in.

**Option B, five horizontal rows, one per band.** Plain `.slider-row` repeated,
label `1-2 px` through `16-32 px`, gain readout on the right.

- Zero new slider styling. Literally the control the panel already uses.
- At 236px a row gives ~96px of track against 41px, so better resolution.
- Survives the 760px single-column layout without a special case.
- Loses the shape: you can no longer see the profile you have drawn.
- Stacked rows read as a sequence, which is exactly the wrong mental model.
  Mitigation: the rows are labelled by scale, not by order, and nothing in the
  UI implies sequencing. This was my original argument for vertical and it is
  weaker than the consistency argument.

**Option B+, horizontal rows plus a profile sparkline.** A ~236x28px plot of the
five gains above the rows, with the 1x line marked. Restores "see the shape"
without any DAW furniture, and it is a data-viz element rather than an
instrument skin, which fits Eise better.

**Current lean: B+.** Consistency with the rest of the panel wins, and the
sparkline buys back the only thing vertical had that mattered. Not decided.

### 5c. Behaviour, independent of which layout wins

- **Scale.** 0 to 51. The top matches what the old Amount slider could already
  reach, so no legacy setting is out of range. Travel is squared above the
  detent to keep the useful 1 to 6 region in the middle of the throw. Default
  1.0 across the row, a guaranteed no-op. Mark unity, however the layout allows.
  - Keyboard steps in travel, not in gain. A fixed 0.1 step is too coarse near
    the detent and useless at 20x. **The curve is flattest at the detent, so a
    naive implementation sits still forever under the arrow keys.** Walk the
    travel until the quantised value actually moves.
- **Selection.** Clicking a band selects it, which does two things: puts that
  band's detail plane on the **main Eise canvas** at full size, and points a
  single `Noise floor` row at that band. One concept, two payoffs, and the floor
  gets a full-width standard `.slider-row` instead of five unusable stubs.
  - The canvas view is **post-floor, pre-gain**: the floor changes what is in
    the band, the fader changes how much of it is added. Each control then has
    exactly one readable effect.
  - Mask the band view to the disc. The limb is a step edge that lands hard in
    every band and swamps the interior structure that distinguishes them.
- **Presets**, named by outcome, setting gains and floors together: Neutral,
  Fine detail, Belt contrast, Festoons. Also the answer to "give me a gentler
  version of this".
- **Hold to compare** reverts to all gains 1.0 while held.

### 5d. Scale labels

Band k covers roughly 2^k to 2^(k+1) px, fixed by the hat transform, so the
labels are constants. On a 900 px Jupiter disc, festoons and barges land in
bands 3 and 4.

**Caveat worth not contradicting in the copy:** the bands overlap. Measured,
nominal gains of `[1.28, 3.05, 5.00, 3.05, 1.28]` produce an effective profile
of `[1.48, 2.46, 3.60, 3.43, 2.33]`. The a-trous bands are soft overlapping
filters, not disjoint bins, so energy leaks into neighbours and the real
response is a smoothed version of what you set. Do not present the five sliders
as five independent frequency bins.

## 6. Code changes

| Where | What |
|---|---|
| `wasm/wavelet.c` | Signature takes `float *gains` and `float *floors`. Replace the bump line with `amt = gains[lev]`, and soft-shrink `fimg[hpass]` by `floors[lev] * rms` before scaling. Loop body otherwise untouched. Rebuild with `wasm/build.sh`. |
| `public/sharpen_per_channel_worker.js` | Copy two 5-element `Float32Array`s into the WASM heap alongside the image, pass their pointers. One extra malloc/free pair each. |
| `public/wavelet_worker.js` | Forward `gains` and `floors` instead of `amount`/`radius` to the three channel workers, or the one luminance worker. |
| `components/PostProcessor.vue` | Replace `waveletsAmount`/`waveletsRadius` with `waveletGains` and `waveletFloors`. Add the Advanced toggle, the band row, selection, presets. Deconv block moves above the band block inside the same section. |
| `utils/eiseMetadata.js` | Write `waveletBands: [g0..g4]` and `waveletFloor: [t0..t4]` into Eise-Post. Convert legacy `amount`/`radius` on read. |
| `config/cloudflare_headers.txt` | Nothing. No new file lands in `public/`, so no new COEP entry. |

Band RMS has to be computed per band for the floor units. Do it once per image
in the worker, not per keystroke.

Performance: a fader move is a weighted sum over five planes already in memory.
Cache the decomposition and re-run the cascade only on a new image or a
luminance-only toggle.

### Migration

- Old files carry `amount`/`radius`. Run them through the bump formula once on
  read, land the result in the faders, floors default to 0 so an old stack
  reproduces exactly.
- **Amount and Radius get no UI at all.** A file format is converted on read,
  not exposed as a control.
- Keep the existing `sharpeningMethod` radio for Advanced-off users until the
  band control is proven, then delete the USM branch.

---

## 7. Tried and rejected

Recorded so they do not get re-proposed.

- **A Simple/Bands mode toggle.** The faders wobble under a generator that can
  still overwrite them, and an edit made between two Radius drags vanishes with
  no undo.
- **Bump as a one-shot generator chip.** Better, but still a restricted way to
  say something the row says better, and it needed a rule about when it was
  allowed to overwrite. Deleted.
- **A global Mix slider** scaling every gain's distance from 1.0. Redundant by
  construction: blending the output at alpha folds exactly into the gains. It
  needed two parallel arrays (the shape drawn, the gains applied) and a hidden
  rule for grabbing a fader mid-way. If the ergonomic need ever bites, the
  honest shape is a one-shot button, not a persistent knob acting on everything
  else.
- **Hover-to-inspect.** Replaced by click-to-select, which has to be a click
  anyway once it also targets the noise floor row.
- **A per-band opacity separate from the gain.** The image only ever sees the
  product.
- **Per-band choice of sharpening algorithm.** See section 2.

Pattern across all of these: **a control that silently rewrites other controls
is confusing, however well it is explained.** That killed four of the six.

---

## 8. Worker hang, fixed 2026-12-26

Symptom: spinner in the tools sidebar never stops after loading another image in
batch mode, with `wavelet_sharpen_worker.js` logging `still waiting on run
dependencies: wasm-instantiate`. Touching another slider clears it.

The spinner is driven purely by the `waveletSharpenInWorker16` promise settling,
and three separate defects could each stop it settling for good:

1. **`sharpen_per_channel_worker.js` dropped messages.** It kept a single
   `pendingTask` that each new message overwrote, and started a fresh dynamic
   import per message while the first was still in flight. Two messages arriving
   during a cold start produced one reply. `wavelet_worker.js` counts replies to
   know when a frame is done, so a short count leaves `pendingResults` stuck
   above zero and it never posts. Now a queue, with exactly one reply per
   message and a single in-flight import.
2. **A throw in a channel worker was silent.** It posted nothing, and
   `wavelet_worker.js` listened only for `message`, never `error`. Same hang.
   Both now post `{ error }` upward, which the existing parent handler rejects
   on.
3. **No cache-bust on the WASM.** The sub-workers get one, but the glue URL did
   not, and the glue resolves its `.wasm` relative to itself which drops a query
   string anyway. A rebuilt binary could therefore pair with a cached loader
   from before the rebuild. Calling a newly exported function on the old module
   throws, which lands in (2). Almost certainly the actual trigger here, since
   `wavelet_bands` was added to the exports mid-session. The glue now carries
   the parent's cache-bust token and passes it on via `locateFile`.

Plus a 30s timeout in `waveletSharpenInWorker16`: the UI must be able to recover
from any worker that never replies, whatever the cause.

**Still worth doing:** 8 wavelet workers each lazily spawn 3 channel
sub-workers, so a full warm-up instantiates the WASM **24 times** (confirmed: 48
asset fetches). That is what makes `wasm-instantiate` slow enough to notice in
the first place. Dropping the pool from 8 to 2 or 3 would cut it to 6-9 with no
real loss, since every task already fans out across 3 sub-workers. The GPU
migration below removes the question entirely.

## 9. GPU migration, done 2026-12-26

The a-trous cascade now runs in WGSL. `public/webgpu_postprocessor_worker.js`
gained a `wavelet-bands` op alongside the deconvolution it already hosts, with
`utils/waveletGPU.js` as the client, and `waveletSharpenInWorker16` in
`PostProcessor.vue` tries the GPU first.

Shader notes:

- All three channels go through together in a `vec4`, where the CPU path split
  them across three workers. Alpha never enters the maths, it rides in `acc.w`.
- Ten entry points over ONE explicit bind group layout, the same constraint the
  deconvolution shaders document: `layout: 'auto'` gives each pipeline only the
  bindings its entry point statically uses, and the shared bind group is then
  rejected.
- The per-band sigma needs a reduction, so there are two-stage tree reductions
  for the per-channel maximum (which sets the on-object mask) and for the sum
  of squares. The masked and unmasked sums are both accumulated so the
  "mask caught almost nothing" fallback can be decided on the GPU.
- One submission per level rather than one giant command buffer. Queue writes
  are ordered against submissions, so the params uniform can change per level
  with no awaiting, and no single submission is long enough to worry a driver
  watchdog.
- Luminance-only is on the GPU too (`toLuma` / `fromLuma`), adding back the
  luma delta rather than a ratio, exactly as `applyLuminanceToRgb16` does.

Measured against the WASM path in the same browser:

| image | GPU | WASM | speedup |
|---|---|---|---|
| 512x512 | 11.2ms | 22.2ms | 2.0x |
| 1024x1024 | 26.7ms | 103ms | 3.9x |
| 2048x2048 | 93.2ms | 474ms | 5.1x |

On top of that it removes the 24-instance WASM cold start entirely (confirmed:
zero `wavelet_sharpen_worker` fetches once the GPU path is live), which was the
thing actually visible in the UI.

`scripts/wavelet-verify.mjs` drives the real shader in headless Chromium, same
pattern as `scripts/deconv-verify.mjs`. Eight checks, the two that matter most
being the identity (all gains 1.0 with no floor must return the input, 5.96e-8)
and **parity against a JS port of the C cascade (3.58e-7)**, so the fallback and
the GPU cannot drift apart unnoticed.

### The cleanup is NOT safe yet

The ask was to delete `wasm/wavelet.c`, `build.sh`, `init-emcc.sh`, the
generated `public/wavelet_sharpen_worker.*` and the emcc dependency once this
landed. It should not happen yet, and the analytics say why.

`gallery-api/scripts/no-adapter-context.mjs` over 30 days: **0 sessions with a
genuinely cold missing adapter**, but **52 `no_adapter` events that followed
successful GPU work**, 25 of them with an explicit `device_lost` beforehand. So
nobody appears to lack WebGPU outright, but the adapter does vanish mid-session
often enough to matter.

That makes the WASM path a device-loss fallback rather than dead weight. It is
already wired that way: a GPU failure sets `waveletGpuUsable = false` for the
rest of the session and every later sharpen goes through WASM. Deleting it
would turn a recoverable device loss into "sharpening stops working until you
reload", on the primary sharpening control.

Deleting it is a product decision (drop non-WebGPU and post-device-loss
support), not a tidy-up. If it is taken, delete all of the above **and** the
fallback branch in `waveletSharpenInWorker16`, and keep the parity check in
`scripts/wavelet-verify.mjs` by replacing the C port with a fixed golden
fixture.

## 10. Next

- Band preview on the main canvas when a band is selected. The GPU worker is
  the natural place: one more entry point that writes a single band's detail
  plane instead of the sum.
- `BatchPostProcessor.vue` needs the same settings plumbed through.
- With the WASM path demoted to a fallback, its 8 wavelet workers x 3 channel
  sub-workers no longer warm up at all in the normal case. If it stays, drop
  the pool from 8 to 2.

## 11. Open questions

- Does the Advanced toggle live per-section or once for the whole panel? Nothing
  else in `PostProcessor.vue` has a disclosure yet, so this sets the pattern.
- Batch mode (`BatchPostProcessor.vue`) needs the same settings plumbed through.
  It already does not stamp metadata (see `project_batch_export_no_metadata`).
- Should the floor be exposed at all on bands 3 and 4? It is near-useless there
  and five sliders of which two are decorative is a smell. Possibly limit the
  selection-driven floor row to bands 0-2.
- Luminance-only stays a single checkbox for the whole control. It decides what
  gets decomposed, not how a band behaves.

---

## 12. Verification

- `node scripts/deconv-verify.mjs` still has to pass (needs `npm run dev`).
- Add an equivalent for the band path: all gains 1.0 and all floors 0 must
  reconstruct the input **exactly**, which is the identity the whole design
  rests on.
- Assert the non-linearity: gain 1.0 plus a raised floor must change the image.
- `scratchpad/usm-vs-bands.mjs` regenerates the transfer-function tables in
  section 2 if the decomposition ever changes.

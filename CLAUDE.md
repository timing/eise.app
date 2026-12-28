# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

eise.app is a fully browser-based planetary image stacking tool for astrophotography. All processing happens client-side using WebGPU, WebAssembly and WebWorkers - no server required for stacking.

## Development Commands

```bash
# Frontend (Nuxt.js)
npm install          # Install dependencies
npm run dev          # Start dev server (localhost:3000)
npm run build        # Production build
npm run generate     # Generate static files (for Cloudflare deployment)
```

**IMPORTANT: Do NOT run `npm run build` or `npm run generate` to verify changes.** The dev server (`npm run dev`) is always running in another terminal and will show compilation errors immediately via hot-reload. Running build is slow and unnecessary.

It is also actively destructive: `build`/`generate` share `.nuxt` with the dev server and overwrite `.nuxt/dist/server/server.mjs` with a production stub. The dev server then 500s on every request with `Package import specifier "#internal/nitro" is not defined`. That error means a production build clobbered the dev build, NOT that your source is broken. Recovery: stop the dev server, `rm -rf .nuxt`, `npm run dev`. The same happens after a real deploy build, so expect it then too.

## Architecture

```
Browser (Nuxt.js + Vue.js) - All processing is client-side
├── FileUploader.vue: File input, format detection, processing orchestration
│
├── Format Parsers (header parsing only):
│   ├── useSerParser.js      - SER header parsing, frame reading
│   ├── useAviParser.js      - AVI/RIFF parsing, frame index
│   └── useLibRawParser.js   - Camera RAW (CR2/CR3/NEF/ARW/ORF/RW2/RAF/DNG) via LibRaw-WASM
│
├── Frame Readers (processing pipelines):
│   ├── useDebayerReader.js  - Raw Bayer (SER, raw AVI) → GPU demosaic → analyze → stack
│   ├── useFFmpegReader.js   - Video (MP4, MOV, etc.) → FFmpeg decode → GPU analyze
│   ├── useAviReader.js      - AVI MJPEG/BGR (already RGB) → GPU analyze (MJPEG) or OpenCV CPU analyze (24-bit BGR)
│   └── useImageReader.js    - Image sequences → GPU analyze
│
├── GPU Workers (WebGPU compute):
│   ├── webgpu_analyze_worker.js       - Demosaic, sharpness, crop detection
│   ├── webgpu_template_match.js       - Alignment point template matching
│   ├── webgpu_stacking.js             - Frame warping and accumulation
│   └── webgpu_postprocessor_worker.js - Affine transforms, Richardson-Lucy deconvolution
│
├── Shared Composables:
│   ├── useWebGpuAnalyzeWorker.js - Shared GPU worker wrapper for RGBA frames
│   ├── useStacker.js             - Orchestrates stacking (GPU primary, CPU fallback)
│   └── useProcessingState.js     - Shared state (AP settings, filenames)
│
├── CPU Fallback:
│   └── unified_analyze_worker.js - OpenCV-WASM for non-WebGPU browsers,
│                                   AND unconditionally for 24-bit BGR AVI (see useAviReader above)
│
└── PostProcessor.vue: Sharpening (wavelets, unsharp mask or deconvolution), RGB alignment
```

### Stacking Pipeline (all in browser)
1. **Format Detection**: FileUploader routes to appropriate reader based on file type
2. **Crop Detection**: Sample frames → detect planet bounds → determine crop size
3. **Frame Analysis**: Per-frame GPU analysis → sharpness scoring → crop with per-frame centering
4. **Frame Selection**: Keep best N% by sharpness (default 30%)
5. **Demosaicing**: Raw Bayer → RGB via GPU VNG demosaic (or bilinear for speed)
6. **Stacking**: Alignment points grid → GPU template matching → de-warping → weighted accumulation
7. **Post-processing**: Wavelet sharpening, color correction

## Design System & CSS

- **Design System Reference**: See `/design-system` page for inventory of UI components and styles.
- **Reuse existing styles**: Check `app.vue` for global styles before adding new CSS.
- **Avoid duplication**: Check the design system before creating new button styles, message styles, or form controls.
- **Dropdowns/Menus**: Use the kebab-dropdown pattern from `PostProcessor.vue`. Dark theme: `background: var(--eise-panel)`, `border: 1px solid var(--eise-panel-border)`, `border-radius: 10px`, `box-shadow: 0 12px 32px rgba(3, 11, 20, 0.5)`, `padding: 4px`. Items: `color: var(--eise-body)`, `border-radius: 7px`, hover `background: rgba(255, 255, 255, 0.07)` with `color: var(--eise-bright)`. The header menu in `layouts/default.vue` and the zoom menu in `ZoomableCanvas.vue` use the same treatment.

## Key Technical Details

**IMPORTANT: WebGPU Path is Primary**: When making changes to analysis/stacking code, always prioritize the WebGPU path. Key files:
- `public/webgpu_analyze_worker.js` - GPU demosaic, sharpness, crop detection
- `public/webgpu_template_match.js` - GPU template matching for alignment
- `public/webgpu_stacking.js` - GPU frame warping and accumulation
- `public/gpu/shaders.js` - All WGSL compute shaders
- `public/gpu/helpers.js` - Buffer/pipeline creation helpers
- `composables/useStacker.js` - `stackWithGpuPipelined()` orchestrates the GPU path

**File Processing Paths**:
- **Raw Bayer (SER, raw AVI)**: `useSerParser`/`useAviParser` → `useDebayerReader` → GPU demosaic + analyze
- **Camera RAW (CR2, CR3, NEF, ARW, ORF, RW2, RAF, DNG, ...)**: `useLibRawParser` → `useDebayerReader` → GPU demosaic + analyze. LibRaw-WASM supplies the undebayered 16-bit mosaic (`rawImageData()`), so RAW keeps the full sensor bit depth and reuses the SER pipeline. `probeRawFile()` picks the lane: sensors without a 2x2 Bayer grid (Fuji X-Trans, linear DNG such as Apple ProRAW, Foveon, four-colour CFAs) go to `useLibRawRgb` → `useImageReader`, where LibRaw demosaics and the result enters as 8-bit PNG.
  - **This replaced `useDngParser.js`**, which only handled uncompressed strip-based DNG. It is still on disk but nothing imports it. The switch was driven by production failure data: the old parser rejected most real DNGs before stacking began (compression=7, linear DNG, DataView overruns). The measurement is in the private strategy repo.
  - The shared LibRaw instance recycles on every `open()`, so one worker streams a whole sequence. Its state is global, which is why every open+read pair holds the mutex in `useLibRawParser.js`.
  - CFA phase must be read at the *visible* origin (`top_margin`, `left_margin`), not the raw origin, or odd margins silently swap red and blue. `composables/libRawCfa.js` holds that maths, dependency-free; `scripts/libraw-probe.mjs` tests it and can dump a real file's metadata.
- **Video (MP4, MOV, etc.)**: `useFFmpegReader` → FFmpeg decode → `useWebGpuAnalyzeWorker` → GPU analyze
- **AVI MJPEG/BGR**: `useAviReader` → decode → analyze (already RGB, no demosaic). The two sub-paths do NOT share an analyzer, and the split is by FourCC at `useAviReader.js:814`, NOT by GPU availability. `useWebGPU` reaches `readAviFile` but is only consulted for stacking (`:1145`, `:1180`); frame analysis never looks at it.
  - **MJPEG** → `readMjpegAviFile` → `detectCropAnalyzeRgbaGpu` on the GPU, yielding `uint8Buffer` frames.
  - **24-bit uncompressed BGR** (and YUY2/UYVY) → `unified_analyze_worker.js`, i.e. OpenCV on the CPU, on every machine, yielding `float32Buffer` frames. Despite the file's name this is not the "no WebGPU" fallback; nothing switches it off when an adapter exists.
  - 8-bit uncompressed BGR and Y800 never arrive here at all: `is8bitRawFormat` (`useAviParser.js:81`) routes them to `useDebayerReader` from FileUploader first.

  Consequence worth remembering: the 24-bit BGR branch is the only producer of float32 frames for `stackWithWebGPU`, so it alone exercises the `isFloat32` branches of the brightness normalization. A unit mistake in those is invisible on every other file in `Eise-test-files/`.
- **Images**: `useImageReader` → GPU analyze

**Client-Side Stacking** has two paths:
1. **WebGPU Path** (primary): `useStacker.js` → `webgpu_template_match.js` for alignment → `webgpu_stacking.js` for accumulation
2. **CPU Path** (fallback): `unified_analyze_worker.js` → `stackFramesLocally()` using OpenCV `cv.matchTemplate`

Both paths use `createAPGrid()` to generate alignment point coordinates (lightweight - just creates ~100-300 {x,y} pairs). Parameters:
- 20px patches, 8px search radius (planetary) or 34px search radius (surface/Moon/Sun)
- AP quality filtering by minimum structure (0.02) and brightness (5)
- Gaussian-weighted displacement map interpolation
- De-warping via `cv.remap()` (CPU) or GPU shader (WebGPU)
- Sharpness-weighted frame accumulation

**Bayer Demosaicing**: Raw Bayer frames are demosaiced on GPU using VNG (Variable Number of Gradients) interpolation for quality, or bilinear for speed. The demosaicing happens BEFORE stacking (frames are stacked as RGB, not raw Bayer). GPU demosaic is in `webgpu_analyze_worker.js`.

**Per-Frame Planet Centering (CRITICAL)**: Each frame MUST be cropped with per-frame center detection so the planet is always centered in the cropped output. The planet moves across frames due to atmospheric refraction and mount drift. Skipping per-frame detection and using a fixed reference center will cause the planet to drift across frames, ruining the stack. GPU path uses `detectCropAnalyzeBatch()` in `webgpu_analyze_worker.js`. NEVER skip this step or use a fixed center for all frames.

**Deconvolution**: Richardson-Lucy, on WebGPU, in `public/webgpu_postprocessor_worker.js` (shaders + driver) behind `utils/deconvGPU.js`. It is one of the three mutually exclusive `sharpeningMethod` values in `PostProcessor.vue` (`wavelets`, `usm`, `deconv`), not a separate stage, so it runs inside the STEP 1 branch of `applyProcessingInternal`.

The speed comes from the PSF being a Gaussian, which is both **separable** (the 2D convolution splits into a horizontal and a vertical 1D pass, O(2k) taps instead of O(k²)) and **symmetric** (so `P*`, the 180-degree flip the RL update needs, IS `P` and both convolutions share one kernel). The divide and the multiply are folded into the vertical passes, so an iteration costs 4 dispatches and no more. Iterations are submitted in groups of 4 rather than one command buffer, because one unbroken stretch of GPU work is what trips a driver watchdog.

Things that will bite if changed carelessly:
- `DECONV_MAX_HALF_K` (64) sizes the **workgroup tile at compile time**. Raising it past 128 with `DECONV_WG` at 128 overflows the 16KB workgroup budget. It also caps sigma at ~21, which is why the UI slider stops at 8.
- The horizontal pass's bounds check sits AFTER `workgroupBarrier()` on purpose. Moving it before would let some threads skip the barrier, which is undefined behaviour.
- All three entry points share ONE explicit bind group layout. With `layout: 'auto'` each pipeline would only get the bindings its entry point statically uses, and the shared bind group would be rejected by `convH`.
- Only 4 full-size buffers exist: `work` doubles as the ratio buffer, since the ratio is consumed by the next pass before being overwritten as the next estimate. The result lands in `estimate` for an even iteration count and in `work` for an odd one.

There is deliberately **no CPU fallback**. The WebGL1 version (`utils/webglDeconv.js`) and the OpenCV one (`public/deconv_channel_worker.js`) were both deleted in the port; both were too slow to leave switched on, which is why the feature sat disabled for so long. Without WebGPU the tab is hidden instead.

Verify with `node scripts/deconv-verify.mjs` (needs `npm run dev` running). It drives the real shader in headless Chromium and checks a flat field comes back unchanged, alpha survives, nothing goes negative, a smooth target recovers ~99.9% of its blur, and the error falls monotonically with iterations. Note headless Chromium needs `--enable-unsafe-webgpu --use-angle=metal --enable-features=Vulkan,WebGPU` or `requestAdapter()` returns null.

**OpenCV-WASM Limitation**: The `opencv-bindings` build does NOT include `cv.imencode`/`cv.imdecode`. PNG encoding uses `OffscreenCanvas.convertToBlob()` instead.

**File Format Support**:
- Video: mp4, mov, webm (via FFmpeg)
- SER: Astronomical sequence format with Bayer pattern detection (RGGB, BGGR, GBRG, GRBG, Mono)
- AVI: Direct parsing with FourCC detection
- Images: PNG, JPG, WebP, AVIF (direct), others (FFmpeg converted)

**QualitySelector Preview**:
- Frames analyzed via GPU store `uint8Buffer` for instant preview
- On-demand loading available via `frameReReader.getPreviewBlob()` for memory efficiency
- `useDebayerReader` uses on-demand approach for raw Bayer files

**Event Bus Pattern**: Cross-component communication via `composables/eventBus.js`. Key events: `set-caption`, `update-loading`, `stop-loading`, `upload-error`, `postProcessing`, `stacking-started`, `stacked-image-ready`.

**Shared Processing State**: `composables/useProcessingState.js` stores shared state accessible from any composable without passing through function parameters. Used for:
- `minApQuality` - AP quality threshold for alignment (NCC score, default 0.3)
- `apPatchSize` - Alignment point patch size in pixels (default 20)
- `inputFilename` - Current input filename for output naming

- `apSpacingScale` - Alignment-point grid spacing multiplier (default 1 = full density). AP count falls with the SQUARE of this, so it is the dominant lever on NCC dispatch cost. Driven by the "Minimal alignment detail" checkbox in the Mobile optimizations section (off = 1, on = 3); `LITE_AP_SPACING_FLOOR` in FileUploader.vue can floor it for lite mode (currently 1, i.e. no automatic reduction).

UI settings in FileUploader.vue sync to this shared state via watchers, and useStacker.js reads from it via getter functions (`getMinApQuality()`, `getApPatchSize()`, `getApSpacingScale()`).

**SharedArrayBuffer Requirements**: `nuxt.config.ts` sets CORP/COOP headers for WebWorker memory sharing. Cloudflare headers in `config/cloudflare_headers.txt`. **When adding new JS files to `public/`**, you MUST add them to `config/cloudflare_headers.txt` with COEP headers, otherwise they will be blocked by Cross-Origin-Embedder-Policy on production.

**`dist/version.json` must be generated LAST in `postgenerate`.** It is the Electron auto-updater's contract: the shell downloads every file listed in it from eise.app and aborts the entire update if one sha256 disagrees. That strictness is correct (the HTML references hashed chunk names, so a half-applied update is a broken app) and unforgiving — any step that rewrites `dist` after the manifest is written publishes hashes the server never serves, and **every desktop install silently stops updating**. That is not hypothetical: `generate-markdown-routes.mjs` was added after `generate-version-json.js` in 2026-11-06's `595e305` and injected a 60-byte `<link rel="alternate">` into 14 pages, which ended auto-updating for everyone until 2026-12-18. Nothing visible failed — not in any log a user could reach, and the main process sends no telemetry. `scripts/verify-version-manifest.mjs` now re-hashes `dist` against the manifest and fails the build, so a new step in the wrong place breaks CI instead. Add new `postgenerate` steps BEFORE `generate-version-json.js`. **And the desktop scripts must invoke `npm run generate`, not `nuxt generate`:** npm only fires `pregenerate`/`postgenerate` for the npm script name, so calling the binary directly silently skips the whole chain, `version.json` included. `ed9d7db` (2026-12-18) moved the generator into `postgenerate` and left `electron:build` on `nuxt generate`, which meant every desktop build after it shipped `app-files` with no manifest. The consequence is not subtle once you read `checkAndDownload`: `readLocalManifest` returns null, the `local.version === remote.version` short-circuit never fires, every remote file counts as changed, and each new install re-downloads the entire web bundle on first launch. `scripts/verify-version-manifest.mjs` caught it on 2026-12-28, the first desktop build attempted since. The rules for what belongs in the manifest live in `scripts/lib/dist-manifest.mjs`, shared by the generator and the verifier so they cannot drift.

**Windows code signing happens on the Mac, via jsign.** `win.signtoolOptions.sign` in `electron-builder.yml` points at `scripts/sign-windows.mjs`, which hands each file to jsign and through it to Certum's cloud HSM (`CERTUMCLOUD` storetype, SHA-256, RFC 3161 timestamp from `time.certum.pl`). Credentials come from `config/certum-env.sh`, which is gitignored because this repo is public; the script parses that file itself rather than needing it sourced, and passes it to jsign by variable NAME so the TOTP seed stays out of the process list. Certum's TOTP uses HmacSHA256, not the usual SHA-1, which jsign hardcodes for this storetype. Signing is serialised on purpose: Certum rejects a one-time password it has already seen, so two concurrent first signatures would collide. `scripts/verify-windows-signature.mjs` runs at the end of the build, reads the PE certificate table itself and fails the build on an unsigned or untimestamped artifact. Full setup and troubleshooting in `WINDOWS_SIGNING.md`.

**Markdown routes for AI agents (`/about/help.md` etc.)**: `scripts/generate-markdown-routes.mjs` runs in `postgenerate` and derives a Markdown twin of every public page from the prerendered HTML, plus a per-page `<link rel="alternate">` and `Link:` header. **These are build output, never hand-written, and never in git.** They cannot go stale: every `nuxt generate` rebuilds them from the page, so changing or adding a page updates its `.md` automatically (a new page enters via `public/sitemap.xml`, which `generate-sitemap.mjs` derives from `pages/`). Two things would silently break it:
- The layout must keep wrapping `<slot />` in `<main class="app-content">` (`layouts/default.vue`). The script throws if it is gone, which fails the build on purpose.
- A page whose prose lives behind client-side rendering produces an empty `.md` and is skipped. The build log lists what it skipped and why. **`defineAsyncComponent` is the trap here**: an async component is not resolved during prerender, so a page whose whole body is one renders as an empty `<main>` and is invisible to Google and every AI crawler, not just to this script. That is what `/post-processor/` did until its import was made static. If a page must lazy-load a heavy component, keep its intro copy in a statically imported one.

Content negotiation on `Accept: text/markdown` is deliberately NOT implemented: that needs a Cloudflare Pages Function, and a Function that returns its own response does not get `config/cloudflare_headers.txt` applied, which would strip COEP from `/` and break SharedArrayBuffer sitewide. Validate on a preview deployment first if you ever add it.

**Float32 Data is Source of Truth (CRITICAL)**: All image processing and exports use float32 data stored in memory, NOT the canvas. The canvas is display-only. When exporting/downloading images, always use the underlying `float32Data` and convert to the target format (PNG, TIFF, etc.) - never use `canvas.toDataURL()` or `canvas.toBlob()` on the display canvas. This preserves 16-bit precision. When applying transforms (alignment, etc.), modify the float32 data directly using GPU shaders, not canvas 2D transforms.

## WebGPU Helper Functions (MUST USE)

When writing WebGPU code, **always use the helpers in `public/gpu/helpers.js`**. Do NOT write verbose boilerplate manually.

**Buffer Creation** - use these instead of `device.createBuffer({...})`:
```javascript
import { storageBuffer, uniformBuffer, readbackBuffer } from './gpu/helpers.js';

// Storage buffers (GPU compute data)
storageBuffer(device, size)                              // STORAGE only
storageBuffer(device, size, { copySrc: true })           // STORAGE | COPY_SRC
storageBuffer(device, size, { copyDst: true })           // STORAGE | COPY_DST
storageBuffer(device, size, { copySrc: true, copyDst: true })  // all three

// Uniform buffers (shader parameters)
uniformBuffer(device, size)  // UNIFORM | COPY_DST

// Readback buffers (GPU → CPU)
readbackBuffer(device, size)  // MAP_READ | COPY_DST
```

**Pipeline Creation** - use instead of manual shader module + pipeline creation:
```javascript
import { createPipeline } from './gpu/helpers.js';

// Instead of createShaderModule + createComputePipeline:
const pipeline = await createPipeline(device, shaderCode, 'pipelineName');
```

**Bind Groups & Compute Passes**:
```javascript
import { createBindGroup, addComputePass, imageWorkgroups } from './gpu/helpers.js';

// Bind group from sequential buffers
const bindGroup = createBindGroup(device, pipeline, [buf0, buf1, buf2]);

// Add compute pass to encoder
addComputePass(encoder, pipeline, bindGroup, imageWorkgroups(width, height, batchSize));
```

**Shaders** - all WGSL shaders are in `public/gpu/shaders.js`. Import from there, don't inline.

## Technical Reference

**OpenCV Bayer Naming Convention (INVERTED from industry standard)**:
OpenCV uses the 2x2 sub-matrix starting at row 2, column 2 of the CFA, while the rest of the industry (camera manufacturers, MATLAB, etc.) uses the top-left 2x2 sub-matrix. See [OpenCV issue #19629](https://github.com/opencv/opencv/issues/19629).

This results in inverted naming:
| Industry Standard | OpenCV Name | OpenCV Code |
|-------------------|-------------|-------------|
| RGGB | BayerBG | `COLOR_BayerBG2RGB` |
| BGGR | BayerRG | `COLOR_BayerRG2RGB` |
| GRBG | BayerGB | `COLOR_BayerGB2RGB` |
| GBRG | BayerGR | `COLOR_BayerGR2RGB` |

**SER to OpenCV Bayer Mapping**:
- SER RGGB (colorID 8) → `COLOR_BayerBG2RGB`
- SER GRBG (colorID 9) → `COLOR_BayerGB2RGB`
- SER GBRG (colorID 10) → `COLOR_BayerGR2RGB`
- SER BGGR (colorID 11) → `COLOR_BayerRG2RGB`

## Sentry Error Tracking

**Interactive: use the Sentry MCP** (via the `sentry-issues` skill). Prefer MCP tools like `get_sentry_resource`, `search_issues`, `search_events`, and `analyze_issue_with_seer` over the shell script — they return structured issue data (stacktraces, tags, session logs, trace IDs) in one call. Org `eiseapp`, project `eise`.

**Scripting / CI: use the shell script.** Auth token and org/project slugs are in `config/sentry-env.sh` (source it first).

For a single issue by short ID (e.g. `EISE-J8`), use the helper — it makes both API calls and prints a summary or full JSON:
```bash
scripts/sentry-issue.sh EISE-J8 --meta-only   # summary
scripts/sentry-issue.sh EISE-J8               # full {group, event} JSON
```

For other queries, use the **org-prefixed** endpoints (bare `/api/0/issues/{id}/...` returns 404, and `issues/?query=<shortId>` returns `[]` — do not use those):
```bash
source config/sentry-env.sh

# List unresolved issues
curl -s -H "Authorization: Bearer $SENTRY_AUTH_TOKEN" \
  "https://sentry.io/api/0/projects/$SENTRY_ORG/$SENTRY_PROJECT/issues/?query=is:unresolved"

# Resolve short ID → numeric group ID
curl -s -H "Authorization: Bearer $SENTRY_AUTH_TOKEN" \
  "https://sentry.io/api/0/organizations/$SENTRY_ORG/shortids/{SHORT_ID}/"

# Latest event for an issue
curl -s -H "Authorization: Bearer $SENTRY_AUTH_TOKEN" \
  "https://sentry.io/api/0/organizations/$SENTRY_ORG/issues/{group_id}/events/latest/"

# Mark issue as resolved
curl -s -X PUT -H "Authorization: Bearer $SENTRY_AUTH_TOKEN" \
  -H "Content-Type: application/json" -d '{"status": "resolved"}' \
  "https://sentry.io/api/0/organizations/$SENTRY_ORG/issues/{group_id}/"
```

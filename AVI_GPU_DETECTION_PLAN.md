# Move 24-bit BGR AVI off OpenCV and onto the GPU detector

Status as of 2026-12-25: **intent recorded, not started.** Nothing in this document is
implemented. Three bugs fixed on 2026-12-25 all trace back to the situation described
here; the fixes were surgical and deliberately left the routing alone.

## What we want

`useAviReader`'s 24-bit uncompressed BGR branch should detect the planet, crop and score
frames on the GPU, using the same `webgpu_analyze_worker.js` path every other reader
uses. `unified_analyze_worker.js` (OpenCV-WASM) should go back to being what its name
and CLAUDE.md both claim it is: the fallback for browsers with no WebGPU adapter.

## Why

Today the branch at `useAviReader.js:814` picks the analyser by FourCC, not by GPU
availability:

| Reader | Planet detection |
|---|---|
| `useDebayerReader` (SER, 8-bit raw AVI, camera RAW) | GPU only |
| `useImageReader` (image sequences) | GPU only |
| `useAviReader`, MJPEG | GPU (`detectCropRegionMjpegGpu`, `detectCropAnalyzeRgbaGpu`) |
| **`useAviReader`, 24-bit BGR** | **OpenCV-WASM, on every machine** |
| `useFFmpegReader` / `useMediabunnyReader` | mixed; there it is a real fallback |

`useWebGPU` reaches `readAviFile` and is only read at `:1145` and `:1180`, both for
stacking. Frame analysis never consults it. So a 24-bit AVI on a machine with a working
adapter still demosaics, crops and scores every frame through OpenCV on the CPU, and
only the stacking stage runs on the GPU.

Four consequences, three of them observed on 2026-12-25 with a 6.4 GB Saturn capture
(`Mars-C II`, RGB-24, 1936x1100, 1000 frames):

1. **It is the only producer of float32 frames for `stackWithWebGPU`.** That made it
   the only input that exercised the `isFloat32` branches of the brightness
   normalisation, which is why a 255x double-scale sat there undetected until a file
   came through that was blown pure white.
2. **It carries its own crop-detection code**, which had a hardcoded `10` where the
   Crop margin slider belonged. The MJPEG branch next to it passed the setting through
   correctly.
3. **It never recorded per-frame planet centres**, unlike the MJPEG branch which keeps
   a `frameCenters` map. Continuous stacking re-reads from disk and must redo the crop,
   so it fell back to the frame centre and stacked blank sky to black.
4. **OpenCV crashes on this file.** 4 to 20 frames out of 1000 die with meaningless
   exception pointers (`OpenCV error code: 366646040`, buffer 6388800 bytes, correct
   dimensions), clustered near index 656-710. Each crash recycles a worker, and frames
   dispatched during the recycle used to resolve on the replacement's `{type:'ready'}`
   as phantom frames with every field undefined. That is fixed, but the crash is not
   explained. The file crosses 4 GiB around frame 672, so an OpenDML chunk boundary is
   a suspect; the failures being intermittent rather than everything-past-a-point
   argues against it.

Every one of those is a cost of the branch being the odd one out. Converging it removes
the category.

## What the GPU side already provides

The MJPEG branch is the working example and needs no new shaders:

- `detectCropRegionMjpegGpu` (`useAviReader.js:1207`) for the crop region
- `detectCropAnalyzeRgbaGpu` (`:1540`) per batch, returning `bounds`, `centerX`,
  `centerY`, `sharpness`, `circularity`, `cutOff` and a `uint8Buffer`
- both from `useWebGpuAnalyzeWorker.js`, already imported at the top of the file

So this is a routing and plumbing job, not a GPU one.

## Shape of the change

1. Decode 24-bit BGR to RGBA on the main thread or in a small worker (the re-reader's
   `getFrame` at `:1096` already does exactly this conversion and can be the shared
   implementation), then feed `detectCropAnalyzeRgbaGpu` the way MJPEG does.
2. Keep the OpenCV lane reachable for the no-adapter case, gated on `useWebGPU` this
   time, so the fallback is a fallback.
3. The reader then yields `uint8Buffer` frames like every other GPU lane, which drops
   it out of the float32 branch of `stackWithWebGPU` entirely.

## Watch out for

- **`needsVerticalFlip`.** DIB rows are bottom-up. OpenCV handles it inside the worker
  today; the GPU lane will need it applied during decode.
- **Y800 and 8-bit BGR do not come here.** `is8bitRawFormat` (`useAviParser.js:81`)
  routes them to `useDebayerReader` from FileUploader first. Only 24-bit BGR, YUY2 and
  UYVY reach `readAviFile`'s non-MJPEG path, and YUY2/UYVY need their own decode.
- **Per-frame centring is not optional.** See the "Per-Frame Planet Centering" note in
  CLAUDE.md. The GPU path must keep populating `frameCenters`, or continuous stacking
  breaks again in exactly the way it did on 2026-12-25.
- **Verify with `scripts/stack-blowout-probe.mjs`**, which drives the real app and
  prints `[Stacking] brightnessScale`, the `[Finalize]` accumulator stats and the
  measured levels of the unprocessed export. A clean run on this lane reads
  `brightnessScale` near 1.0 and nothing at the 16-bit ceiling.

## Related

The two stacking pipelines (`stackWithGpuPipelined` and `stackContinuousLocally`) are
near-duplicates above the worker boundary and identical below it: same two workers,
same messages, same shaders, with continuous adding only `get-stack-snapshot`. All
three bugs of 2026-12-25 lived in that duplicated orchestration, none in a shader.
Merging them behind an optional `snapshots`/`onSnapshot` argument is a separate job,
and is lower risk than it sounds because no GPU behaviour has to be reconciled.

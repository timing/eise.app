#!/usr/bin/env bash
# Run scripts/stack-smoke.mjs across one case per reader, so a change to the
# routing in FileUploader.processFiles can be shown not to have broken the
# flows it does not mean to touch.
#
# Needs the dev server running and ffmpeg on PATH (short clips are cut from the
# big sources with -c copy, which keeps the FourCC and therefore the lane).
#
# Usage:
#   scripts/stack-smoke-sweep.sh            # every case
#   scripts/stack-smoke-sweep.sh combine    # only cases whose name matches
#
# Sources default to ./Eise-test-files; override with EISE_TEST_FILES.
# Derived clips are cached under $TMPDIR (EISE_SMOKE_WORK to move them) and
# reused between runs, so the repo stays clean.
set -uo pipefail
cd "$(dirname "$0")/.."

SRC="${EISE_TEST_FILES:-Eise-test-files}"
WORK="${EISE_SMOKE_WORK:-${TMPDIR:-/tmp}/eise-smoke-clips}"
FILTER="${1:-}"
mkdir -p "$WORK"

# Where per-case metrics JSON and full logs land. Outside the repo by default.
METRICS="${EISE_SMOKE_METRICS:-$WORK/metrics}"
LOGS="${EISE_SMOKE_LOGS:-$WORK/logs}"
PREVIOUS="$(dirname "$METRICS")/previous"
# Keep one previous run so the timing table can show a delta. Only rotate on a
# FULL sweep: a filtered run covers a few cases and would otherwise throw away
# the baseline for all the others.
if [ -z "$FILTER" ] && [ -d "$METRICS" ]; then
    rm -rf "$PREVIOUS"; mv "$METRICS" "$PREVIOUS"
fi
mkdir -p "$METRICS" "$LOGS"
export EISE_SMOKE_METRICS="$METRICS"

RAW_AVI="$SRC/Moon-MONO-Y800-IR-0010 14-04-05 22-12-53.avi"   # Y800, raw Bayer lane
DIB_AVI="$SRC/2026-04-24-215942-Moon-Bin1 LPRO -9.7C.avi"      # DIB 8-bit, raw Bayer lane
MJPEG_AVI="$SRC/mjpeg-out_150.avi"                             # MJPEG, useAviReader
SATURN_MJPEG="$SRC/saturn_gingercatmeow_out_155.avi"           # MJPEG 1024x680, known-good capture
FMP4_AVI="$SRC/ffmpeg-2022-12-15-2112_9-TW-RGB-Mars.avi"       # needs FFmpeg
SER="$SRC/16bit-Jupiter__000008__23-06-53__data_trimmed_1-200.ser"
# The capture CROP_OVERHANG_WIP.md is written about: 324x318, RGGB, 8-bit,
# 14124 frames, planet ~251px, 1.4GB. NOTE the trap in that document - there is
# an `ffmpeg-` prefixed AVI of the same base name which takes a completely
# different reader. This must be the .ser.
MARS_SER="$SRC/2022-12-15-2112_9-TW-RGB-Mars.ser"
DNG_DIR="$SRC/raw dng"                                         # camera RAW, LibRaw -> debayer lane
RW2_DIR="$SRC/raw rw2"
MP4="$SRC/2026-03-21-2044_5-TW-RGB-Jup.mp4"                    # mediabunny
PNG="$SRC/2022-12-15-2112_9-TW-RGB-Mars_pss.png"
TIF_DIR="$SRC/jupiter tifs"                                    # 16-bit RGB TIFF, useImageReader
NEF_DIR="$SRC/raw nef"                                         # Nikon Z 8, one frame per compression mode

cut_clip() {  # cut_clip <dest> <source> <frames> [seek]
    local dest="$1" src="$2" frames="$3" seek="${4:-0}"
    [ -f "$dest" ] && return 0
    [ -f "$src" ] || { echo "missing source: $src"; return 1; }
    ffmpeg -v error -y ${seek:+-ss "$seek"} -i "$src" -c copy -frames:v "$frames" "$dest"
}

cut_clip "$WORK/rawA.avi" "$RAW_AVI" 60      || true
cut_clip "$WORK/rawB.avi" "$RAW_AVI" 60 4    || true
cut_clip "$WORK/dib.avi"  "$DIB_AVI" 40      || true
cut_clip "$WORK/mjpeg-edge.avi" "$MJPEG_AVI" 80 || true
# --spread, not the first N frames. The crop-overhang defect is driven by how
# far the planet drifts from the frame centre over the WHOLE capture, and a
# 150-frame prefix of this file stacks cleanly at 55% where the full file
# stripes. A strided trim keeps the drift envelope at 14.7MB.
if [ -f "$MARS_SER" ] && [ ! -f "$WORK/mars.ser" ]; then
    node scripts/ser-trim.mjs "$MARS_SER" "$WORK/mars.ser" 150 --spread >/dev/null || true
fi
# SER's timestamp trailer used to be counted as frames, inventing one made of
# int64 counters that scored top on Tenengrad and led the quality selector.
# It only appears once the trailer exceeds one frame - above frameSize/8 frames
# - so the smallest file that showed it in the wild was 1.4GB. At 100x100 the
# threshold is 1250 frames, so this reproduces it in 13MB.
[ -f "$WORK/phantom.ser" ] || node scripts/ser-synth.mjs "$WORK/phantom.ser" 1400 100 >/dev/null || true
cp -n "$WORK/rawA.avi" "$WORK/UPPERCASE.AVI" 2>/dev/null
cp -n "$PNG" "$WORK/img1.png" 2>/dev/null
cp -n "$PNG" "$WORK/img2.png" 2>/dev/null
# CASES is word-split on whitespace, so anything under a directory with a space
# in its name ("raw dng") has to be staged under a space-free path first.
cp -n "$DNG_DIR/Lights_0004_20260302_220811373000000.dng" "$WORK/raw1.dng" 2>/dev/null
cp -n "$DNG_DIR/Lights_0005_20260302_2208135000000.dng"   "$WORK/raw2.dng" 2>/dev/null
cp -n "$RW2_DIR/P1019118.RW2" "$WORK/raw1.rw2" 2>/dev/null
cp -n "$RW2_DIR/P1019119.RW2" "$WORK/raw2.rw2" 2>/dev/null
# Six frames of one capture, all 704x760. The other two groups in that folder
# are different sizes, and a sequence of mixed dimensions is a separate thing
# to test, not this one.
cp -n "$TIF_DIR/2023-11-05-1628_8-KL-IR685-Jup_lapl6_ap259.tif" "$WORK/jup1.tif" 2>/dev/null
cp -n "$TIF_DIR/2023-11-05-1630_9-KL-IR685-Jup_lapl6_ap259.tif" "$WORK/jup2.tif" 2>/dev/null
cp -n "$TIF_DIR/2023-11-05-1633_0-KL-IR685-Jup_lapl6_ap259.tif" "$WORK/jup3.tif" 2>/dev/null
# Same Z 8, same 90 seconds, different compression mode. The pair is the whole
# test: if both ever land on the same outcome, the NEFCompression check has
# either stopped firing or started firing on files that decode fine.
cp -n "$NEF_DIR/Nikon_Z8_raw_14_bit_lossless_compression.NEF" "$WORK/z8-lossless.nef" 2>/dev/null
cp -n "$NEF_DIR/Nikon_Z8_high_efficiency_low.NEF"             "$WORK/z8-he.nef" 2>/dev/null

# name | expectation | extra args | files...
CASES=(
    "single-raw-avi|post-processor||$WORK/rawA.avi"
    "single-mjpeg-avi|post-processor||$MJPEG_AVI"
    # A capture that is known to have stacked well in the past, so it is the
    # closest thing here to a quality regression detector. CAVEAT: this case
    # only asserts the post-processor is reached, and the way this file goes
    # wrong is that Saturn ends up off-centre in the crop - which passes. Until
    # the harness can assert on the output itself, a pass here means routing
    # works and nothing more. Reported 2026-12-27 as "used to work".
    "single-saturn-mjpeg|post-processor||$SATURN_MJPEG"
    # The same file at a large crop margin. THIS CASE CURRENTLY FAILS, on
    # purpose: at 10% it reaches the post-processor, at 65% and 100% every
    # frame is rejected as cut-off and the run dies on "No planet or moon
    # detected" - a message that is simply wrong, since the planet was detected
    # fine and the crop window merely does not fit around it.
    #
    # Saturn is ~229px in a 1024x680 frame, so the window is 378px at 65% and
    # 458px at 100%, against 680px of height. That leaves 151px / 111px of
    # vertical slack, and the planet sits further off the vertical centre than
    # that. See CROP_OVERHANG_WIP.md, which predicted exactly this on a
    # different file (10/15% clean, 25/55% artifact) and has two reverted
    # patches next to it.
    #
    # Left expecting post-processor rather than error so the sweep keeps
    # naming the defect instead of enshrining it.
    "saturn-mjpeg-large-margin|post-processor|--crop-margin 65|$SATURN_MJPEG"
    "mjpeg-all-frames-cut-off|error||$WORK/mjpeg-edge.avi"
    "single-dib-avi|post-processor||$WORK/dib.avi"
    "single-uppercase-avi|post-processor||$WORK/UPPERCASE.AVI"
    "single-ffmpeg-avi|post-processor||$FMP4_AVI"
    "single-ser|post-processor||$SER"
    # Mars at the default margin and at the margin that was reported to stripe.
    # Both are expected to reach the post-processor, because the debayer lane
    # does NOT reject an overhanging window the way useAviReader does - it lets
    # the crop shader duplicate border pixels instead. So a pass here says
    # nothing about whether the output is striped; this case exists to catch a
    # change that turns the quality defect into a hard failure, and to hold the
    # file in the sweep so a future fix has somewhere to prove itself.
    # Guards the SER frame-count fix. A regression reinstates a frame of
    # timestamps at the head of the ranking, so this is about the frame count
    # being right, not about the stack looking good.
    "ser-timestamp-trailer|post-processor||$WORK/phantom.ser"
    "mars-ser|post-processor||$WORK/mars.ser"
    "mars-ser-large-margin|post-processor|--crop-margin 55|$WORK/mars.ser"
    "single-mp4|post-processor||$MP4"
    "single-png|post-processor||$WORK/img1.png"
    "image-sequence|post-processor||$WORK/img1.png $WORK/img2.png"
    "combine-raw-avi|post-processor|--mode combine|$WORK/rawA.avi $WORK/rawB.avi"
    "batch-raw-avi|post-processor|--mode batch|$WORK/rawA.avi $WORK/rawB.avi"
    "combine-mjpeg-refused|error|--mode combine|$MJPEG_AVI $MJPEG_AVI"
    "combine-ser-plus-avi-refused|error|--mode combine|$SER $WORK/rawA.avi"
    # Camera RAW. The DNGs are 24MB Bayer frames named the way Android
    # astro-capture apps name them, which is what the analytics says the mobile
    # RAW traffic actually brings.
    "raw-dng-sequence|post-processor||$WORK/raw1.dng $WORK/raw2.dng"
    "raw-rw2-sequence|post-processor||$WORK/raw1.rw2 $WORK/raw2.rw2"
    # 16-bit RGB TIFF from AutoStakkert, multi-strip, uncompressed. The TIFF
    # lane had no case at all until a user stacked 28 of them to black
    # (job 01gybxgf, 2026-12-26) and nothing in the repo could say whether the
    # format worked. utils/tiffDecoder.js is the only decoder in the app that
    # is ours rather than the browser's, which is reason enough on its own.
    "single-tif|post-processor||$WORK/jup1.tif"
    "tif-sequence|post-processor||$WORK/jup1.tif $WORK/jup2.tif $WORK/jup3.tif"
    # Nikon NEF, one frame per compression mode. High Efficiency uses a
    # licensed codec libraw-wasm has no decoder for; it used to fail with "no
    # sensor data returned" only after the whole sequence had been opened (21
    # sessions in 120 days, one of them 279 frames). It now fails immediately
    # with the mode named, which is what `error` asserts here.
    #
    # NOTE: nef-lossless passing does NOT mean a 45.7 MP NEF stacks correctly.
    # This harness only asserts the post-processor is reached. At 8280x5520 the
    # analyze reduction used to ask for 178538 workgroups on X against a 65535
    # cap, which invalidated the pass and zeroed every sharpness score; that is
    # fixed (gpu/helpers.js reductionDispatch spills into Z, 2026-12-27, and
    # scripts/crop-bounds-probe.mjs covers it). The caveat that remains is the
    # general one: reaching the post-processor is not evidence of a good stack.
    "nef-lossless|post-processor||$WORK/z8-lossless.nef"
    "nef-high-efficiency|error||$WORK/z8-he.nef"
    # Same files with the analysis downscale FLOOR forced to 2. On a desktop
    # GPU the automatic factor is 1, so this is the only case in the sweep that
    # actually runs decimateBayerFrames — the path 12-24MP mobile RAW depends
    # on. A pass here and a fail above (or vice versa) localises the problem.
    "raw-dng-low-res|post-processor|--low-res|$WORK/raw1.dng $WORK/raw2.dng"
    "single-ser-low-res|post-processor|--low-res|$SER"
    "single-png-low-res|post-processor|--low-res|$WORK/img1.png"
)
# mjpeg-edge.avi is cut from the part of the MJPEG source where the planet sits
# against the frame edge, so every frame is rejected as cut-off. That used to
# end in silence; the case is here to keep the explanation in place.

pass=0; fail=0; skipped=0
for case in "${CASES[@]}"; do
    IFS='|' read -r name expect extra filelist <<< "$case"
    [ -n "$FILTER" ] && [[ "$name" != *"$FILTER"* ]] && continue

    missing=0
    # shellcheck disable=SC2206
    files=($filelist)
    for f in "${files[@]}"; do [ -f "$f" ] || missing=1; done
    if [ "$missing" = 1 ]; then
        echo "SKIP $name (source file missing)"; skipped=$((skipped + 1)); continue
    fi

    echo "── $name"
    # Full output to a per-case log rather than `| tail -3`. That pipe hid the
    # reason a case failed — a sweep would report "failed 1" with no way to see
    # which one without re-running the whole thing — and it would now also eat
    # the metrics block.
    mkdir -p "$LOGS"
    if node scripts/stack-smoke.mjs "${files[@]}" --expect "$expect" --label "$name" $extra > "$LOGS/$name.log" 2>&1; then
        pass=$((pass + 1))
    else
        fail=$((fail + 1))
        echo "  FAILED — full log: $LOGS/$name.log"
    fi
    grep -E "^outcome:|^expected:|^  total |^  slowest |^  gpu analyze " "$LOGS/$name.log" | sed 's/^/  /'
done

echo
echo "passed $pass, failed $fail, skipped $skipped"
echo "logs:    $LOGS"
echo "metrics: $METRICS"

# Per-phase table across every case in this run, plus a diff against the
# previous run if one was kept. The point of persisting these is that a
# question like "did that change slow analysis down" can be answered by
# reading two runs instead of re-running and remembering.
node --input-type=commonjs - "$METRICS" "$PREVIOUS" <<'NODE'
const fs = require('node:fs'), path = require('node:path');
const [dir, prevDir] = process.argv.slice(2);
const load = (d) => { try { return fs.readdirSync(d).filter(f => f.endsWith('.json'))
    .map(f => JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'))); } catch { return []; } };
const now = load(dir), prev = load(prevDir);
if (!now.length) { console.log('\n(no metrics written)'); process.exit(0); }
const byLabel = new Map(prev.map(r => [r.label, r]));
const s = (ms) => (ms / 1000).toFixed(1) + 's';
console.log('\n=== timings ===');
console.log('case'.padEnd(30) + 'total'.padStart(9) + 'vs prev'.padStart(10) + '  slowest phase');
for (const r of now.sort((a, b) => b.totalMs - a.totalMs)) {
    const p = byLabel.get(r.label);
    const delta = p ? `${r.totalMs >= p.totalMs ? '+' : ''}${((r.totalMs - p.totalMs) / 1000).toFixed(1)}s` : '-';
    const slow = (r.phases || []).filter(x => x.delta != null).sort((a, b) => b.delta - a.delta)[0];
    console.log(String(r.label).padEnd(30) + s(r.totalMs).padStart(9) + delta.padStart(10) +
        '  ' + (slow ? `${slow.name} ${s(slow.delta)}` : '-'));
}
const withGpu = now.filter(r => r.gpu && r.gpu.dispatches);
if (withGpu.length) {
    console.log('\n=== gpu analyze dispatches ===');
    for (const r of withGpu) console.log(String(r.label).padEnd(30) +
        `${r.gpu.dispatches} dispatches, batchSize ${r.gpu.batchSizeMin}..${r.gpu.batchSizeMax}`);
}
NODE
[ "$fail" = 0 ]

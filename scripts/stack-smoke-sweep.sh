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

RAW_AVI="$SRC/Moon-MONO-Y800-IR-0010 14-04-05 22-12-53.avi"   # Y800, raw Bayer lane
DIB_AVI="$SRC/2026-04-24-215942-Moon-Bin1 LPRO -9.7C.avi"      # DIB 8-bit, raw Bayer lane
MJPEG_AVI="$SRC/mjpeg-out_150.avi"                             # MJPEG, useAviReader
FMP4_AVI="$SRC/ffmpeg-2022-12-15-2112_9-TW-RGB-Mars.avi"       # needs FFmpeg
SER="$SRC/16bit-Jupiter__000008__23-06-53__data_trimmed_1-200.ser"
DNG_DIR="$SRC/raw dng"                                         # camera RAW, LibRaw -> debayer lane
RW2_DIR="$SRC/raw rw2"
MP4="$SRC/2026-03-21-2044_5-TW-RGB-Jup.mp4"                    # mediabunny
PNG="$SRC/2022-12-15-2112_9-TW-RGB-Mars_pss.png"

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
cp -n "$WORK/rawA.avi" "$WORK/UPPERCASE.AVI" 2>/dev/null
cp -n "$PNG" "$WORK/img1.png" 2>/dev/null
cp -n "$PNG" "$WORK/img2.png" 2>/dev/null
# CASES is word-split on whitespace, so anything under a directory with a space
# in its name ("raw dng") has to be staged under a space-free path first.
cp -n "$DNG_DIR/Lights_0004_20260302_220811373000000.dng" "$WORK/raw1.dng" 2>/dev/null
cp -n "$DNG_DIR/Lights_0005_20260302_2208135000000.dng"   "$WORK/raw2.dng" 2>/dev/null
cp -n "$RW2_DIR/P1019118.RW2" "$WORK/raw1.rw2" 2>/dev/null
cp -n "$RW2_DIR/P1019119.RW2" "$WORK/raw2.rw2" 2>/dev/null

# name | expectation | extra args | files...
CASES=(
    "single-raw-avi|post-processor||$WORK/rawA.avi"
    "single-mjpeg-avi|post-processor||$MJPEG_AVI"
    "mjpeg-all-frames-cut-off|error||$WORK/mjpeg-edge.avi"
    "single-dib-avi|post-processor||$WORK/dib.avi"
    "single-uppercase-avi|post-processor||$WORK/UPPERCASE.AVI"
    "single-ffmpeg-avi|post-processor||$FMP4_AVI"
    "single-ser|post-processor||$SER"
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
    if node scripts/stack-smoke.mjs "${files[@]}" --expect "$expect" $extra 2>&1 | tail -3; then
        pass=$((pass + 1))
    else
        fail=$((fail + 1))
    fi
done

echo
echo "passed $pass, failed $fail, skipped $skipped"
[ "$fail" = 0 ]

#!/usr/bin/env bash
#
# build.sh - assemble the SER Quick Look app extensions and the serthumb CLI.
#
# Deliberately uses swiftc directly instead of an Xcode project: app extension
# bundles are just a plist and a Mach-O linked with NSExtensionMain as its
# entry point, and doing it this way means the only dependency is the Command
# Line Tools. No Xcode.app, no .xcodeproj to keep in sync, and it works
# unchanged on a CI box.
#
# Usage:
#   ./build.sh                 universal appex bundles + CLI into build/
#   ./build.sh --sign "<id>"   sign with a real identity instead of ad-hoc
#                              (defaults to $CSC_NAME when set)
#
# The appex bundles are ALWAYS signed, ad-hoc when no identity is given, because
# pkd refuses to register an extension that is not sandboxed and the sandbox
# entitlement only exists via a signature.
#
# Output:
#   build/SerThumbnailExtension.appex
#   build/SerPreviewExtension.appex
#   build/serthumb
#   build/qlprobe
#   build/previewshot
#
set -euo pipefail

# Quick Look extensions are macOS-only. Exit cleanly elsewhere so the
# cross-platform electron:build script is not broken by this step.
if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "ser-quicklook: not macOS, skipping"
    exit 0
fi

cd "$(dirname "$0")"
OUT="build"
DEPLOYMENT_TARGET="11.0"
ARCHS=("arm64" "x86_64")
VERSION="$(node -p "require('../../package.json').version" 2>/dev/null || echo "1.0.0")"

# Fall back to the same identity electron-builder uses. This matters: the
# bundles are signed HERE, and electron-builder is told (via mac.signIgnore) not
# to re-sign them, because re-signing would drop the App Sandbox entitlement
# they cannot run without. Without this fallback a release build would ship
# ad-hoc signed extensions inside a Developer ID app, and notarization would
# reject the whole thing.
IDENTITY="${CSC_NAME:-}"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --sign) IDENTITY="${2:-}"; shift 2 ;;
        *) echo "unknown argument: $1" >&2; exit 1 ;;
    esac
done

# Remove only our own build products. The verify.sh host app lives in here too
# and is REGISTERED with Launch Services: deleting it silently hands the .ser
# type back to whichever other app claims it, and previews stop working with no
# error anywhere. Been there.
mkdir -p "$OUT"
rm -rf "$OUT/SerThumbnailExtension.appex" "$OUT/SerPreviewExtension.appex"
rm -f "$OUT/serthumb" "$OUT/qlprobe" "$OUT/previewshot"

KIT=(Sources/SerKit/*.swift)

# build_appex <bundle name> <sources dir> <Info plist>
build_appex() {
    local name="$1" sources="$2" plist="$3"
    local bundle="$OUT/$name.appex"
    local thin=()

    echo "==> $name"
    for arch in "${ARCHS[@]}"; do
        local obj="$OUT/.$name-$arch"
        swiftc -O \
            -target "$arch-apple-macos$DEPLOYMENT_TARGET" \
            -emit-executable -o "$obj" \
            "${KIT[@]}" "$sources"/*.swift \
            -framework Foundation \
            -framework AppKit \
            -framework QuickLookThumbnailing \
            -framework QuickLookUI \
            -Xlinker -e -Xlinker _NSExtensionMain \
            -Xlinker -rpath -Xlinker @executable_path/../../../../Frameworks
        thin+=("$obj")
    done

    mkdir -p "$bundle/Contents/MacOS"
    lipo -create "${thin[@]}" -output "$bundle/Contents/MacOS/$name"
    rm -f "${thin[@]}"

    sed "s/@VERSION@/$VERSION/g" "$plist" > "$bundle/Contents/Info.plist"

    if [[ -n "$IDENTITY" ]]; then
        codesign --force --timestamp --options runtime \
            --entitlements Resources/SerExtension.entitlements \
            --sign "$IDENTITY" "$bundle"
    else
        codesign --force \
            --entitlements Resources/SerExtension.entitlements \
            --sign - "$bundle"
    fi
    echo "    $bundle"
}

if [[ -n "$IDENTITY" ]]; then
    echo "signing identity: $IDENTITY"
else
    echo "signing identity: none, using ad-hoc (local testing only)"
fi

build_appex SerThumbnailExtension Sources/SerThumbnailExtension Resources/Info-Thumbnail.plist
build_appex SerPreviewExtension   Sources/SerPreviewExtension   Resources/Info-Preview.plist

echo "==> previewshot"
swiftc -O -target "arm64-apple-macos$DEPLOYMENT_TARGET" -o "$OUT/previewshot" \
    "${KIT[@]}" Sources/SerPreviewExtension/*.swift Sources/previewshot/*.swift \
    -framework AppKit -framework QuickLookUI
echo "    $OUT/previewshot"

echo "==> qlprobe"
swiftc -O -target "arm64-apple-macos$DEPLOYMENT_TARGET" -o "$OUT/qlprobe" Sources/qlprobe/*.swift
echo "    $OUT/qlprobe"

echo "==> serthumb"
thin=()
for arch in "${ARCHS[@]}"; do
    swiftc -O -target "$arch-apple-macos$DEPLOYMENT_TARGET" \
        -o "$OUT/.serthumb-$arch" "${KIT[@]}" Sources/serthumb/*.swift
    thin+=("$OUT/.serthumb-$arch")
done
lipo -create "${thin[@]}" -output "$OUT/serthumb"
rm -f "${thin[@]}"
echo "    $OUT/serthumb"

# If the verify.sh host app is installed, refresh the extensions inside it and
# re-register, so a rebuild cannot leave a stale or de-registered copy behind.
HOST="$OUT/Eise SER Preview.app"
if [[ -d "$HOST" ]]; then
    echo "==> refreshing installed host app"
    rm -rf "$HOST/Contents/PlugIns/"*.appex
    cp -R "$OUT/SerThumbnailExtension.appex" "$OUT/SerPreviewExtension.appex" \
        "$HOST/Contents/PlugIns/"
    codesign --force --sign "${IDENTITY:--}" "$HOST" >/dev/null 2>&1
    killall -9 pkd com.apple.quicklook.ThumbnailsAgent quicklookd 2>/dev/null || true
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$HOST"
    open -g "$HOST" 2>/dev/null || true
    echo "    re-registered $HOST"
fi

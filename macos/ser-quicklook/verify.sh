#!/usr/bin/env bash
#
# verify.sh - prove the extensions actually load, before Eise.app exists.
#
# Quick Look only consults an extension that lives inside a registered host
# application, so this wraps the two appex bundles in a minimal host app, ad-hoc
# signs it, registers it with Launch Services and asks qlmanage for a thumbnail.
# That exercises the real code path: pluginkit discovery, XPC launch, the
# provider, and the drawing block.
#
# Usage:
#   ./verify.sh <file.ser> [more.ser ...]
#   ./verify.sh --uninstall
#
# The host app is left in place at build/Eise SER Preview.app so previews can be
# tried in Finder. Remove it with --uninstall.
#
set -euo pipefail
cd "$(dirname "$0")"

APP="$PWD/build/Eise SER Preview.app"
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister

if [[ "${1:-}" == "--uninstall" ]]; then
    "$LSREGISTER" -u "$APP" 2>/dev/null || true
    rm -rf "$APP"
    echo "unregistered and removed $APP"
    exit 0
fi

if [[ $# -eq 0 ]]; then
    echo "usage: ./verify.sh <file.ser> [more.ser ...]" >&2
    exit 1
fi

[[ -d build/SerThumbnailExtension.appex ]] || ./build.sh

echo "==> assembling host app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/PlugIns"
cp -R build/SerThumbnailExtension.appex build/SerPreviewExtension.appex "$APP/Contents/PlugIns/"

# A host app needs an executable to be a valid bundle, but it never runs here.
cat > /tmp/ser-host-stub.c <<'C'
int main(void) { return 0; }
C
clang -arch arm64 -arch x86_64 -o "$APP/Contents/MacOS/EiseSerPreview" /tmp/ser-host-stub.c
rm -f /tmp/ser-host-stub.c

# The UTI is what binds the .ser extension to the two appex bundles, and it must
# be declared by the HOST app, not by the extensions. Imported rather than
# exported: Siril already owns org.free-astro.ser and on an astro Mac that is
# what .ser resolves to, so exporting a rival identifier would just mean never
# being consulted.
cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleExecutable</key><string>EiseSerPreview</string>
	<key>CFBundleIdentifier</key><string>app.eise.serpreview.harness</string>
	<key>CFBundleName</key><string>Eise SER Preview</string>
	<key>CFBundlePackageType</key><string>APPL</string>
	<key>CFBundleShortVersionString</key><string>1.0</string>
	<key>LSMinimumSystemVersion</key><string>11.0</string>
	<key>LSUIElement</key><true/>
	<key>UTExportedTypeDeclarations</key>
	<array>
		<dict>
			<key>UTTypeIdentifier</key><string>app.eise.ser</string>
			<key>UTTypeDescription</key><string>SER astronomical capture</string>
			<key>UTTypeConformsTo</key><array><string>public.data</string></array>
			<key>UTTypeTagSpecification</key>
			<dict><key>public.filename-extension</key><array><string>ser</string></array></dict>
		</dict>
		<dict>
			<key>UTTypeIdentifier</key><string>org.free-astro.ser</string>
			<key>UTTypeDescription</key><string>SER astronomical capture</string>
			<key>UTTypeConformsTo</key><array><string>public.data</string></array>
			<key>UTTypeTagSpecification</key>
			<dict><key>public.filename-extension</key><array><string>ser</string></array></dict>
		</dict>
	</array>
</dict>
</plist>
PLIST

# Inner bundles first: codesign refuses to seal an outer bundle over unsigned
# nested code. build.sh already signed them with the sandbox entitlement, and
# copying preserves that, so only the outer app needs a signature here.
codesign --force --sign - "$APP"

echo "==> registering with Launch Services"
# pkd caches its rejections. The Quick Look agents separately cache which
# extension owns which UTI, in their own processes, so a type that has just
# changed conformance keeps going to the old handler until they are restarted.
# Restarting Finder does NOT do this; these are different daemons.
killall -9 pkd 2>/dev/null || true
killall -9 com.apple.quicklook.ThumbnailsAgent 2>/dev/null || true
killall -9 quicklookd 2>/dev/null || true
killall -9 QuickLookUIService 2>/dev/null || true
"$LSREGISTER" -f "$APP"
open -g "$APP" 2>/dev/null || true
qlmanage -r cache >/dev/null 2>&1 || true
qlmanage -r >/dev/null 2>&1 || true
sleep 3

echo "==> pluginkit sees:"
pluginkit -mAvv -p com.apple.quicklook.thumbnail 2>/dev/null | grep -i "ser" || echo "    (thumbnail extension NOT registered)"
pluginkit -mAvv -p com.apple.quicklook.preview 2>/dev/null | grep -i "ser" || echo "    (preview extension NOT registered)"

OUTDIR="$PWD/build/verify-out"
rm -rf "$OUTDIR"; mkdir -p "$OUTDIR"

# qlprobe, not qlmanage: qlmanage issues no sandbox token for the request, so
# against a sandboxed extension it fails and then hangs. qlprobe goes through
# QLThumbnailGenerator, the same API Finder uses.
echo "==> QLThumbnailGenerator"
for f in "$@"; do
    name="$(basename "$f")"
    echo "  $name"
    ./build/qlprobe "$f" -o "$OUTDIR/$name.png" 2>&1 | sed "s/^/    /"
done

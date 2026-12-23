# SER Quick Look extensions for macOS

Finder thumbnails and spacebar previews for SER planetary captures.

macOS has no idea what a `.ser` file is, so a folder of captures renders as a
wall of identical blank document icons. These two app extensions fix that: the
Finder icon becomes a mid-sequence frame, and the Quick Look panel adds the
header fields that decide whether a capture is worth stacking.

```
Sources/SerKit/                  parsing, demosaic, stretch (shared)
Sources/SerThumbnailExtension/   QLThumbnailProvider  -> Finder icon
Sources/SerPreviewExtension/     QLPreviewingController -> spacebar panel
Sources/serthumb/                CLI, renders a frame without Xcode or signing
Sources/previewshot/             snapshots the preview view offscreen
Sources/qlprobe/                 drives the real QLThumbnailGenerator path
```

## Build

```bash
./build.sh                    # universal appex bundles + CLI into build/
./build.sh --sign "Developer ID Application: ..."
```

There is no Xcode project on purpose. An app extension is a plist plus a Mach-O
linked with `NSExtensionMain` as its entry point, so `swiftc` from the Command
Line Tools is enough. Nothing to keep in sync, and it builds on a CI box with no
Xcode.app installed.

## Test without installing anything

`serthumb` runs the exact code the extensions call:

```bash
build/serthumb capture.ser --size 512 --out thumb.png
build/serthumb capture.ser --info
build/serthumb capture.ser --wb 0          # disable white balance
```

## See the preview without Quick Look

```bash
build/previewshot capture.ser --width 680 --height 620 -o preview.png   # spacebar panel
build/previewshot capture.ser --width 270 --height 420 -o pane.png      # Finder preview pane
```

Instantiates the real `SerPreviewViewController` offscreen, lays it out at a
given panel size and snapshots it, then prints the laid-out frame rect and warns
if it overflows. The preview shipped once with a widescreen capture spilling out
of the panel, which no amount of testing the thumbnail path would have caught,
because there was no way to look at the preview at all.

## What the panel does not draw

The filename, the file size and the header's UTC capture time were all dropped:
Finder draws each of them itself, around our view, in both the pane and the
panel.

Two layout changes were tried to use the space that freed up, and both were
reverted. Centring the content vertically, and asking for a shorter box via
`preferredContentSize`, can each leave the content taller than the box Finder
actually draws, and this view is clipped rather than scrolled, so the symptom
is the TOP of the capture cut off. Blank panel under the table is the better
failure. The table also acts as a brake: its height is subtracted before the
frame is sized, so a long table keeps the frame small enough to stay inside
whatever box we are given.

## Test the real Quick Look path

```bash
./verify.sh capture.ser [more.ser ...]
./verify.sh --uninstall
```

This wraps the extensions in a minimal host app, ad-hoc signs it, registers it
with Launch Services and asks `qlmanage` for a thumbnail, which exercises
pluginkit discovery and the XPC launch rather than just the drawing code. The
host app is left at `build/Eise SER Preview.app` so previews can also be tried
in Finder.

## How it renders

Three steps, each of which matters:

1. **Mid-sequence frame.** Captures often open on a mis-focused or still-drifting
   target, so frame 0 is a poor representative.
2. **Half-resolution demosaic.** One 2x2 CFA block becomes one output pixel.
   Exact, free, and a thumbnail never needs the full grid.
3. **Grey-world white balance at half strength, then a percentile stretch.**
   SER carries no camera white balance, so raw Bayer arrives heavily green.
   Full grey-world removes the cast but also neutralises the subject: at
   strength 1.0 Mars comes out white, because grey-world assumes an average
   neutral scene and a planetary capture is black sky plus one coloured disc.
   0.5 keeps the colour and loses most of the cast. Tune with `--wb`.

   The white point sits at the 99.95th percentile rather than the 99th. A planet
   can occupy well under 1% of the frame, and a 99th percentile white point
   lands in the background and blows the disc out entirely.

`SerKit` mirrors `composables/useSerParser.js`, including its three real-world
corrections: headers that claim 16-bit over 8-bit data (which otherwise halves
every frame offset and lands mid-image), frame counts that disagree with the
file size, and 8/10/12/14-bit data stored left-aligned in a 16-bit container
(which otherwise renders near-black). All three come from actual capture
software.

Like the JS parser, 16-bit samples are read little-endian regardless of the
header's `LittleEndian` field. That matches shipped behaviour; big-endian SER is
effectively extinct and a thumbnailer is the wrong place to diverge.

## Shipping inside Eise.app

The exported UTI must be declared by the **host** app, not the extensions, and
`electron-builder.yml` does that via `mac.extendInfo`. The bundles are copied
into `Contents/PlugIns/` via `mac.extraFiles`, so `build.sh` has to run before
`electron-builder`; `npm run electron:build:mac` chains them.

Signing is not optional. macOS only loads extensions from a host app with a
genuine signature registered through Launch Services, so this needs Developer ID
signing and notarization. Sign inner bundles before the outer app, or `codesign`
refuses to seal over unsigned nested code.

## The `.ser` extension is contested

`.ser` on an astro Mac may already resolve to `org.free-astro.ser`. At least one
app, Planet Stacker X, **imports** that identifier as conforming to
`public.video`. Siril, despite owning the `org.free-astro` namespace, declares
no UTI at all, only `CFBundleDocumentTypes`.

Anything conforming to `public.video` is routed to the system's audiovisual
thumbnailer, which cannot read SER and aborts with "unable to determine
duration". No third-party extension is consulted and the file gets a blank icon,
which is why those users see nothing from macOS either.

Adding `org.free-astro.ser` to `QLSupportedContentTypes` alone does **not** fix
it: that was tested, and the system handler still wins. The rule that
`QLSupportedContentTypes` cannot contain system-supported types applies through
conformance, not just to the literal identifier.

What does work, and is what ships here, is to **export `org.free-astro.ser`
ourselves** as conforming to `public.data`. An exported declaration outranks an
imported one, so this redefines the type instead of fighting for the filename
tag, and pulls SER off the audiovisual path entirely. Re-declaring another
vendor's identifier is unusual, but the alternative is a blank icon, and
`public.data` is the more truthful conformance given macOS cannot decode SER.
Both identifiers are declared and both are claimed by the extensions, so a clean
Mac and a Planet Stacker X Mac both work. Verified on both paths.

## Caches that will make a working build look broken

Three separate caches sit between a registration change and a visible thumbnail,
and **restarting Finder clears none of them**:

- `pkd` caches plug-in rejections, and only discovers a host app's extensions
  after that app has been launched once.
- `com.apple.quicklook.ThumbnailsAgent` and `quicklookd` cache which extension
  owns which UTI, in their own processes. A type that has just changed
  conformance keeps going to the old handler until they are killed.
- Quick Look keeps a thumbnail cache keyed by file.

`verify.sh` clears all three. By hand:

```bash
killall -9 pkd com.apple.quicklook.ThumbnailsAgent quicklookd QuickLookUIService
qlmanage -r cache && qlmanage -r
killall Finder
```

## Other formats using the same extension

FEI/TIA electron microscopy series files and Java serialized objects also use
`.ser`. The 14-byte `LUCAM-RECORDER` magic is checked before anything is drawn,
and a mismatch returns an error. A failing thumbnail provider yields a generic
document icon with no fall-through to another generator, which is the correct
outcome for somebody else's file type: exactly the icon it would have had.

## Not applicable to AVI

The same trick does **not** work for the Y800 and DIB AVI files that Finder also
fails to thumbnail. `QLSupportedContentTypes` may not contain system-supported
UTIs, and `public.avi` is one, so a Quick Look extension for AVI will not load
at all. That case needs the Media Extensions API (`MEFormatReader` /
`MEVideoDecoder`, macOS 15+), which teaches AVFoundation the codec instead of
replacing the thumbnailer.

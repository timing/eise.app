//
//  previewshot - render the Quick Look preview view offscreen to a PNG.
//
//  The preview extension was shipped with a layout bug (a widescreen capture
//  overflowed the panel and shoved the metadata sideways) that no amount of
//  checking the thumbnail path would have caught, because there was no way to
//  LOOK at the preview without Quick Look driving it. This instantiates the
//  same view controller, lays it out at a given panel size and snapshots it.
//
//  Usage: previewshot <file.ser> [--out preview.png] [--width 680] [--height 620]
//

import AppKit
import Foundation

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data(("previewshot: " + message + "\n").utf8))
    exit(1)
}

var args = Array(CommandLine.arguments.dropFirst())
guard !args.isEmpty else {
    fail("usage: previewshot <file.ser> [--out preview.png] [--width 680] [--height 620]")
}

var path: String?
var outPath = "preview.png"
var width: CGFloat = 680
var height: CGFloat = 620

var i = 0
while i < args.count {
    let flag = args[i]
    func value() -> String {
        i += 1
        guard i < args.count else { fail("\(flag) needs a value") }
        return args[i]
    }
    switch flag {
    case "--out", "-o":  outPath = value()
    case "--width":      width = CGFloat(Double(value()) ?? 680)
    case "--height":     height = CGFloat(Double(value()) ?? 620)
    case let other where other.hasPrefix("-"): fail("unknown option \(other)")
    default:             path = flag
    }
    i += 1
}

guard let path else { fail("no input file given") }

// AppKit views need an NSApplication even when nothing is ever shown.
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
// Pin the appearance so label colours are deterministic in the snapshot rather
// than depending on whatever the machine is set to.
app.appearance = NSAppearance(named: .aqua)

let controller = SerPreviewViewController()
let view = controller.view
view.frame = NSRect(x: 0, y: 0, width: width, height: height)

let semaphore = DispatchSemaphore(value: 0)
controller.preparePreviewOfFile(at: URL(fileURLWithPath: path)) { _ in semaphore.signal() }
_ = semaphore.wait(timeout: .now() + 30)

// Quick Look supplies a panel background; an offscreen view has none, and
// cacheDisplay would otherwise produce dark label text on transparent pixels.
view.wantsLayer = true
view.layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor

// Twice: the first pass runs viewDidLayout, which recomputes the image size
// constraints, and the second applies them.
view.needsLayout = true
view.layoutSubtreeIfNeeded()
view.needsLayout = true
view.layoutSubtreeIfNeeded()

guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else {
    fail("could not allocate a bitmap for the view")
}
view.cacheDisplay(in: view.bounds, to: rep)

guard let png = rep.representation(using: .png, properties: [:]) else {
    fail("could not encode PNG")
}
do {
    try png.write(to: URL(fileURLWithPath: outPath))
} catch {
    fail("could not write \(outPath): \(error.localizedDescription)")
}

// Report the laid-out frame rect, which is what the overflow bug was about.
let imageFrame = controller.previewImageFrame
print("panel:  \(Int(width))x\(Int(height))  (root is \(Int(view.frame.width))x\(Int(view.frame.height)))")
print("image:  \(Int(imageFrame.width))x\(Int(imageFrame.height))"
      + " at (\(Int(imageFrame.minX)), \(Int(imageFrame.minY)))")
if imageFrame.minX < -0.5 || imageFrame.maxX > width + 0.5 {
    print("        WARNING: overflows the panel horizontally")
}
if imageFrame.minY < -0.5 || imageFrame.maxY > height + 0.5 {
    print("        WARNING: overflows the panel vertically (top gets clipped)")
}
let content = controller.previewContentHeight
print("content: \(Int(content))pt of \(Int(height))pt panel"
      + (content > height + 0.5 ? "   WARNING: taller than the panel" : ""))
print("wrote:  \(outPath)")

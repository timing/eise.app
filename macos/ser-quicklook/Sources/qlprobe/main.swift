//
//  qlprobe - ask the real Quick Look machinery for a thumbnail.
//
//  qlmanage cannot be used to verify a sandboxed extension: it issues no
//  sandbox token for the request ("No sandbox token for thumbnail request, it
//  will probably fail" in the system log) and then hangs. QLThumbnailGenerator
//  is the API Finder itself uses, so this exercises the real path.
//
//  It also prints how the file's extension resolves, because that is what
//  decides which extension gets asked at all. A .ser file that resolves to a
//  type conforming to public.video is handed to the system's audiovisual
//  thumbnailer, which cannot read SER and fails, and no third-party extension
//  is ever consulted.
//
//  Usage: qlprobe <file> [--out thumb.png] [--size 512] [--scale 2]
//

import CoreGraphics
import Foundation
import ImageIO
import QuickLookThumbnailing
import UniformTypeIdentifiers

var args = Array(CommandLine.arguments.dropFirst())
guard !args.isEmpty else {
    FileHandle.standardError.write(Data("usage: qlprobe <file> [--out thumb.png] [--size 512]\n".utf8))
    exit(1)
}

var path: String?
var outPath = "qlprobe.png"
var size: CGFloat = 512
// Default to 2, not 1. At scale 1 a provider that confuses points with pixels
// still looks correct, which is how the Retina quadrant bug got shipped once.
var scale: CGFloat = 2

var i = 0
while i < args.count {
    switch args[i] {
    case "--out", "-o": i += 1; outPath = i < args.count ? args[i] : outPath
    case "--size", "-s": i += 1; size = i < args.count ? CGFloat(Double(args[i]) ?? 512) : size
    case "--scale": i += 1; scale = i < args.count ? CGFloat(Double(args[i]) ?? 2) : scale
    default: path = args[i]
    }
    i += 1
}

guard let path else { exit(1) }
let url = URL(fileURLWithPath: path)

// How does the extension resolve, and does that type reach the system's
// audiovisual thumbnailer before us?
if let ext = url.pathExtension.isEmpty ? nil : url.pathExtension,
   let type = UTType(filenameExtension: ext) {
    print("resolved type:   \(type.identifier)")
    print("conforms to:     " + type.supertypes.map(\.identifier).sorted().joined(separator: ", "))
    let hijacked = type.conforms(to: .movie) || type.conforms(to: .video)
        || type.conforms(to: .audiovisualContent)
    print("audiovisual:     \(hijacked ? "YES - the system thumbnailer claims this type" : "no")")
}

let request = QLThumbnailGenerator.Request(
    fileAt: url,
    size: CGSize(width: size, height: size),
    scale: scale,
    representationTypes: .thumbnail)

let semaphore = DispatchSemaphore(value: 0)
var status = 1

QLThumbnailGenerator.shared.generateBestRepresentation(for: request) { representation, error in
    defer { semaphore.signal() }
    if let error {
        print("FAILED:          \(error.localizedDescription)")
        return
    }
    guard let cgImage = representation?.cgImage else {
        print("FAILED:          no image in representation")
        return
    }
    print("thumbnail:       \(cgImage.width)x\(cgImage.height) (requested \(Int(size))pt @\(Int(scale))x)")

    let outURL = URL(fileURLWithPath: outPath)
    guard let dest = CGImageDestinationCreateWithURL(
        outURL as CFURL, UTType.png.identifier as CFString, 1, nil) else { return }
    CGImageDestinationAddImage(dest, cgImage, nil)
    if CGImageDestinationFinalize(dest) {
        print("wrote:           \(outPath)")
        status = 0
    }
}

if semaphore.wait(timeout: .now() + 30) == .timedOut {
    print("FAILED:          timed out after 30s")
    exit(1)
}
exit(Int32(status))

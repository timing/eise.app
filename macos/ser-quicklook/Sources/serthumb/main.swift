//
//  serthumb - command line driver for SerKit.
//
//  Exists so the parsing, demosaic and stretch can be tested without Xcode,
//  without a signing identity and without installing anything: the same code
//  the Quick Look extensions call, pointed at a file, writing a PNG.
//
//  Usage:
//    serthumb <file.ser> [--out thumb.png] [--size 512] [--frame N] [--wb 0.5] [--info]
//
//  --wb tunes the grey-world white balance exponent; 0 disables it entirely.
//

import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data(("serthumb: " + message + "\n").utf8))
    exit(1)
}

var args = Array(CommandLine.arguments.dropFirst())
guard !args.isEmpty else {
    fail("usage: serthumb <file.ser> [--out thumb.png] [--size 512] [--frame N] [--wb 0.5] [--info]")
}

var path: String?
var outPath: String?
var size = 512
var frame: Int?
var infoOnly = false
var wb: Double?

var i = 0
while i < args.count {
    let flag = args[i]

    // A flag that needs a value: consume it, and refuse rather than silently
    // falling back to a default, which hides typos in a script.
    func value() -> String {
        i += 1
        guard i < args.count else { fail("\(flag) needs a value") }
        return args[i]
    }
    func number<T: LosslessStringConvertible>(_ type: T.Type) -> T {
        let raw = value()
        guard let n = T(raw) else { fail("\(flag): '\(raw)' is not a number") }
        return n
    }

    switch flag {
    case "--out", "-o":   outPath = value()
    case "--size", "-s":  size = number(Int.self)
    case "--frame", "-f": frame = number(Int.self)
    case "--wb":          wb = number(Double.self)
    case "--info":        infoOnly = true
    case let other where other.hasPrefix("-"):
        fail("unknown option \(other)")
    default:
        guard path == nil else { fail("more than one input file given") }
        path = flag
    }
    i += 1
}

guard let path else { fail("no input file given") }
let url = URL(fileURLWithPath: path)

let ser: SerFile
do {
    ser = try SerFile(url: url)
} catch {
    fail("\(url.lastPathComponent): \(error.localizedDescription)")
}

func printRow(_ label: String, _ value: String) {
    print("  " + label.padding(toLength: 12, withPad: " ", startingAt: 0) + " " + value)
}

print(url.lastPathComponent)
for row in ser.summaryRows {
    printRow(row.label, row.value)
}
if ser.meta.scaleFactor > 1 {
    printRow("Gain", String(format: "x%.2f", ser.meta.scaleFactor)
             + " (sub-16-bit data in a 16-bit container)")
}

if infoOnly { exit(0) }

let destination = outPath ?? url.deletingPathExtension().lastPathComponent + ".png"
let frameIndex = frame ?? ser.representativeFrameIndex

do {
    let image = try ser.renderImage(
        frameIndex: frameIndex,
        maxDimension: size,
        whiteBalanceStrength: wb ?? SerFile.defaultWhiteBalanceStrength)
    let outURL = URL(fileURLWithPath: destination)
    guard let dest = CGImageDestinationCreateWithURL(
        outURL as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        fail("could not create \(destination)")
    }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else { fail("could not write \(destination)") }
    print("  -> \(destination) (\(image.width)x\(image.height), frame \(frameIndex))")
} catch {
    fail("render failed: \(error.localizedDescription)")
}

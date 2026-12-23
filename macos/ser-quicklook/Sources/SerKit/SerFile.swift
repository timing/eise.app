//
//  SerFile.swift - SER v3 container parsing.
//
//  Mirrors composables/useSerParser.js, including its real-world corrections:
//  headers that lie about bit depth, frame counts that disagree with the file
//  size, and 8/10/12/14-bit data stored in a 16-bit container. Those are not
//  theoretical; they come from actual capture software and a thumbnailer that
//  ignores them renders black or garbage.
//
//  Reference: https://www.grischa-hahn.homepage.t-online.de/astro/ser/
//

import Foundation

enum SerError: LocalizedError {
    case notASerFile
    case truncated
    case badGeometry(String)
    case renderFailed

    var errorDescription: String? {
        switch self {
        case .notASerFile:
            // .ser is also used by FEI/TIA electron microscopy and by Java
            // serialized objects. Failing cleanly here is what keeps us from
            // drawing nonsense over somebody else's file type.
            return "Not a LUCAM-RECORDER SER file"
        case .truncated:
            return "SER file is truncated"
        case .badGeometry(let detail):
            return "Unusable SER geometry: \(detail)"
        case .renderFailed:
            return "Could not build an image from this SER frame"
        }
    }
}

// SER ColorID values. Anything unrecognised is treated as mono rather than
// rejected, which matches the JS parser and degrades gracefully.
enum SerColor {
    static let mono: Int32 = 0
    static let rggb: Int32 = 8
    static let grbg: Int32 = 9
    static let gbrg: Int32 = 10
    static let bggr: Int32 = 11
    static let rgb: Int32 = 100
    static let bgr: Int32 = 101

    static func isBayer(_ id: Int32) -> Bool { id >= rggb && id <= bggr }
    static func isInterleaved(_ id: Int32) -> Bool { id == rgb || id == bgr }

    static func name(_ id: Int32) -> String {
        switch id {
        case mono: return "Mono"
        case rggb: return "RGGB"
        case grbg: return "GRBG"
        case gbrg: return "GBRG"
        case bggr: return "BGGR"
        case rgb:  return "RGB"
        case bgr:  return "BGR"
        default:   return "ColorID \(id)"
        }
    }
}

struct SerMetadata {
    var width = 0
    var height = 0
    var frameCount = 0
    var pixelDepth = 8
    var bytesPerPixel = 1
    var channels = 1
    var frameSize = 0
    var colorID: Int32 = 0
    var scaleFactor: Double = 1
    var observer = ""
    var instrument = ""
    var telescope = ""
    var utcDate: Date?
    var duration: TimeInterval?
    var fps: Double?
    var bitDepthCorrected = false
    var frameCountCorrected = false

    var isBayer: Bool { SerColor.isBayer(colorID) }
    var isInterleaved: Bool { SerColor.isInterleaved(colorID) }
    var colorName: String { SerColor.name(colorID) }
}

/// Little-endian reader over a byte array. Data's slice indices are relative to
/// the original buffer, which is a reliable source of off-by-base bugs, so the
/// header is copied into a plain array first.
private struct ByteReader {
    let bytes: [UInt8]

    func i32(_ o: Int) -> Int32 {
        Int32(bitPattern:
            UInt32(bytes[o]) | UInt32(bytes[o + 1]) << 8 |
            UInt32(bytes[o + 2]) << 16 | UInt32(bytes[o + 3]) << 24)
    }

    func i64(_ o: Int) -> Int64 {
        var v: UInt64 = 0
        for k in (0..<8).reversed() { v = v << 8 | UInt64(bytes[o + k]) }
        return Int64(bitPattern: v)
    }

    func string(_ o: Int, _ len: Int) -> String {
        let raw = bytes[o..<(o + len)].prefix { $0 != 0 }
        return String(decoding: raw, as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

final class SerFile {
    static let headerSize = 178
    static let magic = "LUCAM-RECORDER"

    /// .NET ticks (100 ns since 0001-01-01) at the Unix epoch. SER timestamps
    /// are .NET DateTime ticks, not Unix seconds.
    private static let netTicksAtUnixEpoch: Int64 = 621_355_968_000_000_000

    private let handle: FileHandle
    let fileSize: Int
    private(set) var meta = SerMetadata()

    init(url: URL) throws {
        let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
        fileSize = (attrs[.size] as? Int) ?? 0
        guard fileSize > SerFile.headerSize else { throw SerError.notASerFile }

        handle = try FileHandle(forReadingFrom: url)

        guard let head = try handle.read(upToCount: SerFile.headerSize),
              head.count == SerFile.headerSize else {
            try? handle.close()
            throw SerError.truncated
        }
        let r = ByteReader(bytes: [UInt8](head))

        guard r.string(0, 14) == SerFile.magic else {
            try? handle.close()
            throw SerError.notASerFile
        }

        var m = SerMetadata()
        m.colorID = r.i32(18)
        m.width = Int(r.i32(26))
        m.height = Int(r.i32(30))
        m.pixelDepth = Int(r.i32(34))
        m.frameCount = Int(r.i32(38))
        m.observer = r.string(42, 40)
        m.instrument = r.string(82, 40)
        m.telescope = r.string(122, 40)
        m.utcDate = SerFile.date(fromTicks: r.i64(170)) ?? SerFile.date(fromTicks: r.i64(162))

        guard m.width > 0, m.height > 0, m.width <= 20000, m.height <= 20000 else {
            try? handle.close()
            throw SerError.badGeometry("\(m.width)x\(m.height)")
        }
        if m.pixelDepth <= 0 || m.pixelDepth > 16 { m.pixelDepth = 8 }

        m.channels = SerColor.isInterleaved(m.colorID) ? 3 : 1
        m.bytesPerPixel = m.pixelDepth > 8 ? 2 : 1
        m.frameSize = m.width * m.height * m.bytesPerPixel * m.channels

        // A header claiming 16-bit over data that is really 8-bit halves every
        // frame offset, so every frame after the first lands mid-image.
        if m.pixelDepth > 8 && m.channels == 1 {
            let size16 = m.width * m.height * 2
            let size8 = m.width * m.height
            let dataSize = fileSize - SerFile.headerSize
            let count16 = dataSize / size16
            let count8 = dataSize / size8
            if count8 == m.frameCount && count16 != m.frameCount {
                m.pixelDepth = 8
                m.bytesPerPixel = 1
                m.frameSize = size8
                m.bitDepthCorrected = true
            }
        }

        guard m.frameSize > 0 else {
            try? handle.close()
            throw SerError.badGeometry("zero frame size")
        }

        let actualFrames = (fileSize - SerFile.headerSize) / m.frameSize
        if actualFrames != m.frameCount {
            m.frameCount = actualFrames
            m.frameCountCorrected = true
        }
        guard m.frameCount > 0 else {
            try? handle.close()
            throw SerError.truncated
        }

        meta = m

        if m.pixelDepth > 8, let first = try? rawFrame(0) {
            meta.scaleFactor = SerFile.detectScaleFactor(first)
        }
        readTrailerTiming()
    }

    deinit { try? handle.close() }

    // MARK: - Frames

    /// Mid-sequence frame. Captures often open on a mis-focused or drifting
    /// target, so the middle is a better single representative than frame 0.
    var representativeFrameIndex: Int { meta.frameCount / 2 }

    func rawFrame(_ index: Int) throws -> Data {
        guard index >= 0, index < meta.frameCount else { throw SerError.truncated }
        let offset = SerFile.headerSize + index * meta.frameSize
        try handle.seek(toOffset: UInt64(offset))
        guard let d = try handle.read(upToCount: meta.frameSize), d.count == meta.frameSize else {
            throw SerError.truncated
        }
        return d
    }

    // MARK: - Header helpers

    private static func date(fromTicks t: Int64) -> Date? {
        guard t > netTicksAtUnixEpoch else { return nil }
        return Date(timeIntervalSince1970: Double(t - netTicksAtUnixEpoch) / 10_000_000)
    }

    /// 16-bit SER routinely carries 8/10/12/14-bit data left-aligned at zero,
    /// so a raw 16-bit read renders near-black without this gain.
    private static func detectScaleFactor(_ frame: Data) -> Double {
        let bytes = [UInt8](frame)
        let pixels = bytes.count / 2
        guard pixels > 0 else { return 1 }
        let sampleTarget = min(5000, pixels)
        let step = max(1, pixels / sampleTarget)

        var maxVal = 0
        var i = 0
        while i < pixels {
            let v = Int(bytes[i * 2]) | Int(bytes[i * 2 + 1]) << 8
            if v > maxVal { maxVal = v }
            i += step
        }
        if maxVal == 0 || maxVal >= 32768 { return 1 }

        let effectiveBits: Int
        switch maxVal {
        case ...255:   effectiveBits = 8
        case ...1023:  effectiveBits = 10
        case ...4095:  effectiveBits = 12
        case ...16383: effectiveBits = 14
        default:       effectiveBits = 16
        }
        guard effectiveBits < 16 else { return 1 }
        return 65535.0 / Double((1 << effectiveBits) - 1)
    }

    /// SER may append one 8-byte timestamp per frame after the pixel data.
    /// When present it gives a real duration and frame rate for free.
    private func readTrailerTiming() {
        let trailerStart = SerFile.headerSize + meta.frameCount * meta.frameSize
        let trailerBytes = meta.frameCount * 8
        guard meta.frameCount > 1, fileSize >= trailerStart + trailerBytes else { return }

        guard let firstData = try? readBytes(at: trailerStart, count: 8),
              let lastData = try? readBytes(at: trailerStart + (meta.frameCount - 1) * 8, count: 8)
        else { return }

        let first = ByteReader(bytes: [UInt8](firstData)).i64(0)
        let last = ByteReader(bytes: [UInt8](lastData)).i64(0)
        guard last > first else { return }

        let seconds = Double(last - first) / 10_000_000
        guard seconds > 0, seconds < 86_400 else { return }
        meta.duration = seconds
        meta.fps = Double(meta.frameCount - 1) / seconds
    }

    private func readBytes(at offset: Int, count: Int) throws -> Data {
        try handle.seek(toOffset: UInt64(offset))
        guard let d = try handle.read(upToCount: count), d.count == count else {
            throw SerError.truncated
        }
        return d
    }
}

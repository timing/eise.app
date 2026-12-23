//
//  SerSummary.swift - the metadata rows shown in the Quick Look preview.
//
//  SER carries observer, instrument and telescope strings plus a capture
//  timestamp in its header, and an optional per-frame timestamp trailer that
//  yields a real duration and frame rate. For deciding which of forty captures
//  is worth stacking, that panel matters more than the image does.
//

import Foundation

struct SerSummaryRow {
    let label: String
    let value: String
}

extension SerFile {
    var summaryRows: [SerSummaryRow] {
        var rows: [SerSummaryRow] = []

        rows.append(.init(label: "Resolution", value: "\(meta.width) x \(meta.height)"))
        rows.append(.init(label: "Frames", value: Self.decimal(meta.frameCount)
            + (meta.frameCountCorrected ? " (header disagreed)" : "")))
        rows.append(.init(label: "Format", value: "\(meta.colorName), \(meta.pixelDepth)-bit"
            + (meta.bitDepthCorrected ? " (header said 16-bit)" : "")))

        if let fps = meta.fps, let duration = meta.duration {
            rows.append(.init(label: "Duration",
                              value: String(format: "%@ at %.1f fps", Self.clock(duration), fps)))
        }
        if let date = meta.utcDate {
            let f = DateFormatter()
            f.dateFormat = "yyyy-MM-dd HH:mm:ss"
            f.timeZone = TimeZone(identifier: "UTC")
            rows.append(.init(label: "Captured", value: f.string(from: date) + " UTC"))
        }
        if !meta.instrument.isEmpty { rows.append(.init(label: "Camera", value: meta.instrument)) }
        if !meta.telescope.isEmpty { rows.append(.init(label: "Telescope", value: meta.telescope)) }
        if !meta.observer.isEmpty { rows.append(.init(label: "Observer", value: meta.observer)) }

        rows.append(.init(label: "Size", value: Self.bytes(fileSize)))
        return rows
    }

    private static func decimal(_ n: Int) -> String {
        let f = NumberFormatter()
        f.numberStyle = .decimal
        return f.string(from: NSNumber(value: n)) ?? "\(n)"
    }

    private static func clock(_ seconds: TimeInterval) -> String {
        let total = Int(seconds.rounded())
        if total >= 60 { return String(format: "%d:%02d", total / 60, total % 60) }
        return String(format: "%.1fs", seconds)
    }

    private static func bytes(_ n: Int) -> String {
        let f = ByteCountFormatter()
        f.countStyle = .file
        return f.string(fromByteCount: Int64(n))
    }
}

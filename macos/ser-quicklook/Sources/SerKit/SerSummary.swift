//
//  SerSummary.swift - the metadata rows shown in the Quick Look preview.
//
//  SER carries observer, instrument and telescope strings plus a capture
//  timestamp in its header, and an optional per-frame timestamp trailer that
//  yields a real duration and frame rate. For deciding which of forty captures
//  is worth stacking, that panel matters more than the image does.
//
//  Not listed here: the file size and the header's UTC capture time. Finder
//  draws both itself, immediately above and below our view ("SER astronomical
//  capture - 6,77 GB", then Created in the Information section), and in a pane
//  where the table takes its height before the frame does, each row costs the
//  capture pixels.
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
        if !meta.instrument.isEmpty { rows.append(.init(label: "Camera", value: meta.instrument)) }
        if !meta.telescope.isEmpty { rows.append(.init(label: "Telescope", value: meta.telescope)) }
        if !meta.observer.isEmpty { rows.append(.init(label: "Observer", value: meta.observer)) }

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
}

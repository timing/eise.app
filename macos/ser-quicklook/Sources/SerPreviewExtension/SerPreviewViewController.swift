//
//  SerPreviewViewController.swift - the spacebar preview.
//
//  Shows a mid-sequence frame above the header fields. The metadata is the
//  point: resolution, frame count, bit depth, Bayer pattern, duration, camera
//  and telescope are what decide whether a capture is worth stacking, and SER
//  carries all of them in its first 178 bytes.
//
//  The view is built in code rather than a xib so the bundle can be assembled
//  with swiftc alone, with no Xcode and no nib compilation step. Run
//  `build/previewshot <file.ser>` to see the layout without Quick Look.
//

import AppKit
import QuickLookUI

@objc(SerPreviewViewController)
final class SerPreviewViewController: NSViewController, QLPreviewingController {

    /// Tallest the frame is allowed to get, so the metadata stays on screen in
    /// a short Quick Look panel.
    private static let maximumImageHeight: CGFloat = 420


    private let imageView = NSImageView()
    private let titleLabel = NSTextField(labelWithString: "")
    private let metadataGrid = NSGridView(numberOfColumns: 2, rows: 0)
    private let errorLabel = NSTextField(labelWithString: "")

    /// Explicit size constraints, recomputed in viewDidLayout from the panel
    /// width and the frame's aspect ratio.
    ///
    /// An earlier version expressed this declaratively (width <= panel - 32,
    /// height <= 420, a required aspect ratio, and a high-priority preferred
    /// height) and it quietly produced a 739pt-wide frame inside a 680pt panel
    /// with no unsatisfiable-constraint warning logged. Two numbers computed
    /// here are easier to reason about than four constraints competing on
    /// priority, and they are directly assertable from previewshot.
    private var imageWidth: NSLayoutConstraint!
    private var imageHeight: NSLayoutConstraint!
    private var imageAspect: CGFloat = 1

    override func loadView() {
        imageView.imageScaling = .scaleProportionallyUpOrDown
        imageView.translatesAutoresizingMaskIntoConstraints = false
        // Let the constraints below decide the size rather than the image's own
        // dimensions, in both axes.
        for axis in [NSLayoutConstraint.Orientation.horizontal, .vertical] {
            imageView.setContentCompressionResistancePriority(.defaultLow, for: axis)
            imageView.setContentHuggingPriority(.defaultLow, for: axis)
        }

        titleLabel.font = .systemFont(ofSize: 13, weight: .semibold)
        titleLabel.lineBreakMode = .byTruncatingMiddle
        titleLabel.alignment = .center
        titleLabel.translatesAutoresizingMaskIntoConstraints = false

        metadataGrid.columnSpacing = 16
        metadataGrid.rowSpacing = 4
        metadataGrid.column(at: 0).xPlacement = .trailing
        metadataGrid.translatesAutoresizingMaskIntoConstraints = false

        errorLabel.textColor = .secondaryLabelColor
        errorLabel.alignment = .center
        errorLabel.isHidden = true
        errorLabel.translatesAutoresizingMaskIntoConstraints = false

        let root = NSView(frame: NSRect(x: 0, y: 0, width: 680, height: 620))
        root.addSubview(imageView)
        root.addSubview(titleLabel)
        root.addSubview(metadataGrid)
        root.addSubview(errorLabel)

        // Explicit centring rather than an NSStackView. A stack's alignment
        // loses to an arranged subview's own width constraint, which left the
        // frame and the metadata table pinned to the leading edge while only
        // the (full-width, centre-aligned) title looked correct.
        imageWidth = imageView.widthAnchor.constraint(equalToConstant: 0)
        imageHeight = imageView.heightAnchor.constraint(equalToConstant: 0)

        NSLayoutConstraint.activate([
            imageView.topAnchor.constraint(equalTo: root.topAnchor, constant: 16),
            imageView.centerXAnchor.constraint(equalTo: root.centerXAnchor),
            imageWidth,
            imageHeight,

            titleLabel.topAnchor.constraint(equalTo: imageView.bottomAnchor, constant: 14),
            titleLabel.centerXAnchor.constraint(equalTo: root.centerXAnchor),
            titleLabel.leadingAnchor.constraint(
                greaterThanOrEqualTo: root.leadingAnchor, constant: 20),

            metadataGrid.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 12),
            metadataGrid.centerXAnchor.constraint(equalTo: root.centerXAnchor),
            metadataGrid.leadingAnchor.constraint(
                greaterThanOrEqualTo: root.leadingAnchor, constant: 20),
            metadataGrid.bottomAnchor.constraint(
                lessThanOrEqualTo: root.bottomAnchor, constant: -16),

            errorLabel.centerXAnchor.constraint(equalTo: root.centerXAnchor),
            errorLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 24),
        ])

        view = root
    }

    override func viewDidLayout() {
        super.viewDidLayout()
        updateImageSize()
    }

    /// Largest frame that fits the panel in BOTH axes, preserving the aspect
    /// ratio. Zero when there is nothing to show, so the error message does not
    /// sit under an empty reserved block.
    ///
    /// The height has to respect the panel, not just a constant. Quick Look's
    /// pane is routinely shorter than the title and metadata table plus a
    /// 420pt frame, and our view is clipped rather than scrolled, so a fixed
    /// height silently cuts the top off the image.
    private func updateImageSize() {
        guard !imageView.isHidden, imageAspect > 0 else {
            imageWidth.constant = 0
            imageHeight.constant = 0
            return
        }

        let availableWidth = max(0, view.bounds.width - 32)

        // Vertical room left once the text below the frame has taken its share.
        let chrome = 16 + 14 + titleLabel.fittingSize.height
            + 12 + metadataGrid.fittingSize.height + 16
        // No floor here on purpose: a floor that does not fit clips the top of
        // the frame, and a small image beats a cropped one.
        let availableHeight = max(0, view.bounds.height - chrome)

        var width = availableWidth
        var height = width / imageAspect

        let cap = min(Self.maximumImageHeight, availableHeight)
        if height > cap {
            height = cap
            width = height * imageAspect
        }
        imageWidth.constant = width
        imageHeight.constant = height
    }

    func preparePreviewOfFile(at url: URL, completionHandler handler: @escaping (Error?) -> Void) {
        do {
            let ser = try SerFile(url: url)
            let cgImage = try ser.renderImage(maxDimension: 1024)

            titleLabel.stringValue = url.lastPathComponent
            setImage(cgImage)
            populate(rows: ser.summaryRows)
            errorLabel.isHidden = true
            imageView.isHidden = false
        } catch {
            // A readable header with an unreadable frame still deserves a panel,
            // so the message goes on screen rather than into a silent failure
            // that renders as an empty preview.
            titleLabel.stringValue = url.lastPathComponent
            errorLabel.stringValue = error.localizedDescription
            errorLabel.isHidden = false
            imageView.isHidden = true
        }
        updateImageSize()
        handler(nil)
    }

    /// Laid-out frame of the image, so `previewshot` can assert it stays inside
    /// the panel instead of a human having to eyeball every aspect ratio.
    var previewImageFrame: CGRect { imageView.frame }

    /// Total height the laid-out content wants, so previewshot can assert it
    /// fits the pane instead of being silently clipped.
    var previewContentHeight: CGFloat {
        16 + imageHeight.constant + 14 + titleLabel.fittingSize.height
            + 12 + metadataGrid.fittingSize.height + 16
    }

    private func setImage(_ cgImage: CGImage) {
        imageView.image = NSImage(cgImage: cgImage,
                                  size: NSSize(width: cgImage.width, height: cgImage.height))

        imageAspect = CGFloat(cgImage.width) / CGFloat(max(cgImage.height, 1))
    }

    private func populate(rows: [SerSummaryRow]) {
        while metadataGrid.numberOfRows > 0 { metadataGrid.removeRow(at: 0) }

        for row in rows {
            let label = NSTextField(labelWithString: row.label)
            label.font = .systemFont(ofSize: 11)
            label.textColor = .secondaryLabelColor

            let value = NSTextField(labelWithString: row.value)
            value.font = .systemFont(ofSize: 11)
            value.lineBreakMode = .byTruncatingTail
            // Without this the grid squeezes long values to "Mars-C..." even
            // when the panel has hundreds of points to spare.
            value.setContentCompressionResistancePriority(.required, for: .horizontal)

            metadataGrid.addRow(with: [label, value])
        }
    }
}

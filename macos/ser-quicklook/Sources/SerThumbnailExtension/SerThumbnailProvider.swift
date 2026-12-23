//
//  SerThumbnailProvider.swift - the Finder icon.
//
//  Quick Look hands us a size budget and expects a drawing block. All the work
//  lives in SerKit; this is the adapter.
//
//  Note on failure: a thumbnail provider that returns an error gets a generic
//  document icon, with no fall-through to any other generator. That is exactly
//  what we want for a .ser file that is not a LUCAM-RECORDER capture (FEI/TIA
//  electron microscopy and Java serialization both use the extension), so the
//  error from SerFile is passed straight through.
//

import CoreGraphics
import Foundation
import QuickLookThumbnailing

@objc(SerThumbnailProvider)
final class SerThumbnailProvider: QLThumbnailProvider {

    override func provideThumbnail(for request: QLFileThumbnailRequest,
                                   _ handler: @escaping (QLThumbnailReply?, Error?) -> Void) {
        do {
            let ser = try SerFile(url: request.fileURL)

            let box = Self.clampToPixelCap(request.maximumSize, scale: request.scale,
                                           atLeast: request.minimumSize)
            let budget = Int(max(box.width, box.height) * max(request.scale, 1))
            let image = try ser.renderImage(maxDimension: max(64, budget))

            let size = Self.aspectFit(width: image.width, height: image.height,
                                      into: box, atLeast: request.minimumSize)

            handler(QLThumbnailReply(contextSize: size) { context -> Bool in
                // contextSize is in POINTS, but the context handed back is
                // scale * contextSize PIXELS. Drawing into a rect built from
                // `size` fills a quarter of it on any Retina display and leaves
                // the rest blank. context.width/height are already in pixels,
                // and the aspect ratio matches `size`, so this is both correct
                // and independent of the scale factor.
                let bounds = CGRect(x: 0, y: 0,
                                    width: CGFloat(context.width),
                                    height: CGFloat(context.height))
                context.interpolationQuality = .high
                context.draw(image, in: bounds)
                return true
            }, nil)
        } catch {
            handler(nil, error)
        }
    }

    /// Quick Look rejects a reply whose context exceeds roughly 1920 pixels on
    /// its longest side, and the rejection is silent: the extension runs, draws,
    /// returns, and the caller simply gets a generic document icon with no error
    /// logged anywhere. Measured on macOS 26: 1920px succeeds at both 1x and 2x,
    /// 2000px and 2400px fail, so the limit is on final pixels rather than
    /// points. Scaling the request down here costs a little sharpness in a large
    /// preview and is the difference between a thumbnail and no thumbnail.
    private static let maximumThumbnailPixels: CGFloat = 1920

    private static func clampToPixelCap(_ box: CGSize, scale: CGFloat,
                                        atLeast minimum: CGSize) -> CGSize {
        let scale = max(scale, 1)
        let longestPixels = max(box.width, box.height) * scale
        guard longestPixels > maximumThumbnailPixels else { return box }

        let k = maximumThumbnailPixels / longestPixels
        return CGSize(width: max(box.width * k, minimum.width),
                      height: max(box.height * k, minimum.height))
    }

    /// Fit the frame inside the requested box without distortion, then make
    /// sure neither side falls below the minimum Quick Look will accept.
    private static func aspectFit(width: Int, height: Int,
                                  into maximum: CGSize, atLeast minimum: CGSize) -> CGSize {
        guard width > 0, height > 0, maximum.width > 0, maximum.height > 0 else { return maximum }
        let aspect = CGFloat(width) / CGFloat(height)

        var size = maximum
        if maximum.width / maximum.height > aspect {
            size.width = maximum.height * aspect
        } else {
            size.height = maximum.width / aspect
        }

        size.width = min(maximum.width, max(size.width, minimum.width))
        size.height = min(maximum.height, max(size.height, minimum.height))
        return size
    }
}

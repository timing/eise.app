//
//  SerRender.swift - turn one SER frame into a displayable CGImage.
//
//  Three things have to happen or the result is unrecognisable:
//    1. Demosaic, at half resolution. A thumbnail never needs the full grid,
//       and one 2x2 block per output pixel is both exact and free.
//    2. Grey-world white balance. Raw Bayer has no WB applied, so an untouched
//       frame comes out heavily green.
//    3. A percentile stretch. Planetary captures are mostly black sky; a linear
//       0-max mapping buries the target.
//

import CoreGraphics
import Foundation

extension SerFile {

    /// Black point percentile. Low enough to keep sky noise dark without
    /// clipping a bright lunar limb that fills most of the frame.
    static let blackPercentile = 0.005

    /// White point percentile. Deliberately far into the tail: a planet can
    /// occupy well under 1% of the frame, and a 99th percentile white point
    /// would land in the background and blow the disc out completely.
    static let whitePercentile = 0.9995

    /// How far to push grey-world white balance, as an exponent on the gains.
    ///
    /// SER carries no camera white balance, so raw Bayer arrives with a heavy
    /// green cast. Full grey-world (1.0) removes it, but grey-world assumes the
    /// average of the scene is neutral, and a planetary capture is black sky
    /// plus one strongly coloured disc: at 1.0 Mars comes out white. Halving
    /// the exponent takes most of the cast off while leaving the target its
    /// own colour.
    static let defaultWhiteBalanceStrength = 0.5

    func renderImage(frameIndex: Int? = nil,
                     maxDimension: Int = 512,
                     whiteBalanceStrength: Double = SerFile.defaultWhiteBalanceStrength)
    throws -> CGImage {
        let index = frameIndex ?? representativeFrameIndex
        let frame = try rawFrame(index)
        let bytes = [UInt8](frame)

        let w = meta.width
        let h = meta.height
        let is16 = meta.bytesPerPixel == 2
        let scale = meta.scaleFactor

        // Raw sample at a linear index, normalised to 0...1.
        @inline(__always) func sample(_ i: Int) -> Double {
            if is16 {
                let v = Double(Int(bytes[i * 2]) | Int(bytes[i * 2 + 1]) << 8) * scale
                return min(v, 65535) / 65535
            }
            return Double(bytes[i]) / 255
        }

        // Logical pixel grid: one RGB triple per output-relevant source unit.
        // Bayer collapses each 2x2 CFA block to a single logical pixel.
        let lw: Int, lh: Int
        if meta.isBayer { lw = w / 2; lh = h / 2 } else { lw = w; lh = h }
        guard lw > 0, lh > 0 else { throw SerError.badGeometry("\(w)x\(h)") }

        let swapRB = meta.colorID == SerColor.bgr
        let pattern = meta.colorID

        @inline(__always) func logical(_ lx: Int, _ ly: Int) -> (Double, Double, Double) {
            if meta.isBayer {
                let x = lx * 2, y = ly * 2
                let p00 = sample(y * w + x)
                let p10 = sample(y * w + x + 1)
                let p01 = sample((y + 1) * w + x)
                let p11 = sample((y + 1) * w + x + 1)
                switch pattern {
                case SerColor.rggb: return (p00, (p10 + p01) / 2, p11)
                case SerColor.bggr: return (p11, (p10 + p01) / 2, p00)
                case SerColor.grbg: return (p10, (p00 + p11) / 2, p01)
                default:            return (p01, (p00 + p11) / 2, p10) // GBRG
                }
            }
            if meta.isInterleaved {
                let base = (ly * w + lx) * 3
                let a = sample(base), b = sample(base + 1), c = sample(base + 2)
                return swapRB ? (c, b, a) : (a, b, c)
            }
            let v = sample(ly * w + lx)
            return (v, v, v)
        }

        // Pass 1: histogram plus channel means, on a subsample.
        // The histogram is built from the green channel only. White balance
        // scales red and blue towards green, so green-derived endpoints stay
        // valid after the gains are applied and we avoid a second full pass.
        let binCount = 4096
        var histogram = [Int](repeating: 0, count: binCount)
        var sumR = 0.0, sumG = 0.0, sumB = 0.0
        var sampled = 0

        let targetSamples = 200_000
        let sampleStep = max(1, Int((Double(lw * lh) / Double(targetSamples)).squareRoot().rounded()))
        var ly = 0
        while ly < lh {
            var lx = 0
            while lx < lw {
                let (r, g, b) = logical(lx, ly)
                sumR += r; sumG += g; sumB += b
                sampled += 1
                let bin = min(binCount - 1, max(0, Int(g * Double(binCount - 1))))
                histogram[bin] += 1
                lx += sampleStep
            }
            ly += sampleStep
        }
        guard sampled > 0 else { throw SerError.badGeometry("empty frame") }

        var lo = percentile(histogram, sampled, SerFile.blackPercentile, binCount)
        var hi = percentile(histogram, sampled, SerFile.whitePercentile, binCount)
        if hi - lo < 1e-4 { lo = 0; hi = 1 }

        // Grey-world gains, clamped so a near-empty channel cannot explode.
        // Computed on black-subtracted means: the pedestal is an additive
        // offset common to all three channels, and leaving it in biases every
        // ratio towards 1 on a mostly-dark frame, which is every planetary
        // capture.
        var gainR = 1.0, gainB = 1.0
        if meta.isBayer {
            let mR = sumR / Double(sampled) - lo
            let mG = sumG / Double(sampled) - lo
            let mB = sumB / Double(sampled) - lo
            if mR > 1e-5 && mB > 1e-5 && mG > 1e-5 {
                gainR = pow(min(4, max(0.25, mG / mR)), whiteBalanceStrength)
                gainB = pow(min(4, max(0.25, mG / mB)), whiteBalanceStrength)
            }
        }

        // Pass 2: box-downsample the logical grid straight into RGBA8.
        let factor = max(1, Int(ceil(Double(max(lw, lh)) / Double(max(1, maxDimension)))))
        let outW = max(1, lw / factor)
        let outH = max(1, lh / factor)
        var pixels = [UInt8](repeating: 255, count: outW * outH * 4)
        let span = hi - lo
        let boxWeight = 1.0 / Double(factor * factor)

        for oy in 0..<outH {
            for ox in 0..<outW {
                var ar = 0.0, ag = 0.0, ab = 0.0
                for dy in 0..<factor {
                    let sy = min(lh - 1, oy * factor + dy)
                    for dx in 0..<factor {
                        let sx = min(lw - 1, ox * factor + dx)
                        let (r, g, b) = logical(sx, sy)
                        ar += r; ag += g; ab += b
                    }
                }
                // Black point first, then gain. A multiplicative gain applied
                // over the pedestal scales the offset too, which tints the sky.
                let o = (oy * outW + ox) * 4
                pixels[o]     = toByte((ar * boxWeight - lo) / span * gainR)
                pixels[o + 1] = toByte((ag * boxWeight - lo) / span)
                pixels[o + 2] = toByte((ab * boxWeight - lo) / span * gainB)
            }
        }

        guard let provider = CGDataProvider(data: Data(pixels) as CFData),
              let image = CGImage(
                width: outW, height: outH,
                bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: outW * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
                provider: provider, decode: nil,
                shouldInterpolate: true, intent: .defaultIntent)
        else { throw SerError.renderFailed }

        return image
    }
}

@inline(__always) private func toByte(_ v: Double) -> UInt8 {
    UInt8(min(255, max(0, v * 255)).rounded())
}

private func percentile(_ histogram: [Int], _ total: Int, _ p: Double, _ binCount: Int) -> Double {
    let target = Int(Double(total) * p)
    var running = 0
    for (bin, count) in histogram.enumerated() {
        running += count
        if running >= target { return Double(bin) / Double(binCount - 1) }
    }
    return 1
}

// How much the detected object size varies across a capture, as a shape rather
// than a count.
//
// The readers reject a frame when its detected object is more than 1.3x the
// median measured during crop detection. On one Saturn capture that threw away
// 416 of 1335 frames (31%) and the log said only "416 oversized", which does
// not say whether the rule is catching one discrete thing appearing and
// disappearing or the tail of a continuum. Those have opposite fixes:
//
//   bimodal, second mode well above 1.3  something is entering the bounds on
//                                        the better frames - a moon, the ring
//                                        ansae, more of the glow passing the
//                                        brightness threshold. Rejecting those
//                                        discards the frames with the MOST
//                                        signal, which is backwards.
//   one mode with a long tail            seeing bloating the disc, which is
//                                        what the rule was meant for.
//
// Bins straddle 1.3 on purpose, so the answer is readable off the summary line
// without re-deriving anything. Dependency-free so it can be unit-tested in
// Node, the same arrangement composables/libRawCfa.js has.

/** Upper edges, in multiples of the median. The last bin catches everything above. */
const EDGES = [0.8, 1.0, 1.3, 1.6, 2.0, 3.0];

export function createSizeSpread() {
    const counts = new Uint32Array(EDGES.length + 1);
    let n = 0;

    return {
        /** Record one frame's detected size as a ratio of the median. */
        add(ratio) {
            if (!(ratio > 0) || !Number.isFinite(ratio)) return;
            n++;
            let bin = EDGES.length;
            for (let i = 0; i < EDGES.length; i++) {
                if (ratio < EDGES[i]) { bin = i; break; }
            }
            counts[bin]++;
        },

        get count() { return n; },

        /**
         * One line for the log, or null when nothing was measured. Empty bins
         * are omitted: the shape is the point, and a row of zeroes hides it.
         */
        summary() {
            if (!n) return null;
            const parts = [];
            for (let i = 0; i < counts.length; i++) {
                if (!counts[i]) continue;
                const lo = i === 0 ? '0' : EDGES[i - 1].toFixed(1);
                const hi = i === EDGES.length ? '∞' : EDGES[i].toFixed(1);
                parts.push(`${lo}-${hi}x ${((counts[i] / n) * 100).toFixed(0)}%`);
            }
            return `object size vs median (n=${n}): ${parts.join(', ')}  [rejected above 1.3x]`;
        },

        /** Compact props for analytics: the share in each bin, plus the sample size. */
        props(prefix = 'size') {
            if (!n) return {};
            return {
                [`${prefix}_n`]: n,
                [`${prefix}_bins`]: Array.from(counts).join(','),
            };
        },
    };
}

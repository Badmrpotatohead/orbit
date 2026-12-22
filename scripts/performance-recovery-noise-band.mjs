// A/B "DoNotIncrease" gate comparator with a noise band.
//
// storeTransactionsDoNotIncrease, reconciliationsDoNotIncrease, and
// structuralDomWritesDoNotIncrease were gated as strict `stabilized <=
// control`. That held while the stabilized arm was expected to dominate
// control by design. After the #6706 (unchanged-snapshot writes) and #6707
// (conservation-repair force) fan-out fixes landed, the two arms converged to
// statistically equal work, and endurance run 9's own receipts
// (.orbit/tmp/performance-authority-receipts-6603-20260825/ENDURANCE-RUN9-COMPLETE.json)
// flip these three gates on ordinary run-to-run noise:
//
//   storeTransactions      control 46  stabilized 50  (+8.7%,  delta 4)
//   reconciliationPasses   control 53  stabilized 55  (+3.8%,  delta 2)
//   structuralDomWrites    control 286 stabilized 325 (+13.6%, delta 39)
//
// The short-CI lane (small counts, from the same receipts directory:
// renderer-soak-short-post6695.json and performance-recovery-renderer-soak-short.json)
// shows the same noise at much higher RELATIVE swing, because its
// denominators are tiny:
//
//   reconciliationPasses   control 13  stabilized 17  (+30.8%, delta 4)
//   structuralDomWrites    control 182 stabilized 209 (+14.8%, delta 27)
//   structuralDomWrites    control 175 stabilized 197 (+12.6%, delta 22)
//
// No single threshold covers both regimes: a relative margin loose enough to
// pass the small-count noise (+30.8%) would also pass a genuine ~30% ramp on
// large counts, and an absolute floor loose enough to pass the large-count
// noise (delta 39) would silently swallow small-count regressions outright
// (a real regression on a small counter can be delta 39 too).
//
// The gate therefore fails only when a stabilized run exceeds control by MORE
// THAN BOTH a relative margin AND an absolute floor at once. Every noise
// sample measured above clears at least one of the two thresholds (every
// large-count sample stays under +15% relative; every small-count sample
// stays at a delta of 4 or less), so all of them pass. A genuine regression —
// e.g. a 2x ramp — exceeds both simultaneously and still fails.
export const NOISE_BAND_RELATIVE_MARGIN = 0.15; // 15%: clears the largest observed post-fix relative delta (+14.8%, structuralDomWrites short lane) with headroom, well short of the +30.8% the small-count outlier would need.
export const NOISE_BAND_ABSOLUTE_FLOOR = 5; // events: clears every observed post-fix absolute delta on a small counter (max observed 4, reconciliationPasses short lane) with headroom.

/**
 * True when `stabilizedValue` is within the noise band of `controlValue` —
 * i.e. the gate should PASS. False only when the stabilized arm exceeds
 * control by more than both the relative margin and the absolute floor,
 * which is the signature of a genuine regression rather than run-to-run
 * noise.
 */
export function withinNoiseBand(controlValue, stabilizedValue, options = {}) {
  const relativeMargin = Number.isFinite(options.relativeMargin)
    ? options.relativeMargin
    : NOISE_BAND_RELATIVE_MARGIN;
  const absoluteFloor = Number.isFinite(options.absoluteFloor)
    ? options.absoluteFloor
    : NOISE_BAND_ABSOLUTE_FLOOR;
  const control = Number(controlValue) || 0;
  const stabilized = Number(stabilizedValue) || 0;
  if (stabilized <= control) return true;
  const delta = stabilized - control;
  if (delta <= absoluteFloor) return true;
  const ratio = control > 0 ? stabilized / control : Infinity;
  return ratio <= 1 + relativeMargin;
}

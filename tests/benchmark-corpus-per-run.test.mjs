// Community comparisons are against single runs (one corpus row per run), so a
// config with N runs must be represented by its median run — never by the
// verdict's sums/maxima/majority votes across runs.
import test from 'node:test';
import assert from 'node:assert/strict';

import { perRunMedians } from '../src/benchmark-runresult.js';
import { mergeReviewEvaluationIntoRunResults } from '../src/benchmark-review.js';

test('per-run medians use single-run values, not the config totals', () => {
  const dets = [
    { timeS: 10, imputedUSD: 0.03, memtrace: { blastRadius: 9, dups: 0 } },
    { timeS: 4, imputedUSD: 0.01, memtrace: { blastRadius: 2, dups: 1 } },
    { timeS: 6, imputedUSD: 0.02, memtrace: { blastRadius: 3, dups: 0 } },
  ];
  assert.deepEqual(perRunMedians(dets), {
    sampleSize: 3,
    timeS: 6,
    costUSD: 0.02,
    // footRaw 5, 3, 9 -> median run is blast 2 + dups 1*3 = 5, reported as its own integer pair.
    footprint: { blastRadius: 2, dups: 1 },
  });
});

test('even run counts average time/cost but keep a real run for footprint', () => {
  const result = perRunMedians([
    { timeS: 2, costUSD: 0.01, memtrace: { blastRadius: 1, dups: 0 } },
    { timeS: 4, costUSD: 0.03, memtrace: { blastRadius: 5, dups: 0 } },
  ]);
  assert.equal(result.timeS, 3);
  assert.equal(result.costUSD, 0.02);
  assert.deepEqual(result.footprint, { blastRadius: 1, dups: 0 }, 'lower median, never a fractional blend');
});

test('missing data stays missing', () => {
  assert.deepEqual(perRunMedians([{ timeS: 0 }, {}]), { sampleSize: 2, timeS: null, costUSD: null, footprint: null });
});

test('reviewed results carry per-run completeness and quality medians', () => {
  const card = (runId, statuses, quality) => ({
    runId, quality, goals: statuses.map((status, index) => ({ index, status })),
  });
  const [merged] = mergeReviewEvaluationIntoRunResults({
    results: [{ id: 'A', det: {} }],
    runs: [{ id: 1, configLabel: 'A' }, { id: 2, configLabel: 'A' }, { id: 3, configLabel: 'A' }],
    reviews: [
      { runId: 1, scorecard: card(1, ['full', 'full'], 90) },
      { runId: 2, scorecard: card(2, ['full', 'missed'], 70) },
      { runId: 3, scorecard: card(3, ['missed', 'missed'], 40) },
    ],
    evaluation: { synthesis: '', disputes: [] },
    job: { goals: ['g1', 'g2'] },
  });
  // Per run: 1.0, 0.5, 0.0 -> median 0.5. The majority-vote goalDetail would
  // call goal 1 verified (2 of 3 full) and goal 2 not: 1/2 by coincidence here,
  // but it is a config-level verdict, which is why it is not what is sent.
  assert.deepEqual(merged.reviewPerRun, { sampleSize: 3, completeness: 0.5, quality: 70 });
});

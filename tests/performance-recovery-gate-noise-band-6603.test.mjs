import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  NOISE_BAND_ABSOLUTE_FLOOR,
  NOISE_BAND_RELATIVE_MARGIN,
  withinNoiseBand,
} from '../scripts/performance-recovery-noise-band.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const soakSource = readFileSync(path.join(root, 'scripts', 'performance-recovery-renderer-soak.mjs'), 'utf8');

test('Prompt #6603 A/B gates: equal counts pass', () => {
  assert.equal(withinNoiseBand(50, 50), true);
  assert.equal(withinNoiseBand(0, 0), true);
  // A stabilized arm doing strictly less work than control is never a
  // regression, regardless of margin/floor.
  assert.equal(withinNoiseBand(50, 10), true);
});

test('Prompt #6603 A/B gates: inside the relative-margin band passes', () => {
  // delta 10 clears the 5-event absolute floor, so this exercises the
  // relative margin specifically: +10% is inside the 15% band.
  assert.equal(withinNoiseBand(100, 110), true);
  assert.equal(withinNoiseBand(100, 100 * (1 + NOISE_BAND_RELATIVE_MARGIN)), true);
});

test('Prompt #6603 A/B gates: beyond the band fails', () => {
  // delta 20 clears the absolute floor, and +20% clears the 15% relative
  // margin -- a real regression, not noise.
  assert.equal(withinNoiseBand(100, 120), false);
  assert.equal(withinNoiseBand(100, 100 * (1 + NOISE_BAND_RELATIVE_MARGIN) + 1), false);
});

test('Prompt #6603 A/B gates: a genuine ramp still fails', () => {
  // Stabilized doing 2x the work of control on a mid-size counter: far
  // outside both the relative margin and the absolute floor.
  assert.equal(withinNoiseBand(50, 100), false);
  // The measured run-9 shape, replayed at 2x to prove the gate is not just
  // permissive by construction.
  assert.equal(withinNoiseBand(46, 92), false);
  assert.equal(withinNoiseBand(286, 572), false);
});

test('Prompt #6603 A/B gates: small-count absolute floor never fails on a handful of events', () => {
  // The measured run-9 storeTransactions shape: 46 -> 50, delta 4.
  assert.equal(withinNoiseBand(46, 50), true);
  // The measured short-lane reconciliationPasses shape: 13 -> 17, delta 4,
  // +30.8% relative -- would fail a relative-only gate but the absolute
  // floor (a handful of events) correctly passes it.
  assert.equal(withinNoiseBand(13, 17), true);
  // One event past the floor (delta 6, +46% relative) clears both
  // thresholds -- no longer "a handful of events".
  assert.equal(withinNoiseBand(13, 13 + NOISE_BAND_ABSOLUTE_FLOOR + 1), false);
  // Right at the floor boundary.
  assert.equal(withinNoiseBand(10, 10 + NOISE_BAND_ABSOLUTE_FLOOR), true);
  assert.equal(withinNoiseBand(10, 10 + NOISE_BAND_ABSOLUTE_FLOOR + 1), false);
});

test('Prompt #6603 A/B gates: control of zero is handled without dividing by zero', () => {
  assert.equal(withinNoiseBand(0, NOISE_BAND_ABSOLUTE_FLOOR), true);
  assert.equal(withinNoiseBand(0, NOISE_BAND_ABSOLUTE_FLOOR + 1), false);
});

test('Prompt #6603 A/B gates: the three DoNotIncrease gates route through the noise-band comparator', () => {
  assert.match(soakSource, /import \{ withinNoiseBand \} from '\.\/performance-recovery-noise-band\.mjs';/);
  assert.match(soakSource, /storeTransactionsDoNotIncrease:\s*withinNoiseBand\(\s*control\.counters\.storeTransactions,\s*stabilized\.counters\.storeTransactions,\s*\)/);
  assert.match(soakSource, /reconciliationsDoNotIncrease:\s*withinNoiseBand\(\s*control\.counters\.reconciliationPasses,\s*stabilized\.counters\.reconciliationPasses,\s*\)/);
  assert.match(soakSource, /structuralDomWritesDoNotIncrease:\s*withinNoiseBand\(\s*control\.counters\.structuralDomWritesObserved,\s*stabilized\.counters\.structuralDomWritesObserved,\s*\)/);
  // The raw counters stay reported (comparison.*) regardless of gate
  // pass/fail -- never silently dropped even though the gate is tuned, not
  // retired.
  assert.match(soakSource, /storeTransactions: \{ control: control\.counters\.storeTransactions, stabilized: stabilized\.counters\.storeTransactions \}/);
  assert.match(soakSource, /reconciliationPasses: \{ control: control\.counters\.reconciliationPasses, stabilized: stabilized\.counters\.reconciliationPasses \}/);
  assert.match(soakSource, /structuralDomWrites: \{ control: control\.counters\.structuralDomWritesObserved, stabilized: stabilized\.counters\.structuralDomWritesObserved \}/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOutlierPromptNumber } from './queue.js';

test('isOutlierPromptNumber flags cross-project leaks, leaves legit sequences alone', () => {
  // StudioAnchor Store at ~#39, drafted with Orbit's #2574 → outlier.
  assert.equal(isOutlierPromptNumber(2574, 39), true);
  assert.equal(isOutlierPromptNumber(2575, 40), true);

  // A genuinely high project (Orbit ~#2894) numbering normally → NOT an outlier.
  assert.equal(isOutlierPromptNumber(2895, 2895), false);
  assert.equal(isOutlierPromptNumber(2576, 2575), false);

  // Normal next / small gaps within threshold are fine.
  assert.equal(isOutlierPromptNumber(40, 39), false);
  assert.equal(isOutlierPromptNumber(139, 39), false); // 39 + 100 boundary, not over
  assert.equal(isOutlierPromptNumber(140, 39), true);  // just over the gap

  // Custom gap.
  assert.equal(isOutlierPromptNumber(500, 39, 500), false); // 39 + 500 = 539, not over
  assert.equal(isOutlierPromptNumber(541, 40, 500), true);  // 40 + 500 = 540, over

  // Guards.
  assert.equal(isOutlierPromptNumber(0, 39), false);
  assert.equal(isOutlierPromptNumber(39, 0), false);
  assert.equal(isOutlierPromptNumber(NaN, 39), false);
  assert.equal(isOutlierPromptNumber(2574, null), false);
});

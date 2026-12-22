import assert from 'node:assert/strict';
import test from 'node:test';

import finalizationLatchPublishLive5551 from './fixtures/finalization-latch-publish-live-5551.js';

test('finalization latch publish live fixture marks the expected publish state', () => {
  assert.equal(
    finalizationLatchPublishLive5551.marker,
    'finalization-latch-publish-live-5551',
  );
  assert.equal(finalizationLatchPublishLive5551.expectedPublishReached, true);
  assert.ok(Object.isFrozen(finalizationLatchPublishLive5551));
});

import assert from 'node:assert/strict';
import test from 'node:test';

import finalizationLatchPublishLive5551Retry from './fixtures/finalization-latch-publish-live-5551-retry.js';

test('finalization latch publish live retry fixture marks the expected publish state', () => {
  assert.equal(
    finalizationLatchPublishLive5551Retry.marker,
    'finalization-latch-publish-live-5551-retry',
  );
  assert.equal(finalizationLatchPublishLive5551Retry.expectedPublishReached, true);
  assert.ok(Object.isFrozen(finalizationLatchPublishLive5551Retry));
});

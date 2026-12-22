import assert from 'node:assert/strict';
import test from 'node:test';

import finalizationTraceLiveProbe5549 from './fixtures/finalization-trace-live-probe-5549.js';

test('finalization trace live probe fixture identifies its real live purpose', () => {
  assert.equal(
    finalizationTraceLiveProbe5549.marker,
    'finalization-trace-live-probe-5549',
  );
  assert.equal(
    finalizationTraceLiveProbe5549.purpose,
    'Describes the real live finalization trace probe.',
  );
  assert.ok(Object.isFrozen(finalizationTraceLiveProbe5549));
});

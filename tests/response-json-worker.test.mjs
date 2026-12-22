import assert from 'node:assert/strict';
import test from 'node:test';

import {
  resetResponseJsonWorkerForTests,
  serializeResponseJsonOffThread,
} from '../src/response-json-worker-client.js';

test('response JSON worker returns canonical UTF-8 bytes without main-thread stringify', async (t) => {
  t.after(() => resetResponseJsonWorkerForTests());
  const response = {
    entries: Array.from({ length: 200 }, (_, index) => ({
      number: String(index + 1),
      notes: `summary-${index}-${'x'.repeat(2048)}`,
    })),
  };
  const bytes = await serializeResponseJsonOffThread(response);
  assert.ok(Buffer.isBuffer(bytes));
  assert.deepEqual(JSON.parse(bytes), response);
});

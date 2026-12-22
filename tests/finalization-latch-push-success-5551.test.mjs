import assert from "node:assert/strict";
import test from "node:test";

import fixture from "./fixtures/finalization-latch-push-success-5551.js";

test("finalization latch push-success fixture preserves its publish contract", () => {
  assert.equal(fixture.marker, "finalization-latch-push-success-5551");
  assert.equal(fixture.publishExpected, true);
  assert.equal(Object.isFrozen(fixture), true);
});

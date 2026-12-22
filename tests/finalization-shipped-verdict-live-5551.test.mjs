import assert from "node:assert/strict";
import test from "node:test";

import fixture from "./fixtures/finalization-shipped-verdict-live-5551.js";

test("finalization shipped-verdict fixture preserves its live contract", () => {
  assert.equal(fixture.marker, "finalization-shipped-verdict-live-5551");
  assert.equal(fixture.expectedVerdict, "shipped");
  assert.equal(Object.isFrozen(fixture), true);
});

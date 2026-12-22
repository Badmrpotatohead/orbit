import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  computeContextMeter,
  createHandoffTriggerState,
  evaluateHandoffTrigger,
  reArmAfterNotNow,
} from '../src/agent-sessions/handoff-trigger.js';

function controlsWithUsage({ used, windowTokens, model = 'claude-x' }) {
  return {
    model,
    context: { consumedTokens: used },
    declaredContextLimit: windowTokens ? { label: model, tokens: windowTokens } : null,
    contextLimit: windowTokens || null,
  };
}

test('computeContextMeter reports unmeasured for a PTY (non-structured) Session', () => {
  const meter = computeContextMeter(controlsWithUsage({ used: 5000, windowTokens: 200000 }), { structured: false });
  assert.deepEqual(meter, { used: null, window: null, pct: null, measured: false });
});

test('computeContextMeter reports used/window/pct only once the agent has declared a window', () => {
  const noWindow = computeContextMeter(controlsWithUsage({ used: 5000, windowTokens: 0 }), { structured: true });
  assert.equal(noWindow.measured, true);
  assert.equal(noWindow.used, 5000);
  assert.equal(noWindow.window, null);
  assert.equal(noWindow.pct, null);

  const withWindow = computeContextMeter(controlsWithUsage({ used: 160000, windowTokens: 200000 }), { structured: true });
  assert.equal(withWindow.window, 200000);
  assert.equal(withWindow.pct, 0.8);
});

test('computeContextMeter never invents a static context-window fallback', () => {
  // This file's own source is asserted here, in addition to the behavioural test above,
  // because a numeric literal fallback would still produce a plausible-looking pct and
  // could slip past behavioural coverage alone. Mirrors the same invariant already
  // codified for the dashboard meter in tests/agent-sessions-session-controls-7076.test.mjs.
  const source = readFileSync(new URL('../src/agent-sessions/handoff-trigger.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /window\s*=\s*measured\s*\?\s*\(?\s*contextLimitFor\(sessionControls\)\s*\|\|\s*\d/);
  assert.doesNotMatch(source, /\b(200_?000|1_?000_?000)\b/);
});

test('evaluateHandoffTrigger does not fire below the armed threshold', () => {
  const state = createHandoffTriggerState(80);
  const meter = { measured: true, pct: 0.79 };
  const result = evaluateHandoffTrigger(state, meter);
  assert.equal(result.fire, false);
  assert.equal(result.nextState, state);
});

test('evaluateHandoffTrigger fires once at the armed threshold and disarms', () => {
  const state = createHandoffTriggerState(80);
  const fired = evaluateHandoffTrigger(state, { measured: true, pct: 0.82 });
  assert.equal(fired.fire, true);
  assert.equal(fired.thresholdPct, 80);
  assert.equal(fired.nextState.armedThresholdPct, null);

  // Disarmed: the same or higher pct on the next turn does not fire again.
  const again = evaluateHandoffTrigger(fired.nextState, { measured: true, pct: 0.85 });
  assert.equal(again.fire, false);
});

test('evaluateHandoffTrigger never fires for an unmeasured (PTY) Session', () => {
  const state = createHandoffTriggerState(80);
  const result = evaluateHandoffTrigger(state, { measured: false, pct: 0.95 });
  assert.equal(result.fire, false);
});

test('evaluateHandoffTrigger never fires while pct is unknown (no declared window)', () => {
  const state = createHandoffTriggerState(80);
  const result = evaluateHandoffTrigger(state, { measured: true, pct: null });
  assert.equal(result.fire, false);
});

test('"Not now" re-arms at the fixed 90% tier regardless of the configured threshold', () => {
  const disarmed = { armedThresholdPct: null };
  assert.equal(reArmAfterNotNow(disarmed).armedThresholdPct, 90);

  // Re-arming an already-90-or-above state never lowers it.
  assert.equal(reArmAfterNotNow({ armedThresholdPct: 90 }).armedThresholdPct, 90);
});

test('the full lifecycle: fires at the configured threshold, "Not now" re-arms at 90, fires once more, then stays disarmed', () => {
  let state = createHandoffTriggerState(80);

  let result = evaluateHandoffTrigger(state, { measured: true, pct: 0.81 });
  assert.equal(result.fire, true);
  assert.equal(result.thresholdPct, 80);
  state = result.nextState;

  // User clicked "Not now".
  state = reArmAfterNotNow(state);
  assert.equal(state.armedThresholdPct, 90);

  // Not yet at 90 — no fire.
  result = evaluateHandoffTrigger(state, { measured: true, pct: 0.85 });
  assert.equal(result.fire, false);
  state = result.nextState;

  // Crosses 90 — fires once more.
  result = evaluateHandoffTrigger(state, { measured: true, pct: 0.91 });
  assert.equal(result.fire, true);
  assert.equal(result.thresholdPct, 90);
  state = result.nextState;
  assert.equal(state.armedThresholdPct, null);
});

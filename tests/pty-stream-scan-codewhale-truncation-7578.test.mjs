import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import {
  CODEWHALE_TRUNCATION_CONTINUATION_LIMIT,
  PTY_SCAN_OVERLAP_BYTES,
  createIncrementalPtyScanner,
  detectInteractivePrompt,
} from '../src/pty-stream-scan-core.js';

// Prompt #7578. Both wordings were measured 2026-09-16 on codewhale +
// deepseek-flash PTY runs: orbit #7572 (q12224) hit it once, #7570 (q12215)
// twice. Thinking tokens count against the same per-response budget, so the
// continuation also names that.
const TRUNCATION_NOTICE = 'Turn failed: Model output truncated: provider stop reason `length`; no complete response or tool call was accepted.';
const INCOMPLETE_NOTICE = 'result: Not executed: the provider ended the model response incompletely (`length`)';
const LABEL = 'codewhale-turn-truncated';

const continuations = (events) => events.filter((event) => event.type === 'marker'
  && event.metadata?.kind === 'interactive_prompt'
  && event.metadata?.label === LABEL);

const raisedReasons = (events) => events.filter((event) => event.type === 'marker'
  && event.metadata?.kind === 'question'
  && event.metadata?.source === LABEL);

// Push enough filler that the previous failure text leaves the 4KB scanned
// window. Re-arming the once-per-failure latch requires exactly that: the
// failure has scrolled away, so whatever matches next is a NEW failure.
function flushFailureText(scanner, seq) {
  scanner.push(`lull-one-${'y'.repeat(PTY_SCAN_OVERLAP_BYTES + 1024)}`, seq);
  scanner.push(`lull-two-${'z'.repeat(PTY_SCAN_OVERLAP_BYTES + 1024)}`, seq + 1);
  return seq + 2;
}

test('the rule answers both measured wordings for the codewhale runner', () => {
  for (const text of [TRUNCATION_NOTICE, INCOMPLETE_NOTICE]) {
    const match = detectInteractivePrompt(text, { runner: 'codewhale' });
    assert.ok(match, `the rule must match: ${text}`);
    assert.equal(match.label, LABEL);
    assert.equal(match.once, false, 'a later failure in the same run may still be answered');
    assert.equal(match.trusted, false);
    assert.equal(match.action, null);
    assert.match(match.response, /output limit/i);
    assert.match(match.response, /continue from exactly where you stopped/i);
    assert.match(match.response, /keep reasoning brief/i);
    assert.match(match.response, /several smaller edits/i);
    assert.ok(match.response.endsWith('\r'), 'a bare CR submits the typed line in the TUI');
  }
});

test('the rule is scoped to codewhale and never fires on unrelated "failed" text', () => {
  for (const runner of ['claude', 'codex', 'antigravity', '']) {
    assert.equal(detectInteractivePrompt(TRUNCATION_NOTICE, { runner }), null, `runner "${runner}" must not match`);
    assert.equal(detectInteractivePrompt(INCOMPLETE_NOTICE, { runner }), null, `runner "${runner}" must not match`);
  }
  assert.equal(detectInteractivePrompt(TRUNCATION_NOTICE), null,
    'a caller that passes no runner (the permission canary) must never match a runner-scoped rule');
  assert.equal(detectInteractivePrompt('step 2 failed: disk full', { runner: 'codewhale' }), null);
  assert.equal(detectInteractivePrompt('Turn failed: Model refused to answer.', { runner: 'codewhale' }), null);
  assert.equal(detectInteractivePrompt('the model response was incomplete', { runner: 'codewhale' }), null);
});

test('one failure produces exactly one continuation and repeated scans do not re-send', () => {
  const scanner = createIncrementalPtyScanner({ sessionId: 'trunc-repaint', agentLabel: 'codewhale' });
  const first = scanner.push(TRUNCATION_NOTICE, 1);
  assert.equal(continuations(first).length, 1);
  assert.equal(continuations(first)[0].metadata.response, detectInteractivePrompt(TRUNCATION_NOTICE, { runner: 'codewhale' }).response);

  // The TUI repaints the same failure on every later frame. Each repaint is a
  // fresh scan of the same bytes and must not type a second continuation.
  for (const seq of [2, 3, 4]) {
    const events = scanner.push(`${TRUNCATION_NOTICE}\n`, seq);
    assert.equal(continuations(events).length, 0, 'the same failure must not be answered twice');
    assert.equal(raisedReasons(events).length, 0);
  }

  // The notice on its own line reaches the per-line pass as well as the window
  // pass; only one of them may write.
  const lineScanner = createIncrementalPtyScanner({ sessionId: 'trunc-line', agentLabel: 'codewhale' });
  assert.equal(continuations(lineScanner.push(`${TRUNCATION_NOTICE}\n`, 1)).length, 1);
});

test('a second truncation continues, and the next one is capped into a named Needs You reason', () => {
  const scanner = createIncrementalPtyScanner({ sessionId: 'trunc-cap', agentLabel: 'codewhale' });

  assert.equal(continuations(scanner.push(TRUNCATION_NOTICE, 1)).length, 1);

  let seq = flushFailureText(scanner, 2);
  const second = scanner.push(INCOMPLETE_NOTICE, seq++);
  assert.equal(continuations(second).length, 1,
    'N=2 covers the worst measured run, which had two truncations');

  seq = flushFailureText(scanner, seq);
  const third = scanner.push(TRUNCATION_NOTICE, seq);
  assert.equal(continuations(third).length, 0, 'past the cap Orbit must stop writing to the session');
  const raised = raisedReasons(third);
  assert.equal(raised.length, 1, 'the idle run must be handed to the operator instead');
  assert.match(raised[0].metadata.question, /truncated by the provider per-response limit 3 times/i);
  assert.match(raised[0].metadata.question, /sent 2 automatic continuations \(limit 2\)/i);
  assert.match(raised[0].metadata.question, /send a continuation, or split the remaining work into smaller prompts/i);

  // Repeated frames of a capped failure must not raise the reason twice.
  assert.equal(raisedReasons(scanner.push(`${TRUNCATION_NOTICE}\n`, seq + 1)).length, 0);
});

test('re-fed recovery bytes never originate a continuation', () => {
  const scanner = createIncrementalPtyScanner({ sessionId: 'trunc-recovery', agentLabel: 'codewhale' });

  // A backpressure gap replay re-feeds bytes the scanner already saw.
  assert.equal(continuations(scanner.push(TRUNCATION_NOTICE, 1, { source: 'recovery' })).length, 0);
  assert.equal(raisedReasons(scanner.push(TRUNCATION_NOTICE, 2, { source: 'recovery' })).length, 0);

  // The replay must not have spent the budget either: the first LIVE
  // occurrence still gets its one continuation.
  assert.equal(continuations(scanner.push(TRUNCATION_NOTICE, 3)).length, 1);
});

test('the scanner never fires the rule for another runner', () => {
  for (const agentLabel of ['claude', 'codex', 'antigravity', '']) {
    const scanner = createIncrementalPtyScanner({ sessionId: `trunc-${agentLabel || 'none'}`, agentLabel });
    const events = scanner.push(`${TRUNCATION_NOTICE}\n`, 1);
    assert.equal(continuations(events).length, 0, `runner "${agentLabel}" must not be written to`);
    assert.equal(raisedReasons(events).length, 0, `runner "${agentLabel}" must not be parked`);
  }
});

test('detectInteractivePrompt keeps its five-key contract', () => {
  const match = detectInteractivePrompt(INCOMPLETE_NOTICE, { runner: 'codewhale' });
  assert.deepEqual(match, {
    response: match.response,
    label: LABEL,
    action: null,
    trusted: false,
    once: false,
  });
  assert.deepEqual(Object.keys(match).sort(), ['action', 'label', 'once', 'response', 'trusted']);
});

test('the cap is 2 and the measurement that set it sits beside the constant', () => {
  assert.equal(CODEWHALE_TRUNCATION_CONTINUATION_LIMIT, 2);
  const source = readFileSync(new URL('../src/pty-stream-scan-core.js', import.meta.url), 'utf8');
  const declaration = source.indexOf('export const CODEWHALE_TRUNCATION_CONTINUATION_LIMIT = 2;');
  assert.ok(declaration > -1, 'the cap must be an exported, named constant');
  const comment = source.slice(Math.max(0, declaration - 700), declaration);
  assert.match(comment, /Measured 2026/);
  assert.match(comment, /q12224/);
  assert.match(comment, /q12215/);
});

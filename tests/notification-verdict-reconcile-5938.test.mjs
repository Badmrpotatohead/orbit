// A corrected verdict must retract its failure notification (2026-07-30).
//
// The server raises a prompt-failure notification from its EXIT-TIME judgement,
// which is provisional. A run closed by the 3-minute idle reaper exits with
// signal 15, so the exit path reports "Process terminated by signal 15" — and
// finalization then resolves the same run to SHIPPED seconds later:
//
//   16:32:27  q170 claude exited code=0 signal=15   → notification raised
//   16:32:28  q170 terminal-reason state=SHIPPED    → verdict corrected
//
// state.reconcilePromptVerdict() already retracts on a success state, but it was
// only reachable from setPipelineItem() — a SINGLE-item setter used by targeted
// patches. The corrected state arrives through the reducer (POLL_SNAPSHOT /
// SSE_TRANSITION), which never calls it, so the retraction never ran.
//
// Store #46 and #47 both shipped with verified agent reports while the
// notification centre kept "failed — Process terminated by signal 15" for each,
// permanently. The card was right and the notification was wrong — for every
// long run the idle reaper closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pipeline = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const state = readFileSync(path.join(root, 'src/modules/state.js'), 'utf8');

function fn(src, name) {
  const m = new RegExp(`function ${name}\\s*\\(`).exec(src);
  assert.ok(m, `${name} must exist`);
  const open = src.indexOf('{', m.index);
  let depth = 1, i = open + 1;
  while (i < src.length && depth > 0) {
    const c = src[i++];
    if (c === '{') depth++; else if (c === '}') depth--;
  }
  return src.slice(m.index, i);
}

test('the reducer dispatch reconciles terminal notifications', () => {
  assert.match(
    pipeline,
    /_rpPipelineObserveTerminalItems\(observedItems, now\);\s*\n\s*_rpPipelineReconcileTerminalNotifications\(observedItems\);/,
    'the corrected verdict arrives through the reducer, so the retraction must run there',
  );
});

test('reconciliation is skipped for non-terminal rows and survives a throwing state', () => {
  const body = fn(pipeline, '_rpPipelineReconcileTerminalNotifications');
  assert.match(body, /isTerminalStatus\(item\.status\)/, 'only terminal rows carry a settled verdict');
  assert.match(body, /catch\b/, 'a notification failure must never break a render');
});

test('it resolves _dashState whether bare or on window', () => {
  const body = fn(pipeline, '_rpPipelineReconcileTerminalNotifications');
  assert.match(body, /typeof _dashState !== 'undefined'/);
  assert.match(body, /window\?\._dashState/);
});

// Placement matters: pipeline-placement-stability pins the ordering observer's
// body free of this concern, and folding it in there fails that tripwire.
test('the ordering observer stays free of notification concerns', () => {
  const body = fn(pipeline, '_rpPipelineObserveTerminalItems');
  assert.ok(!/verdict/i.test(body), 'the stable-sort observer must not take on verdict reconciliation');
  assert.ok(!/_reconcilePromptVerdictFromPipeline/.test(body));
});

test('a success state retracts, and a failure state still raises', () => {
  // An object method, not a function declaration — slice from its definition.
  const start = state.indexOf('reconcilePromptVerdict({');
  assert.ok(start > 0, 'reconcilePromptVerdict must exist on the state object');
  const src = state.slice(start, start + 1400);
  assert.match(
    src,
    /\['SHIPPED', 'COMPLETED', 'COMPLETE', 'PARTIAL', 'PARTIAL_AWAITING_LIVE_ACCEPTANCE'\]\.includes\(state\)/,
    'a corrected success verdict must dismiss the stale failure notification',
  );
  assert.match(src, /dismissPromptNotifications\(key\)/, 'retraction must actually dismiss');
  assert.match(src, /if \(state !== 'FAILED'\) return null;/, 'only FAILED may raise a new one');
});

// Both derive `queue:<id>` (else `prompt:<project>:<n>`). If they ever diverge,
// the raise and the retraction address different keys and the banner orphans.
test('both toast-key derivations stay identical in shape', () => {
  const dashboard = readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
  for (const [label, src] of [['dashboard', dashboard], ['state', state]]) {
    assert.match(src, /`queue:\$\{String\(queueRowId\)\.trim\(\)\}`/, `${label} must key on queue:<id>`);
  }
});

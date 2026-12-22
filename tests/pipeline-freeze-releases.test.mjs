// Pipeline freeze must not outlive the condition that raised it (2026-07-30).
//
// "I really hate how slow the ui is and how much it lies right now. it USED to
// be near instant."
//
// Freeze gates DOM reconciliation so a batch of approvals does not reshuffle
// under the cursor. It engaged at >= RP_FREEZE_THRESHOLD rows awaiting approval
// and then LATCHED: the only exits were a manual Refresh or a tab switch. One
// busy stretch therefore froze the pipeline for the rest of the session, long
// after the queue drained back to empty — cards sat stale indefinitely and the
// dashboard looked broken. Three parallel isolated runs claimed slots, ran,
// committed and finished in ~35s without ever rendering as running.
//
// The entry condition is a live measurement, so the exit must be one too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function extractFunction(name) {
  const m = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(src);
  assert.ok(m, `${name} must exist`);
  const open = src.indexOf('{', m.index);
  let depth = 1, i = open + 1, q = null, esc = false;
  while (i < src.length && depth > 0) {
    const c = src[i++];
    if (esc) { esc = false; continue; }
    if (q) { if (c === '\\') { esc = true; } else if (c === q) { q = null; } continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '{') depth++; else if (c === '}') depth--;
  }
  return src.slice(m.index, i);
}

// Build a scope holding the REAL _rpFreezeEvaluate / _rpFreezeThresholdCount /
// _rpFreezeIsActive source, with the surrounding module reduced to stubs.
function harness() {
  const body = `
    let _rpFreezeSticky = false;
    let _rpPipelineReconcilePending = false;
    let _rpPipelinePendingLaneMovements = new Map();
    let _rpPipelineData = [];
    const _rpFreezeWindowChangeKeys = new Set();
    const _rpFrozenPipelineSectionByRenderKey = new Map();
    const exits = [];
    const reconciles = [];
    const RP_FREEZE_THRESHOLD = 4;
    const RP_FREEZE_APPROVAL_STATUSES = new Set(['pending_approval', 'pending_review', 'awaiting_approval']);
    const RP_FREEZE_WAITING_STATUSES = new Set(['pending', 'waiting', 'staged', 'staged-approved']);
    const console = { log() {} };
    function _rpFreezeUpdateRefreshButton() {}
    function _rpPipelineScheduleReconcile(opts) { reconciles.push(opts); }
    ${extractFunction('_rpFreezeNormalizeStatus')}
    ${extractFunction('_rpFreezeThresholdCount')}
    ${extractFunction('_rpFreezeIsActive')}
    ${extractFunction('_rpFreezeExit')}
    ${extractFunction('_rpFreezeEvaluate')}
    return {
      evaluate: (items) => _rpFreezeEvaluate(items),
      isActive: () => _rpFreezeIsActive(),
      setPending: (v) => { _rpPipelineReconcilePending = v; },
      exits, reconciles,
    };
  `;
  // eslint-disable-next-line no-new-func
  return new Function(body)();
}

const awaiting = (n) => Array.from({ length: n }, (_, i) => ({ id: i, status: 'pending_approval' }));

test('freeze engages at the threshold and stays engaged while the batch is pending', () => {
  const h = harness();
  assert.equal(h.evaluate(awaiting(3)), false, 'three awaiting is below threshold');
  assert.equal(h.isActive(), false);
  assert.equal(h.evaluate(awaiting(4)), true, 'four awaiting engages freeze');
  assert.equal(h.isActive(), true);
  assert.equal(h.evaluate(awaiting(9)), true, 'stays engaged while still above threshold');
  assert.equal(h.evaluate(awaiting(4)), true, 'still engaged exactly at threshold');
});

// The regression. Before this, the flag latched and only a manual Refresh or a
// tab switch could clear it, so the pipeline stayed frozen with an empty queue.
test('freeze RELEASES on its own once the pending count falls back under the threshold', () => {
  const h = harness();
  h.evaluate(awaiting(6));
  assert.equal(h.isActive(), true);

  assert.equal(h.evaluate(awaiting(3)), false, 'dropping below the threshold must release');
  assert.equal(h.isActive(), false);

  assert.equal(h.evaluate([]), false, 'an empty pipeline is never frozen');
  assert.equal(h.isActive(), false);
});

test('releasing flushes work that was held while frozen', () => {
  const h = harness();
  h.evaluate(awaiting(5));
  h.setPending(true); // updates arrived and were deferred by the freeze gate
  h.evaluate(awaiting(1));
  assert.equal(h.isActive(), false);
  assert.deepEqual(
    h.reconciles.map((r) => r.reason),
    ['freeze-release'],
    'held updates must be reconciled the moment the freeze lifts',
  );
  assert.equal(h.reconciles[0].force, true);
});

test('running and terminal rows never engage the freeze — only approval/waiting do', () => {
  const h = harness();
  const busy = [
    { id: 1, status: 'running' }, { id: 2, status: 'running' }, { id: 3, status: 'running' },
    { id: 4, status: 'completed' }, { id: 5, status: 'failed' }, { id: 6, status: 'verifying' },
  ];
  assert.equal(h.evaluate(busy), false, 'six active-but-not-awaiting rows must stay live');
  assert.equal(h.isActive(), false);
});

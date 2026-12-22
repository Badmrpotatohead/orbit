// tests/single-authoritative-prompt-status.test.js
//
// #4676 — Single authoritative prompt status: a prompt's exposed status rides in
// THREE fields (status/displayStatus, finalState, terminalReason.state) that must
// NEVER contradict on any surface (projection/completion detail, /queue/all overlay).
//
// These traces reproduce the live 2026-07-06 payloads:
//   #4658 (row 8320) status=failed, tr=SHIPPED, commit_verified 1e397cf0 → COMPLETED
//   #4643 (row 8302) status=failed, tr=SHIPPED · 22eef38             → COMPLETED
//   #4644 (row 8303) status=failed, tr=SHIPPED · 1d20c99             → COMPLETED
//   #4659 (row 8321) status=launch_failed, tr=COMPLETED_UNVERIFIED   → FAILED (launch)
//   #4666 (row 8331) status=failed, tr=SHIPPED · 5c7ba99 (run-note)  → COMPLETED
// plus the guardrails: files-but-no-commit → PARTIAL; a chore/log-only commit never
// upgrades failed work.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveQueueFinalizationEvidence,
  reconcileTerminalReasonForDisplay,
  reconcileExposedStatusTriple,
  POSITIVE_TERMINAL_STATES,
  FAILURE_TERMINAL_STATES,
} from '../src/queue-finalization.js';
import { resolveTerminalStatusFromProjection } from '../src/routes/queue.js';
import { toViewEntry } from '../src/completion-projection.js';

// ── Contradiction detector: the invariant every surface must satisfy ──────────
// A single payload must never pair a completed headline with a failure finalState/
// reason, nor a failed headline with a positive finalState/reason.
function assertNoContradiction(triple, label) {
  const status = String(triple.status || '').toLowerCase();
  const fs = triple.finalState ? String(triple.finalState).toUpperCase() : null;
  const trState = triple.terminalReason?.state ? String(triple.terminalReason.state).toUpperCase() : null;
  const display = status === 'launch_failed' ? 'failed' : status;
  if (display === 'completed') {
    if (fs) assert.ok(!FAILURE_TERMINAL_STATES.has(fs), `${label}: completed must not carry failure finalState ${fs}`);
    if (trState) assert.ok(!FAILURE_TERMINAL_STATES.has(trState), `${label}: completed must not carry failure reason ${trState}`);
  }
  if (display === 'failed') {
    if (fs) assert.ok(!POSITIVE_TERMINAL_STATES.has(fs), `${label}: failed must not carry positive finalState ${fs}`);
    if (trState) assert.ok(!POSITIVE_TERMINAL_STATES.has(trState), `${label}: failed must not carry positive reason ${trState}`);
  }
}

// Simulate the projection-cache enrich step (#4676): a persisted SHIPPED verdict
// promotes to a consistent completed triple.
function enrichLikeProjectionCache(entry, persistedReason) {
  const reasonIsShipped = String(persistedReason.state || '').toUpperCase() === 'SHIPPED';
  const normalized = resolveQueueFinalizationEvidence({
    row: entry,
    status: entry.status,
    terminalReason: persistedReason,
    commit: entry.commit || null,
    commitRecord: { shortHash: entry.shortCommit || null, message: entry.description || '' },
    expectedOutcome: entry.expectedOutcome || 'commit',
    hasImplementationCommit: entry.hasImplementationCommit === true || reasonIsShipped,
    evidenceSource: 'projection-cache-terminal-reason',
    source: 'projection-cache',
  });
  const out = { ...entry, status: normalized.status, finalState: normalized.finalState, terminalReason: normalized.terminalReason };
  if (normalized.finalState === 'SHIPPED') out.status = 'completed';
  return out;
}

// ── #4658 / #4643 / #4644 / #4666 — SHIPPED reason over a failed row → COMPLETED ─

for (const fx of [
  { n: '4658', row: 8320, commit: '1e397cf0', reason: { state: 'SHIPPED', headline: 'Shipped · 1e397cf', evidence: { commit: '1e397cf0' } }, expected_outcome: 'commit' },
  { n: '4643', row: 8302, commit: '22eef38e', reason: { state: 'SHIPPED', headline: 'Shipped · 22eef38', evidence: { commit: '22eef38ed3bb7fde46d9fa2632c37e73152e8793' } }, expected_outcome: 'commit' },
  { n: '4644', row: 8303, commit: '1d20c990', reason: { state: 'SHIPPED', headline: 'Shipped · 1d20c99', evidence: { commit: '1d20c990b4d6dd4e9add99ccca5ce2b8267a967c' } }, expected_outcome: 'file_write' },
  { n: '4666', row: 8331, commit: '5c7ba998', reason: { state: 'SHIPPED', headline: 'Shipped · 5c7ba99', evidence: { commit: '5c7ba998ca7b96c169ba7784c92a22ca4ec606a4' } }, expected_outcome: 'file_write' },
]) {
  test(`#${fx.n}: failed row + SHIPPED terminal_reason renders COMPLETED with a consistent triple`, () => {
    const entry = {
      number: fx.n,
      queueRowId: fx.row,
      status: 'failed',           // the stale row status
      finalState: 'FAILED',       // the stale finalState from a prior resolve
      commit: fx.commit,
      shortCommit: fx.commit,
      expectedOutcome: fx.expected_outcome,
      description: `#${fx.n} — work`,
    };
    const enriched = enrichLikeProjectionCache(entry, fx.reason);
    assert.strictEqual(enriched.status, 'completed', `#${fx.n} must render COMPLETED`);
    assert.strictEqual(enriched.finalState, 'SHIPPED', `#${fx.n} finalState must be SHIPPED, not the stale FAILED`);
    assert.strictEqual(enriched.terminalReason.state, 'SHIPPED');
    assertNoContradiction(enriched, `#${fx.n} enriched`);

    // /queue/all overlay: the projection entry promotes the queue item, carrying the
    // reconciled terminal fields.
    const item = { status: 'failed', finalState: 'FAILED', project: 'orbit', promptNumber: fx.n, promptNumberParsed: true };
    const override = resolveTerminalStatusFromProjection(item, enriched);
    assert.ok(override, `#${fx.n} projection must promote the queue item`);
    Object.assign(item, override);
    const t = reconcileExposedStatusTriple(item);
    item.finalState = t.finalState;
    item.terminalReason = t.terminalReason;
    assert.strictEqual(item.status, 'completed');
    assertNoContradiction(item, `#${fx.n} /queue/all item`);
  });
}

test('#4658/#4643: History view honours an already-SHIPPED enriched queue-stub (expected_outcome=commit)', () => {
  // Post-enrich queue-stub entry: expected a commit, row was stale-failed, but the
  // persisted verdict + cache enrich resolved it to SHIPPED. toViewEntry must NOT
  // re-demote it to Failed just because hasImplementationCommit isn't flagged.
  const view = toViewEntry({
    number: '4658',
    description: '#4658 — implementation',
    status: 'completed',
    finalState: 'SHIPPED',
    commit: '1e397cf0',
    shortCommit: '1e397cf0',
    source: 'queue-stub',
    expectedOutcome: 'commit',
    terminalReason: { state: 'SHIPPED', headline: 'Shipped · 1e397cf', evidence: { commit: '1e397cf0' } },
  });
  assert.match(view.status, /Shipped/, 'a resolved-SHIPPED entry must render Shipped in History, not Failed');
  assert.strictEqual(view.finalState, 'SHIPPED');
  assert.strictEqual(view.terminalReason.state, 'SHIPPED');
  assertNoContradiction(
    { status: 'completed', finalState: view.finalState, terminalReason: view.terminalReason },
    '#4658 view',
  );
});

// ── #4659 — launch_failed row with a stray COMPLETED_UNVERIFIED reason → FAILED ─

test('#4659: launch_failed row is authoritative and stays FAILED, never completed/unverified', () => {
  const resolved = resolveQueueFinalizationEvidence({
    row: {
      id: 8321,
      status: 'launch_failed',
      prompt_number: '4659',
      expected_outcome: 'none',
      launch_state: 'terminal',
      terminal_reason: JSON.stringify({ state: 'COMPLETED_UNVERIFIED', headline: 'Completed unverified — no artifact expected' }),
    },
    status: 'launch_failed',
    terminalReason: { state: 'COMPLETED_UNVERIFIED', headline: 'Completed unverified — no artifact expected' },
    expectedOutcome: 'none',
    hasImplementationCommit: false,
    evidenceSource: 'queue-terminal-row',
  });
  assert.strictEqual(resolved.finalState, 'LAUNCH_NOT_ACCEPTED');
  assert.strictEqual(resolved.displayStatus, 'failed');
  assert.strictEqual(resolved.status, 'launch_failed');
  assert.strictEqual(resolved.terminalReason.state, 'LAUNCH_NOT_ACCEPTED');
  assertNoContradiction(
    { status: resolved.displayStatus, finalState: resolved.finalState, terminalReason: resolved.terminalReason },
    '#4659',
  );
});

// ── Guardrails from the evidence-precedence table ─────────────────────────────

test('files-but-no-commit (expected commit) renders as a failure family, not completed', () => {
  const resolved = resolveQueueFinalizationEvidence({
    row: { id: 9001, status: 'completed', prompt_number: '9001', expected_outcome: 'commit' },
    status: 'completed',
    terminalReason: { state: 'WORK_NOT_COMMITTED', headline: 'Wrote 2 files, never committed' },
    expectedOutcome: 'commit',
    hasImplementationCommit: false,
  });
  assert.strictEqual(resolved.displayStatus, 'failed');
  assert.strictEqual(resolved.finalState, 'WORK_NOT_COMMITTED');
  assertNoContradiction(
    { status: resolved.displayStatus, finalState: resolved.finalState, terminalReason: resolved.terminalReason },
    'work-not-committed',
  );
});

test('a failed row with no positive evidence never gets upgraded off a chore/log-only commit', () => {
  // The projection entry for a genuinely-failed prompt (status failed, no SHIPPED
  // verdict) must not promote even if a bookkeeping commit is associated.
  const item = { status: 'failed', finalState: 'FAILED', project: 'orbit', promptNumber: '9002', promptNumberParsed: true };
  const projectionEntry = { number: '9002', status: 'failed', finalState: 'FAILED', commit: 'deadbeef' };
  assert.strictEqual(resolveTerminalStatusFromProjection(item, projectionEntry), null, 'a failed projection entry must not upgrade the row');
});

// ── reconcileTerminalReasonForDisplay: the low-level authority ─────────────────

test('reconcileTerminalReasonForDisplay: failed headline replaces a stale SHIPPED reason', () => {
  const out = reconcileTerminalReasonForDisplay('failed', { state: 'SHIPPED', headline: 'Shipped · abc' });
  assert.strictEqual(out.state, 'WORK_NOT_COMMITTED');
});

test('reconcileTerminalReasonForDisplay: completed headline replaces a stale failure reason', () => {
  const out = reconcileTerminalReasonForDisplay('completed', { state: 'WORK_NOT_COMMITTED' }, { commit: '1e397cf0abcd' });
  assert.strictEqual(out.state, 'SHIPPED');
  assert.match(out.headline, /1e397cf0/);
});

test('reconcileTerminalReasonForDisplay: leaves an already-consistent reason untouched', () => {
  const reason = { state: 'SHIPPED', headline: 'Shipped · abc' };
  assert.strictEqual(reconcileTerminalReasonForDisplay('completed', reason), reason);
});

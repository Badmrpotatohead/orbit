// tests/ghost-ship-terminal-truth.test.js
//
// #3982 — Terminal-state truth: a dead/no-commit run must never render "✅ Shipped",
// and a run rescued by a cross-provider fallback (#3980) must render loudly as
// "Shipped via fallback". These traces exercise the projection end-to-end
// (buildProjection → toViewEntry) plus the classify/display helpers.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildProjection,
  toViewEntry,
  classifyNotShipped,
  statusToDisplay,
} from '../src/completion-projection.js';

function commit(hash, message, committedAt = '2026-06-22T00:00:00Z') {
  return { hash, shortHash: hash.slice(0, 8), message, committedAt };
}

function viewFor(number, { commits = [], promptRows = [] }) {
  const entries = buildProjection({ commits, promptRows, slug: 'orbit' });
  const entry = entries.find(e => String(e.number) === String(number));
  return entry ? toViewEntry(entry) : null;
}

// ── statusToDisplay: the new terminal kinds never read as a ship ──────────────

test('statusToDisplay: stalled-no-commit + failed-retried render FAILED, never Shipped', () => {
  assert.match(statusToDisplay('stalled-no-commit'), /Failed/);
  assert.doesNotMatch(statusToDisplay('stalled-no-commit'), /Shipped/);
  assert.match(statusToDisplay('failed-retried'), /Failed/);
  assert.doesNotMatch(statusToDisplay('failed-retried'), /Shipped/);
});

// ── classifyNotShipped: reason-state + legacy ghost mapping ───────────────────

test('classifyNotShipped: STALLED_NO_COMMIT / FAILED_RETRIED / completed-ghost', () => {
  assert.strictEqual(
    classifyNotShipped({ status: 'failed', terminalReason: { state: 'STALLED_NO_COMMIT' } }),
    'stalled-no-commit',
  );
  assert.strictEqual(
    classifyNotShipped({ status: 'failed', terminalReason: { state: 'FAILED_RETRIED' } }),
    'failed-retried',
  );
  // Legacy/report ghost: a row stamped 'completed' that reaches the DB-only branch
  // (no git commit) never actually shipped.
  assert.strictEqual(classifyNotShipped({ status: 'completed', terminalReason: null }), 'stalled-no-commit');
});

// ── Trace 1: dead run, no commit → renders FAILED (the ghost is gone) ─────────

test('TRACE: a dead + no-commit run renders FAILED, not Shipped', () => {
  const promptRows = [
    {
      id: 1,
      prompt_number: '5000',
      status: 'failed',
      terminal_reason: JSON.stringify({ state: 'STALLED_NO_COMMIT', headline: 'no commit landed' }),
      content: '#5000 — a run that died without committing',
      metadata: '{}',
    },
  ];
  // No commit tagged #5000 anywhere.
  const view = viewFor('5000', { commits: [commit('aaaa1111', 'chore: unrelated')], promptRows });
  assert.ok(view, 'projection must surface the dead run');
  assert.strictEqual(view.commit, null, 'a dead run has no commit');
  assert.match(view.status, /Failed/, 'must render as Failed');
  assert.doesNotMatch(view.status, /Shipped/, 'a dead/no-commit run must NEVER render Shipped');
  assert.strictEqual(view.notShippedKind, 'stalled-no-commit');
});

test('TRACE: legacy completed-but-no-commit ghost also renders FAILED', () => {
  const promptRows = [
    { id: 2, prompt_number: '5002', status: 'completed', terminal_reason: null, content: '#5002 — ghost', metadata: '{}' },
  ];
  const view = viewFor('5002', { commits: [], promptRows });
  assert.ok(view);
  assert.doesNotMatch(view.status, /Shipped/, 'a completed row with no commit must not render Shipped');
  assert.match(view.status, /Failed/);
});

// ── Trace 2: fallback-shipped run → renders "Shipped via fallback" ────────────

test('TRACE: a fallback-shipped #N renders "Shipped via fallback"', () => {
  const promptRows = [
    {
      id: 3,
      prompt_number: '5001',
      status: 'failed',
      terminal_reason: JSON.stringify({ state: 'FAILED_RETRIED' }),
      content: '#5001 — original attempt (retried via fallback)',
      metadata: JSON.stringify({
        fallback_to: 99,
        fallback_model: 'claude-opus-4-8',
        failureReason: 'auth',
        resolvedProvider: 'openai',
        fallback_provider: 'anthropic',
      }),
    },
  ];
  // The fallback clone committed under the SAME #5001.
  const commits = [commit('cccc3333', '#5001 — implement feature (fallback run)')];
  const view = viewFor('5001', { commits, promptRows });
  assert.ok(view, 'projection must surface the fallback-shipped prompt');
  assert.strictEqual(view.commit, 'cccc3333', 'the fallback commit ships #5001');
  assert.match(view.status, /Shipped/, 'a real #N commit landed → Shipped');
  assert.ok(Array.isArray(view.flags) && view.flags.includes('shipped-via-fallback'), 'flag present for UI');
  assert.match(view.notes, /Shipped via fallback — openai auth → anthropic/, 'loud, in the completion entry notes');
});

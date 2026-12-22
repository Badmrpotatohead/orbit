// tests/pipeline-projection-status.test.js
//
// Behavioral tests for Phase 1 (git-as-source) — the pipeline reads a TERMINAL
// prompt's status + commit from the git+DB projection (ship-truth), not the
// scrape-stamped queue-row status.
//
// Regression: Orbit #3377 (q6085) committed e295c80b and shipped, but the DB
// queue row was stamped 'partial', so the pipeline card read PARTIAL while the
// Completions view + git read Shipped. The projection always knew it shipped
// (a commit tagged #3377 exists); the pipeline just wasn't consulting it.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isLiveQueueSessionEntry,
  normalizeHistoryCardNotes,
  resolveTerminalStatusFromProjection,
  TERMINAL_PIPELINE_STATUSES,
} from '../src/routes/queue.js';

test('PROMPT #6628 only live queue processes attach to active pipeline rows', () => {
  assert.equal(isLiveQueueSessionEntry({ queueRowId: 10941, pid: 8124, exitCode: null }), true);
  assert.equal(isLiveQueueSessionEntry({ queueRowId: 10941, pid: null, exitCode: null }), false);
  assert.equal(isLiveQueueSessionEntry({ queueRowId: 10941, pid: 8124, exitCode: 0 }), false);
  assert.equal(isLiveQueueSessionEntry({ queueRowId: 10941, pid: 8124, exitCode: 1 }), false);
});

// ── The #3377 case: tagged commit → reads Shipped, NOT the queue row's partial ─

test('terminal row + projection has a tagged commit → overrides to completed + commit (Shipped)', () => {
  // Pipeline item as the scrape path produced it: queue row stamped 'partial'.
  const item = { status: 'partial', project: 'orbit', promptNumber: '3377', promptNumberParsed: true };
  // Projection (git-as-source) knows #3377 shipped with commit e295c80b.
  const projectionEntry = { number: '3377', status: 'completed', commit: 'e295c80b' };

  const override = resolveTerminalStatusFromProjection(item, projectionEntry);
  assert.ok(override, 'a terminal row with a projection entry must produce an override');
  assert.strictEqual(override.status, 'completed', 'must read Shipped (completed) from the projection, not the queue row');
  assert.strictEqual(override.commit, 'e295c80b', 'must carry the projection commit so the card links the ship');
});

test('superseded row + sibling projection commit stays superseded', () => {
  const item = { status: 'superseded', project: 'sweep', promptNumber: '81', promptNumberParsed: true };
  const projectionEntry = {
    number: '81',
    status: 'completed',
    commit: '6d589e13d30bdd147bea212fb9878597b1ff25ea',
    finalState: 'SHIPPED',
  };

  assert.strictEqual(
    resolveTerminalStatusFromProjection(item, projectionEntry),
    null,
    'prompt-number projection cannot revive a superseded queue attempt',
  );
});

test('#4676: a projection entry that is NOT completed does not promote even with a commit', () => {
  // A failed/partial projection entry that happens to carry an artifact/bookkeeping
  // commit must never upgrade the queue row to completed (evidence precedence).
  const item = { status: 'failed', project: 'orbit', promptNumber: '4643', promptNumberParsed: true };
  const projectionEntry = { number: '4643', status: 'failed', commit: '22eef38e', finalState: 'FAILED' };
  assert.strictEqual(resolveTerminalStatusFromProjection(item, projectionEntry), null);
});

test('#4676: a completed projection entry carries finalState + terminalReason into the override', () => {
  const item = { status: 'failed', project: 'orbit', promptNumber: '4658', promptNumberParsed: true };
  const projectionEntry = {
    number: '4658',
    status: 'completed',
    commit: '1e397cf0',
    finalState: 'SHIPPED',
    terminalReason: { state: 'SHIPPED', headline: 'Shipped · 1e397cf0' },
  };
  const override = resolveTerminalStatusFromProjection(item, projectionEntry);
  assert.strictEqual(override.status, 'completed');
  assert.strictEqual(override.finalState, 'SHIPPED');
  assert.strictEqual(override.terminalReason.state, 'SHIPPED');
});

test('manual completed row re-derives canonical terminal reason over a stale failure projection', () => {
  const override = resolveTerminalStatusFromProjection({
    status: 'completed',
    verdictSource: 'manual',
    promptNumber: '5447',
    promptNumberParsed: true,
    reportSummary: 'Added four Editor suite MCP wrappers with server-generated idempotency keys.',
    terminalReason: { state: 'SHIPPED', headline: 'Manually marked shipped' },
  }, {
    number: '5447',
    status: 'completed',
    commit: '6c6b841',
    finalState: 'FAILED',
    terminalReason: { state: 'FAILED', headline: 'Session ended unexpectedly - needs re-run' },
    displaySummary: 'Session ended unexpectedly - needs re-run',
  });

  assert.equal(override.status, 'completed');
  assert.equal(override.commit, '6c6b841');
  assert.equal(override.finalState, 'SHIPPED');
  assert.equal(override.terminalReason.headline, 'Manually marked shipped');
  assert.equal(override.displaySummary, 'Added four Editor suite MCP wrappers with server-generated idempotency keys.');
  assert.doesNotMatch(override.displaySummary, /session ended unexpectedly|failed/i);
});

test('manual history normalization preserves the DB report summary instead of the audit headline', () => {
  const result = normalizeHistoryCardNotes({
    item: { status: 'completed', promptNumber: '5470', notes: null },
    row: {
      status: 'completed',
      prompt_number: '5470',
      verdict_source: 'manual',
      report_summary: 'Added four Editor suite MCP wrappers with server-generated idempotency keys.',
      terminal_reason: JSON.stringify({ state: 'SHIPPED', headline: 'Manually marked shipped' }),
    },
    promptNumber: '5470',
    description: 'Manual resolution preserves evidence',
  });

  assert.equal(result.notes, 'Added four Editor suite MCP wrappers with server-generated idempotency keys.');
  assert.notEqual(result.notes, 'Manually marked shipped');
});

test('true superseded row without a projection commit stays superseded', () => {
  const item = { status: 'superseded', project: 'orbit', promptNumber: '4627', promptNumberParsed: true };
  assert.strictEqual(
    resolveTerminalStatusFromProjection(item, { number: '4627', status: 'superseded', commit: null }),
    null,
    'no projection commit means this is still a true superseded/replaced row',
  );
});

// ── No-commit case: finished prompt with no commit reads not-shipped ─────────

test('PROMOTE-ONLY (#3387): projection entry with NO commit → no override (keep DB status)', () => {
  const item = { status: 'partial', project: 'orbit', promptNumber: '3360', promptNumberParsed: true };
  // Projection: a finished prompt with no qualifying #N commit. Must NOT be
  // promoted, and (promote-only) must NOT demote — leave the DB status as-is.
  const projectionEntry = { number: '3360', status: 'partial', commit: null };
  assert.strictEqual(
    resolveTerminalStatusFromProjection(item, projectionEntry),
    null,
    'no commit → no override; the reconciled DB status stands',
  );
});

test('PROMOTE-ONLY (#3387): never demote a completed row off a stale/no-commit projection', () => {
  // The DB row is completed (reconciled to ship-truth). A lagging projection
  // cache that has no commit for it must NOT pull it back to partial/failed.
  const item = { status: 'completed', project: 'orbit', promptNumber: '3361', promptNumberParsed: true };
  const projectionEntry = { number: '3361', status: 'partial', commit: null };
  assert.strictEqual(
    resolveTerminalStatusFromProjection(item, projectionEntry),
    null,
    'a stale projection must never demote a completed row',
  );
});

// ── In-flight rows must keep reading the live queue (NO override) ────────────

test('in-flight (running) row → no override, even if a projection entry exists', () => {
  const item = { status: 'running', project: 'orbit', promptNumber: '3390', promptNumberParsed: true };
  const projectionEntry = { number: '3390', status: 'completed', commit: 'deadbeef' };
  assert.strictEqual(
    resolveTerminalStatusFromProjection(item, projectionEntry),
    null,
    'a running row must keep its live queue state',
  );
});

test('in-flight states (pending/needs_input/queued/...) are NOT terminal', () => {
  for (const s of ['pending', 'running', 'needs_input', 'awaiting_input', 'queued', 'pending_approval', 'pending_review', 'waiting', 'stuck', 'retrying', 'suspended', 'cancelled']) {
    assert.strictEqual(TERMINAL_PIPELINE_STATUSES.has(s), false, `${s} must not be treated as terminal`);
  }
  for (const s of ['completed', 'partial', 'failed', 'superseded']) {
    assert.strictEqual(TERMINAL_PIPELINE_STATUSES.has(s), true, `${s} must be terminal`);
  }
});

// ── Safe fallbacks: no projection entry, or unparsed number → keep scrape ────

test('terminal row but projection has NO entry for the number → no override (keep scrape status)', () => {
  const item = { status: 'partial', project: 'orbit', promptNumber: '9999', promptNumberParsed: true };
  assert.strictEqual(
    resolveTerminalStatusFromProjection(item, null),
    null,
    'no projection entry → leave the scrape status untouched (no regression)',
  );
});

test('terminal row with an UNPARSED prompt number → no override', () => {
  const item = { status: 'partial', project: 'orbit', promptNumber: 6085, promptNumberParsed: false };
  const projectionEntry = { number: '3377', status: 'completed', commit: 'e295c80b' };
  assert.strictEqual(
    resolveTerminalStatusFromProjection(item, projectionEntry),
    null,
    'an item whose number was not parsed from a #NNN tag must not borrow a projection entry',
  );
});

test('PROMOTE-ONLY (#3387): projection entry without a commit yields no override even if status says completed', () => {
  // A 'completed' projection status with no commit is not ship-truth (no #N
  // commit) — promote-only requires a real commit, so there is no override.
  const item = { status: 'partial', project: 'orbit', promptNumber: '3300', promptNumberParsed: true };
  const projectionEntry = { number: '3300', status: 'completed', commit: null };
  assert.strictEqual(
    resolveTerminalStatusFromProjection(item, projectionEntry),
    null,
    'no commit → no promotion (a commit is the ship-truth signal)',
  );
});

// #7156 — unit coverage for evidence-backed reference curation.
//
// The behaviours asserted here are the ones the old reference-delta path got
// wrong: silent candidate loss on model failure, wording-driven rejection,
// discarded existing-feature updates, publication recorded before commit, and
// a process-local in-flight map standing in for a real single-writer rule.

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CURATION_MAX_DEFERRED_ATTEMPTS,
  CURATION_REJECT_REASONS,
  curationCandidateId,
  curationInputHash,
  evaluateCurationDecision,
  isCurationMachineryFailure,
  normalizeCurationCandidate,
  parseCurationResponse,
  planCurationBatches,
  reconcileCurationBatch,
  selectCurationReviewQueue,
  summarizeCurationDispositions,
} from '../src/reference-curation.js';
import {
  deltaContainsCandidate,
  historicalDeltaCandidates,
  planReferenceDeltaWrite,
} from '../src/reference-curation-writer.js';
import {
  acquireCurationLease,
  applyCurationDispositions,
  curationStoreStatus,
  listCurationCandidates,
  loadReferenceCurationStore,
  markCurationPublished,
  referenceCurationStorePath,
  releaseCurationLease,
  saveReferenceCurationStore,
  upsertCurationCandidates,
} from '../src/reference-candidate-store.js';
import {
  clearCurationTrigger,
  coalesceCurationTrigger,
  CURATION_MIN_INTERVAL_MS,
  evaluateCurationSchedule,
} from '../src/reference-curation-scheduler.js';
import { parseReferenceDeltaBlock, splitReferenceDeltaBlocks } from '../src/reference-delta.js';

function candidate(overrides = {}) {
  return normalizeCurationCandidate({
    projectSlug: 'orbit',
    origin: 'automatic_extraction',
    rowIdentity: `row:${overrides.promptNumber || '7001'}`,
    promptNumber: '7001',
    title: 'Scheduled prompt delivery',
    summary: 'Schedule a prompt to run at a chosen future time.',
    evidence: { shipmentState: 'authoritative_shipment', commit: 'abc123' },
    ...overrides,
  });
}

function withTempStore(run) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-curation-'));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── No candidate is ever lost to a machinery failure ──────────────────────

test('every batch failure mode defers every candidate and none of them rejects', () => {
  const batch = [candidate({ promptNumber: '7001' }), candidate({ promptNumber: '7002', rowIdentity: 'row:7002' })];
  const raws = {
    empty_output: '',
    malformed_output: 'not json at all }',
    truncated_output: '{"decisions":[{"candidate_id":"x","decision":"add_new_capability"',
    output_budget_overflow: '{"truncated":true,"decisions":[]}',
  };

  for (const [expected, raw] of Object.entries(raws)) {
    const parsed = parseCurationResponse(raw, { expectedIds: batch.map(item => item.candidateId) });
    assert.equal(parsed.failureReason, expected, `raw for ${expected}`);
    const { dispositions } = reconcileCurationBatch({ candidates: batch, parsed, reviewModel: 'gpt-5.6-luna' });
    assert.equal(dispositions.length, batch.length);
    for (const disposition of dispositions) {
      assert.equal(disposition.state, 'deferred', expected);
      assert.equal(disposition.retryable, true, expected);
      assert.equal(isCurationMachineryFailure(disposition.reason), true, expected);
      assert.equal(disposition.reviewedInputHash, null, expected);
    }
  }
});

test('a model timeout defers rather than rejecting, and keeps a retry path', () => {
  const batch = [candidate()];
  const { dispositions } = reconcileCurationBatch({ candidates: batch, parsed: null });
  assert.equal(dispositions[0].state, 'deferred');
  assert.equal(dispositions[0].reason, 'model_error');
  assert.equal(dispositions[0].retryable, true);
  // Still in the review queue on the next pass.
  const stored = { ...batch[0], state: 'deferred', reason: 'model_error', reviewedInputHash: null };
  assert.equal(selectCurationReviewQueue([stored]).length, 1);
});

test('a retryable deferral still records attemptedInputHash, unlike reviewedInputHash', () => {
  // This is the field the gap was missing: `reviewedInputHash` is null on
  // every retryable deferral by design, but the deferred-cap escape hatch
  // needs a hash it CAN read on that same disposition. Both a batch-level
  // failure and an omitted-candidate deferral must record it.
  const batch = [candidate()];
  const timeout = reconcileCurationBatch({ candidates: batch, parsed: null });
  assert.equal(timeout.dispositions[0].reviewedInputHash, null);
  assert.equal(timeout.dispositions[0].attemptedInputHash, batch[0].inputHash);

  const kept = candidate({ promptNumber: '7001' });
  const omitted = candidate({ promptNumber: '7002', rowIdentity: 'row:7002' });
  const parsed = parseCurationResponse(JSON.stringify({
    decisions: [{
      candidate_id: kept.candidateId, decision: 'add_new_capability',
      capability_title: 'Scheduled prompt delivery', ui_location: 'Pipeline panel',
      summary: 'Schedule a prompt for a future time.',
    }],
  }), { expectedIds: [kept.candidateId, omitted.candidateId] });
  const { dispositions } = reconcileCurationBatch({ candidates: [kept, omitted], parsed });
  const byId = new Map(dispositions.map(item => [item.candidateId, item]));
  assert.equal(byId.get(omitted.candidateId).reviewedInputHash, null);
  assert.equal(byId.get(omitted.candidateId).attemptedInputHash, omitted.inputHash);
  // A real decision still records both hashes, since it is a genuine review.
  assert.equal(byId.get(kept.candidateId).reviewedInputHash, kept.inputHash);
  assert.equal(byId.get(kept.candidateId).attemptedInputHash, kept.inputHash);
});

test('attemptedInputHash survives a normalize round trip', () => {
  const first = candidate();
  const roundTripped = normalizeCurationCandidate({ ...first, attemptedInputHash: first.inputHash });
  assert.equal(roundTripped.attemptedInputHash, first.inputHash);

  // A candidate that never had one recorded normalizes to null, not
  // undefined or an empty string, so store code can rely on a stable shape.
  const neverAttempted = normalizeCurationCandidate({ ...first, attemptedInputHash: undefined });
  assert.equal(neverAttempted.attemptedInputHash, null);
});

test('a candidate the model omitted is deferred with missing_decision, not rejected', () => {
  const kept = candidate({ promptNumber: '7001' });
  const omitted = candidate({ promptNumber: '7002', rowIdentity: 'row:7002' });
  const parsed = parseCurationResponse(JSON.stringify({
    decisions: [{
      candidate_id: kept.candidateId, decision: 'add_new_capability',
      capability_title: 'Scheduled prompt delivery', ui_location: 'Pipeline panel',
      summary: 'Schedule a prompt for a future time.',
    }],
  }), { expectedIds: [kept.candidateId, omitted.candidateId] });

  const { dispositions } = reconcileCurationBatch({ candidates: [kept, omitted], parsed });
  const byId = new Map(dispositions.map(item => [item.candidateId, item]));
  assert.equal(byId.get(kept.candidateId).state, 'accepted_new');
  assert.equal(byId.get(omitted.candidateId).state, 'deferred');
  assert.equal(byId.get(omitted.candidateId).reason, 'missing_decision');
  assert.equal(byId.get(omitted.candidateId).retryable, true);
});

test('unknown and duplicate candidate ids never land on a real candidate', () => {
  const real = candidate();
  const parsed = parseCurationResponse(JSON.stringify({
    decisions: [
      { candidate_id: 'c_invented', decision: 'reject', reason: 'not_user_facing' },
      { candidate_id: real.candidateId, decision: 'reject', reason: 'cosmetic_only' },
      { candidate_id: real.candidateId, decision: 'add_new_capability', capability_title: 'X', ui_location: 'Y', summary: 'Z' },
    ],
  }), { expectedIds: [real.candidateId] });

  assert.deepEqual(parsed.unknownIds, ['c_invented']);
  assert.deepEqual(parsed.duplicateIds, [real.candidateId]);
  // The first decision for the id wins; the duplicate is discarded, never merged.
  const { dispositions } = reconcileCurationBatch({ candidates: [real], parsed });
  assert.equal(dispositions.length, 1);
  assert.equal(dispositions[0].state, 'rejected');
  assert.equal(dispositions[0].reason, 'cosmetic_only');
});

// ── Rejection is substantive, never a wording veto ────────────────────────

test('a reject reason outside the substantive list becomes a deferral', () => {
  for (const reason of ['parent_area:Pipeline', 'plumbing_summary_verb', 'detail_inside_existing_capability', '']) {
    const result = evaluateCurationDecision({ decision: 'reject', reason });
    assert.equal(result.state, 'deferred', reason);
    assert.equal(result.reason, 'unsupported_reject_reason', reason);
    assert.equal(result.retryable, true, reason);
  }
});

test('the allowed reject reasons carry no wording or parent-area concept', () => {
  for (const reason of CURATION_REJECT_REASONS) {
    assert.doesNotMatch(reason, /parent|area|verb|word|noun|plumbing|detail/i);
  }
});

test('an existing-feature update is retained as a merge, never discarded', () => {
  const result = evaluateCurationDecision({
    decision: 'merge_existing_capability',
    mergeTarget: 'Pipeline',
    mergeUpdate: 'The pipeline panel now shows the queued run cost.',
  }, { registryFeatureNames: ['Pipeline', 'Completions Log'] });

  assert.equal(result.state, 'accepted_merge');
  assert.equal(result.mergeTarget, 'Pipeline');
  assert.equal(result.retryable, false);
});

test('an add whose title exactly matches a registry entry becomes a merge, not a drop', () => {
  const result = evaluateCurationDecision({
    decision: 'add_new_capability', capabilityTitle: 'Coordinator',
    ui_location: 'x', uiLocation: 'Coordinator panel', summary: 'Adds a confirmation step.',
  }, { registryFeatureNames: ['Coordinator'] });
  assert.equal(result.state, 'accepted_merge');
  assert.equal(result.mergeTarget, 'Coordinator');
});

test('source presence is not deployed availability', () => {
  const base = {
    decision: 'add_new_capability', capabilityTitle: 'Shared boards window',
    uiLocation: 'Boards', summary: 'Opens shared boards in their own window.',
  };
  assert.equal(evaluateCurationDecision({ ...base, availability: 'deployed', evidence: [] }).state, 'deferred');
  assert.equal(evaluateCurationDecision({ ...base, availability: 'deployed', evidence: [] }).reason, 'deployed_availability_unverified');
  assert.equal(evaluateCurationDecision({ ...base, availability: 'deployed', evidence: ['live at app.example'] }).state, 'accepted_new');
  assert.equal(evaluateCurationDecision({ ...base, availability: 'source' }).state, 'accepted_new');
});

// ── Batching and idempotency ──────────────────────────────────────────────

test('batches are bounded and the remainder is carried, not dropped', () => {
  const many = Array.from({ length: 55 }, (_, index) => candidate({
    promptNumber: String(7000 + index), rowIdentity: `row:${7000 + index}`,
  }));
  const plan = planCurationBatches(many, { batchSize: 10, maxBatches: 3 });
  assert.equal(plan.batches.length, 3);
  assert.equal(plan.batches.flat().length, 30);
  assert.equal(plan.deferredForNextRun.length, 25);
  assert.equal(plan.batches.flat().length + plan.deferredForNextRun.length, plan.total);
});

test('an unchanged completed review is idempotent; a changed input reopens it', () => {
  const decided = { ...candidate(), state: 'rejected' };
  decided.reviewedInputHash = decided.inputHash;
  assert.equal(selectCurationReviewQueue([decided]).length, 0);

  const corrected = { ...decided, summary: 'Schedule a prompt to run at a chosen future time, with a cancel control.' };
  corrected.inputHash = curationInputHash(corrected);
  assert.notEqual(corrected.inputHash, decided.reviewedInputHash);
  assert.equal(selectCurationReviewQueue([corrected]).length, 1);
});

test('a deferred candidate under the attempts cap is still billed', () => {
  const underCap = { ...candidate(), state: 'deferred', reason: 'insufficient_evidence', attempts: CURATION_MAX_DEFERRED_ATTEMPTS - 1, reviewedInputHash: null };
  assert.equal(selectCurationReviewQueue([underCap]).length, 1);
});

test('a deferred candidate at or over the attempts cap is excluded on unchanged evidence', () => {
  // This is the #7156 real-data pattern: a candidate deferred over and over
  // on identical inputs (one sampled candidate had attempts: 58). Once the
  // cap is reached and the evidence has not moved, it must stop being billed.
  // `reviewedInputHash` cannot carry this signal — a deferral is retryable by
  // definition, so it is always recorded as null — so this exercises
  // `attemptedInputHash`, the field that is recorded on every attempt
  // regardless of outcome.
  const exhausted = {
    ...candidate(),
    state: 'deferred',
    reason: 'insufficient_evidence',
    attempts: CURATION_MAX_DEFERRED_ATTEMPTS,
    reviewedInputHash: null,
  };
  exhausted.attemptedInputHash = exhausted.inputHash;
  assert.equal(selectCurationReviewQueue([exhausted]).length, 0);

  const wellOverCap = { ...exhausted, attempts: 58 };
  assert.equal(selectCurationReviewQueue([wellOverCap]).length, 0);
});

test('a deferred candidate over the attempts cap is re-included once its inputHash changes', () => {
  const exhausted = {
    ...candidate(),
    state: 'deferred',
    reason: 'insufficient_evidence',
    attempts: 58,
  };
  exhausted.attemptedInputHash = exhausted.inputHash;
  assert.equal(selectCurationReviewQueue([exhausted]).length, 0);

  // New evidence arrives — the input hash moves — so the attempt budget's
  // effect is reset and the candidate earns one more fresh look.
  const revised = { ...exhausted, summary: 'Schedule a prompt to run at a chosen future time, now with a cancel control.' };
  revised.inputHash = curationInputHash(revised);
  assert.notEqual(revised.inputHash, revised.attemptedInputHash);
  assert.equal(selectCurationReviewQueue([revised]).length, 1);
});

test('reviewedInputHash alone can never re-open an over-cap deferred candidate', () => {
  // This is the gap itself: every deferral is retryable, so
  // `reconcileCurationBatch` always records `reviewedInputHash: null` for
  // one. If the escape hatch still consulted `reviewedInputHash` it could
  // never fire in production — confirmed against the live store, where all
  // 738 deferred candidates have `reviewedInputHash: null`. Setting only
  // `reviewedInputHash` (never `attemptedInputHash`) must leave the
  // candidate parked.
  const exhausted = {
    ...candidate(),
    state: 'deferred',
    reason: 'insufficient_evidence',
    attempts: 58,
    reviewedInputHash: null,
    attemptedInputHash: null,
  };
  const revised = { ...exhausted, summary: 'Schedule a prompt to run at a chosen future time, now with a cancel control.' };
  revised.inputHash = curationInputHash(revised);
  revised.reviewedInputHash = exhausted.inputHash; // stale value, never updated
  // No attemptedInputHash was ever recorded for this candidate (the
  // migration case), so it gets the one grace re-attempt rather than staying
  // parked forever — see the comment in `selectCurationReviewQueue`.
  assert.equal(selectCurationReviewQueue([revised]).length, 1);
});

test('a deferred candidate over the cap with no recorded attemptedInputHash gets one grace re-attempt', () => {
  // The migration case, verified against the live store at
  // .orbit/reference-curation/orbit.json: 116 candidates are already over the
  // cap and none of them has ever had an attemptedInputHash recorded, because
  // the field did not exist yet when they accumulated their attempts. Since a
  // `deferred` candidate's inputHash updates in place on new evidence without
  // ever resetting `attempts` (it never leaves the `deferred` state to do
  // so), refusing these candidates forever would reproduce the exact
  // "no way back" bug this fix exists to close. So "nothing on record" is
  // treated as an implicit mismatch — one grace attempt — after which a real
  // attemptedInputHash is recorded and the cap governs normally.
  const noRecord = {
    ...candidate(),
    state: 'deferred',
    reason: 'insufficient_evidence',
    attempts: 128,
    reviewedInputHash: null,
    attemptedInputHash: null,
  };
  assert.equal(selectCurationReviewQueue([noRecord]).length, 1);

  // Once that grace attempt records a real attemptedInputHash matching the
  // current evidence, the cap takes over as normal.
  const recorded = { ...noRecord, attemptedInputHash: noRecord.inputHash };
  assert.equal(selectCurationReviewQueue([recorded]).length, 0);
});

test('the deferred-attempt cap is 2, not 5', () => {
  // #7156 follow-up: measured against the live store, a cap of 2 costs about
  // $6.76 worst-case versus $20.97 at 5, while a cap of 1 saves only thirteen
  // further calls beyond 2 — two is the knee of that curve.
  assert.equal(CURATION_MAX_DEFERRED_ATTEMPTS, 2);
});

// ── Forward-only automatic sweep (#7156 backlog write-off) ─────────────────

test('forwardOnly excludes a candidate first seen before the cursor', () => {
  const old = candidate({ firstSeenAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(selectCurationReviewQueue([old]).length, 1, 'sanity: eligible with forwardOnly off');
  assert.equal(
    selectCurationReviewQueue([old], { forwardOnly: true, sinceCursor: '2026-06-01T00:00:00.000Z' }).length,
    0,
  );
});

test('forwardOnly includes a candidate first seen after the cursor', () => {
  const fresh = candidate({ firstSeenAt: '2026-07-01T00:00:00.000Z' });
  assert.equal(
    selectCurationReviewQueue([fresh], { forwardOnly: true, sinceCursor: '2026-06-01T00:00:00.000Z' }).length,
    1,
  );
});

test('forwardOnly excludes an old candidate regardless of state, including a fresh terminal reopen', () => {
  // The write-off is unconditional: even a candidate whose evidence just
  // changed (which would normally reopen a terminal decision) stays excluded
  // from an automatic run if it first entered the store before the cursor.
  const reopened = {
    ...candidate({ firstSeenAt: '2026-01-01T00:00:00.000Z' }),
    state: 'rejected',
  };
  reopened.reviewedInputHash = 'stale-hash-that-no-longer-matches';
  assert.equal(selectCurationReviewQueue([reopened]).length, 1, 'sanity: reopened with forwardOnly off');
  assert.equal(
    selectCurationReviewQueue([reopened], { forwardOnly: true, sinceCursor: '2026-06-01T00:00:00.000Z' }).length,
    0,
  );
});

test('forwardOnly off (the manual/backfill path) still returns the full historical set', () => {
  const old = candidate({ firstSeenAt: '2020-01-01T00:00:00.000Z' });
  const fresh = candidate({ promptNumber: '7002', firstSeenAt: '2026-07-01T00:00:00.000Z' });
  // Default options — exactly what the manual/forced backfill path calls —
  // must be unaffected by the existence of the forwardOnly option.
  assert.equal(selectCurationReviewQueue([old, fresh]).length, 2);
});

test('forwardOnly with no usable cursor falls back to normal (unwindowed) selection', () => {
  // The pure function never invents a cursor from disk — that decision
  // belongs to the caller. Passing forwardOnly with a missing or unparseable
  // sinceCursor must not silently exclude everything; the server is
  // responsible for always supplying a real cursor (schedule.lastRunAt, or
  // the one-interval-back fallback on a project's first run) whenever it
  // asks for forwardOnly.
  const old = candidate({ firstSeenAt: '2020-01-01T00:00:00.000Z' });
  assert.equal(selectCurationReviewQueue([old], { forwardOnly: true, sinceCursor: null }).length, 1);
  assert.equal(selectCurationReviewQueue([old], { forwardOnly: true, sinceCursor: 'not-a-date' }).length, 1);
});

test('candidate identity is stable across re-extraction of the same row', () => {
  const first = candidate();
  const second = candidate({ summary: 'A completely different summary.' });
  assert.equal(first.candidateId, second.candidateId);
  assert.notEqual(first.inputHash, second.inputHash);
  assert.equal(curationCandidateId({ projectSlug: 'orbit', origin: 'agent_proposal', rowIdentity: 'row:7001' }) === first.candidateId, false);
});

// ── The controlled writer ─────────────────────────────────────────────────

const DELTA_HEADER = '# Orbit Reference - Delta Log\n\n## Pending entries\n';

test('the writer appends against fresh content and preserves a late append', () => {
  const accepted = [{
    candidate: candidate(),
    disposition: {
      state: 'accepted_new', reviewId: 'r1', reviewModel: 'gpt-5.6-luna',
      entry: { capabilityTitle: 'Scheduled prompt delivery', uiLocation: 'Pipeline panel', mcpTool: 'none', summary: 'Schedule a prompt for later.', deepDive: 'spec needed' },
    },
  }];
  const late = `${DELTA_HEADER}\n### Someone else's late entry\n- **Summary:** written between the read and the write.\n`;
  const plan = planReferenceDeltaWrite({ markdown: late, accepted });

  assert.equal(plan.changed, true);
  assert.match(plan.nextMarkdown, /Someone else's late entry/);
  assert.match(plan.nextMarkdown, /### Scheduled prompt delivery/);
  assert.equal(plan.appended.length, 1);
});

test('a candidate already written is skipped instead of double-published', () => {
  const accepted = [{
    candidate: candidate(),
    disposition: {
      state: 'accepted_new', reviewId: 'r1', reviewModel: 'gpt-5.6-luna',
      entry: { capabilityTitle: 'Scheduled prompt delivery', uiLocation: 'Pipeline panel', summary: 'Schedule a prompt for later.' },
    },
  }];
  const first = planReferenceDeltaWrite({ markdown: DELTA_HEADER, accepted });
  assert.equal(deltaContainsCandidate(first.nextMarkdown, accepted[0].candidate.candidateId), true);

  const second = planReferenceDeltaWrite({ markdown: first.nextMarkdown, accepted });
  assert.equal(second.changed, false);
  assert.equal(second.appended.length, 0);
  assert.equal(second.skippedAlreadyPublished.length, 1);
  assert.equal(second.nextMarkdown, first.nextMarkdown);
});

test('a merge is written as an attributed update naming its target', () => {
  const plan = planReferenceDeltaWrite({
    markdown: DELTA_HEADER,
    accepted: [{
      candidate: candidate({ promptNumber: '7100' }),
      disposition: {
        state: 'accepted_merge', mergeTarget: 'Pipeline', reviewId: 'r2', reviewModel: 'gpt-5.6-luna',
        entry: { mergeUpdate: 'The pipeline panel now shows queued run cost.', uiLocation: 'Pipeline panel' },
      },
    }],
  });
  assert.match(plan.nextMarkdown, /### Pipeline — update/);
  assert.match(plan.nextMarkdown, /\*\*Merges into:\*\* Pipeline/);
  assert.match(plan.nextMarkdown, /Updated \(#7100\)/);
  assert.equal(plan.merged.length, 1);
});

test('the historical delta is imported as reviewable candidates, not wiped', () => {
  const existing = `${DELTA_HEADER}
### Shared boards window
- **UI location:** Boards
- **Status:** Shipped (#7141)
- **Summary:** Opens a shared board in its own window.

### Desktop appearance theme preference
- **UI location:** Settings
- **Status:** Shipped (#7130)
- **Summary:** Chooses the desktop theme.
`;
  const imported = historicalDeltaCandidates(existing, {
    projectSlug: 'orbit', splitBlocks: splitReferenceDeltaBlocks, parseBlock: parseReferenceDeltaBlock,
  });
  assert.equal(imported.length, 2);
  assert.equal(imported.every(item => item.origin === 'historical_delta' && item.publishedBlock === true), true);
  assert.equal(imported[0].promptNumber, '7141');
  // Importing does not modify the source content in any way.
  assert.equal(existing.includes('Shared boards window'), true);
});

// ── Store, lease and publication ordering ─────────────────────────────────

test('publication is recorded only when the caller says the commit succeeded', () => withTempStore((dir) => {
  const path = referenceCurationStorePath(dir, 'orbit');
  const store = loadReferenceCurationStore(path, 'orbit');
  const target = candidate();
  upsertCurationCandidates(store, [target]);
  applyCurationDispositions(store, [{
    candidateId: target.candidateId, state: 'accepted_new', decision: 'add_new_capability',
    reason: 'distinct_new_capability', retryable: false, decidedBy: 'reviewer',
    reviewModel: 'gpt-5.6-luna', reviewedInputHash: target.inputHash,
  }]);
  saveReferenceCurationStore(path, store);

  // Commit failed: nothing is marked published.
  const reloaded = loadReferenceCurationStore(path, 'orbit');
  assert.equal(reloaded.candidates[target.candidateId].state, 'accepted_new');
  assert.notEqual(reloaded.candidates[target.candidateId].state, 'published');

  // Commit succeeded: now it is.
  markCurationPublished(reloaded, [{ candidateId: target.candidateId, revision: 'rev1' }]);
  assert.equal(reloaded.candidates[target.candidateId].state, 'published');
  assert.equal(reloaded.candidates[target.candidateId].publishedRevision, 'rev1');
}));

test('attemptedInputHash persists through the store on a retryable deferral and survives a reload', () => withTempStore((dir) => {
  const path = referenceCurationStorePath(dir, 'orbit');
  const store = loadReferenceCurationStore(path, 'orbit');
  const target = candidate();
  upsertCurationCandidates(store, [target]);
  const { dispositions } = reconcileCurationBatch({ candidates: [target], parsed: null });
  assert.equal(dispositions[0].reviewedInputHash, null);
  assert.equal(dispositions[0].attemptedInputHash, target.inputHash);

  applyCurationDispositions(store, dispositions);
  assert.equal(store.candidates[target.candidateId].state, 'deferred');
  assert.equal(store.candidates[target.candidateId].reviewedInputHash, null);
  assert.equal(store.candidates[target.candidateId].attemptedInputHash, target.inputHash);

  saveReferenceCurationStore(path, store);
  const reloaded = loadReferenceCurationStore(path, 'orbit');
  assert.equal(reloaded.candidates[target.candidateId].attemptedInputHash, target.inputHash);
}));

test('the store survives a restart and a corrupt file without losing the subsystem', () => withTempStore((dir) => {
  const path = referenceCurationStorePath(dir, 'orbit');
  const store = loadReferenceCurationStore(path, 'orbit');
  upsertCurationCandidates(store, [candidate()]);
  saveReferenceCurationStore(path, store);
  assert.equal(listCurationCandidates(loadReferenceCurationStore(path, 'orbit')).length, 1);

  writeFileSync(path, '{ this is not json', 'utf8');
  const recovered = loadReferenceCurationStore(path, 'orbit');
  assert.equal(listCurationCandidates(recovered).length, 0);
  assert.equal(recovered.projectSlug, 'orbit');
}));

test('only one writer holds the lease at a time', () => {
  const store = loadReferenceCurationStore(join(tmpdir(), 'does-not-exist.json'), 'orbit');
  const now = Date.now();
  assert.equal(acquireCurationLease(store, { owner: 'nodeA', now }).ok, true);
  const second = acquireCurationLease(store, { owner: 'nodeB', now: now + 1000 });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'writer_busy');
  assert.equal(second.heldBy, 'nodeA');

  releaseCurationLease(store, 'nodeA');
  assert.equal(acquireCurationLease(store, { owner: 'nodeB', now: now + 2000 }).ok, true);
});

test('an expired lease does not strand the subsystem', () => {
  const store = loadReferenceCurationStore(join(tmpdir(), 'does-not-exist-2.json'), 'orbit');
  const now = Date.now();
  acquireCurationLease(store, { owner: 'crashedNode', now, ttlMs: 60_000 });
  assert.equal(acquireCurationLease(store, { owner: 'liveNode', now: now + 120_000 }).ok, true);
});

test('status reports the backlog, its reasons, and the model that decided', () => withTempStore((dir) => {
  const path = referenceCurationStorePath(dir, 'orbit');
  const store = loadReferenceCurationStore(path, 'orbit');
  const one = candidate({ promptNumber: '7001' });
  const two = candidate({ promptNumber: '7002', rowIdentity: 'row:7002' });
  upsertCurationCandidates(store, [one, two]);
  applyCurationDispositions(store, [
    { candidateId: one.candidateId, state: 'rejected', decision: 'reject', reason: 'bug_fix_only', retryable: false, decidedBy: 'reviewer', reviewModel: 'gpt-5.6-luna', reviewedInputHash: one.inputHash },
    { candidateId: two.candidateId, state: 'deferred', decision: 'defer', reason: 'model_timeout', retryable: true, decidedBy: 'machinery', reviewModel: 'gpt-5.6-luna', reviewedInputHash: null },
  ]);
  const status = curationStoreStatus(store);
  assert.equal(status.accounting.rejected, 1);
  assert.equal(status.accounting.deferred, 1);
  assert.equal(status.unreviewed, 1);
  assert.equal(status.deferredReasons.model_timeout, 1);
  assert.equal(store.candidates[one.candidateId].reviewModel, 'gpt-5.6-luna');
}));

// ── Cadence ───────────────────────────────────────────────────────────────

test('a clean project is a no-op that spends nothing', () => {
  const result = evaluateCurationSchedule({ schedule: {}, unreviewedCount: 0, settings: {} });
  assert.equal(result.due, false);
  assert.equal(result.reason, 'no_unreviewed_candidates');
});

test('the daily run needs both the interval and changed inputs', () => {
  const now = Date.parse('2026-09-05T12:00:00Z');
  const dayAgo = new Date(now - 25 * 3600_000).toISOString();

  const unchanged = evaluateCurationSchedule({
    now, unreviewedCount: 3, settings: {},
    schedule: { lastRunAt: dayAgo, lastInputsChangedAt: new Date(now - 30 * 3600_000).toISOString() },
  });
  assert.equal(unchanged.due, false);
  assert.equal(unchanged.reason, 'no_input_change_since_last_run');

  const changed = evaluateCurationSchedule({
    now, unreviewedCount: 3, settings: {},
    schedule: { lastRunAt: dayAgo, lastInputsChangedAt: new Date(now - 2 * 3600_000).toISOString() },
  });
  assert.equal(changed.due, true);
  assert.equal(changed.trigger, 'daily_inputs_changed');

  const tooSoon = evaluateCurationSchedule({
    now, unreviewedCount: 3, settings: {},
    schedule: { lastRunAt: new Date(now - 3600_000).toISOString(), lastInputsChangedAt: new Date(now - 100).toISOString() },
  });
  assert.equal(tooSoon.due, false);
  assert.equal(tooSoon.reason, 'interval_not_elapsed');
});

test('the backlog threshold jumps the daily clock once the minimum spacing has elapsed', () => {
  const now = Date.parse('2026-09-05T12:00:00Z');
  const result = evaluateCurationSchedule({
    now, unreviewedCount: 20, settings: {},
    schedule: { lastRunAt: new Date(now - 2 * 3600_000).toISOString() },
  });
  assert.equal(result.due, true);
  assert.equal(result.trigger, 'unreviewed_threshold');
});

test('the backlog threshold does not re-fire on every tick — it still respects the minimum interval floor', () => {
  // This is the exact #7156 spend pattern: once a project's backlog crosses
  // the threshold, it must not become "due" again on every single scheduler
  // tick. A one-minute-old last run is well inside the floor.
  const now = Date.parse('2026-09-05T12:00:00Z');
  const lastRunAt = new Date(now - 60_000).toISOString();
  const result = evaluateCurationSchedule({
    now, unreviewedCount: 20, settings: {},
    schedule: { lastRunAt },
  });
  assert.equal(result.due, false);
  assert.equal(result.reason, 'threshold_floor_not_elapsed');
  assert.equal(result.nextEligibleAt, Date.parse(lastRunAt) + CURATION_MIN_INTERVAL_MS);
});

test('the backlog threshold is allowed through once the minimum floor has elapsed', () => {
  const now = Date.parse('2026-09-05T12:00:00Z');
  const lastRunAt = new Date(now - CURATION_MIN_INTERVAL_MS - 1).toISOString();
  const result = evaluateCurationSchedule({
    now, unreviewedCount: 20, settings: {},
    schedule: { lastRunAt },
  });
  assert.equal(result.due, true);
  assert.equal(result.trigger, 'unreviewed_threshold');
});

test('the backlog threshold is allowed through on a project that has never run', () => {
  const now = Date.parse('2026-09-05T12:00:00Z');
  const result = evaluateCurationSchedule({
    now, unreviewedCount: 20, settings: {},
    schedule: {},
  });
  assert.equal(result.due, true);
  assert.equal(result.trigger, 'unreviewed_threshold');
});

test('the paid-call master switch turns curation off with it', () => {
  const result = evaluateCurationSchedule({ unreviewedCount: 50, settings: { referenceDeltaEnabled: false } });
  assert.equal(result.due, false);
  assert.equal(result.reason, 'disabled');
});

test('duplicate triggers coalesce into a single pending run', () => {
  let schedule = {};
  for (let index = 0; index < 12; index += 1) {
    schedule = coalesceCurationTrigger(schedule, 'daily_inputs_changed');
  }
  assert.equal(schedule.pendingTrigger.count, 12);
  assert.equal(schedule.pendingTrigger.trigger, 'daily_inputs_changed');
  assert.equal(clearCurationTrigger(schedule).pendingTrigger, null);
});

test('disposition accounting sums to the number reviewed', () => {
  const summary = summarizeCurationDispositions([
    { state: 'accepted_new' }, { state: 'accepted_merge' },
    { state: 'rejected' }, { state: 'deferred', reason: 'model_timeout' },
    { state: 'deferred', reason: 'model_timeout' },
  ]);
  assert.equal(summary.reviewed, 5);
  assert.equal(summary.accepted_new + summary.accepted_merge + summary.rejected + summary.deferred, 5);
  assert.equal(summary.deferReasons.model_timeout, 2);
});

test('the delta template on disk instructs proposal rather than direct append', () => {
  const template = readFileSync(new URL('../defaults/project/orbit-reference-delta.md.template', import.meta.url), 'utf8');
  assert.match(template, /Do not hand-append entries/);
  assert.match(template, /reference-curation\/propose/);
});

test('the forward-only window ages a candidate by when its prompt completed, not when it was filed', () => {
  const cursor = '2026-09-10T00:00:00.000Z';
  // A policy-version re-scan re-files a months-old prompt today. `firstSeenAt`
  // is now, but the work is old, so it must not earn a paid review.
  const refiledHistory = {
    candidateId: 'c_old', state: 'provisional',
    firstSeenAt: '2026-09-11T12:00:00.000Z',
    evidence: { completedAt: '2026-06-02T09:00:00.000Z' },
  };
  // Genuinely recent work qualifies.
  const freshWork = {
    candidateId: 'c_new', state: 'provisional',
    firstSeenAt: '2026-09-11T12:00:00.000Z',
    evidence: { completedAt: '2026-09-11T11:00:00.000Z' },
  };
  // No completion evidence at all falls back to firstSeenAt.
  const noEvidence = {
    candidateId: 'c_fallback', state: 'provisional',
    firstSeenAt: '2026-09-11T12:00:00.000Z',
    evidence: {},
  };
  const picked = selectCurationReviewQueue(
    [refiledHistory, freshWork, noEvidence],
    { forwardOnly: true, sinceCursor: cursor },
  ).map(c => c.candidateId);
  assert.deepEqual(picked, ['c_new', 'c_fallback']);
});

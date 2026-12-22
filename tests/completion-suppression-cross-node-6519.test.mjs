// Run: node --test tests/completion-suppression-cross-node-6519.test.mjs
//
// #6519 — cross-node completion suppression and numbering reconciliation.
//
// The defect: HereForIt answered the same completions endpoint differently on
// the Mac and the PC — total 1764 / nextNumber 1599 vs total 1919 / nextNumber
// 1454 — against identical git history. Three independent causes:
//   1. suppression was resolved from a different SUBSET of sources per surface,
//      so an entry suppressed on one path stayed visible on another;
//   2. failed (not merely cancelled) local queue stubs still reserved numbers;
//   3. nextNumber was derived from the maximum VISIBLE label instead of the
//      authoritative assignment sequence.
//
// These tests pin all three, using the real HereForIt shapes: a completion-log
// spine written by another node, archive overlays, physical duplicates of
// #1594, Mac-local failed smoke-test stubs #1595–#1598, and the legitimate
// #1432–#1453 implementation entries that must survive untouched.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeSuppressedRanges,
  mergeSuppressionSources,
  suppressionSignature,
  isEntrySuppressed,
  filterSuppressedCompletionEntries,
  resolveNextPromptNumber,
} from '../src/completion-suppression.js';
import { computeNextPromptNumber, toViewEntry, hasFailureEvidence } from '../src/completion-projection.js';

// The authoritative HereForIt suppression ledger (as recorded on the authority
// node): the 15xx smoke-test/duplicate band plus a later stray band.
const AUTHORITATIVE_RANGES = [[1565, 1598], [3800, 3802]];

// The stale machine-local ranges the second node was carrying instead.
const STALE_LOCAL_RANGES = [[1600, 9999999]];

function logSpineEntry(number, description, commit = null) {
  return {
    number: String(number),
    description,
    status: '✅ Shipped',
    finalState: 'SHIPPED',
    commit,
    source: 'completion-log',
    sourceNode: 'another node',
    ranOnAnotherNode: true,
    completionLogSpine: true,
    flags: ['completion-log-spine', 'ran-on-another-node'],
  };
}

function failedQueueStub(number, description) {
  return {
    number: String(number),
    description,
    status: '❌ Failed',
    finalState: 'FAILED',
    commit: null,
    source: 'queue-stub',
    sourceNode: 'Chriss-Mac-mini.local',
    queueRowId: 9,
    flags: ['no-commit', 'completion-log-overlay'],
  };
}

// A realistic mixed feed: another node's spine, archive overlays, a physical
// duplicate of #1594, this node's failed smoke-test stubs, and the legitimate
// #1432–#1453 band.
function mixedFeed() {
  const legit = [1432, 1441, 1445, 1447, 1450, 1451, 1452, 1453]
    .map(n => logSpineEntry(n, `Legitimate implementation #${n}`, `c0ffee${n}`));
  return [
    ...legit,
    // #1594 exists twice in COMPLETION_LOG.md and twice in the archive.
    logSpineEntry(1594, 'Legacy duplicate', 'dupe111'),
    logSpineEntry(1594, 'Legacy duplicate', 'dupe111'),
    { ...logSpineEntry(1594, 'Legacy duplicate archive overlay', 'dupe111'), source: 'completion-log-archive' },
    logSpineEntry(1597, 'Smoke test archive entry'),
    logSpineEntry(1598, 'Smoke test archive entry'),
    failedQueueStub(1595, 'Mac node smoke test (LOW)'),
    failedQueueStub(1596, 'Mac node smoke test (LOW)'),
    failedQueueStub(1597, 'Mac node smoke test (LOW)'),
    failedQueueStub(1598, '[HereForIt] Prompt #1598 — Mac node smoke test (LOW, Codex)'),
  ];
}

// ---------------------------------------------------------------------------
// Range normalization + merge determinism
// ---------------------------------------------------------------------------

test('range normalization sorts, dedupes and coalesces adjacent fragments', () => {
  assert.deepEqual(normalizeSuppressedRanges([[3, 4], [1, 2]]), [[1, 4]]);
  assert.deepEqual(normalizeSuppressedRanges([[1, 10], [2, 5]]), [[1, 10]]);
  assert.deepEqual(normalizeSuppressedRanges([[1565, 1598], [1565, 1598]]), [[1565, 1598]]);
});

test('invalid range shapes are dropped, never guessed', () => {
  assert.deepEqual(normalizeSuppressedRanges([[5, 1], [0, 3], ['a', 'b'], [1], null, [2, 4]]), [[2, 4]]);
  assert.deepEqual(normalizeSuppressedRanges(null), []);
});

test('merging suppression sources is order-independent and additive', () => {
  const fromLedger = mergeSuppressionSources({
    correctionState: { suppressedRanges: AUTHORITATIVE_RANGES },
    mirrorRanges: [],
  });
  const fromMirror = mergeSuppressionSources({
    correctionState: null,
    mirrorRanges: AUTHORITATIVE_RANGES,
  });
  // Whichever source carries the correction, the outcome is identical — this is
  // what makes suppression node-independent.
  assert.equal(suppressionSignature(fromLedger), suppressionSignature(fromMirror));

  // A node holding only the stale local ranges under-suppresses; once the
  // authoritative ranges are present the union covers the 15xx band on BOTH.
  const staleOnly = mergeSuppressionSources({ correctionState: { suppressedRanges: STALE_LOCAL_RANGES } });
  assert.equal(isEntrySuppressed({ number: '1598' }, staleOnly), false);

  const reconciled = mergeSuppressionSources({
    correctionState: { suppressedRanges: STALE_LOCAL_RANGES },
    mirrorRanges: AUTHORITATIVE_RANGES,
  });
  assert.equal(isEntrySuppressed({ number: '1598' }, reconciled), true);
});

test('two nodes with differently-split but equivalent ledgers agree exactly', () => {
  const nodeA = mergeSuppressionSources({ correctionState: { suppressedRanges: [[1565, 1598]] } });
  const nodeB = mergeSuppressionSources({
    correctionState: { suppressedRanges: [[1565, 1580]] },
    mirrorRanges: [[1581, 1598]],
  });
  assert.equal(suppressionSignature(nodeA), suppressionSignature(nodeB));
});

// ---------------------------------------------------------------------------
// The choke point: every source, before counting/sorting/paginating/focusing
// ---------------------------------------------------------------------------

test('suppression applies to every source: spine, archive overlay, duplicates and local stubs', () => {
  const visible = filterSuppressedCompletionEntries(mixedFeed(), AUTHORITATIVE_RANGES);
  const numbers = visible.map(e => e.number);

  for (const n of ['1594', '1595', '1596', '1597', '1598']) {
    assert.equal(numbers.includes(n), false, `#${n} must be suppressed on every source`);
  }
  // Both physical duplicates of #1594 and its archive overlay are gone.
  assert.equal(numbers.filter(n => n === '1594').length, 0);
  // No local queue stub survived either.
  assert.equal(visible.some(e => e.source === 'queue-stub'), false);
});

test('legitimate #1432-#1453 entries survive suppression and stay queryable', () => {
  const visible = filterSuppressedCompletionEntries(mixedFeed(), AUTHORITATIVE_RANGES);
  for (const n of [1432, 1441, 1445, 1447, 1450, 1451, 1452, 1453]) {
    const found = visible.find(e => e.number === String(n));
    assert.ok(found, `#${n} must remain visible`);
    assert.equal(found.description, `Legitimate implementation #${n}`);
  }
  assert.equal(visible.length, 8, 'exactly the eight legitimate entries remain');
});

test('totals and pagination are computed from the suppressed set, not the raw one', () => {
  const raw = mixedFeed();
  const visible = filterSuppressedCompletionEntries(raw, AUTHORITATIVE_RANGES);
  assert.equal(raw.length, 17);
  assert.equal(visible.length, 8);

  // Newest-first focus: the first card must never be a suppressed entry.
  const sorted = [...visible].sort((a, b) => Number(b.number) - Number(a.number));
  assert.equal(sorted[0].number, '1453');
  assert.equal(sorted.slice(0, 3).map(e => e.number).join(','), '1453,1452,1451');
});

test('a suffixed duplicate label is suppressed with its base number', () => {
  const ranges = [[1594, 1594]];
  assert.equal(isEntrySuppressed({ number: '1594~2' }, ranges), true);
  assert.equal(isEntrySuppressed({ number: '1594b' }, ranges), true);
  assert.equal(isEntrySuppressed({ number: '1593' }, ranges), false);
});

test('an entry is suppressed by any label it carries, including its pre-renumber one', () => {
  assert.equal(isEntrySuppressed({ number: '900', originalNumber: '1598' }, AUTHORITATIVE_RANGES), true);
});

test('an empty range set returns the input untouched', () => {
  const feed = mixedFeed();
  assert.equal(filterSuppressedCompletionEntries(feed, []), feed);
});

// ---------------------------------------------------------------------------
// Status buckets: Failed must stay Failed
// ---------------------------------------------------------------------------

test('failure evidence is recognized across status, finalState and notShippedKind', () => {
  assert.equal(hasFailureEvidence({ status: '❌ Failed' }), true);
  assert.equal(hasFailureEvidence({ finalState: 'FAILED' }), true);
  assert.equal(hasFailureEvidence({ notShippedKind: 'cancelled' }), true);
  assert.equal(hasFailureEvidence({ status: '✅ Shipped' }), false);
  // Absence of a status is absence of evidence, not evidence of failure.
  assert.equal(hasFailureEvidence({ status: '' }), false);
});

test('a failed row is never relabelled "Completed - unverified"', () => {
  const view = toViewEntry({
    number: '1598',
    description: 'Mac node smoke test (LOW, Codex)',
    status: 'failed',
    finalState: 'FAILED',
    source: 'queue-stub',
    commit: null,
    // The archive overlay carried no outcome evidence, so the resolver reached
    // for COMPLETED_UNVERIFIED — which used to win over the row's own verdict.
    terminalReason: { state: 'COMPLETED_UNVERIFIED', headline: 'Completed - unverified' },
  });
  assert.doesNotMatch(String(view.status), /completed\s*-\s*unverified/i);
  assert.match(String(view.status), /failed/i);
});

test('a row with no failure evidence still reports completed-unverified', () => {
  // Guards the other direction: the #6519 change must not turn every
  // completed-unverified verdict into a failure. Mirrors the audit shape in
  // src/completion-projection.test.js.
  const view = toViewEntry({
    number: '1417',
    description: 'Registry reconciliation audit',
    status: 'completed',
    finalState: 'COMPLETED_UNVERIFIED',
    expectedOutcome: 'none',
    commit: '24505915634152fe56dbf6dffab88c3e0ca85e0a',
    commitVerifiedHash: '24505915634152fe56dbf6dffab88c3e0ca85e0a',
    source: 'queue-stub',
    terminalReason: {
      state: 'COMPLETED_UNVERIFIED',
      headline: 'Completed unverified — audit artifact recovered from result file',
      evidence: { exitCode: 1, exitCodeDiagnosticOnly: true },
    },
  });
  assert.equal(view.status, 'Completed - unverified');
});

// ---------------------------------------------------------------------------
// nextNumber: authoritative sequence, never the maximum visible label
// ---------------------------------------------------------------------------

test('a failed stub still reserves its number when it is NOT suppressed', () => {
  // Deliberate policy, unchanged by #6519: #1598 was assigned and attempted, so
  // reissuing it would collide. Suppression — not failure — is what removes it.
  const entries = [
    logSpineEntry(1453, 'Track Gemini spend', 'c0ffee1453'),
    failedQueueStub(1598, 'Mac node smoke test'),
  ];
  assert.equal(computeNextPromptNumber(entries), 1599);
});

test('suppression is what keeps a failed smoke-test stub out of nextNumber', () => {
  const entries = [
    logSpineEntry(1453, 'Track Gemini spend', 'c0ffee1453'),
    failedQueueStub(1598, 'Mac node smoke test'),
  ];
  // Same input, correct ranges applied first: 1599 becomes 1454.
  const visible = filterSuppressedCompletionEntries(entries, AUTHORITATIVE_RANGES);
  assert.equal(computeNextPromptNumber(visible), 1454);
});

test('nextNumber comes from the authoritative counter, not the visible maximum', () => {
  const entries = filterSuppressedCompletionEntries(mixedFeed(), AUTHORITATIVE_RANGES);
  const { nextNumber, source } = resolveNextPromptNumber({
    counterState: { nextNumber: 1454 },
    entries,
    ranges: AUTHORITATIVE_RANGES,
    fallbackFn: computeNextPromptNumber,
  });
  assert.equal(nextNumber, 1454);
  assert.equal(source, 'authority-counter');
});

test('a stray unsuppressed failed stub cannot raise the authoritative next number', () => {
  // The exact Mac defect: #1598 present, ranges stale, so it survives filtering.
  const entries = filterSuppressedCompletionEntries(mixedFeed(), STALE_LOCAL_RANGES);
  assert.ok(entries.some(e => e.number === '1598'), 'precondition: #1598 is still visible');

  const { nextNumber } = resolveNextPromptNumber({
    counterState: { nextNumber: 1454 },
    entries,
    ranges: STALE_LOCAL_RANGES,
    fallbackFn: computeNextPromptNumber,
  });
  assert.equal(nextNumber, 1454, 'the authority wins over a stray visible label');
});

test('both nodes derive the same next number from the same authority', () => {
  // Node A holds no local queue rows; node B holds the failed smoke-test stubs.
  const nodeA = filterSuppressedCompletionEntries(
    mixedFeed().filter(e => e.source !== 'queue-stub'),
    AUTHORITATIVE_RANGES,
  );
  const nodeB = filterSuppressedCompletionEntries(mixedFeed(), AUTHORITATIVE_RANGES);
  const counterState = { nextNumber: 1454 };

  const a = resolveNextPromptNumber({ counterState, entries: nodeA, ranges: AUTHORITATIVE_RANGES, fallbackFn: computeNextPromptNumber });
  const b = resolveNextPromptNumber({ counterState, entries: nodeB, ranges: AUTHORITATIVE_RANGES, fallbackFn: computeNextPromptNumber });
  assert.equal(a.nextNumber, b.nextNumber);
  assert.equal(a.nextNumber, 1454);
  // ...and identical visible sets despite different raw local databases.
  assert.deepEqual(nodeA.map(e => e.number), nodeB.map(e => e.number));
});

test('with no durable counter the replicated completion spine decides', () => {
  const entries = filterSuppressedCompletionEntries(mixedFeed(), AUTHORITATIVE_RANGES);
  const { nextNumber, source } = resolveNextPromptNumber({
    counterState: null,
    entries,
    ranges: AUTHORITATIVE_RANGES,
    fallbackFn: computeNextPromptNumber,
  });
  assert.equal(nextNumber, 1454);
  assert.equal(source, 'completion-spine');
});

test('the node-local assignment high-water mark never enters the read path', () => {
  // HereForIt's Mac holds prompt_number_assignments rows (3800/1447/1454) that
  // the other node does not. If those leaked into nextNumber the two nodes
  // would disagree again — the exact defect class #6519 removes.
  const entries = filterSuppressedCompletionEntries(mixedFeed(), AUTHORITATIVE_RANGES);
  const withHighWater = resolveNextPromptNumber({
    counterState: { nextNumber: null, highWater: 3800 },
    entries,
    ranges: AUTHORITATIVE_RANGES,
    fallbackFn: computeNextPromptNumber,
  });
  const withoutHighWater = resolveNextPromptNumber({
    counterState: null,
    entries,
    ranges: AUTHORITATIVE_RANGES,
    fallbackFn: computeNextPromptNumber,
  });
  assert.equal(withHighWater.nextNumber, withoutHighWater.nextNumber);
  assert.equal(withHighWater.nextNumber, 1454);
});

test('the bootstrap fallback still excludes suppressed entries and failed stubs', () => {
  // Unsuppressed feed, no authority: the failed stubs must still not count.
  const { nextNumber } = resolveNextPromptNumber({
    counterState: null,
    entries: mixedFeed(),
    ranges: AUTHORITATIVE_RANGES,
    fallbackFn: computeNextPromptNumber,
  });
  assert.equal(nextNumber, 1454);
});

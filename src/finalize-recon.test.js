// Unit tests for the observe-only finalize-reconciliation sweep (#2981a).
// Verifies match / divergent / absent classification and the pure would-be
// verdict computation over fixture result files.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  rawStatusFromResult,
  statusCanonical,
  normalizeCommitToken,
  commitsEquivalent,
  computeWouldBeVerdict,
  compareVerdict,
  classifyFinalizeRecon,
  selectFinalizeReconRows,
  annotateFinalizeReconAttempts,
  detectDuplicateLogEntries,
  buildFinalizeReconClaimIndex,
  finalizeReconCallbacksForRow,
  legacyCommitClaimedBySibling,
  RESULT_FILE_EPOCH,
  DEFAULT_FINALIZE_RECON_LIMIT,
} from './finalize-recon.js';

const SPAWN = '2026-06-01T00:00:00.000Z';
const AFTER = '2026-06-01T00:05:00.000Z';

// A shipped run: clean exit, one commit tagged with the prompt number.
const SHIPPED_RESULT = {
  schemaVersion: 1,
  queueRowId: 101,
  promptNumber: '2900',
  exitCode: 0,
  signal: null,
  headBefore: 'aaaa',
  headAfter: 'bbbb',
  commits: [{ hash: 'deadbeefcafef00d', message: '[Orbit] Prompt #2900 - feature', committedAt: AFTER, touchedFiles: ['src/example.js'] }],
  expectsCommit: false,
  agentSummary: { status: 'Shipped' },
  timestamp: AFTER,
};

test('rawStatusFromResult maps exit/signal/needsInput', () => {
  assert.equal(rawStatusFromResult({ exitCode: 0, signal: null, needsInput: { pending: false } }), 'completed');
  assert.equal(rawStatusFromResult({ exitCode: 1, signal: null }), 'failed');
  assert.equal(rawStatusFromResult({ exitCode: 0, signal: 'SIGKILL' }), 'failed');
  assert.equal(rawStatusFromResult({ exitCode: 0, needsInput: { pending: true } }), 'needs_input');
  assert.equal(rawStatusFromResult(null), 'completed');
});

test('statusCanonical buckets labels, raw tokens, and icons', () => {
  assert.equal(statusCanonical('completed'), 'completed');
  assert.equal(statusCanonical('✅ Shipped'), 'completed');
  assert.equal(statusCanonical('⚠️ Partial'), 'partial');
  assert.equal(statusCanonical('needs_input'), 'partial'); // collapses into ⚠️ bucket
  assert.equal(statusCanonical('❌ Failed'), 'failed');
  assert.equal(statusCanonical('🚫 Cancelled'), 'cancelled');
  assert.equal(statusCanonical(''), 'unknown');
});

test('commit normalization + prefix-tolerant equivalence', () => {
  assert.equal(normalizeCommitToken('(none)'), '');
  assert.equal(normalizeCommitToken('NONE'), '');
  assert.equal(normalizeCommitToken('(pending)'), '');
  assert.equal(normalizeCommitToken('AbC1234'), 'abc1234');
  assert.ok(commitsEquivalent('none', 'none'));
  assert.ok(commitsEquivalent('deadbee', 'deadbeefcafef00d')); // short vs full
  assert.ok(!commitsEquivalent('none', 'deadbeef'));           // one has a commit
  assert.ok(!commitsEquivalent('abc1234', 'def5678'));
});

test('matching result → no diffs → match', async () => {
  const wouldBe = await computeWouldBeVerdict({ result: SHIPPED_RESULT, promptNumber: '2900', spawnTimeIso: SPAWN });
  assert.equal(wouldBe.status, 'completed');
  assert.equal(wouldBe.commit, 'deadbeefcafef00d');
  assert.equal(wouldBe.needsInputPending, false);
  const legacy = { status: '✅ Shipped', commit: 'deadbee', needsInputPending: false };
  const diffs = compareVerdict({ wouldBe, legacy });
  assert.deepEqual(diffs, []);
  assert.equal(classifyFinalizeRecon({ resultPresent: true, diffs }), 'match');
});

test('mismatched status → divergent on status field', async () => {
  const wouldBe = await computeWouldBeVerdict({ result: SHIPPED_RESULT, promptNumber: '2900', spawnTimeIso: SPAWN });
  const legacy = { status: '❌ Failed', commit: 'deadbee', needsInputPending: false };
  const diffs = compareVerdict({ wouldBe, legacy });
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].field, 'status');
  assert.equal(classifyFinalizeRecon({ resultPresent: true, diffs }), 'divergent');
});

test('mismatched commit → divergent on commit field', async () => {
  const wouldBe = await computeWouldBeVerdict({ result: SHIPPED_RESULT, promptNumber: '2900', spawnTimeIso: SPAWN });
  const legacy = { status: '✅ Shipped', commit: 'none', needsInputPending: false };
  const diffs = compareVerdict({ wouldBe, legacy });
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].field, 'commit');
});

test('clean result with attributed commit vs legacy none emits commit diff', async () => {
  const result = {
    ...SHIPPED_RESULT,
    promptNumber: '3028a',
    commits: [{ hash: 'abc12345abc12345abc12345abc12345abc12345', message: '[Orbit] Prompt #3028a - fix attribution', committedAt: AFTER, touchedFiles: ['src/example.js'] }],
  };
  const wouldBe = await computeWouldBeVerdict({ result, promptNumber: '3028a', spawnTimeIso: SPAWN });
  const legacy = { status: 'Shipped', commit: 'none', needsInputPending: false };
  const diffs = compareVerdict({ wouldBe, legacy });
  assert.deepEqual(diffs, [{
    field: 'commit',
    legacy: 'none',
    result: 'abc12345abc12345abc12345abc12345abc12345',
  }]);
});

test('non-zero result exit vs legacy shipped emits status diff', async () => {
  const result = { ...SHIPPED_RESULT, exitCode: 1 };
  const wouldBe = await computeWouldBeVerdict({ result, promptNumber: '2900', spawnTimeIso: SPAWN });
  const legacy = { status: 'Shipped', commit: 'deadbee', needsInputPending: false };
  const diffs = compareVerdict({ wouldBe, legacy });
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].field, 'status');
  assert.equal(diffs[0].legacy, 'Shipped');
  assert.equal(diffs[0].result, 'failed');
});

test('pending needsInput result vs legacy non-pending emits needsInput diff', async () => {
  const result = { ...SHIPPED_RESULT, needsInput: { pending: true, question: 'Need input?' } };
  const wouldBe = await computeWouldBeVerdict({ result, promptNumber: '2900', spawnTimeIso: SPAWN });
  const legacy = { status: 'Partial', commit: 'deadbee', needsInputPending: false };
  const diffs = compareVerdict({ wouldBe, legacy });
  assert.deepEqual(diffs, [{ field: 'needsInput', legacy: false, result: true }]);
});

test('mismatched needsInput → divergent on needsInput field', async () => {
  const wouldBe = await computeWouldBeVerdict({ result: SHIPPED_RESULT, promptNumber: '2900', spawnTimeIso: SPAWN });
  const legacy = { status: '✅ Shipped', commit: 'deadbee', needsInputPending: true };
  const diffs = compareVerdict({ wouldBe, legacy });
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].field, 'needsInput');
});

test('legacy.commit === null skips the commit field', async () => {
  const wouldBe = await computeWouldBeVerdict({ result: SHIPPED_RESULT, promptNumber: '2900', spawnTimeIso: SPAWN });
  const legacy = { status: '✅ Shipped', commit: null, needsInputPending: false };
  const diffs = compareVerdict({ wouldBe, legacy });
  assert.deepEqual(diffs, []);
});

test('missing result file → absent (coverage gap, never divergent)', () => {
  assert.equal(classifyFinalizeRecon({ resultPresent: false, diffs: [] }), 'absent');
});

test('detectDuplicateLogEntries treats newest-first highest index as authoritative', () => {
  const duplicateNewest = { number: '3200', commit: 'newer-duplicate' };
  const other = { number: '3201', commit: 'other' };
  const duplicateMiddle = { prompt_number: '#3200', commit: 'middle-duplicate' };
  const authoritativeOldest = { promptNumber: '3200', commit: 'oldest-authoritative' };
  const entries = [duplicateNewest, other, duplicateMiddle, authoritativeOldest];

  const duplicates = detectDuplicateLogEntries(entries);
  assert.equal(duplicates.size, 1);
  assert.equal(duplicates.get('3200').authoritativeEntry, authoritativeOldest);
  assert.deepEqual(duplicates.get('3200').duplicateEntries, [duplicateNewest, duplicateMiddle]);
});

test('superseded rows take precedence over duplicate completion-log entries', () => {
  const rows = [
    { id: 6060, prompt_number: '3202', status: 'failed' },
    { id: 6061, prompt_number: '3202', status: 'completed' },
  ];
  const annotations = annotateFinalizeReconAttempts(rows);
  const logEntries = [
    { number: '3202', commit: 'newer-duplicate' },
    { number: '3202', commit: 'oldest-authoritative' },
  ];
  const duplicates = detectDuplicateLogEntries(logEntries);
  const firstRowCategory = classifyFinalizeRecon({
    resultPresent: true,
    diffs: [],
    annotation: annotations.get(6060),
  });
  const wouldBeDuplicate = duplicates.get('3202').duplicateEntries.includes(logEntries[0]);

  assert.equal(wouldBeDuplicate, true);
  assert.equal(firstRowCategory, 'superseded');
});

test('mix-mode category counts include duplicate as exclusive bucket', () => {
  const rows = [
    { id: 6070, prompt_number: '3203', status: 'failed' },
    { id: 6071, prompt_number: '3203', status: 'completed' },
    { id: 6072, prompt_number: '3204', status: 'completed' },
    { id: 6073, prompt_number: '3205', status: 'completed' },
    { id: 6074, prompt_number: '3206', status: 'completed' },
    { id: 6075, prompt_number: '3207', status: 'completed' },
  ];
  const annotations = annotateFinalizeReconAttempts(rows);
  const logEntries = [
    { number: '3204', commit: 'newer-duplicate' },
    { number: '3204', commit: 'oldest-authoritative' },
  ];
  const duplicates = detectDuplicateLogEntries(logEntries);
  const lookup = new Map();
  for (const entry of logEntries) {
    if (!lookup.has(entry.number)) lookup.set(entry.number, entry);
  }
  const categories = [];

  for (const row of rows) {
    const label = String(row.prompt_number);
    const preCategory = classifyFinalizeRecon({
      resultPresent: !['3204', '3207'].includes(label),
      diffs: [],
      annotation: annotations.get(row.id),
    });
    if (preCategory === 'superseded') {
      categories.push('superseded');
      continue;
    }
    const group = duplicates.get(label);
    const loggedMeta = lookup.get(label);
    if (group && loggedMeta && group.duplicateEntries.includes(loggedMeta)) {
      categories.push('duplicate');
      continue;
    }
    if (preCategory === 'absent') {
      categories.push('absent');
      continue;
    }
    categories.push(label === '3206' ? 'divergent' : 'match');
  }

  assert.deepEqual(categories, ['superseded', 'match', 'duplicate', 'match', 'divergent', 'absent']);
  assert.equal(categories.filter(c => c === 'duplicate').length, 1);
  assert.equal(categories.filter(c => c === 'match').length, 2);
  assert.equal(categories.filter(c => c === 'divergent').length, 1);
  assert.equal(categories.filter(c => c === 'absent').length, 1);
  assert.equal(categories.filter(c => c === 'superseded').length, 1);
  assert.equal(categories.length, rows.length);
});

test('no-commit run with limited sweep context follows canonical missing-commit verdict', async () => {
  const auditResult = {
    schemaVersion: 1, exitCode: 0, signal: null, commits: [],
    needsInput: { pending: false }, agentSummary: { status: 'Shipped' },
  };
  const wouldBe = await computeWouldBeVerdict({ result: auditResult, promptNumber: '2901', spawnTimeIso: SPAWN });
  assert.equal(wouldBe.status, 'partial');
  assert.equal(wouldBe.commit, 'none');
});

test('no-commit run without summary → partial', async () => {
  const parkedResult = {
    schemaVersion: 1, exitCode: 0, signal: null, commits: [],
    needsInput: { pending: false }, agentSummary: null,
  };
  const wouldBe = await computeWouldBeVerdict({ result: parkedResult, promptNumber: '2902', spawnTimeIso: SPAWN });
  assert.equal(wouldBe.status, 'partial');
});

test('row selection excludes pre-result-file epoch rows and preserves in-epoch coverage classes', async () => {
  const rows = [
    { id: RESULT_FILE_EPOCH - 1, prompt_number: '2899', status: 'completed' },
    { id: RESULT_FILE_EPOCH, prompt_number: '2900', status: 'completed' },
    { id: RESULT_FILE_EPOCH + 1, prompt_number: '2901', status: 'completed' },
    { id: RESULT_FILE_EPOCH + 2, prompt_number: '2902', status: 'failed' },
    { id: RESULT_FILE_EPOCH + 3, prompt_number: '', status: 'completed' },
    { id: RESULT_FILE_EPOCH + 4, prompt_number: '2904', status: 'running' },
  ];

  const selected = selectFinalizeReconRows(rows, { limit: DEFAULT_FINALIZE_RECON_LIMIT });
  assert.deepEqual(selected.map((row) => row.id), [RESULT_FILE_EPOCH + 2, RESULT_FILE_EPOCH + 1, RESULT_FILE_EPOCH]);

  const matchingWouldBe = await computeWouldBeVerdict({ result: SHIPPED_RESULT, promptNumber: '2900', spawnTimeIso: SPAWN });
  assert.equal(classifyFinalizeRecon({
    resultPresent: true,
    diffs: compareVerdict({
      wouldBe: matchingWouldBe,
      legacy: { status: '✅ Shipped', commit: 'deadbee', needsInputPending: false },
    }),
  }), 'match');

  assert.equal(classifyFinalizeRecon({
    resultPresent: true,
    diffs: compareVerdict({
      wouldBe: matchingWouldBe,
      legacy: { status: '❌ Failed', commit: 'deadbee', needsInputPending: false },
    }),
  }), 'divergent');

  assert.equal(classifyFinalizeRecon({ resultPresent: false, diffs: [] }), 'absent');
});

test('failed attempt followed by shipped retry marks failed row superseded', () => {
  const rows = [
    { id: 6000, prompt_number: '3100', status: 'failed' },
    { id: 6005, prompt_number: '3100', status: 'completed' },
  ];
  const annotations = annotateFinalizeReconAttempts(rows);
  assert.deepEqual(annotations.get(6000), {
    authoritative: false,
    supersededBy: 6005,
    promptNumber: '3100',
  });
  assert.deepEqual(annotations.get(6005), {
    authoritative: true,
    supersededBy: null,
    promptNumber: '3100',
  });
  assert.equal(classifyFinalizeRecon({
    resultPresent: true,
    diffs: [{ field: 'status', legacy: 'Failed', result: 'completed' }],
    annotation: annotations.get(6000),
  }), 'superseded');
});

test('shipped attempt followed by failed rerun keeps shipped row authoritative', async () => {
  const rows = [
    { id: 6010, prompt_number: '3101', status: 'completed', started_at: SPAWN },
    { id: 6015, prompt_number: '3101', status: 'failed', started_at: AFTER },
  ];
  const commitHash = '1111111111111111111111111111111111111111';
  const resultByRowId = new Map([
    [6010, {
      ...SHIPPED_RESULT,
      queueRowId: 6010,
      promptNumber: '3101',
      commits: [{ hash: commitHash, message: '[Orbit] Prompt #3101 - shipped first', committedAt: AFTER, touchedFiles: ['src/example.js'] }],
    }],
    [6015, {
      schemaVersion: 1,
      queueRowId: 6015,
      promptNumber: '3101',
      exitCode: 1,
      signal: null,
      commits: [],
      expectsCommit: false,
      agentSummary: { status: 'Failed' },
      timestamp: AFTER,
    }],
  ]);

  const annotations = annotateFinalizeReconAttempts(rows);
  assert.equal(annotations.get(6010).authoritative, true);
  assert.equal(annotations.get(6015).authoritative, false);
  assert.equal(annotations.get(6015).supersededBy, 6010);

  const claimIndex = buildFinalizeReconClaimIndex({ rows, resultByRowId });
  assert.equal(claimIndex.claimsByHash.get(commitHash).rowId, 6010);
  assert.equal(finalizeReconCallbacksForRow(claimIndex, 6010).isClaimedByOther(commitHash), false);
  assert.equal(finalizeReconCallbacksForRow(claimIndex, 6015).isClaimedByOther(commitHash), true);

  const wouldBe = await computeWouldBeVerdict({
    result: resultByRowId.get(6010),
    promptNumber: '3101',
    spawnTimeIso: SPAWN,
    ...finalizeReconCallbacksForRow(claimIndex, 6010),
  });
  assert.deepEqual(compareVerdict({
    wouldBe,
    legacy: { status: 'Shipped', commit: commitHash.slice(0, 8), needsInputPending: false },
  }), []);
  assert.equal(classifyFinalizeRecon({
    resultPresent: true,
    diffs: [{ field: 'status', legacy: 'Failed', result: 'completed' }],
    annotation: annotations.get(6015),
  }), 'superseded');
});

test('single attempt remains unaffected', () => {
  const rows = [{ id: 6020, prompt_number: '3102', status: 'completed' }];
  const annotations = annotateFinalizeReconAttempts(rows);
  assert.equal(annotations.get(6020).authoritative, true);
  assert.equal(classifyFinalizeRecon({ resultPresent: true, diffs: [], annotation: annotations.get(6020) }), 'match');
  assert.equal(classifyFinalizeRecon({
    resultPresent: true,
    diffs: [{ field: 'commit', legacy: 'none', result: 'abc123' }],
    annotation: annotations.get(6020),
  }), 'divergent');
});

test('suffix prompt numbers are separate attempt groups', () => {
  const rows = [
    { id: 6030, prompt_number: '3026', status: 'completed' },
    { id: 6031, prompt_number: '3026a', status: 'completed' },
  ];
  const annotations = annotateFinalizeReconAttempts(rows);
  assert.equal(annotations.get(6030).authoritative, true);
  assert.equal(annotations.get(6031).authoritative, true);
  assert.equal(annotations.get(6030).supersededBy, null);
  assert.equal(annotations.get(6031).supersededBy, null);
});

test('coverage denominator and divergence count exclude superseded rows', () => {
  const rows = [
    { id: 6040, prompt_number: '3103', status: 'failed' },
    { id: 6041, prompt_number: '3103', status: 'completed' },
    { id: 6042, prompt_number: '3104', status: 'completed' },
  ];
  const annotations = annotateFinalizeReconAttempts(rows);
  const categories = [
    classifyFinalizeRecon({ resultPresent: true, diffs: [{ field: 'status' }], annotation: annotations.get(6040) }),
    classifyFinalizeRecon({ resultPresent: true, diffs: [], annotation: annotations.get(6041) }),
    classifyFinalizeRecon({ resultPresent: false, diffs: [], annotation: annotations.get(6042) }),
  ];
  assert.deepEqual(categories, ['superseded', 'match', 'absent']);
  const superseded = categories.filter(c => c === 'superseded').length;
  const divergent = categories.filter(c => c === 'divergent').length;
  const coverageDenominator = rows.length - superseded;
  assert.equal(superseded, 1);
  assert.equal(divergent, 0);
  assert.equal(coverageDenominator, 2);
});

test('authoritative row does not diverge on commit owned by superseded sibling', async () => {
  const siblingCommit = '2222222222222222222222222222222222222222';
  const rows = [
    { id: 6050, prompt_number: '3105', status: 'failed', started_at: SPAWN },
    { id: 6051, prompt_number: '3105', status: 'partial', started_at: AFTER },
  ];
  const resultByRowId = new Map([
    [6050, {
      schemaVersion: 1,
      queueRowId: 6050,
      promptNumber: '3105',
      exitCode: 1,
      signal: null,
      commits: [{ hash: siblingCommit, message: '[Orbit] Prompt #3105 - failed with commit', committedAt: AFTER, touchedFiles: ['src/example.js'] }],
      expectsCommit: false,
      timestamp: AFTER,
    }],
    [6051, {
      schemaVersion: 1,
      queueRowId: 6051,
      promptNumber: '3105',
      exitCode: 0,
      signal: null,
      commits: [],
      expectsCommit: true,
      timestamp: AFTER,
    }],
  ]);
  const annotations = annotateFinalizeReconAttempts(rows);
  const claimIndex = buildFinalizeReconClaimIndex({ rows, resultByRowId });
  assert.equal(annotations.get(6050).authoritative, false);
  assert.equal(annotations.get(6051).authoritative, true);
  assert.equal(claimIndex.claimsByHash.get(siblingCommit).rowId, 6050);
  assert.equal(legacyCommitClaimedBySibling({
    row: rows[1],
    legacyCommit: siblingCommit.slice(0, 8),
    annotations,
    claimIndex,
  }), true);

  const wouldBe = await computeWouldBeVerdict({
    result: resultByRowId.get(6051),
    promptNumber: '3105',
    spawnTimeIso: AFTER,
    ...finalizeReconCallbacksForRow(claimIndex, 6051),
  });
  const diffs = compareVerdict({
    wouldBe,
    legacy: { status: 'Partial', commit: null, needsInputPending: false },
  });
  assert.equal(diffs.some(diff => diff.field === 'commit'), false);
});

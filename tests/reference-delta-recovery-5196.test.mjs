import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  advanceReferenceDeltaCursor,
  classifyReferenceDeltaCandidate,
  createReferenceDeltaDryRunReport,
  recordReferenceDeltaOutcome,
  resolveReferenceDeltaBackfillRequest,
  resolveReferenceDeltaPath,
  referenceDeltaOutcome,
  referenceDeltaRowIdentity,
  referenceDeltaRowsNeedingScan,
  referenceDeltaShipmentEvidence,
  renderReferenceDeltaFleetBackfillPrompt,
  selectReferenceDeltaBackfillRows,
  selectReferenceDeltaRowsSinceBoundary,
} from '../src/reference-delta.js';

const fixture = (number, title, status = 'completed', extra = {}) => ({
  id: extra.id,
  status,
  prompt_number: String(number),
  content: `[Orbit] Prompt #${number} — ${title}`,
  report_summary: extra.report_summary || `Lets users use ${title}.`,
  updated_at: extra.updated_at,
  commit_verified_hash: extra.commit_verified_hash,
});

test('completion-order cursor advances by durable row identity rather than prompt number', () => {
  const rows = [
    fixture(6842, 'Later-numbered capability', 'completed', { id: 42, updated_at: '2020-01-01T00:00:01Z' }),
    fixture(6819, 'Lower-numbered late capability', 'completed', { id: 19, updated_at: '2020-01-01T00:00:02Z' }),
  ];
  const cursor = advanceReferenceDeltaCursor(null, rows);
  assert.equal(cursor.rowIdentity, 'row:19');
  assert.equal(cursor.completionOrder, Date.parse('2020-01-01T00:00:02Z'));
});

test('AI error outcomes retain a compact diagnostic without adding it to terminal outcomes', () => {
  const detail = `Gemini API error 429: ${'quota exhausted '.repeat(40)}`;
  const aiError = referenceDeltaOutcome({ outcome: 'ai_error', reason: 'Gemini API error 429', errorMessage: detail });
  const appended = referenceDeltaOutcome({ outcome: 'appended', reason: 'classifier_approved', errorMessage: detail, terminal: true });

  assert.equal(aiError.error_message.length, 300);
  assert.match(aiError.error_message, /^Gemini API error 429:/);
  assert.equal('error_message' in appended, false);
});

// #8582 — the curation review is agent work: no model, no billed key.
test('reference curation records its review for the connected agent and never calls a model', () => {
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(serverSource, /_referenceDeltaGoogleApiKey|callSivants\('reference_delta'/);
  assert.match(serverSource, /kind: 'reference_delta',\s*target: 'reference-curation'/);
  assert.match(serverSource, /parseCurationResponse\(JSON\.stringify\(\{ decisions: agentDecisions \}\)/);
});

test('Gemini errors and policy-version changes remain recoverable, while same-policy dispositions are idempotent', () => {
  const rows = [
    fixture(5054, 'Run Diary'),
    fixture(5057, 'Diary rendering fix'),
    fixture(5058, 'Run Diary search'),
  ];
  const ledger = {
    5054: referenceDeltaOutcome({ outcome: 'appended', policyVersion: 1, terminal: true }),
    5057: referenceDeltaOutcome({ outcome: 'classifier_rejected', policyVersion: 1, terminal: true }),
    5058: referenceDeltaOutcome({ outcome: 'ai_error', policyVersion: 1, terminal: false }),
  };
  assert.deepEqual(referenceDeltaRowsNeedingScan(rows, ledger, 1).map(row => row.prompt_number), ['5058']);
  assert.deepEqual(referenceDeltaRowsNeedingScan(rows, ledger, 2).map(row => row.prompt_number), ['5057', '5058']);
});

test('explicit backfill begins at #4724 and leaves every terminal shape available for shipment truth', () => {
  const rows = [
    fixture(4723, 'Earlier capability'),
    fixture(5054, 'Run Diary'),
    fixture(5057, 'Run Diary audit'),
    fixture(5058, 'Run Diary search'),
    fixture(5060, 'Failed prompt', 'failed'),
    fixture(5061, 'Cancelled prompt', 'cancelled'),
  ];
  assert.deepEqual(selectReferenceDeltaBackfillRows(rows).map(row => row.prompt_number), ['5054', '5057', '5058', '5060', '5061']);
});

test('an idempotent rerun has no candidates after appended outcomes are recorded', () => {
  const rows = [fixture(5054, 'Run Diary'), fixture(5057, 'Run Diary search'), fixture(5058, 'Run Diary export')];
  const ledger = Object.fromEntries(rows.map(row => [row.prompt_number, referenceDeltaOutcome({
    outcome: 'appended', policyVersion: 1, terminal: true,
  })]));
  assert.deepEqual(referenceDeltaRowsNeedingScan(rows, ledger, 1), []);
});

test('delta paths are derived from the project slug', () => {
  assert.equal(resolveReferenceDeltaPath('orbit'), 'context/core/orbit-reference-delta.md');
  assert.equal(resolveReferenceDeltaPath('imagestudio'), 'context/core/imagestudio-reference-delta.md');
  assert.equal(resolveReferenceDeltaPath('sample-app', 'custom-context'), 'custom-context/core/sample-app-reference-delta.md');
});

test('backfill requests default compatibly and reject unknown projects', () => {
  const projects = { orbit: { path: 'C:/Orbit' }, imagestudio: { path: 'C:/Image Studio' } };
  assert.deepEqual(resolveReferenceDeltaBackfillRequest({}, projects), {
    ok: true,
    project: 'orbit',
    fromPromptNumber: 4724,
  });
  assert.deepEqual(resolveReferenceDeltaBackfillRequest({ project: 'imagestudio', fromPromptNumber: 12 }, projects), {
    ok: true,
    project: 'imagestudio',
    fromPromptNumber: 12,
  });
  assert.equal(resolveReferenceDeltaBackfillRequest({ project: 'missing' }, projects).status, 404);
  assert.equal(resolveReferenceDeltaBackfillRequest({ project: 'orbit', fromPromptNumber: 0 }, projects).status, 400);
});

test('backfill route keeps the localhost guard and explicitly bypasses throttling', () => {
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(serverSource, /app\.post\('\/api\/reference-delta\/backfill', requireLocalhostOrToken/);
  assert.match(serverSource, /_runReferenceDeltaScan\(request\.project,[\s\S]*?backfill:\s*true,[\s\S]*?fromPromptNumber:\s*request\.fromPromptNumber/);
});

test('project-local boundaries do not let an Orbit-scale cursor suppress a small project', () => {
  const smallProjectRows = [
    fixture(75, 'Authentication for coverage', 'completed', { id: 1, updated_at: '2020-01-01T00:00:01Z' }),
    fixture('75a', 'Godot adapter', 'completed', { id: 2, updated_at: '2020-01-01T00:00:02Z' }),
    fixture(106, 'Self-check', 'completed', { id: 3, updated_at: '2020-01-01T00:00:03Z' }),
  ];
  const cursor = advanceReferenceDeltaCursor(null, [smallProjectRows[0]]);
  assert.deepEqual(selectReferenceDeltaRowsSinceBoundary(smallProjectRows, cursor).map(row => row.prompt_number), ['75a', '106']);
});

test('Boards chronology judges #6842 first and lower-numbered corrections exactly once', () => {
  const first = fixture(6842, 'Reference-delta investigation', 'completed', {
    id: 6842,
    updated_at: '2020-01-01T00:00:01Z',
  });
  const later = [
    fixture(6819, 'Boards MCP tools', 'completed', { id: 6819, updated_at: '2020-01-01T00:00:02Z' }),
    fixture(6820, 'Boards sidebar management', 'partial', { id: 6820, updated_at: '2020-01-01T00:00:03Z' }),
    fixture(6821, 'Boards Apollo context', 'partial', { id: 6821, updated_at: '2020-01-01T00:00:04Z' }),
    fixture(6838, 'Boards storage authority', 'launch_failed', { id: 6838, updated_at: '2020-01-01T00:00:05Z' }),
    fixture(6840, 'Verdict posture', 'completed', { id: 6840, updated_at: '2020-01-01T00:00:06Z' }),
    fixture(6841, 'Recovery attribution', 'completed', { id: 6841, updated_at: '2020-01-01T00:00:07Z' }),
  ];
  const cursor = advanceReferenceDeltaCursor(null, [first]);
  assert.deepEqual(selectReferenceDeltaRowsSinceBoundary([first, ...later], cursor).map(row => row.prompt_number),
    ['6819', '6820', '6821', '6838', '6840', '6841']);

  const ledger = {};
  for (const row of [first, ...later]) {
    const disposition = recordReferenceDeltaOutcome(ledger, row, referenceDeltaOutcome({
      outcome: classifyReferenceDeltaCandidate(row).candidate ? 'classifier_rejected' : 'heuristic_rejected',
      reason: classifyReferenceDeltaCandidate(row).reason,
      policyVersion: 3,
      terminal: true,
    }));
    ledger[disposition.key] = disposition.entry;
  }
  assert.deepEqual(referenceDeltaRowsNeedingScan([first, ...later], ledger, 3), []);
  assert.equal(Object.keys(ledger).length, 7);
});

test('gaps, suffixes, duplicate scans, and restart persistence use stable row identities', () => {
  const rows = [
    fixture(10, 'First', 'completed', { id: 10, updated_at: '2020-01-01T00:00:01Z' }),
    fixture('10a', 'Suffix', 'completed', { id: 11, updated_at: '2020-01-01T00:00:02Z' }),
    fixture(99, 'Gap', 'completed', { id: 12, updated_at: '2020-01-01T00:00:03Z' }),
  ];
  assert.deepEqual(selectReferenceDeltaRowsSinceBoundary(rows, null).map(referenceDeltaRowIdentity), ['row:10', 'row:11', 'row:12']);
  const persisted = {};
  for (const row of rows) {
    const recorded = recordReferenceDeltaOutcome(persisted, row, referenceDeltaOutcome({
      outcome: 'classifier_rejected', reason: 'fixture', policyVersion: 3, terminal: true,
    }));
    persisted[recorded.key] = recorded.entry;
  }
  const restartedLedger = JSON.parse(JSON.stringify(persisted));
  assert.deepEqual(referenceDeltaRowsNeedingScan(rows, restartedLedger, 3), []);
  assert.deepEqual(referenceDeltaRowsNeedingScan(rows, restartedLedger, 4), rows);
});

test('policy retries replace prior-version rejection outcomes but never retry an accepted row', () => {
  const rejected = fixture(20, 'Candidate', 'completed', { id: 20 });
  const accepted = fixture(21, 'Accepted', 'completed', { id: 21 });
  const ledger = {};
  for (const [row, outcome] of [[rejected, 'classifier_rejected'], [accepted, 'appended']]) {
    const recorded = recordReferenceDeltaOutcome(ledger, row, referenceDeltaOutcome({
      outcome, reason: 'v2', policyVersion: 2, terminal: true,
    }));
    ledger[recorded.key] = recorded.entry;
  }
  assert.deepEqual(referenceDeltaRowsNeedingScan([rejected, accepted], ledger, 3), [rejected]);
  const retried = recordReferenceDeltaOutcome(ledger, rejected, referenceDeltaOutcome({
    outcome: 'classifier_rejected', reason: 'v3', policyVersion: 3, terminal: true,
  }));
  assert.equal('history' in retried.entry, false);
  assert.equal(retried.entry.policyVersion, 3);
});

test('shipment eligibility follows authoritative run truth, not queue status', () => {
  const partial = fixture(30, 'Reachable partial', 'partial', { id: 30, commit_verified_hash: 'abc1234' });
  // Shaped exactly as deriveRunTruth() returns: `integrated` plus a nested
  // `provenance`. The old fixtures invented a `hasShippedWork` field that
  // run-truth.js never produced, which is precisely why this test passed
  // while the real path could never classify anything as shipped.
  assert.equal(referenceDeltaShipmentEvidence(partial, { integrated: 'yes', provenance: { commit: 'abc1234' } }).eligible, true);
  assert.equal(referenceDeltaShipmentEvidence(fixture(31, 'Self-reported complete', 'completed', { id: 31 }), { integrated: 'unknown', provenance: {} }).eligible, false);
  // A run-truth object carrying the OLD field name must NOT be treated as
  // shipped — that shape is the bug, not a supported input.
  assert.equal(referenceDeltaShipmentEvidence(partial, { hasShippedWork: 'yes', commit: 'abc1234' }).eligible, false);
});

test('historical dry-run fixture has non-zero accepted and specifically rejected outcomes', () => {
  const runTruth = { integrated: 'yes', provenance: { commit: 'abc1234' } };
  const rows = [
    { ...fixture(40, 'Configurable card layout manager', 'completed', { id: 40 }), runTruth },
    { ...fixture(41, 'Queue banner dismiss fix', 'completed', { id: 41 }), runTruth },
    { ...fixture(42, 'Reference delta audit', 'completed', { id: 42 }), runTruth },
  ];
  const report = createReferenceDeltaDryRunReport(rows);
  assert.ok(report.counts.accepted > 0);
  assert.ok(report.counts.rejected > 0);
  assert.equal(report.reasons.defect_only_fix, 1);
  assert.equal(report.reasons.audit, 1);
});

test('fleet backfill prompts are approval-gated runner work with a shared classifier policy', () => {
  const prompt = renderReferenceDeltaFleetBackfillPrompt({ projectName: 'Sweep', slug: 'sweep', dependsOn: 107 });
  assert.match(prompt, /^\[Sweep\] Prompt #NEXT/);
  assert.match(prompt, /depends_on: 107/);
  assert.match(prompt, /What belongs here: a confirmed, distinct user-facing capability/);
  assert.match(prompt, /context\/core\/sweep-reference-delta\.md/);
  assert.match(prompt, /Never edit registry vN files/);

  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(serverSource, /app\.post\('\/api\/reference-delta\/fleet-backfill', requireLocalhostOrToken/);
  assert.match(serverSource, /if \(dryRun\) return res\.json\(\{ ok: true, dryRun: true, fleet \}\)/);
  assert.match(serverSource, /queuePromptWithAtomicNumber\(slug, content, 'pending_approval'/);
});

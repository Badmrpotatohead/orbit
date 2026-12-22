// ─── #6422 cleanup record (commit fabfc3fb3, "Delete finalize waiting states") ───
// #6422 deleted `setCompletionFinalizationScheduler` and
// `_armCompletionFinalizationDeadline` outright and retired the lifecycle states
// `finalizing`, `finalizing_blocked`, and `evidence_incomplete` (see
// RETIRED_LIFECYCLE_STATUSES in src/exit-attribution.js). There is no waiting
// window and no finalization deadline any more; settlement is synchronous.
//
// Two tests were DELETED here rather than repaired:
//
//  1. 'FINALIZING is persisted as non-running and is not a terminal verdict' —
//     it asserted /SET status = 'finalizing',[\s\S]*launch_state = 'finalizing'/
//     against src/queue.js. #6422 removed that SQL literal along with the
//     `finalizing` state it wrote, so the assertion pins a string that cannot
//     come back without un-retiring the state.
//
//  2. 'durable finalization deadline replaces the measured in-memory grace
//     adapter' — it asserted /_armCompletionFinalizationDeadline/ against
//     src/server.js. #6422 deleted that function. There is no deadline at all
//     now, so there is nothing to rewrite the assertion to.
//
// Two more were REWRITTEN in place — see the notes on
// 'canonical persistence migrates additively …' and
// 'a late exact agent report outranks an evidence_timeout placeholder' below.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { extractEntryMetadata, patchCompletionEntryQueueRowId } from '../src/completion-log.js';
import {
  completionVerdictCorrectionMessage,
  resolveCompletionVerdictAuthority,
  verdictFromCompletionLogStatus,
} from '../src/completion-verdict-authority.js';
import { applyCompletionLogAuthorityToProjectionEntry } from '../src/completion-projection-cache.js';
import { dedupeCompletionEntries } from '../src/parser.js';
import { createBoundedDegradedLoopGate } from '../src/startup-resilience.js';
import {
  evaluateCompletionAuthoritySnapshot,
  runCompletionAuthorityGoldenFixtures,
} from '../scripts/verdict-integrity-scan.mjs';

const fixtureUrl = (name) => new URL(`./fixtures/completion-verdict-authority/${name}.json`, import.meta.url);
const fixture = async (name) => JSON.parse(await readFile(fixtureUrl(name), 'utf8'));
const execFileAsync = promisify(execFile);

test('completion metadata preserves suffix identity and queue-row linkage', () => {
  const meta = extractEntryMetadata(`
## PROMPT #4841~1 — Retry with a collision-safe suffix
**Status:** ✅ Shipped
**Date:** 2026-07-13T05:00:00.000Z
**Commit:** abcdef12
**Queue Row ID:** q8992
**Notes:** done

---
  `);
  assert.equal(meta.number, '4841~1');
  assert.equal(meta.queueRowId, 8992);
});

test('shared completion writer backfills one exact suffix identity and is idempotent', () => {
  const input = `## PROMPT #4841 — Original\n**Status:** ❌ Failed\n\n---\n\n## PROMPT #4841~1 — Retry\n**Status:** ✅ Shipped\n**Files changed:** src/server.js\n**Notes:** done\n`;
  const first = patchCompletionEntryQueueRowId(input, '4841~1', 8992);
  assert.equal(first.changed, true);
  assert.match(first.content, /#4841~1[\s\S]*\*\*Files changed:\*\* src\/server\.js\n\*\*Queue Row ID:\*\* q8992/);
  assert.doesNotMatch(first.content.match(/#4841[\s\S]*?(?=#4841~1)/)[0], /Queue Row ID/);
  const second = patchCompletionEntryQueueRowId(first.content, '4841~1', 8992);
  assert.equal(second.changed, false);
  assert.equal(second.conflict, false);
});

test('shared completion writer refuses collisions and conflicting queue identities', () => {
  const duplicate = `## PROMPT #4630f — One\n**Status:** Shipped\n\n## PROMPT #4630f — Two\n**Status:** Failed\n`;
  const collision = patchCompletionEntryQueueRowId(duplicate, '4630f', 44);
  assert.equal(collision.changed, false);
  assert.equal(collision.conflict, true);

  const owned = `## PROMPT #4630f — One\n**Status:** Shipped\n**Queue Row ID:** q43\n`;
  const conflict = patchCompletionEntryQueueRowId(owned, '4630f', 44);
  assert.equal(conflict.changed, false);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.existingQueueRowId, 43);
});

test('every supported completion status maps to a canonical queue verdict', () => {
  const cases = [
    ['Shipped', 'completed', 'SHIPPED'],
    ['✅ Shipped', 'completed', 'SHIPPED'],
    ['Partial', 'partial', 'WORK_NOT_COMMITTED'],
    ['⚠️ Partial', 'partial', 'WORK_NOT_COMMITTED'],
    ['❌ Failed', 'failed', 'FAILED'],
    ['Needs Input', 'needs_input', 'WAITING_ON_YOU'],
    ['needs_input', 'needs_input', 'WAITING_ON_YOU'],
    ['🚫 Cancelled', 'cancelled', 'CANCELLED'],
    ['Canceled', 'cancelled', 'CANCELLED'],
    ['Applied — cancelled, no changes', 'cancelled', 'CANCELLED'],
    ['⚠️ Committed Locally', 'partial', 'COMMITTED_LOCAL_UNPUSHED'],
    ['Skipped — no changes', 'completed', 'ALREADY_DONE'],
    ['⏭️ Skipped', 'completed', 'ALREADY_DONE'],
    ['No change needed', 'completed', 'ALREADY_DONE'],
    ['Already complete', 'completed', 'ALREADY_DONE'],
  ];
  for (const [raw, status, state] of cases) {
    const mapped = verdictFromCompletionLogStatus(raw, {
      number: '1',
      status: raw,
      ...(state === 'SHIPPED' ? { commit: 'a'.repeat(40) } : {}),
    });
    assert.equal(mapped.authoritative, true, raw);
    assert.equal(mapped.status, status, raw);
    assert.equal(mapped.terminalReason.state, state, raw);
  }
  assert.equal(verdictFromCompletionLogStatus('definitely maybe').authoritative, false);
});

test('exact queueRowId outranks a prompt-number candidate', () => {
  const commit = 'a'.repeat(40);
  const decision = resolveCompletionVerdictAuthority({
    row: { id: 90, authoritative_prompt_number: '12a', status: 'failed', commit_verified_hash: commit },
    entries: [
      { entryId: 'prompt-only', number: '12a', status: 'Failed', commit },
      { entryId: 'row-owner', number: '999', queueRowId: 90, status: 'Shipped', commit },
    ],
  });
  assert.equal(decision.authoritative, true);
  assert.equal(decision.matchKind, 'queueRowId');
  assert.equal(decision.entry.entryId, 'row-owner');
  assert.equal(decision.status, 'completed');
});

test('retry completion metadata accepts exactly one pre-Notes launch-attempt field', () => {
  const valid = extractEntryMetadata(`
## PROMPT #77 — Retry
**Status:** ✅ Shipped
**Commit:** abcdef12
**Queue Row ID:** q91
**Launch Attempt ID:** attempt-a2
**Notes:** done
`);
  assert.equal(valid.launchAttemptId, 'attempt-a2');
  assert.equal(valid.launchAttemptIdFieldCount, 1);
  assert.equal(valid.launchAttemptIdConflict, false);

  const notesOnly = extractEntryMetadata(`
## PROMPT #77 — Retry
**Status:** ✅ Shipped
**Queue Row ID:** q91
**Notes:** do not trust this prose
**Launch Attempt ID:** attempt-a2
`);
  assert.equal(notesOnly.launchAttemptId, null);
  assert.equal(notesOnly.launchAttemptIdFieldCount, 0);

  for (const fields of [
    '**Launch Attempt ID:** attempt-a2\n**Launch Attempt ID:** attempt-a2',
    '**Launch Attempt ID:** attempt-a1\n**Launch Attempt ID:** attempt-a2',
  ]) {
    const duplicate = extractEntryMetadata(`
## PROMPT #77 — Retry
**Status:** ✅ Shipped
**Queue Row ID:** q91
${fields}
**Notes:** done
`);
    assert.equal(duplicate.launchAttemptId, null);
    assert.equal(duplicate.launchAttemptIdFieldCount, 2);
    assert.equal(duplicate.launchAttemptIdConflict, true);
  }
});

test('retry authority fails closed through reset gaps and unbound or stale evidence', () => {
  const commit = 'a'.repeat(40);
  const entry = {
    entryId: 'old-attempt',
    number: '77',
    queueRowId: 91,
    status: 'Shipped',
    commit,
    date: '2999-01-01T00:00:00.000Z',
    launchAttemptId: 'attempt-a1',
    launchAttemptIdFieldCount: 1,
    launchAttemptIdConflict: false,
  };
  const cases = [
    {
      label: 'pending reset gap',
      row: { id: 91, retries: 1, launch_attempt_id: 'attempt-a1', started_at: null, commit_verified_hash: commit },
      candidate: entry,
    },
    {
      label: 'missing current anchor',
      row: { id: 91, retries: 1, launch_attempt_id: null, started_at: '2026-07-27 10:00:00', commit_verified_hash: commit },
      candidate: entry,
    },
    {
      label: 'missing entry attempt despite future date',
      row: { id: 91, retries: 1, launch_attempt_id: 'attempt-a2', started_at: '2026-07-27 10:00:00', commit_verified_hash: commit },
      candidate: { ...entry, launchAttemptId: null, launchAttemptIdFieldCount: 0 },
    },
    {
      label: 'wrong attempt despite future date and matching commit',
      row: { id: 91, retries: 1, launch_attempt_id: 'attempt-a2', started_at: '2026-07-27 10:00:00', commit_verified_hash: commit },
      candidate: entry,
    },
    {
      label: 'attempt-like text in Notes',
      row: { id: 91, retries: 1, launch_attempt_id: 'attempt-a2', started_at: '2026-07-27 10:00:00', commit_verified_hash: commit },
      candidate: { ...entry, launchAttemptId: null, launchAttemptIdFieldCount: 0, notes: '**Launch Attempt ID:** attempt-a2' },
    },
    {
      label: 'duplicate same-id fields',
      row: { id: 91, retries: 1, launch_attempt_id: 'attempt-a2', started_at: '2026-07-27 10:00:00', commit_verified_hash: commit },
      candidate: { ...entry, launchAttemptId: null, launchAttemptIdFieldCount: 2, launchAttemptIdConflict: true },
    },
  ];
  for (const fixtureCase of cases) {
    const decision = resolveCompletionVerdictAuthority({
      row: fixtureCase.row,
      entries: [fixtureCase.candidate],
    });
    assert.equal(decision.authoritative, false, fixtureCase.label);
    assert.equal(decision.reason, 'attempt-attribution-mismatch', fixtureCase.label);
  }
});

test('retry authority uses current attempt before commit attribution and collision checks', () => {
  const currentCommit = 'b'.repeat(40);
  const row = {
    id: 92,
    retries: 1,
    launch_attempt_id: 'attempt-a2',
    started_at: '2026-07-27 10:00:00',
    commit_verified_hash: currentCommit,
  };
  const stale = {
    entryId: 'active:a1',
    number: '78',
    queueRowId: 92,
    status: 'Failed',
    commit: 'none',
    launchAttemptId: 'attempt-a1',
    launchAttemptIdFieldCount: 1,
  };
  const current = {
    entryId: 'archive:a2',
    number: '78',
    queueRowId: 92,
    status: 'Shipped',
    commit: currentCommit,
    launchAttemptId: 'attempt-a2',
    launchAttemptIdFieldCount: 1,
  };
  const resolved = resolveCompletionVerdictAuthority({ row, entries: [stale, current] });
  assert.equal(resolved.authoritative, true);
  assert.equal(resolved.entry.entryId, 'archive:a2');

  const wrongCommit = resolveCompletionVerdictAuthority({
    row,
    entries: [{ ...current, commit: 'c'.repeat(40) }],
  });
  assert.equal(wrongCommit.authoritative, false);
  assert.equal(wrongCommit.reason, 'commit-attribution-mismatch');

  const disagreement = resolveCompletionVerdictAuthority({
    row,
    entries: [current, { ...current, entryId: 'archive:a2-conflict', status: 'Failed', commit: 'none' }],
  });
  assert.equal(disagreement.authoritative, false);
  assert.equal(disagreement.conflict, true);
  assert.equal(disagreement.conflictKind, 'queue-row-id');
});

test('retry parser dedup keeps attempts and disagreements distinct', () => {
  const base = {
    number: '78',
    description: 'Retry',
    queueRowId: 92,
    launchAttemptIdFieldCount: 1,
    launchAttemptIdConflict: false,
    status: 'Shipped',
    commit: 'abcdef12',
  };
  const deduped = dedupeCompletionEntries([
    { ...base, entryId: 'a1-first', launchAttemptId: 'attempt-a1' },
    { ...base, entryId: 'a1-exact-copy', launchAttemptId: 'attempt-a1' },
    { ...base, entryId: 'a2-shipped', launchAttemptId: 'attempt-a2' },
    { ...base, entryId: 'a2-failed', launchAttemptId: 'attempt-a2', status: 'Failed', commit: 'none' },
    { ...base, entryId: 'unbound-1', launchAttemptId: null, launchAttemptIdFieldCount: 0 },
    { ...base, entryId: 'unbound-2', launchAttemptId: null, launchAttemptIdFieldCount: 0 },
  ]);
  assert.equal(deduped.length, 5);
  assert.equal(deduped.filter(entry => entry.launchAttemptId === 'attempt-a1').length, 1);
  assert.equal(deduped.filter(entry => entry.launchAttemptId === 'attempt-a2').length, 2);
  assert.equal(deduped.filter(entry => entry.launchAttemptId == null).length, 2);
});

test('exact row-bound failure outcomes settle without impossible commit attribution', () => {
  for (const [status, expectedStatus, expectedState] of [
    ['Partial', 'partial', 'WORK_NOT_COMMITTED'],
    ['Failed', 'failed', 'FAILED'],
  ]) {
    const decision = resolveCompletionVerdictAuthority({
      row: {
        id: 91,
        authoritative_prompt_number: '13',
        expected_outcome: 'commit',
        report_seen_at: 'captured',
        report_status: 'Unchanged',
      },
      entries: [{
        entryId: `row-owner-${expectedStatus}`,
        number: '13',
        queueRowId: 91,
        status,
        commit: 'none',
      }],
    });
    assert.equal(decision.authoritative, true, status);
    assert.equal(decision.matchKind, 'queueRowId', status);
    assert.equal(decision.status, expectedStatus, status);
    assert.equal(decision.terminalReason.state, expectedState, status);
  }
});

test('golden git-shipped/db-failed snapshot cannot remain failed after reconcile', async () => {
  const result = evaluateCompletionAuthoritySnapshot(await fixture('git-shipped-db-failed'));
  assert.equal(result.decision.authoritative, true);
  assert.equal(result.after.status, 'completed');
  assert.equal(result.after.terminalReason.state, 'SHIPPED');
  assert.equal(result.after.verdictSource, 'completion_log');
  assert.notEqual(result.after.status, 'failed');
  assert.equal(
    completionVerdictCorrectionMessage(result.before.label, result.after.label),
    'Status corrected from Failed to Shipped using the recorded completion result.',
  );
});

test('golden COMPLETED_UNVERIFIED row is included in the all-terminal sweep', async () => {
  const result = evaluateCompletionAuthoritySnapshot(await fixture('completed-unverified-audit'));
  assert.equal(result.terminalRowInScope, true);
  assert.equal(result.before.terminalReason.state, 'COMPLETED_UNVERIFIED');
});

test('golden /recheck downgrade remains shipped and flips legacy source only', async () => {
  const result = evaluateCompletionAuthoritySnapshot(await fixture('recheck-downgrade'));
  assert.equal(result.decision.authoritative, true);
  assert.equal(result.after.status, 'completed');
  assert.equal(result.after.terminalReason.state, 'SHIPPED');
  assert.equal(result.canonicalChanged, false);
  assert.equal(result.after.verdictSource, 'completion_log');
});

test('multi-candidate exact prompt collision is never auto-healed', async () => {
  const result = evaluateCompletionAuthoritySnapshot(await fixture('multi-candidate-collision'));
  assert.equal(result.decision.authoritative, false);
  assert.equal(result.decision.reason, 'no-queue-row-match');
  assert.equal(result.after.status, 'failed');
  assert.equal(result.after.terminalReason.state, 'FAILED');
});

test('verdict integrity scanner gates on all immutable completion-authority goldens', () => {
  assert.deepEqual(runCompletionAuthorityGoldenFixtures(), { fixtureCount: 4, passed: true });
});

test('malformed prompt-number coincidence cannot override an existing hard terminal', () => {
  const decision = resolveCompletionVerdictAuthority({
    row: { id: 77, prompt_number: '42', status: 'cancelled' },
    entries: [{ entryId: 'bad', number: '42', status: 'Unknown-ish' }],
  });
  assert.equal(decision.authoritative, false);
  assert.equal(decision.matchKind, undefined);
  assert.equal(decision.reason, 'no-queue-row-match');
});

test('a malformed exact queue-row entry also preserves an explicit cancellation', () => {
  const decision = resolveCompletionVerdictAuthority({
    row: { id: 77, prompt_number: '42', status: 'cancelled' },
    entries: [{ entryId: 'bad', number: '42', queueRowId: 77, status: 'Unknown-ish' }],
  });
  assert.equal(decision.authoritative, false);
  assert.equal(decision.matchKind, 'queueRowId');
  assert.equal(decision.reason, 'unknown-status');
});

test('projection preserves completion-log authority instead of re-inferring from git', () => {
  const reason = {
    state: 'FAILED',
    headline: 'Failed — recorded completion result',
    evidence: { source: 'completion_log', queueStatus: 'failed' },
  };
  const entry = {
    status: 'completed',
    verdictSource: 'completion_log',
    commit: 'abcdef12',
    finalState: 'SHIPPED',
  };
  assert.equal(applyCompletionLogAuthorityToProjectionEntry(entry, reason), true);
  assert.equal(entry.status, 'failed');
  assert.equal(entry.finalState, 'FAILED');
  assert.equal(entry.terminalReason, reason);
});

// Rewritten fixture (not a weakened assertion). Every assertion below is the
// original one; only the fixture changed. It used to claim commit 'a'.repeat(40)
// from an unregistered project, so resolveCommitEvidenceAtRecord could not
// resolve the hash ('project-repository-unavailable') and queue.js honestly
// downgraded the terminal state to COMMIT_EVIDENCE_UNVERIFIED. Register the
// project and claim a commit that really exists, and the SHIPPED assertion —
// plus the one-history-event-per-transition contract this test actually guards —
// holds exactly as written.
test('canonical persistence migrates additively and writes one history event per transition', async () => {
  const tempDir = join(process.cwd(), '.tmp', `completion-verdict-authority-${process.pid}-${Date.now()}`);
  await mkdir(tempDir, { recursive: true });
  await writeFile(join(tempDir, 'config.json'), JSON.stringify({
    projects: { orbit: { path: process.cwd() } },
  }));
  const resolvableCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  }).trim();
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(tempDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const hash = ${JSON.stringify(resolvableCommit)};
    const inserted = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, terminal_reason, started_at) VALUES ('orbit', 'fixture', 'failed', '1', ?, CURRENT_TIMESTAMP)")
      .run(JSON.stringify({ state: 'FAILED', headline: 'Failed' }));
    const payload = {
      status: 'completed',
      source: 'agent_report',
      evidence: { commit: hash, publish: { state: 'SHIPPED', commit: hash, upstream: { fetchOk: true, containsCommit: true } } },
      terminalReason: { state: 'SHIPPED', headline: 'Shipped — recorded completion result', evidence: { source: 'completion_log', publish: { state: 'SHIPPED', commit: hash, upstream: { fetchOk: true, containsCommit: true } } } },
      verdictSource: 'completion_log',
      correction: {
        oldVerdict: 'Failed',
        newVerdict: 'Shipped',
        message: 'Status corrected from Failed to Shipped using the recorded completion result.'
      }
    };
    queue.applyCanonicalVerdict(inserted.lastInsertRowid, payload);
    queue.applyCanonicalVerdict(inserted.lastInsertRowid, payload);
    queue.updateStatus(inserted.lastInsertRowid, 'failed');
    queue.setTerminalReason(inserted.lastInsertRowid, { state: 'FAILED', headline: 'stale inference' });
    queue.recordCompletionVerdictIntegrityConflict(inserted.lastInsertRowid, {
      promptIdentifier: '1', candidateEntryIds: ['b', 'a']
    });
    queue.recordCompletionVerdictIntegrityConflict(inserted.lastInsertRowid, {
      promptIdentifier: '1', candidateEntryIds: ['a', 'b']
    });
    const row = db.prepare('SELECT status, terminal_reason, verdict_source FROM prompts WHERE id = ?').get(inserted.lastInsertRowid);
    const history = queue.getVerdictHistoryForRow(inserted.lastInsertRowid);
    process.stdout.write(JSON.stringify({ row, history }));
  `;
  try {
    const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
      cwd: process.cwd(),
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 4 * 1024 * 1024,
    });
    const output = stdout.trim().split(/\r?\n/).at(-1);
    const result = JSON.parse(output);
    assert.equal(result.row.status, 'completed');
    assert.equal(result.row.verdict_source, 'completion_log');
    assert.equal(JSON.parse(result.row.terminal_reason).state, 'SHIPPED');
    assert.equal(result.history.length, 3);
    assert.equal(result.history.filter(event => event.eventType === 'terminal_verdict').length, 1);
    assert.equal(result.history.filter(event => event.eventType === 'completion_log_correction').length, 0);
    assert.equal(result.history.filter(event => event.eventType === 'completion_log_integrity_conflict').length, 2);
    assert.ok(result.history.some(event => event.message.includes('lower-precedence-verdict-dropped')));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('an exact agent report promotes identical classifier provenance without a second terminal transition', async () => {
  const tempDir = join(process.cwd(), '.tmp', `completion-verdict-promotion-${process.pid}-${Date.now()}`);
  await mkdir(tempDir, { recursive: true });
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(tempDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const inserted = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at) VALUES ('orbit', 'fixture', 'failed', '1', CURRENT_TIMESTAMP)").run();
    const classifier = queue.applyCanonicalVerdict(inserted.lastInsertRowid, {
      verdict: 'failed',
      source: 'classifier',
      evidence: { writer: 'fixture-classifier' },
      terminalReason: { state: 'FAILED', headline: 'Failed', evidence: { source: 'classifier' } }
    });
    const report = queue.applyCanonicalVerdict(inserted.lastInsertRowid, {
      verdict: 'failed',
      source: 'agent_report',
      verdictSource: 'completion_log',
      evidence: { writer: 'fixture-agent-report', reportId: 'exact-report-1' },
      terminalReason: { state: 'FAILED', headline: 'Failed', evidence: { source: 'completion_log', reportId: 'exact-report-1' } }
    });
    const row = db.prepare('SELECT verdict, verdict_evidence, verdict_rank, verdict_source, verdict_write_seq FROM prompts WHERE id = ?').get(inserted.lastInsertRowid);
    const history = db.prepare('SELECT event_type, old_verdict, new_verdict, write_seq FROM prompt_verdict_history WHERE queue_row_id = ? ORDER BY id').all(inserted.lastInsertRowid);
    process.stdout.write(JSON.stringify({ classifier, report, row, history }));
  `;
  try {
    const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
      cwd: process.cwd(),
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 4 * 1024 * 1024,
    });
    const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(result.row.verdict, 'failed');
    assert.equal(JSON.parse(result.row.verdict_evidence).source, 'agent_report');
    assert.equal(result.row.verdict_source, 'completion_log');
    assert.equal(result.row.verdict_rank, 40);
    assert.equal(result.row.verdict_write_seq, 2);
    assert.equal(result.history.filter(event => event.event_type === 'terminal_verdict').length, 1);
    assert.deepEqual(
      result.history.map(event => event.event_type),
      ['terminal_verdict', 'verdict_authority_promotion'],
      JSON.stringify(result),
    );
    assert.equal(result.history[1].old_verdict, 'failed');
    assert.equal(result.history[1].new_verdict, 'failed');
    assert.equal(result.history[1].write_seq, 2);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// Rewritten for #6422. The old framing staged the row at verdict
// 'evidence_incomplete' and then had the agent report replace that display
// label. `evidence_incomplete` is now a RETIRED lifecycle status, so the same
// evidence_timeout write settles the row to failed / ATTRIBUTION_NONE instead —
// which meant BOTH writes then requested the verdict 'failed', and the q10448
// same-verdict guard rejected the second one with
// 'correction-did-not-change-verdict'. That rejection is the guard working as
// designed, not a regression, but the scenario the test named no longer exists.
//
// The live contract worth keeping is the one underneath: evidence_timeout is
// still a real low-rank writer (src/server.js's context-exhaustion settler), and
// a late exact agent report must be able to take the row off that placeholder
// and own the provenance. Restated with a genuine verdict change so the
// correction path is exercised for real.
test('a late exact agent report outranks an evidence_timeout placeholder', async () => {
  const tempDir = join(process.cwd(), '.tmp', `completion-verdict-report-label-${process.pid}-${Date.now()}`);
  await mkdir(tempDir, { recursive: true });
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(tempDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const inserted = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at) VALUES ('orbit', 'fixture', 'failed', '1', CURRENT_TIMESTAMP)").run();
    queue.applyCanonicalVerdict(inserted.lastInsertRowid, {
      verdict: 'evidence_incomplete',
      source: 'evidence_timeout',
      verdictSource: 'evidence_timeout',
      terminalReason: { state: 'EVIDENCE_INCOMPLETE', headline: 'Awaiting evidence', evidence: { source: 'evidence_timeout' } }
    });
    const placeholder = db.prepare('SELECT verdict, verdict_source, verdict_rank, verdict_write_seq FROM prompts WHERE id = ?').get(inserted.lastInsertRowid);
    db.prepare("UPDATE prompts SET report_seen_at = CURRENT_TIMESTAMP WHERE id = ?").run(inserted.lastInsertRowid);
    const report = queue.applyCanonicalVerdict(inserted.lastInsertRowid, {
      verdict: 'partial',
      source: 'agent_report',
      verdictSource: 'completion_log',
      evidence: { writer: 'fixture-agent-report', reportId: 'exact-report-2' },
      correctionReason: 'late_completion_log_entry',
      terminalReason: { state: 'COMPLETED_NEEDS_SAFE_COMMIT', headline: 'Work preserved', evidence: { source: 'completion_log', reportId: 'exact-report-2' } }
    });
    const row = db.prepare('SELECT verdict, report_status, verdict_evidence, verdict_rank, verdict_source, verdict_write_seq FROM prompts WHERE id = ?').get(inserted.lastInsertRowid);
    process.stdout.write(JSON.stringify({ placeholder, report, row }));
  `;
  try {
    const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
      cwd: process.cwd(),
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 4 * 1024 * 1024,
    });
    const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    // The evidence_timeout placeholder owns the row first, at its own low rank.
    assert.equal(result.placeholder.verdict_source, 'evidence_timeout');
    assert.equal(result.placeholder.verdict_rank, 15);
    assert.equal(result.placeholder.verdict_write_seq, 1);
    // The late exact agent report takes the row off the placeholder outright.
    assert.equal(result.report.changed, true, JSON.stringify(result));
    assert.equal(result.row.verdict, 'partial');
    assert.equal(result.row.report_status, 'Partial');
    assert.equal(JSON.parse(result.row.verdict_evidence).source, 'agent_report');
    assert.equal(result.row.verdict_rank, 40);
    assert.equal(result.row.verdict_source, 'completion_log');
    assert.equal(result.row.verdict_write_seq, 2);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('a cleared retry records a terminal event for its current launch attempt', async () => {
  const tempDir = join(process.cwd(), '.tmp', `completion-verdict-retry-${process.pid}-${Date.now()}`);
  await mkdir(tempDir, { recursive: true });
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(tempDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const hash = 'b'.repeat(40);
    const inserted = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, retries, launch_attempt_id, push_result) VALUES ('orbit', 'fixture', 'running', '1', CURRENT_TIMESTAMP, 0, 'attempt-1', '{}')").run();
    const payload = {
      status: 'completed',
      source: 'agent_report',
      evidence: { commit: hash, publish: { state: 'SHIPPED', commit: hash, upstream: { fetchOk: true, containsCommit: true } } },
      terminalReason: { state: 'SHIPPED', headline: 'Shipped', evidence: { source: 'completion_log', commit: hash, publish: { state: 'SHIPPED', commit: hash, upstream: { fetchOk: true, containsCommit: true } } } },
      verdictSource: 'completion_log'
    };
    queue.applyCanonicalVerdict(inserted.lastInsertRowid, payload);
    queue.recordCompletionReconciliationEvaluation(inserted.lastInsertRowid, { source: 'fixture-attempt-1' });
    const first = queue.applyCanonicalVerdict(inserted.lastInsertRowid, payload);
    const cleared = queue.clearVerdict(inserted.lastInsertRowid, 'fixture retry', { broadcast: false });
    db.prepare("UPDATE prompts SET status = 'finalizing', retries = 1, launch_attempt_id = 'attempt-2' WHERE id = ?").run(inserted.lastInsertRowid);
    queue.recordCompletionReconciliationEvaluation(inserted.lastInsertRowid, { source: 'fixture' });
    const second = queue.applyCanonicalVerdict(inserted.lastInsertRowid, payload);
    const row = db.prepare('SELECT verdict, verdict_write_seq FROM prompts WHERE id = ?').get(inserted.lastInsertRowid);
    const history = db.prepare('SELECT event_type AS eventType, transition_key AS transitionKey, write_seq AS writeSeq FROM prompt_verdict_history WHERE queue_row_id = ? ORDER BY id').all(inserted.lastInsertRowid);
    process.stdout.write(JSON.stringify({ first, cleared, second, row, history }));
  `;
  try {
    const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
      cwd: process.cwd(),
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 4 * 1024 * 1024,
    });
    const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    const terminals = result.history.filter(event => event.eventType === 'terminal_verdict');
    assert.equal(result.row.verdict, 'shipped', JSON.stringify(result));
    assert.equal(result.row.verdict_write_seq, 3, JSON.stringify(result));
    assert.equal(terminals.length, 2);
    assert.deepEqual(terminals.map(event => event.transitionKey), ['initial-terminal', 'initial-terminal:attempt-2']);
    assert.deepEqual(terminals.map(event => event.writeSeq), [1, 3]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('live completion-log refresh is projection-only and never invokes a finalizer', async () => {
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf('function _scheduleCompletionLogAuthorityRefresh');
  const end = server.indexOf('// ── Git-as-source projection cache rebuild', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const refresh = server.slice(start, end);
  assert.match(refresh, /_scheduleProjectionRebuild/);
  assert.doesNotMatch(refresh, /_finalizeFromCompletionLogEvidence|queueSetVerdict|_persistTerminalReason/);
  assert.doesNotMatch(refresh, /promptIdentifier/);
});

test('chronically degraded loop cannot starve the completion-authority sweep', () => {
  let clock = 0;
  const gate = createBoundedDegradedLoopGate({ maxDeferMs: 3_000, now: () => clock });
  assert.deepEqual(gate.decide({ status: 'degraded' }), {
    run: false,
    forced: false,
    waitedMs: 0,
    remainingMs: 3_000,
  });
  clock = 2_000;
  assert.equal(gate.decide({ status: 'degraded' }).run, false);
  clock = 3_000;
  assert.deepEqual(gate.decide({ status: 'degraded' }), {
    run: true,
    forced: true,
    waitedMs: 3_000,
  });
});

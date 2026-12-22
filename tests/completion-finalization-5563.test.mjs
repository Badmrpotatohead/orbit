// Coverage note — prompt #6422 ("Delete finalize waiting states", fabfc3fb3)
// retired the `finalizing` / `finalizing_blocked` / `evidence_incomplete`
// lifecycle states (see RETIRED_LIFECYCLE_STATUSES in src/exit-attribution.js),
// deleted setCompletionFinalizationScheduler and _armCompletionFinalizationDeadline,
// and made beginCompletionFinalization settle SYNCHRONOUSLY through
// attributeAtProcessExit() + applyCanonicalVerdict(). There is no waiting window
// left to park a row in, so the following tests were deleted here rather than
// weakened:
//
//   - "three identical completion reconciliation failures settle the row and
//     stop rechecks" — pinned recordCompletionReconciliationFailure escalating a
//     row parked in `finalizing`. No writer can produce that row any more, and
//     the escalation target `evidence_incomplete` is itself retired.
//   - "q10200/#5934: timeout survives restart and a later verified commit
//     corrects it through the canonical gate" — depended on
//     expireCompletionFinalization() firing against a parked `finalizing` row.
//     Unreachable for the same reason.
//   - "evidence-incomplete auto-triage can resolve an evidence_timeout row as
//     failed (q10069 deadlock)" — an `evidence_incomplete` row cannot exist;
//     queue.js updateStatus() now intercepts writers targeting the retired
//     states and redirects them to a terminal verdict.
//
// Also removed: the second half of "normal finalization writes one terminal
// event and requires readable push_result", which asserted the
// 'push-result-not-readable' gate against a beginCompletionFinalization caller.
// Exit-attribution writers are architecturally exempt from that gate
// (`evidence?.writer !== 'process-exit-attribution'` in applyCanonicalVerdict's
// liveAutomaticFinalization predicate). The gate itself is still covered for
// non-exit-attribution writers by 5746's "push-upstream finalization waits for
// its push result".

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  COMPLETION_RECONCILIATION_BUDGET_MS,
  resolveCompletionVerdictAuthority,
} from '../src/completion-verdict-authority.js';
import { readFileSync } from 'node:fs';

const execFileAsync = promisify(execFile);

async function runQueueScript(configDir, source) {
  const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    ${source}
  `;
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

test('durable completion reconciliation budget is a named, bounded timing source', () => {
  assert.equal(COMPLETION_RECONCILIATION_BUDGET_MS, 10 * 60 * 1000);
});

test('completion Markdown is projection-only and cannot bypass FINALIZING', () => {
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(serverSource, /const authoritativeRequested = false/);
  assert.match(serverSource, /const isCompletionLogAuthority = false/);
  assert.match(serverSource, /completion-log-is-projection-only/);
});

test('the retained read-only completion-log parser is exact-row and commit bound', () => {
  const hash = 'a'.repeat(40);
  const decision = resolveCompletionVerdictAuthority({
    row: {
      id: 9757,
      authoritative_prompt_number: '5563',
      expected_outcome: 'commit',
      commit_verified_hash: hash,
    },
    entries: [{
      entryId: 'archive:block:1',
      number: '5563',
      queueRowId: 9757,
      status: 'Shipped',
      commit: hash,
      commitReachable: true,
      date: '2026-07-20',
    }],
  });
  assert.equal(decision.authoritative, true);
  assert.deepEqual(
    Object.fromEntries(['completionLogEntryId', 'promptIdentifier', 'normalizedStatus', 'commit', 'commitReachable', 'sourceTimestamp']
      .map(key => [key, decision.terminalReason.evidence[key]])),
    {
      completionLogEntryId: 'archive:block:1',
      promptIdentifier: '5563',
      normalizedStatus: 'shipped',
      commit: hash,
      commitReachable: true,
      sourceTimestamp: '2026-07-20',
    },
  );

  const promptOnly = resolveCompletionVerdictAuthority({
    row: { id: 9758, authoritative_prompt_number: '5563', expected_outcome: 'commit' },
    entries: [{ entryId: 'prompt-only', number: '5563', status: 'Shipped', commit: hash }],
  });
  assert.equal(promptOnly.authoritative, false);
  assert.equal(promptOnly.reason, 'no-queue-row-match');
});

// #6422 removed the waiting window: beginCompletionFinalization now settles
// through applyCanonicalVerdict inside the same call. The owner-pid / session /
// launch-attempt fence survived the deletion — it just moved into
// applyCanonicalVerdict's transaction — and this is its only coverage.
test('process exit settles once behind an atomic launch-owner fence', async () => {
  const configDir = join(process.cwd(), '.tmp', `completion-finalization-owner-fence-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const insertOwned = (number, overrides = {}) => {
        const inserted = db.prepare(\`
          INSERT INTO prompts
            (project, content, status, prompt_number, launch_state, owner_pid,
             owner_session_id, launch_attempt_id, cancelled_by_user)
          VALUES ('orbit', 'fixture', ?, ?, 'accepted', 43210, 'orbit--q1',
                  'attempt-1', ?)
        \`).run(overrides.status || 'running', number, overrides.cancelled ? 1 : 0);
        return Number(inserted.lastInsertRowid);
      };
      const id = insertOwned('5865a');
      const notEnded = queue.beginCompletionFinalization(id, {
        processEnded: false,
        publishProcessed: false,
      });
      const wrongPid = queue.beginCompletionFinalization(id, {
        processEnded: true,
        publishProcessed: false,
        expectedOwnerPid: 99999,
        expectedOwnerSessionId: 'orbit--q1',
        expectedLaunchAttemptId: 'attempt-1',
      });
      const wrongSession = queue.beginCompletionFinalization(id, {
        processEnded: true,
        publishProcessed: false,
        expectedOwnerPid: 43210,
        expectedOwnerSessionId: 'other--q1',
        expectedLaunchAttemptId: 'attempt-1',
      });
      const wrongAttempt = queue.beginCompletionFinalization(id, {
        processEnded: true,
        publishProcessed: false,
        expectedOwnerPid: 43210,
        expectedOwnerSessionId: 'orbit--q1',
        expectedLaunchAttemptId: 'attempt-2',
      });
      const beforeMatch = db.prepare('SELECT status, launch_state, owner_pid, owner_session_id FROM prompts WHERE id = ?').get(id);
      const matched = queue.beginCompletionFinalization(id, {
        processEnded: true,
        publishProcessed: false,
        expectedOwnerPid: 43210,
        expectedOwnerSessionId: 'orbit--q1',
        expectedLaunchAttemptId: 'attempt-1',
      });
      const duplicate = queue.beginCompletionFinalization(id, {
        processEnded: true,
        publishProcessed: false,
        expectedOwnerPid: 43210,
        expectedOwnerSessionId: 'orbit--q1',
        expectedLaunchAttemptId: 'attempt-1',
      });
      const settled = db.prepare(\`
        SELECT status, launch_state, owner_pid, owner_session_id,
               finalizing_started_at, finalizing_deadline_at, verdict, terminal_reason
          FROM prompts WHERE id = ?
      \`).get(id);

      const cancelledId = insertOwned('5865b', { cancelled: true });
      const cancelled = queue.beginCompletionFinalization(cancelledId, {
        processEnded: true,
        publishProcessed: false,
        expectedOwnerPid: 43210,
        expectedOwnerSessionId: 'orbit--q1',
        expectedLaunchAttemptId: 'attempt-1',
      });
      const cancelledRow = db.prepare('SELECT status, owner_pid, owner_session_id FROM prompts WHERE id = ?').get(cancelledId);

      const terminalId = insertOwned('5865c', { status: 'completed' });
      const terminal = queue.beginCompletionFinalization(terminalId, {
        processEnded: true,
        publishProcessed: false,
        expectedOwnerPid: 43210,
        expectedOwnerSessionId: 'orbit--q1',
        expectedLaunchAttemptId: 'attempt-1',
      });
      const terminalRow = db.prepare('SELECT status, owner_pid, owner_session_id FROM prompts WHERE id = ?').get(terminalId);

      process.stdout.write(JSON.stringify({
        notEnded, wrongPid, wrongSession, wrongAttempt, beforeMatch,
        matched, duplicate, settled, cancelled, cancelledRow,
        terminal, terminalRow,
      }));
    `);
    assert.equal(result.notEnded.reason, 'finalization-boundary-not-reached');
    assert.equal(result.wrongPid.reason, 'owner-pid-mismatch');
    assert.equal(result.wrongSession.reason, 'owner-session-mismatch');
    assert.equal(result.wrongAttempt.reason, 'launch-attempt-mismatch');
    assert.deepEqual(result.beforeMatch, {
      status: 'running',
      launch_state: 'accepted',
      owner_pid: 43210,
      owner_session_id: 'orbit--q1',
    });
    assert.equal(result.matched.changed, true);
    assert.equal(result.matched.rejected, false);
    assert.equal(result.duplicate.changed, false);
    assert.equal(result.duplicate.rejected, true);
    assert.equal(result.duplicate.reason, 'already-terminal');
    // The row settles inside the single matched call — no waiting state, no
    // deadline, and the launch ownership columns are released.
    assert.equal(result.settled.verdict, 'failed');
    assert.equal(result.settled.status, 'failed');
    assert.equal(JSON.parse(result.settled.terminal_reason).state, 'ATTRIBUTION_NONE');
    assert.equal(result.settled.owner_pid, null);
    assert.equal(result.settled.owner_session_id, null);
    assert.equal(result.settled.finalizing_started_at, null);
    assert.equal(result.settled.finalizing_deadline_at, null);
    assert.equal(result.cancelled.reason, 'already-terminal');
    assert.equal(result.cancelledRow.status, 'running');
    assert.equal(result.cancelledRow.owner_pid, 43210);
    assert.equal(result.cancelledRow.owner_session_id, 'orbit--q1');
    assert.equal(result.terminal.reason, 'already-terminal');
    assert.equal(result.terminalRow.status, 'completed');
    assert.equal(result.terminalRow.owner_pid, 43210);
    assert.equal(result.terminalRow.owner_session_id, 'orbit--q1');
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('exit attribution with a verified commit settles straight to shipped and publishes exactly one terminal event', async () => {
  const configDir = join(process.cwd(), '.tmp', `completion-finalization-5563-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const hash = 'a'.repeat(40);
      const inserted = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, reported_commit_hash, commit_verified_hash, push_result) VALUES ('orbit', 'fixture', 'running', '5563', CURRENT_TIMESTAMP, ?, ?, ?)")
        .run(hash, hash, JSON.stringify({ attempted: true, exitCode: 0 }));
      const id = Number(inserted.lastInsertRowid);
      const begun = queue.beginCompletionFinalization(id, {
        processEnded: true,
        attributedCommit: hash,
        runTruth: { queueRowId: id, project: 'orbit', integrated: 'yes', provenance: { commit: hash } },
      });
      const settled = db.prepare('SELECT status, verdict, launch_state, finalizing_started_at, finalizing_deadline_at FROM prompts WHERE id = ?').get(id);
      const payload = {
        verdict: 'shipped',
        source: 'git_commit',
        evidence: {
          commit: hash,
          canonicalVerdict: { terminalState: 'SHIPPED', commitEvidence: { attributed: true, reachable: true, hash } },
        },
        terminalReason: {
          state: 'SHIPPED',
          headline: 'Shipped',
          evidence: {
            source: 'git_commit', commit: hash,
            canonicalVerdict: { terminalState: 'SHIPPED', commitEvidence: { attributed: true, reachable: true, hash } },
          },
        },
      };
      queue.recordCompletionReconciliationEvaluation(id, { source: 'test-completion-log-reconciler' });
      const restated = queue.applyCanonicalVerdict(id, payload);
      const duplicate = queue.applyCanonicalVerdict(id, payload);
      const row = db.prepare('SELECT status, verdict, verdict_source, finalizing_started_at, finalizing_deadline_at FROM prompts WHERE id = ?').get(id);
      const history = queue.getVerdictHistoryForRow(id);
      process.stdout.write(JSON.stringify({ begun, settled, restated, duplicate, row, history }));
    `);
    assert.equal(result.begun.changed, true);
    // #6422: there is no intermediate 'finalizing' hop — the row is terminal the
    // moment beginCompletionFinalization returns.
    assert.equal(result.settled.status, 'completed');
    assert.equal(result.settled.verdict, 'shipped');
    assert.equal(result.settled.finalizing_started_at, null);
    assert.equal(result.settled.finalizing_deadline_at, null);
    // A later uncorrected restatement of the same verdict is a no-op, not a
    // second publication.
    assert.equal(result.restated.changed, false);
    assert.ok(['terminal-verdict-already-published', 'correction-reason-required'].includes(result.restated.reason));
    assert.equal(result.duplicate.changed, false);
    assert.equal(result.row.status, 'completed');
    assert.equal(result.row.verdict, 'shipped');
    assert.equal(result.row.finalizing_started_at, null);
    assert.equal(result.history.filter(event => event.eventType === 'terminal_verdict').length, 1);
    assert.equal(result.history.filter(event => event.eventType === 'completion_log_correction').length, 0);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

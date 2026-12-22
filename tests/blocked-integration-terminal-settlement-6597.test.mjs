import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const IMPLEMENTATION = 'a'.repeat(40);
const INTEGRATED = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);

async function runSettlementHarness() {
  const configDir = await mkdtemp(join(tmpdir(), 'orbit-blocked-settlement-6597-'));
  const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const integrationUrl = new URL('../src/worktree-run-integration.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    const integration = await import(${JSON.stringify(integrationUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    integration.ensureIntegrationTransactionSchema(db);
    db.exec(\`CREATE TABLE IF NOT EXISTS worktree_run_lifecycle (
      queue_row_id INTEGER PRIMARY KEY,
      slug TEXT NOT NULL,
      state TEXT NOT NULL,
      ownership_json TEXT NOT NULL,
      cleanup_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )\`);
    const implementation = ${JSON.stringify(IMPLEMENTATION)};
    const integrated = ${JSON.stringify(INTEGRATED)};
    const other = ${JSON.stringify(OTHER)};
    let nextId = 659700;
    const blockedReason = JSON.stringify({
      state: 'FINALIZING_BLOCKED',
      reason: 'run_branch_conflict',
      headline: 'Integration conflict remains unresolved',
      evidence: { conflictingPaths: ['src/fixture.js'], stderr: 'stale conflict stderr' },
    });
    const confirmedPush = JSON.stringify({
      attempted: true,
      confirmed: true,
      category: 'integration-publication-confirmed',
      reason: 'fixture publication confirmed',
    });
    const publicationEvidence = JSON.stringify({
      canonicalRef: 'refs/heads/master',
      publishedCommit: integrated,
    });
    const resolverConfirmed = {
      verdict: 'shipped',
      confirmed: true,
      candidateCommit: integrated,
      evidence: {
        candidateCommit: integrated,
        localCanonicalOid: other,
        remoteCanonicalOid: integrated,
        remote: 'origin',
        remoteRef: 'refs/heads/master',
        lookupResult: { firstRemote: { outcome: 'resolved', oid: integrated } },
        ancestryResult: { local: { outcome: 'not-ancestor' }, authoritative: { outcome: 'ancestor' } },
        dirtyState: { lookup: 'resolved', dirty: true, entryCount: 2 },
      },
    };
    const resolverNegative = {
      verdict: 'not_integrated',
      confirmed: false,
      candidateCommit: integrated,
      evidence: {
        candidateCommit: integrated,
        localCanonicalOid: other,
        remoteCanonicalOid: other,
        remote: 'origin',
        remoteRef: 'refs/heads/master',
        lookupResult: { firstRemote: { outcome: 'resolved', oid: other } },
        ancestryResult: { local: { outcome: 'not-ancestor' }, authoritative: { outcome: 'not-ancestor' } },
        dirtyState: { lookup: 'resolved', dirty: true, entryCount: 2 },
      },
    };

    function addFixture({
      verdict = 'partial',
      rowCommit = integrated,
      txCommit = integrated,
      txState = 'complete',
      completedAt = 'fixture-complete',
      mutexState = null,
      workerPid = null,
      workerStarted = null,
      pushState = 'pushed',
      confirmedAt = 'fixture-published',
      pushResult = confirmedPush,
      reason = blockedReason,
    } = {}) {
      const id = ++nextId;
      const reportStatus = verdict === 'failed' ? 'Failed' : verdict === 'shipped' ? 'Shipped' : 'Partial';
      db.prepare(\`
        INSERT INTO prompts
          (id, project, content, status, prompt_number, verdict, report_status,
           verdict_source, verdict_rank, verdict_write_seq, verdict_evidence,
           terminal_reason, run_commit_hash, integrated_commit_hash, integration_method,
           integration_push_state, push_confirmed_at, push_result, error, stderr,
           state_deadline_at, next_recheck_at, finalizing_started_at, finalizing_deadline_at)
        VALUES (?, 'orbit', 'fixture', 'finalizing_blocked', ?, ?, ?,
                'completion_log', 40, 1, ?, ?, ?, ?, 'cherry_pick', ?, ?, ?,
                'stale integration conflict', 'stale conflict stderr',
                'stale-deadline', 'stale-recheck', 'stale-start', 'stale-finalizing-deadline')
      \`).run(
        id, String(id), verdict, reportStatus,
        JSON.stringify({ source: 'agent_report', evidence: { writer: 'completion-report', fixture: id } }),
        reason, implementation, rowCommit, pushState, confirmedAt, pushResult,
      );
      db.prepare(\`
        INSERT INTO prompt_verdict_history
          (queue_row_id, event_type, old_verdict, new_verdict, message, transition_key, write_seq)
        VALUES (?, 'terminal_verdict', NULL, ?, 'original agent report', 'initial-terminal', 1)
      \`).run(id, verdict);
      db.prepare(\`
        INSERT INTO run_integration_transactions
          (queue_row_id, project, canonical_ref, run_branch, run_commit_hash,
           observed_canonical_tip, integrated_commit_hash, integration_method,
           state, mutex_state, state_authority, outcome_log, publication_evidence,
           stderr, push_error, created_at, updated_at, completed_at,
           worker_pid, worker_process_started_at)
        VALUES (?, 'orbit', 'refs/heads/master', ?, ?, ?, ?, 'cherry_pick',
                ?, ?, ?, '[]', ?, 'stale transaction stderr', NULL,
                'fixture-created', 'fixture-updated', ?, ?, ?)
      \`).run(
        id, \`run/q\${id}\`, implementation, other, txCommit,
        txState, mutexState, mutexState ? 'mutex' : 'log', publicationEvidence,
         completedAt, workerPid, workerStarted,
      );
      db.prepare(\`
        INSERT INTO worktree_run_lifecycle
          (queue_row_id, slug, state, ownership_json, cleanup_error, created_at, updated_at)
        VALUES (?, 'orbit', 'blocked', '{}', 'stale lifecycle cleanup error', 'fixture-created', 'fixture-updated')
      \`).run(id);
      return id;
    }

    const rowSnapshot = id => db.prepare(\`
      SELECT status, verdict, report_status, verdict_source, verdict_rank,
             verdict_write_seq, verdict_evidence, terminal_reason,
             integrated_commit_hash, integration_push_state, push_confirmed_at,
             push_result, error, stderr, state_deadline_at, next_recheck_at,
             finalizing_started_at, finalizing_deadline_at
        FROM prompts WHERE id = ?
    \`).get(id);
    const txSnapshot = id => db.prepare(\`
      SELECT state, mutex_state, integrated_commit_hash, completed_at,
             worker_pid, worker_process_started_at, stderr, push_error
        FROM run_integration_transactions WHERE queue_row_id = ?
    \`).get(id);
    const history = id => db.prepare(\`
      SELECT event_type, old_verdict, new_verdict, correction_reason, write_seq
        FROM prompt_verdict_history WHERE queue_row_id = ? ORDER BY id
    \`).all(id);
    const lifecycleSnapshot = id => db.prepare(\`
      SELECT state, cleanup_error FROM worktree_run_lifecycle WHERE queue_row_id = ?
    \`).get(id);

    let mutationCount = 0;
    queue.setQueueMutationListener(() => { mutationCount += 1; });
    const partialId = addFixture({ verdict: 'partial' });
    const partialBefore = rowSnapshot(partialId);
    const partialHistoryBefore = history(partialId);
    const partialResult = queue.settlePublishedBlockedIntegration(partialId, {
      expectedVerdict: 'partial', publicationRequired: true,
    });
    const partialAfter = rowSnapshot(partialId);
    const partialHistoryAfter = history(partialId);
    const partialReason = JSON.parse(partialAfter.terminal_reason);

    const failedId = addFixture({ verdict: 'failed' });
    const failedBefore = rowSnapshot(failedId);
    const failedResult = queue.settlePublishedBlockedIntegration(failedId, {
      expectedVerdict: 'failed', publicationRequired: true,
    });
    const failedAfter = rowSnapshot(failedId);
    const failedReason = JSON.parse(failedAfter.terminal_reason);

    const noPublicationId = addFixture({
      verdict: 'partial',
      pushState: 'not-required',
      confirmedAt: null,
      pushResult: JSON.stringify({ attempted: false, confirmed: true, category: 'publication-not-required' }),
    });
    const noPublicationResult = queue.settlePublishedBlockedIntegration(noPublicationId, {
      expectedVerdict: 'partial', publicationRequired: false,
    });
    const noPublicationRow = rowSnapshot(noPublicationId);

    // q11004's exact wedge: retry-integration persisted runPreCompletionLogCodePush's
    // raw result, which has no confirmed property even though the named commit
    // is already on the authoritative remote.
    const rawReachableId = addFixture({
      verdict: 'shipped',
      pushResult: JSON.stringify({ ok: true, skipped: true, statusMessage: 'Everything up-to-date' }),
    });
    const rawReachableResult = queue.settlePublishedBlockedIntegration(rawReachableId, {
      expectedVerdict: 'shipped', publicationRequired: true, publicationVerdict: resolverConfirmed,
    });
    const rawReachableRow = rowSnapshot(rawReachableId);
    const rawAbsentId = addFixture({
      verdict: 'shipped',
      pushResult: JSON.stringify({ ok: true, skipped: true, statusMessage: 'Everything up-to-date' }),
    });
    const rawAbsentBefore = rowSnapshot(rawAbsentId);
    const rawAbsentResult = queue.settlePublishedBlockedIntegration(rawAbsentId, {
      expectedVerdict: 'shipped', publicationRequired: true, publicationVerdict: resolverNegative,
    });
    const rawAbsentAfter = rowSnapshot(rawAbsentId);

    const derivedPushId = addFixture({
      verdict: 'shipped', txState: 'row_recorded', completedAt: null,
      pushState: null, confirmedAt: null, pushResult: null,
    });
    const derivedPushResult = integration.recordIntegrationPushAndSettle({
      db,
      projectRoot: 'fixture-root',
      queueRowId: derivedPushId,
      pushed: false,
      pushRequired: true,
      result: { ok: true, skipped: true, statusMessage: 'Everything up-to-date' },
      publicationVerdict: resolverConfirmed,
      runGit: () => ({ ok: false, stdout: '', stderr: 'local canonical must not be consulted' }),
      settle: push => queue.settlePublishedBlockedIntegration(derivedPushId, {
        db, expectedVerdict: 'shipped', publicationRequired: true,
        publicationVerdict: push?.pushResult?.publicationVerdict,
        manageTransaction: false, broadcast: false,
      }),
    });
    const derivedPushRow = rowSnapshot(derivedPushId);
    const derivedPushTx = txSnapshot(derivedPushId);

    const refusalCases = [
      ['missing-integrated-commit', addFixture({ rowCommit: null })],
      ['integrated-commit-mismatch', addFixture({ txCommit: other })],
      ['integration-transaction-incomplete', addFixture({ txState: 'row_recorded', completedAt: null })],
      ['integration-mutex-active', addFixture({ mutexState: 'applying', workerPid: 42, workerStarted: 'fixture-worker' })],
      ['publication-unconfirmed', addFixture({ confirmedAt: null, pushResult: JSON.stringify({ confirmed: false }) })],
    ];
    const refusals = refusalCases.map(([expectedReason, id]) => {
      const before = { row: rowSnapshot(id), tx: txSnapshot(id), history: history(id) };
      const result = queue.settlePublishedBlockedIntegration(id, { publicationRequired: true });
      const after = { row: rowSnapshot(id), tx: txSnapshot(id), history: history(id) };
      return { expectedReason, result, unchanged: JSON.stringify(before) === JSON.stringify(after) };
    });

    const rollbackId = addFixture({ txState: 'row_recorded', completedAt: null, pushState: null, confirmedAt: null, pushResult: null });
    db.exec(\`CREATE TRIGGER fail_blocked_settlement_6597
      BEFORE UPDATE OF status ON prompts
      FOR EACH ROW WHEN OLD.id = \${rollbackId}
      BEGIN SELECT RAISE(ABORT, 'forced queue-row settlement failure'); END;\`);
    let rollbackError = null;
    try {
      integration.recordIntegrationPushAndSettle({
        db,
        projectRoot: 'fixture-root',
        queueRowId: rollbackId,
        pushed: true,
        pushRequired: true,
        result: JSON.parse(confirmedPush),
        runGit: (_root, args) => args[0] === 'rev-parse'
          ? { ok: true, stdout: integrated, stderr: '' }
          : args[0] === 'merge-base'
            ? { ok: true, stdout: '', stderr: '' }
            : { ok: false, stdout: '', stderr: 'unexpected git command' },
        settle: () => queue.settlePublishedBlockedIntegration(rollbackId, {
          db, expectedVerdict: 'partial', publicationRequired: true,
          manageTransaction: false, broadcast: false,
        }),
      });
    } catch (error) {
      rollbackError = error.message;
    }
    db.exec('DROP TRIGGER fail_blocked_settlement_6597');
    const rollbackRow = rowSnapshot(rollbackId);
    const rollbackTx = txSnapshot(rollbackId);

    const repairId = addFixture({ verdict: 'partial' });
    const firstRepair = await queue.reconcilePublishedBlockedIntegrations({ db, project: 'orbit', limit: 25 });
    const secondRepair = await queue.reconcilePublishedBlockedIntegrations({ db, project: 'orbit', limit: 25 });
    const boundedRepair = await queue.reconcilePublishedBlockedIntegrations({ db, project: 'orbit', limit: 1000 });
    const repairRow = rowSnapshot(repairId);
    const projectionRow = queue.getProjectionPromptRows('orbit', 1000).find(row => row.id === repairId) || null;
    const transition = db.prepare(\`
      SELECT from_status, to_status FROM prompt_state_transitions
       WHERE queue_row_id = ? AND from_status = 'finalizing_blocked'
       ORDER BY id DESC LIMIT 1
    \`).get(repairId) || null;
    queue.setQueueMutationListener(null);

    console.log(JSON.stringify({
      partial: { result: partialResult, before: partialBefore, after: partialAfter, reason: partialReason, historyBefore: partialHistoryBefore, historyAfter: partialHistoryAfter, lifecycle: lifecycleSnapshot(partialId) },
      failed: { result: failedResult, before: failedBefore, after: failedAfter, reason: failedReason },
      noPublication: { result: noPublicationResult, row: noPublicationRow },
      rawPublicationShape: {
        reachable: { result: rawReachableResult, row: rawReachableRow },
        absent: { result: rawAbsentResult, unchanged: JSON.stringify(rawAbsentBefore) === JSON.stringify(rawAbsentAfter) },
        derived: { result: derivedPushResult, row: derivedPushRow, tx: derivedPushTx },
      },
      refusals,
      rollback: { error: rollbackError, row: rollbackRow, tx: rollbackTx },
      repair: { id: repairId, first: firstRepair, second: secondRepair, bounded: boundedRepair, row: repairRow, projectionRow, transition },
      mutationCount,
    }));
  `;

  try {
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
      cwd: process.cwd(),
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 16 * 1024 * 1024,
    });
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
}

test('#6597 completed published integration settles only lifecycle companions', async () => {
  const result = await runSettlementHarness();
  assert.equal(result.partial.result.changed, true);
  assert.equal(result.partial.after.status, 'partial');
  assert.equal(result.partial.after.verdict, 'partial');
  assert.equal(result.partial.after.report_status, 'Partial');
  assert.equal(result.partial.after.error, null);
  assert.equal(result.partial.after.stderr, null);
  assert.equal(result.partial.after.state_deadline_at, null);
  assert.equal(result.partial.after.next_recheck_at, null);
  assert.equal(result.partial.lifecycle.cleanup_error, null);
  assert.equal(result.partial.reason.state, 'WORK_NOT_COMMITTED');
  assert.equal(result.partial.reason.evidence.implementationCommit, IMPLEMENTATION);
  assert.equal(result.partial.reason.evidence.integrationCommit, INTEGRATED);
  assert.equal(result.partial.reason.evidence.integrationMethod, 'cherry_pick');
  assert.equal(result.partial.reason.evidence.publication.result.confirmed, true);

  assert.equal(result.failed.result.changed, true);
  assert.equal(result.failed.after.status, 'failed');
  assert.equal(result.failed.after.verdict, 'failed');
  assert.equal(result.failed.after.report_status, 'Failed');
  assert.equal(result.failed.reason.state, 'FAILED');
  assert.equal(result.noPublication.result.changed, true);
  assert.equal(result.noPublication.row.status, 'partial');
  assert.equal(result.rawPublicationShape.reachable.result.changed, true);
  assert.equal(result.rawPublicationShape.reachable.row.status, 'completed');
  assert.equal(result.rawPublicationShape.absent.result.reason, 'publication-unconfirmed');
  assert.equal(result.rawPublicationShape.absent.unchanged, true);
  assert.equal(result.rawPublicationShape.derived.result.push.pushResult.confirmed, true);
  assert.equal(result.rawPublicationShape.derived.result.push.pushResult.confirmationSource, 'authoritative-remote-ancestry');
  assert.equal(result.rawPublicationShape.derived.row.status, 'completed');
  assert.equal(result.rawPublicationShape.derived.row.integration_push_state, 'pushed');
  assert.equal(result.rawPublicationShape.derived.tx.state, 'complete');

  for (const field of ['verdict', 'report_status', 'verdict_source', 'verdict_rank', 'verdict_write_seq', 'verdict_evidence']) {
    assert.deepEqual(result.partial.after[field], result.partial.before[field], `${field} provenance changed`);
    assert.deepEqual(result.failed.after[field], result.failed.before[field], `${field} failed provenance changed`);
  }
  assert.deepEqual(result.partial.historyAfter, result.partial.historyBefore);
  assert.equal(result.partial.historyAfter.some(event => event.old_verdict === event.new_verdict), false);

  assert.deepEqual(
    result.refusals.map(entry => [entry.expectedReason, entry.result.reason, entry.unchanged]),
    [
      ['missing-integrated-commit', 'missing-integrated-commit', true],
      ['integrated-commit-mismatch', 'integrated-commit-mismatch', true],
      ['integration-transaction-incomplete', 'integration-transaction-incomplete', true],
      ['integration-mutex-active', 'integration-mutex-active', true],
      ['publication-unconfirmed', 'publication-unconfirmed', true],
    ],
  );

  assert.match(result.rollback.error, /forced queue-row settlement failure/);
  assert.equal(result.rollback.row.status, 'finalizing_blocked');
  assert.equal(result.rollback.row.integration_push_state, null);
  assert.equal(result.rollback.row.push_confirmed_at, null);
  assert.equal(result.rollback.tx.state, 'row_recorded');
  assert.equal(result.rollback.tx.completed_at, null);

  assert.deepEqual(result.repair.first.settled, [result.repair.id]);
  assert.deepEqual(result.repair.second.settled, []);
  assert.equal(result.repair.bounded.limit, 100);
  assert.ok(result.repair.bounded.scanned <= 100);
  assert.equal(result.repair.row.status, 'partial');
  assert.equal(result.repair.projectionRow.status, 'partial');
  assert.deepEqual(result.repair.transition, { from_status: 'finalizing_blocked', to_status: 'partial' });
  assert.ok(result.mutationCount >= 3, `expected queue projection notifications, got ${result.mutationCount}`);
});

test('#6597 retry-integration route selects the same-verdict atomic settlement path', async () => {
  const serverSource = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = serverSource.indexOf("app.post('/api/queue/:id/retry-integration'");
  const end = serverSource.indexOf("app.post('/api/queue/:id/abandon-integration'", start);
  assert.ok(start >= 0 && end > start, 'retry-integration route must exist');
  const route = serverSource.slice(start, end);
  assert.match(route, /_isoRecordIntegrationPushAndSettle\(/);
  assert.match(route, /queueSettlePublishedBlockedIntegration\(id/);
  assert.match(route, /manageTransaction:\s*false/);
  assert.match(route, /queueNormalizeLegacyVerdict\(settled\?\.verdict\) === verdict/);
  assert.doesNotMatch(route, /correction-did-not-change-verdict/);
});

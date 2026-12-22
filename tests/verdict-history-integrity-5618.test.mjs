import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function runQueueScript(configDir, source) {
  const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const script = `process.env.ORBIT_CONFIG_DIR=${JSON.stringify(configDir)}; const queue=await import(${JSON.stringify(queueUrl)}); await queue.initQueue(); ${source}`;
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(), windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

async function runServerScript(configDir, source) {
  const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
  const serverUrl = new URL('../src/server.js', import.meta.url).href;
  const script = `process.env.ORBIT_CONFIG_DIR=${JSON.stringify(configDir)}; const server=await import(${JSON.stringify(serverUrl)}); ${source}`;
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(), windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

test('#5618 verdict history stamps canonical writes, isolates manual budget, and detects bypasses', async () => {
  const configDir = join(process.cwd(), '.tmp', `verdict-history-5618-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const id = Number(db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome) VALUES ('orbit','fixture','running','5618',CURRENT_TIMESTAMP,'none')").run().lastInsertRowid);
      const timeout = queue.applyCanonicalVerdict(id, { verdict: 'evidence_incomplete', source: 'evidence_timeout', verdictSource: 'evidence_timeout', terminalReason: { state: 'EVIDENCE_INCOMPLETE', evidence: { source: 'evidence_timeout' } } });
      const automated = queue.applyCanonicalVerdict(id, { verdict: 'shipped', source: 'agent_report', verdictSource: 'completion_log', correctionReason: 'late_completion_log_entry', terminalReason: { state: 'ALREADY_DONE', evidence: { source: 'completion_log', explicitNoop: true }, explicitNoop: true } });
      const manualOne = queue.applyCanonicalVerdict(id, { verdict: 'failed', source: 'manual', verdictSource: 'manual', correctionReason: 'manual_override', evidence: { actor: 'operator', manualOverride: true }, terminalReason: { state: 'FAILED', evidence: { source: 'manual', manualOverride: true, actor: 'operator' } } });
      const manualTwo = queue.applyCanonicalVerdict(id, { verdict: 'partial', source: 'manual', verdictSource: 'manual', correctionReason: 'manual_override', evidence: { actor: 'operator', manualOverride: true }, terminalReason: { state: 'PARTIAL', evidence: { source: 'manual', manualOverride: true, actor: 'operator' } } });
      const manualThree = queue.applyCanonicalVerdict(id, { verdict: 'shipped', source: 'manual', verdictSource: 'manual', correctionReason: 'manual_override', evidence: { actor: 'operator', manualOverride: true }, terminalReason: { state: 'SHIPPED', evidence: { source: 'manual', manualOverride: true, actor: 'operator' } } });
      const beforeBypass = queue.checkVerdictHistoryIntegrity(id, { logDivergence: false });
      db.prepare("UPDATE prompts SET verdict = 'shipped', status = 'completed', report_status = 'Shipped' WHERE id = ?").run(id);
      const afterBypass = queue.checkVerdictHistoryIntegrity(id, { logDivergence: false });
      const history = queue.getVerdictHistoryForRow(id);
      process.stdout.write(JSON.stringify({ timeout, automated, manualOne, manualTwo, manualThree, beforeBypass, afterBypass, history }));
    `);
    assert.equal(result.timeout.historyAppended, true);
    assert.equal(result.automated.historyAppended, true);
    assert.equal(result.manualOne.historyAppended, true);
    assert.equal(result.manualTwo.historyAppended, true);
    assert.equal(result.manualThree.rejected, true);
    assert.equal(result.manualThree.reason, 'manual-correction-limit-reached');
    assert.equal(result.beforeBypass.ok, true);
    assert.equal(result.afterBypass.ok, false);
    assert.equal(result.history.filter(event => event.eventType === 'manual_override_correction').length, 2);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('#5865g canonical retry reset preserves durable evidence and writes clear history once', async () => {
  const configDir = join(process.cwd(), '.tmp', `verdict-history-5865g-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const durable = {
        report_seen_at: 'report-seen',
        report_summary: 'durable summary',
        reported_commit_hash: '${'a'.repeat(40)}',
        commit_verified_at: 'commit-verified',
        commit_verified_hash: '${'a'.repeat(40)}',
        push_result: '{"state":"not-requested"}',
      };
      const id = Number(db.prepare(\`
        INSERT INTO prompts
          (project, content, status, prompt_number, retries, model, completed_at,
           verdict, verdict_source, verdict_evidence, verdict_written_at, verdict_rank,
           verdict_write_seq, report_seen_at, report_status, report_summary,
           reported_commit_hash, commit_verified_at, commit_verified_hash, push_result,
           terminal_reason, expected_outcome)
        VALUES
          ('orbit', 'retry fixture', 'failed', '5865g', 2, 'gpt-5.6-sol', 'finished',
           'failed', 'completion_log', '{"source":"completion_log"}', 'written', 50,
           1, @reportSeen, 'Failed', @reportSummary,
           @reportedHash, @verifiedAt, @verifiedHash, @pushResult,
           '{"state":"FAILED"}', 'commit')
      \`).run({
        reportSeen: durable.report_seen_at,
        reportSummary: durable.report_summary,
        reportedHash: durable.reported_commit_hash,
        verifiedAt: durable.commit_verified_at,
        verifiedHash: durable.commit_verified_hash,
        pushResult: durable.push_result,
      }).lastInsertRowid);
      let broadcasts = 0;
      let mutations = 0;
      queue.setQueueBroadcaster(() => { broadcasts += 1; });
      queue.setQueueMutationListener(() => { mutations += 1; });
      const reset = queue.resetToPendingWithRetry(id, {
        broadcast: false,
        preserveModel: true,
        clearCompletedAt: true,
        reason: 'release-gate smoke retry',
      });
      const beforeEmit = { broadcasts, mutations };
      reset.emit();
      const afterFirstEmit = { broadcasts, mutations };
      reset.emit();
      const afterSecondEmit = { broadcasts, mutations };
      const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
      const history = db.prepare('SELECT event_type, new_verdict, message, transition_key, write_seq FROM prompt_verdict_history WHERE queue_row_id = ? ORDER BY id').all(id);
      const preserved = Object.fromEntries(Object.keys(durable).map(field => [field, row[field]]));
      const retryTimeout = queue.applyCanonicalVerdict(id, {
        verdict: 'evidence_incomplete',
        source: 'evidence_timeout',
        verdictSource: 'evidence_timeout',
        terminalReason: { state: 'EVIDENCE_INCOMPLETE', evidence: { source: 'evidence_timeout' } },
      });
      const retryCorrection = queue.applyCanonicalVerdict(id, {
        verdict: 'shipped',
        source: 'agent_report',
        verdictSource: 'completion_log',
        correctionReason: 'late_completion_log_entry',
        terminalReason: { state: 'ALREADY_DONE', evidence: { source: 'completion_log', explicitNoop: true }, explicitNoop: true },
      });

      const pristineId = Number(db.prepare(\`
        INSERT INTO prompts
          (project, content, status, prompt_number, retries, verdict_write_seq, expected_outcome)
        VALUES ('orbit', 'pristine fixture', 'failed', '5865g-pristine', 0, 0, 'none')
      \`).run().lastInsertRowid);
      const pristineReset = queue.resetToPendingWithRetry(pristineId, { broadcast: false });
      const pristine = db.prepare('SELECT verdict_write_seq FROM prompts WHERE id = ?').get(pristineId);
      const pristineHistory = db.prepare('SELECT COUNT(*) AS count FROM prompt_verdict_history WHERE queue_row_id = ?').get(pristineId);

      const finalizingId = Number(db.prepare(\`
        INSERT INTO prompts
          (project, content, status, prompt_number, retries, verdict_write_seq,
           report_status, terminal_reason, expected_outcome)
        VALUES
          ('orbit', 'finalizing fixture', 'finalizing', '5865g-finalizing', 0, 0,
           'Unchanged', '{"state":"ALREADY_DONE"}', 'none')
      \`).run().lastInsertRowid);
      const finalizingReset = queue.resetToPendingWithRetry(finalizingId, { broadcast: false });
      const finalizing = db.prepare('SELECT verdict_write_seq, report_status, terminal_reason FROM prompts WHERE id = ?').get(finalizingId);
      const finalizingHistory = db.prepare('SELECT event_type, new_verdict, message, transition_key, write_seq FROM prompt_verdict_history WHERE queue_row_id = ? ORDER BY id').all(finalizingId);

      process.stdout.write(JSON.stringify({
        reset: { changed: reset.changed, clear: reset.verdictClear },
        beforeEmit,
        afterFirstEmit,
        afterSecondEmit,
        row,
        history,
        durable,
        preserved,
        retryTimeout,
        retryCorrection,
        pristine: { reset: pristineReset.verdictClear, row: pristine, history: pristineHistory },
        finalizing: { reset: finalizingReset.verdictClear, row: finalizing, history: finalizingHistory },
      }));
    `);
    assert.equal(result.reset.changed, 1);
    assert.equal(result.reset.clear.changed, true);
    assert.equal(result.reset.clear.historyAppended, true);
    assert.deepEqual(result.beforeEmit, { broadcasts: 0, mutations: 0 });
    assert.equal(result.afterFirstEmit.broadcasts, 1);
    assert.ok(result.afterFirstEmit.mutations > 0);
    assert.deepEqual(result.afterSecondEmit, result.afterFirstEmit);
    assert.equal(result.row.status, 'pending');
    assert.equal(result.row.retries, 3);
    assert.equal(result.row.model, 'gpt-5.6-sol');
    assert.equal(result.row.completed_at, null);
    assert.equal(result.row.verdict, null);
    assert.equal(result.row.report_status, null);
    assert.equal(result.row.terminal_reason, null);
    assert.equal(result.row.verdict_write_seq, 2);
    assert.deepEqual(result.preserved, result.durable);
    assert.equal(result.retryTimeout.canonicalChanged, true);
    assert.equal(result.retryCorrection.canonicalChanged, true);
    assert.equal(result.retryCorrection.rejected, undefined);
    assert.deepEqual(result.history, [{
      event_type: 'completion_log_correction',
      new_verdict: null,
      message: 'Verdict cleared for explicit requeue/retry: release-gate smoke retry',
      transition_key: 'clear:2',
      write_seq: 2,
    }]);
    assert.equal(result.pristine.reset.changed, false);
    assert.equal(result.pristine.reset.historyAppended, false);
    assert.equal(result.pristine.row.verdict_write_seq, 0);
    assert.equal(result.pristine.history.count, 0);
    assert.equal(result.finalizing.reset.changed, true);
    assert.equal(result.finalizing.row.verdict_write_seq, 1);
    assert.equal(result.finalizing.row.report_status, null);
    assert.equal(result.finalizing.row.terminal_reason, null);
    assert.deepEqual(result.finalizing.history, [{
      event_type: 'completion_log_correction',
      new_verdict: null,
      message: 'Verdict cleared for explicit requeue/retry: automatic retry reset to pending',
      transition_key: 'clear:1',
      write_seq: 1,
    }]);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('#5865g delayed smoke retry launches only the same untouched pending attempt', async () => {
  const configDir = join(process.cwd(), '.tmp', `retry-continuation-5865g-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runServerScript(configDir, `
      const base = {
        status: 'pending',
        retries: 3,
        launch_attempt_id: 'attempt-old',
        owner_pid: null,
        owner_session_id: null,
        report_seen_at: null,
        report_summary: null,
        reported_commit_hash: null,
        commit_verified_at: null,
        commit_verified_hash: null,
        push_result: null,
      };
      const snapshot = { retries: 3, launchAttemptId: 'attempt-old' };
      const cases = {
        same: server.classifyReleaseGateSmokeRetryContinuation({ ...base }, snapshot),
        newerAttempt: server.classifyReleaseGateSmokeRetryContinuation({ ...base, launch_attempt_id: 'attempt-new' }, snapshot),
        newerRetry: server.classifyReleaseGateSmokeRetryContinuation({ ...base, retries: 4 }, snapshot),
        owner: server.classifyReleaseGateSmokeRetryContinuation({ ...base, owner_pid: 1234 }, snapshot),
        ownerSession: server.classifyReleaseGateSmokeRetryContinuation({ ...base, owner_session_id: 'session-new' }, snapshot),
        liveProcess: server.classifyReleaseGateSmokeRetryContinuation({ ...base }, snapshot, { liveProcess: true }),
        running: server.classifyReleaseGateSmokeRetryContinuation({ ...base, status: 'running' }, snapshot),
        terminal: server.classifyReleaseGateSmokeRetryContinuation({ ...base, status: 'completed' }, snapshot),
        evidence: server.classifyReleaseGateSmokeRetryContinuation({ ...base, commit_verified_hash: '${'b'.repeat(40)}' }, snapshot),
        missing: server.classifyReleaseGateSmokeRetryContinuation(null, snapshot),
      };
      process.stdout.write(JSON.stringify({
        cases,
        evidenceDetected: [
          server.releaseGateSmokeRetryHasDurableEvidence({ ...base, report_summary: 'existing report' }),
          server.releaseGateSmokeRetryHasDurableEvidence({ ...base, push_confirmed_at: 'confirmed' }),
          server.releaseGateSmokeRetryHasDurableEvidence({ ...base, push_remote: 'origin' }),
          server.releaseGateSmokeRetryHasDurableEvidence({ ...base, push_ref: 'refs/heads/master' }),
          server.releaseGateSmokeRetryHasDurableEvidence({ ...base, push_error: 'remote failed' }),
        ],
        processEntryLive: {
          running: server.releaseGateSmokeRetryProcessEntryIsLive({ exitCode: null }),
          exited: server.releaseGateSmokeRetryProcessEntryIsLive({ exitCode: 1 }),
          signalTombstone: server.releaseGateSmokeRetryProcessEntryIsLive({ exitCode: null, _tombstoned: true }),
        },
      }));
    `);
    assert.deepEqual(result.cases.same, { launch: true, reason: 'same_pending_retry' });
    for (const name of ['newerAttempt', 'newerRetry', 'owner', 'ownerSession', 'liveProcess', 'running', 'terminal', 'evidence', 'missing']) {
      assert.equal(result.cases[name].launch, false, name);
    }
    assert.equal(result.cases.newerAttempt.reason, 'launch_attempt_changed');
    assert.equal(result.cases.newerRetry.reason, 'retry_generation_changed');
    assert.equal(result.cases.evidence.reason, 'durable_evidence_present');
    assert.deepEqual(result.evidenceDetected, [true, true, true, true, true]);
    assert.deepEqual(result.processEntryLive, {
      running: true,
      exited: false,
      signalTombstone: false,
    });
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  loadValidatedCompletionResultFile,
  resolveValidatedResultFileOutcome,
  UNVERIFIED_RESULT_FILE_MESSAGE,
} from '../src/completion-result-file-recovery.js';
import { buildResult } from '../src/run-result.js';

const execFileAsync = promisify(execFile);
const root = process.cwd();
const electronNode = join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const queueUrl = new URL('../src/queue.js', import.meta.url).href;
const coordinatorUrl = new URL('../src/recovery-blocked-finalization.js', import.meta.url).href;
const gateUrl = new URL('../src/terminal-report-recovery-gate.js', import.meta.url).href;
const ingestionUrl = new URL('../src/completion-report-ingestion.js', import.meta.url).href;
const loaderUrl = new URL('../src/completion-result-file-recovery.js', import.meta.url).href;
const resultUrl = new URL('../src/run-result.js', import.meta.url).href;

async function runQueueScript(configDir, source) {
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    const recovery = await import(${JSON.stringify(coordinatorUrl)});
    const gateModule = await import(${JSON.stringify(gateUrl)});
    const ingestion = await import(${JSON.stringify(ingestionUrl)});
    const loader = await import(${JSON.stringify(loaderUrl)});
    const runResult = await import(${JSON.stringify(resultUrl)});
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    await queue.initQueue();
    ${source}
  `;
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: root,
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 8 * 1024 * 1024,
  });
  const marker = 'RESULT=';
  const index = stdout.lastIndexOf(marker);
  assert.ok(index >= 0, stdout);
  return JSON.parse(stdout.slice(index + marker.length));
}

function reportBlock(status, commit = 'none') {
  return `<completion_report>\nSTATUS: ${status}\nSUMMARY: Durable recovery fixture.\nFILES: src/server.js\nCOMMIT: ${commit}\nNOTES: none\nTOKENS: unknown\n</completion_report>`;
}

test('shared result-file loader verifies attribution and preserves report status precedence', async () => {
  const fixtureRoot = join(root, '.tmp', `result-recovery-5575-${process.pid}`);
  const runsDir = join(fixtureRoot, '.orbit', 'runs');
  await mkdir(runsDir, { recursive: true });
  const row = {
    id: 5575001,
    project: 'orbit',
    prompt_number: '5575',
    authoritative_prompt_number: '5575',
    started_at: '2026-07-20T10:00:00.000Z',
    expected_outcome: 'commit',
    launch_attempt_id: 'attempt-5575',
  };
  const hash = 'a'.repeat(40);
  const path = join(runsDir, `${row.id}.result.json`);
  try {
    const partialResult = buildResult({
      queueRowId: row.id,
      promptNumber: row.prompt_number,
      project: row.project,
      runId: row.launch_attempt_id,
      exitCode: 0,
      headBefore: 'b'.repeat(40),
      headAfter: hash,
      commits: [{ hash, message: '[Orbit] Prompt #5575 — fixture', committedAt: '2026-07-20T10:01:00.000Z' }],
      expectsCommit: true,
      completionReport: reportBlock('Partial', hash),
      timestamp: '2026-07-20T10:02:00.000Z',
    });
    await writeFile(path, JSON.stringify(partialResult), 'utf8');
    const validated = await loadValidatedCompletionResultFile({
      row,
      projectRoot: fixtureRoot,
      runIdentity: { runId: 'attempt-5575' },
      now: () => new Date('2026-07-20T10:03:00.000Z'),
    });
    assert.equal(validated.ok, true);
    assert.equal(validated.reportIdentity.project, 'orbit');
    assert.equal(validated.reportIdentity.promptIdentifier, '5575');
    assert.equal(validated.reportIdentity.runId, 'attempt-5575');
    assert.equal(resolveValidatedResultFileOutcome({ validated, row, gitEvidence: { supportsCompletion: true } }).verdict, 'partial');

    const shipped = { ...validated, normalizedStatus: { reportedStatus: 'Shipped', verdict: 'shipped' } };
    assert.equal(resolveValidatedResultFileOutcome({ validated: shipped, row, gitEvidence: { supportsCompletion: false } }).verdict, 'evidence_conflict');
    assert.equal(resolveValidatedResultFileOutcome({ validated: shipped, row, gitEvidence: { supportsCompletion: true, verifiedCommit: hash } }).verdict, 'shipped');

    const wrongRow = await loadValidatedCompletionResultFile({
      row: { ...row, id: row.id + 1 },
      projectRoot: fixtureRoot,
      resultFilePath: path,
      now: () => new Date('2026-07-20T10:03:00.000Z'),
    });
    assert.equal(wrongRow.ok, false);
    assert.equal(wrongRow.message, UNVERIFIED_RESULT_FILE_MESSAGE);
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test('durable attempts survive restart, concurrent observers increment once, and terminal sweeps are idempotent', async () => {
  const configDir = join(root, '.tmp', `recovery-state-5575-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const seeded = await runQueueScript(configDir, `
      const db = queue.getDb();
      const inserted = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome) VALUES ('orbit', 'fixture', 'running', '5575a', CURRENT_TIMESTAMP, 'none')").run();
      const id = Number(inserted.lastInsertRowid);
      const coordinator = recovery.createRecoveryBlockedFinalizationCoordinator({
        getDb: () => db,
        beginFinalization: (rowId, options) => {
          const result = queue.beginCompletionFinalization(rowId, options);
          if (!result.rejected) queue.recordCompletionReconciliationEvaluation(rowId, { source: 'recovery-blocked-finalization', evaluatedAt: options?.startedAt });
          return result;
        },
        clock: () => new Date('2026-07-20T11:00:00.000Z'),
      });
      const first = await coordinator.invoke({ rowId: id, attemptId: 'attempt-1', originalError: 'completion report persistence callback is not defined' });
      const second = await coordinator.invoke({ rowId: id, attemptId: 'attempt-2', originalError: 'completion report persistence callback is not defined' });
      const row = db.prepare('SELECT recovery_blocked_count, recovery_blocked_first_at, recovery_escalation_attempted_at, status, terminal_reason FROM prompts WHERE id = ?').get(id);
      process.stdout.write('RESULT=' + JSON.stringify({ id, first, second, row }));
    `);
    assert.equal(seeded.first.blockedAttempts, 1);
    assert.equal(seeded.second.blockedAttempts, 2);
    assert.equal(seeded.row.recovery_blocked_count, 2);
    assert.equal(seeded.row.status, 'finalizing');
    assert.equal(JSON.parse(seeded.row.terminal_reason).state, 'RECOVERY_BLOCKED');
    assert.equal(seeded.row.recovery_escalation_attempted_at, null);

    const restarted = await runQueueScript(configDir, `
      const db = queue.getDb();
      const id = ${seeded.id};
      const coordinator = recovery.createRecoveryBlockedFinalizationCoordinator({
        getDb: () => db,
        beginFinalization: (rowId, options) => {
          const result = queue.beginCompletionFinalization(rowId, options);
          if (!result.rejected) queue.recordCompletionReconciliationEvaluation(rowId, { source: 'recovery-blocked-finalization', evaluatedAt: options?.startedAt });
          return result;
        },
        clock: () => new Date('2026-07-20T11:06:00.000Z'),
      });
      let escalations = 0;
      const third = await coordinator.invoke({
        rowId: id,
        attemptId: 'attempt-3',
        originalError: 'completion report persistence callback is not defined',
        escalate: async ({ blockedAttempts, originalError }) => {
          escalations += 1;
          const wedge = { kind: 'completion-report-persist-failed', blockedAttempts, originalError, escalationError: null, reportIdentity: { queueRowId: id }, recoveredAt: '2026-07-20T11:01:00.000Z' };
          const result = queue.setVerdict(id, 'partial', {
            source: 'result_file_recovery', verdictSource: 'result_file_recovery',
            evidence: { wedge }, terminalReason: { state: 'PARTIAL', headline: 'Partial', evidence: { wedge } },
          });
          return { terminalized: !result.rejected && !result.dropped, result };
        },
      });
      const beforeHistory = queue.getVerdictHistoryForRow(id);
      const later = await coordinator.invoke({ rowId: id, attemptId: 'attempt-4', originalError: 'late observer' });
      const afterHistory = queue.getVerdictHistoryForRow(id);

      const concurrentInsert = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome) VALUES ('orbit', 'concurrency', 'running', '5575b', CURRENT_TIMESTAMP, 'none')").run();
      const concurrentId = Number(concurrentInsert.lastInsertRowid);
      const gate = gateModule.createTerminalReportRecoveryGate({ createAttemptId: () => 'shared-observation' });
      const recover = ({ attemptId }) => coordinator.invoke({ rowId: concurrentId, attemptId, originalError: 'persist failed' });
      const [watchdog, parked] = await Promise.all([
        gate.ensure({ rowId: concurrentId, runKey: 'same-run', runState: {}, recover }),
        gate.ensure({ rowId: concurrentId, runKey: 'same-run', runState: {}, recover }),
      ]);
      const concurrentRow = db.prepare('SELECT recovery_blocked_count FROM prompts WHERE id = ?').get(concurrentId);
      const row = db.prepare('SELECT status, verdict, verdict_source, recovery_blocked_count, recovery_blocked_first_at, recovery_escalation_attempted_at, terminal_reason FROM prompts WHERE id = ?').get(id);
      process.stdout.write('RESULT=' + JSON.stringify({ third, later, escalations, row, historyBefore: beforeHistory.length, historyAfter: afterHistory.length, watchdog, parked, concurrentRow }));
    `);
    assert.equal(restarted.third.blockedAttempts, 3);
    assert.equal(restarted.third.terminalized, true, JSON.stringify(restarted.third));
    assert.equal(restarted.escalations, 1);
    assert.equal(restarted.row.status, 'partial');
    assert.equal(restarted.row.verdict, 'partial');
    assert.equal(restarted.row.verdict_source, 'result_file_recovery');
    assert.equal(restarted.row.recovery_blocked_count, 0);
    assert.equal(restarted.row.recovery_blocked_first_at, null);
    assert.equal(restarted.row.recovery_escalation_attempted_at, null);
    assert.equal(restarted.later.kind, 'already-terminal');
    assert.equal(restarted.historyAfter, restarted.historyBefore);
    assert.equal(restarted.concurrentRow.recovery_blocked_count, 1);
    assert.equal(restarted.watchdog.attemptId, restarted.parked.attemptId);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('PTY production persistence fault reaches the third-attempt result-file path without classifier or manual help', async () => {
  const configDir = join(root, '.tmp', `recovery-pty-5575-${process.pid}`);
  const projectRoot = join(configDir, 'project');
  await mkdir(configDir, { recursive: true });
  try {
    const replay = await runQueueScript(configDir, `
      const db = queue.getDb();
      const inserted = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, authoritative_prompt_number, started_at, expected_outcome, launch_attempt_id) VALUES ('orbit', 'pty fixture', 'running', '5575c', '5575c', '2026-07-20T12:00:00.000Z', 'none', 'pty-attempt')").run();
      const id = Number(inserted.lastInsertRowid);
      const projectRoot = ${JSON.stringify(projectRoot)};
      await fs.mkdir(path.join(projectRoot, '.orbit', 'runs'), { recursive: true });
      const report = { status: 'Partial', summary: 'The report says Partial.', commit: null, filesChanged: ['src/server.js'], notes: 'none' };
      const result = runResult.buildResult({
        queueRowId: id, promptNumber: '5575c', project: 'orbit', runId: 'pty-attempt',
        exitCode: 0, expectsCommit: false, completionReport: ${JSON.stringify(reportBlock('Partial'))},
        timestamp: '2026-07-20T12:01:00.000Z',
      });
      runResult.writeResultFileAtomic(id, result, projectRoot);

      let persistenceCalls = 0;
      const exactPersistence = () => {
        persistenceCalls += 1;
        throw new Error('fault after PTY report latch');
      };
      const ingestionResult = await ingestion.ingestReportBeforeClassification({
        row: { id, project: 'orbit' }, route: 'parked-pty-safety-net', ptyReport: report,
        applyAgentReportVerdict: exactPersistence,
      });
      let classifierCalls = 0;
      let durableLoads = 0;
      let recoveryClockMs = Date.parse('2026-07-20T12:02:00.000Z');
      const coordinator = recovery.createRecoveryBlockedFinalizationCoordinator({
        getDb: () => db,
        beginFinalization: (rowId, options) => {
          const result = queue.beginCompletionFinalization(rowId, options);
          if (!result.rejected) queue.recordCompletionReconciliationEvaluation(rowId, { source: 'recovery-blocked-finalization', evaluatedAt: options?.startedAt });
          return result;
        },
        clock: () => new Date(recoveryClockMs),
      });
      const attempt = async attemptId => coordinator.invoke({
        rowId: id, attemptId, reason: ingestionResult.reason, originalError: ingestionResult.error,
        escalate: async ({ blockedAttempts, originalError }) => {
          durableLoads += 1;
          const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
          const validated = await loader.loadValidatedCompletionResultFile({
            row, projectRoot, runIdentity: { runId: 'pty-attempt' },
            now: () => new Date('2026-07-20T12:03:00.000Z'),
          });
          if (!validated.ok) throw new Error(validated.code);
          const outcome = loader.resolveValidatedResultFileOutcome({ validated, row, gitEvidence: { supportsCompletion: true } });
          const wedge = { kind: 'completion-report-persist-failed', blockedAttempts, originalError, escalationError: 'fault after PTY report latch', reportIdentity: validated.reportIdentity, recoveredAt: '2026-07-20T12:03:00.000Z' };
          const write = queue.setVerdict(id, outcome.verdict, {
            source: 'result_file_recovery', verdictSource: 'result_file_recovery', evidence: { wedge },
            terminalReason: { state: outcome.terminalState, headline: validated.report.summary, evidence: { wedge } },
          });
          return { terminalized: !write.rejected && !write.dropped, write };
        },
      });
      const first = await attempt('pty-1');
      const second = await attempt('pty-2');
      recoveryClockMs += 6 * 60 * 1000;
      const third = await attempt('pty-3');
      const row = db.prepare('SELECT status, verdict, verdict_source, verdict_evidence, recovery_blocked_count FROM prompts WHERE id = ?').get(id);
      process.stdout.write('RESULT=' + JSON.stringify({ ingestionResult, persistenceCalls, classifierCalls, durableLoads, first, second, third, row }));
    `);
    assert.equal(replay.ingestionResult.reason, 'persist-failed');
    assert.equal(replay.ingestionResult.skipClassifier, true);
    assert.equal(replay.persistenceCalls, 1);
    assert.equal(replay.first.blockedAttempts, 1);
    assert.equal(replay.second.blockedAttempts, 2);
    assert.equal(replay.third.blockedAttempts, 3);
    assert.equal(replay.durableLoads, 1);
    assert.equal(replay.classifierCalls, 0);
    assert.equal(replay.row.status, 'partial', JSON.stringify(replay.third));
    assert.equal(replay.row.verdict, 'partial');
    assert.equal(replay.row.verdict_source, 'result_file_recovery');
    assert.equal(replay.row.recovery_blocked_count, 0);
    const evidence = JSON.parse(replay.row.verdict_evidence).evidence;
    assert.equal(evidence.wedge.kind, 'completion-report-persist-failed');
    assert.equal(evidence.wedge.blockedAttempts, 3);
    assert.match(evidence.wedge.originalError, /fault after PTY report latch/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('server uses one validated loader for automatic and confirm-gated manual recovery', async () => {
  const source = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const routeAt = source.indexOf("app.post('/api/queue/:id/resolve-reported'");
  const routeEnd = source.indexOf("app.get('/api/integrity-flags'", routeAt);
  const route = source.slice(routeAt, routeEnd);
  assert.ok(routeAt > 0);
  assert.match(route, /req\.body\?\.confirm !== true/);
  assert.match(route, /_probeRunningRowLiveness/);
  assert.match(route, /savedReportResolutionLivenessGuard\(processLiveness\)/);
  assert.match(route, /if \(!livenessGuard\.allowed\)/);
  assert.match(route, /status === 'finalizing_blocked'/);
  assert.match(route, /reasonState === 'FINALIZING_BLOCKED'/);
  assert.match(route, /_loadVerifiedResultFileForRow/);
  assert.match(route, /_terminalizeValidatedResultFile/);
  assert.match(source, /_escalateRecoveryBlockedFromResultFile[\s\S]*_loadVerifiedResultFileForRow/);
  assert.doesNotMatch(route, /queueSetVerdict\(.*'shipped'/s);
});

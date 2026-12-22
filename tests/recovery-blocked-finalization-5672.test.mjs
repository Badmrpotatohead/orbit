import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = process.cwd();
const electronNode = join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const queueUrl = new URL('../src/queue.js', import.meta.url).href;
const coordinatorUrl = new URL('../src/recovery-blocked-finalization.js', import.meta.url).href;
const serverUrl = new URL('../src/server.js', import.meta.url).href;

async function runElectron(configDir, source, extraEnv = {}) {
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    Object.assign(process.env, ${JSON.stringify(extraEnv)});
    const queue = await import(${JSON.stringify(queueUrl)});
    const recovery = await import(${JSON.stringify(coordinatorUrl)});
    await queue.initQueue();
    ${source}
    setImmediate(() => process.exit(0));
  `;
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: root,
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 8 * 1024 * 1024,
  });
  const marker = 'RESULT=';
  const markerAt = stdout.lastIndexOf(marker);
  assert.ok(markerAt >= 0, stdout);
  return JSON.parse(stdout.slice(markerAt + marker.length));
}

test('eligibility requires count, five elapsed minutes, and a current non-alive verdict', async () => {
  const configDir = join(root, '.tmp', `recovery-eligibility-5672-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runElectron(configDir, `
      const db = queue.getDb();
      recovery.ensureRecoveryBlockedSchema(db);
      const insertRow = (promptNumber, count = 0, firstAt = null) => Number(db.prepare(\`
        INSERT INTO prompts
          (project, content, status, prompt_number, started_at, expected_outcome,
           recovery_blocked_count, recovery_blocked_first_at)
        VALUES ('orbit', 'fixture', 'running', ?, '2026-07-21 12:00:00', 'none', ?, ?)
      \`).run(promptNumber, count, firstAt).lastInsertRowid);
      let nowMs = Date.parse('2026-07-21T12:00:00.000Z');
      const coordinator = recovery.createRecoveryBlockedFinalizationCoordinator({
        getDb: () => db,
        beginFinalization: (rowId, options) => {
          const result = queue.beginCompletionFinalization(rowId, options);
          if (!result.rejected) queue.recordCompletionReconciliationEvaluation(rowId, { source: 'recovery-blocked-finalization', evaluatedAt: options?.startedAt });
          return result;
        },
        clock: () => new Date(nowMs),
      });
      const record = (rowId, attemptId, verdict) => coordinator.recordAttempt({
        rowId, attemptId, reason: 'terminal-write-not-landed', liveness: { verdict },
      });

      const rapidId = insertRow('5672-rapid');
      const rapid = [
        record(rapidId, 'rapid-1', 'unknown'),
        record(rapidId, 'rapid-2', 'unknown'),
        record(rapidId, 'rapid-3', 'unknown'),
      ];

      const transitionId = insertRow('5672-transition');
      nowMs = Date.parse('2026-07-21T13:00:00.000Z');
      const transition = [record(transitionId, 'transition-1', 'alive')];
      nowMs += 60 * 1000;
      transition.push(record(transitionId, 'transition-2', 'alive'));
      nowMs += 60 * 1000;
      transition.push(record(transitionId, 'transition-3', 'unknown'));
      nowMs += 4 * 60 * 1000;
      transition.push(record(transitionId, 'transition-4', 'unknown'));

      nowMs = Date.parse('2026-07-21T14:00:00.000Z');
      const malformedId = insertRow('5672-malformed', 2, 'not-a-date');
      const nullId = insertRow('5672-null', 2, null);
      const futureId = insertRow('5672-future', 2, '2026-07-21T14:10:00.000Z');
      const invalid = {
        malformed: record(malformedId, 'malformed-3', 'unknown'),
        nullValue: record(nullId, 'null-3', 'unknown'),
        future: record(futureId, 'future-3', 'unknown'),
      };

      const resetId = insertRow('5672-reset');
      record(resetId, 'before-fresh-1', 'unknown');
      record(resetId, 'before-fresh-2', 'unknown');
      const freshReset = coordinator.reset(resetId, { ingestionSucceeded: true });
      const cachedOne = record(resetId, 'cached-1', 'unknown');
      const cachedReset = coordinator.reset(resetId);
      const cachedTwo = record(resetId, 'cached-2', 'unknown');
      const resetRow = db.prepare('SELECT recovery_blocked_count FROM prompts WHERE id = ?').get(resetId);

      const rows = Object.fromEntries([
        ['rapid', rapidId], ['transition', transitionId], ['malformed', malformedId],
        ['nullValue', nullId], ['future', futureId],
      ].map(([name, id]) => [name, db.prepare(\`
        SELECT recovery_blocked_count, recovery_blocked_first_at,
               recovery_escalation_attempted_at
          FROM prompts WHERE id = ?
      \`).get(id)]));
      process.stdout.write('RESULT=' + JSON.stringify({
        rapid, transition, invalid, rows, freshReset, cachedReset, cachedOne, cachedTwo, resetRow,
      }));
    `);

    assert.equal(result.rapid[2].blockedAttempts, 3);
    assert.equal(result.rapid[2].escalate, false);
    assert.equal(result.rows.rapid.recovery_escalation_attempted_at, null);

    assert.equal(result.transition[1].blockedAttempts, 2);
    assert.equal(result.transition[1].livenessVerdict, 'alive');
    assert.equal(result.transition[2].blockedAttempts, 3);
    assert.equal(result.transition[2].escalate, false, 'alive -> unknown before five minutes must remain blocked');
    assert.equal(result.transition[3].blockedAttempts, 4);
    assert.equal(result.transition[3].escalate, true);

    for (const outcome of Object.values(result.invalid)) assert.equal(outcome.escalate, false);
    assert.equal(result.rows.malformed.recovery_escalation_attempted_at, null);
    assert.equal(result.rows.nullValue.recovery_escalation_attempted_at, null);
    assert.equal(result.rows.future.recovery_escalation_attempted_at, null);

    assert.equal(result.freshReset.changed, true);
    assert.equal(result.cachedReset.changed, false);
    assert.equal(result.cachedReset.reason, 'reset-boundary-not-reached');
    assert.equal(result.cachedOne.blockedAttempts, 1);
    assert.equal(result.cachedTwo.blockedAttempts, 2);
    assert.equal(result.resetRow.recovery_blocked_count, 2);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('q9903 cached-report replay preserves a row while exact process death is unknown', async () => {
  const configDir = join(root, '.tmp', `recovery-q9903-5672-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runElectron(configDir, `
      const server = await import(${JSON.stringify(serverUrl)});
      const db = queue.getDb();
      const inserted = db.prepare(\`
        INSERT INTO prompts
          (project, content, status, prompt_number, started_at, expected_outcome,
           report_seen_at, report_status, report_summary, reported_commit_hash)
        VALUES
          ('orbit', 'q9903 replay', 'running', '5661', '2026-07-21 14:00:00', 'commit',
           '2026-07-21 14:01:00', 'Shipped', 'Cached report from q9903', 'd8321403')
      \`).run();
      const id = Number(inserted.lastInsertRowid);
      let nowMs = Date.parse('2026-07-21T14:03:42.000Z');
      const app = await server.createApp({
        projects: { orbit: { path: ${JSON.stringify(root)}, completion_log: 'COMPLETION_LOG.md' } },
        settings: {},
      }, {
        recoveryClock: () => new Date(nowMs),
        recoveredReportFinalizer: async () => ({ finalized: false, reason: 'simulated-terminal-write-refusal' }),
      });
      const release = app.locals.__orbitRecoveryTest.releaseStalledRunningRow;
      const attempt = () => release(queue.getById(id), {
        source: 'q9903-replay',
        returnDetails: true,
        liveness: { verdict: 'unknown', reason: 'prompt-log-no-growth' },
      });
      const first = await attempt();
      nowMs = Date.parse('2026-07-21T14:03:58.000Z');
      const second = await attempt();
      const rapidRow = db.prepare('SELECT status, verdict FROM prompts WHERE id = ?').get(id);
      nowMs = Date.parse('2026-07-21T14:09:00.000Z');
      const third = await attempt();
      const row = db.prepare('SELECT status, verdict, terminal_reason FROM prompts WHERE id = ?').get(id);
      process.stdout.write('RESULT=' + JSON.stringify({ first, second, third, rapidRow, row }));
    `, { ORBIT_TEST_RELEASE_STALLED_RUNNING_ROW: '1' });

    assert.equal(result.first.finalized, false);
    assert.equal(result.second.finalized, false);
    assert.equal(result.third.finalized, false);
    assert.equal(result.rapidRow.verdict, null);
    assert.equal(result.rapidRow.status, 'running');
    assert.equal(result.row.status, 'running');
    assert.equal(result.row.verdict, null);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('server keeps fresh-ingestion reset but cached retries record at the failure site', async () => {
  const source = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const cachedStart = source.indexOf('if (hasAgentReportVerdict(freshRow))');
  const cachedEnd = source.indexOf("_recordFinalizationTrace({ rowId, event: 'report-cache', detail: 'hit=false", cachedStart);
  const cachedBranch = source.slice(cachedStart, cachedEnd);
  assert.doesNotMatch(cachedBranch, /reset\(rowId, \{ ingestionSucceeded: true \}\)/);

  const freshStart = source.indexOf('if (ingestion.ingested)');
  const freshEnd = source.indexOf('if (ingestion.skipClassifier)', freshStart);
  assert.match(source.slice(freshStart, freshEnd), /reset\(rowId, \{ ingestionSucceeded: true \}\)/);

  const failureStart = source.indexOf('if (ingestion.skipClassifier)');
  const failureSite = source.slice(
    failureStart,
    source.indexOf('return { ...coordinated, ingestion };', failureStart),
  );
  assert.match(failureSite, /_recoveryBlockedCoordinator\.invoke/);
  assert.match(failureSite, /\bliveness,/);
  assert.doesNotMatch(failureSite, /\.probe\(/);
});

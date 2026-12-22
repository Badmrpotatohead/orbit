// Coverage note — prompt #6422 ("Delete finalize waiting states", fabfc3fb3)
// retired the `finalizing` / `finalizing_blocked` / `evidence_incomplete`
// lifecycle states (RETIRED_LIFECYCLE_STATUSES in src/exit-attribution.js) and
// hardcoded `authoritativeRequested = false` / `isCompletionLogAuthority = false`
// inside server.js `_persistTerminalReason`, which disables completion-log
// write-through by design. The following tests were deleted here rather than
// weakened:
//
//   - "authoritative completion evidence writes through FINALIZING preservation"
//     and "... through RECOVERY_BLOCKED preservation" (a two-state loop) —
//     both asserted that completion-log evidence advances a preserved row to
//     'shipped'. With isCompletionLogAuthority hardcoded false that write is
//     impossible by design, and the reversal is already pinned by 5563's
//     "completion Markdown is projection-only and cannot bypass FINALIZING".
//   - "an authoritative decline names its guard loudly and records it on the
//     row" — depended on `authoritativeRequested` being reachable. It is now
//     hardcoded false, so the guard actually reached is
//     'completion-log-is-projection-only', not
//     'preserve-current-verdict-explicit-terminal'.
//
// The surviving entering-FINALIZING guard test is unaffected: it exercises the
// non-authoritative resolver path, which #6422 did not touch.

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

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

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const persistStart = serverSource.indexOf('function _persistTerminalReason(');
const persistEnd = serverSource.indexOf('function _persistRunnerClaimCheck(', persistStart);

function createPersistHarness({ status, verdict = null, verdictWriteSeq = 0, terminalState, metadata }) {
  assert.ok(persistStart > 0 && persistEnd > persistStart, 'server persistence functions must remain discoverable');
  const persistenceSource = serverSource.slice(persistStart, persistEnd);
  const logs = [];
  const writes = [];
  const row = {
    id: 1,
    project: 'orbit',
    status,
    verdict,
    verdict_source: verdict === 'failed' ? 'manual' : null,
    verdict_write_seq: verdictWriteSeq,
    report_status: verdict,
    terminal_reason: JSON.stringify({
      state: terminalState,
      headline: 'Existing terminal state',
      evidence: {},
    }),
    finalization_evaluated_at: '2026-07-22T00:00:00.000Z',
    finalization_evaluation_source: 'completion-log-reconciler',
  };
  const db = {
    prepare(sql) {
      return {
        get() { return { ...row }; },
        run(...args) {
          if (/terminal_reason\s*=\s*\?/i.test(sql)) row.terminal_reason = args[0];
          return { changes: 1 };
        },
      };
    },
  };
  const queueGetTerminalReason = () => JSON.parse(row.terminal_reason);
  const queueSetVerdict = (_id, nextVerdict, options) => {
    writes.push({ nextVerdict, options });
    row.verdict = nextVerdict;
    row.status = options.terminalReason.state === 'SHIPPED' ? 'completed' : 'partial';
    row.report_status = row.status === 'completed' ? 'Shipped' : 'Partial';
    row.terminal_reason = JSON.stringify(options.terminalReason);
    row.verdict_source = options.verdictSource;
    row.verdict_write_seq += 1;
    return { changed: true, canonicalChanged: true, row: { ...row } };
  };
  const factory = new Function('deps', `
    const {
      _recordFinalizationTrace, _resolvedTerminalVerdictMetadataFor, applyClaimIntegrity,
      completionVerdictCorrectionMessage, COMPLETION_VERDICT_SOURCES, getDb, loadConfig,
      isStaleRunnerReport, log, normalizeGitPublishPolicy, queueGetTerminalReason, queueNormalizeLegacyVerdict,
      provenDeadAwaitingInputTerminalError, queueSetPtyReportSignal, queueSetTerminalReason,
      queueSetVerdict, statusForTerminalState,
      TERMINAL_STATES, upstreamPushRequired, verdictLabelFromRow, _filesArrayForCommitSync,
    } = deps;
    ${persistenceSource}
    return _persistTerminalReason;
  `);
  const persist = factory({
    _recordFinalizationTrace() {},
    _resolvedTerminalVerdictMetadataFor: () => metadata,
    applyClaimIntegrity: reason => reason,
    completionVerdictCorrectionMessage: () => 'corrected',
    COMPLETION_VERDICT_SOURCES: { COMPLETION_LOG: 'completion_log', INFERRED: 'inferred' },
    getDb: () => db,
    isStaleRunnerReport: () => false,
    loadConfig: () => ({ projects: { orbit: {} } }),
    log: message => logs.push(message),
    normalizeGitPublishPolicy: value => value,
    provenDeadAwaitingInputTerminalError: () => null,
    queueGetTerminalReason,
    queueNormalizeLegacyVerdict: value => value === 'completed' ? 'shipped' : value,
    queueSetPtyReportSignal() {},
    queueSetTerminalReason: (_id, reason) => { row.terminal_reason = JSON.stringify(reason); },
    queueSetVerdict,
    statusForTerminalState: state => state === 'SHIPPED' ? 'completed' : 'partial',
    TERMINAL_STATES: { FINALIZING: 'FINALIZING', SHIPPED: 'SHIPPED' },
    upstreamPushRequired: () => false,
    verdictLabelFromRow: value => value?.verdict || value?.status || null,
    _filesArrayForCommitSync: () => [],
  });
  return { logs, persist, row, writes };
}

test('the entering-FINALIZING guard still blocks a non-authoritative resolver result', () => {
  const harness = createPersistHarness({
    status: 'running',
    terminalState: 'RUNNING',
    metadata: { canonicalStatus: 'finalizing', finalizing: true, verdictSource: null },
  });
  harness.persist(1, { state: 'FINALIZING', headline: 'Waiting', evidence: {} });
  assert.equal(harness.row.verdict, null);
  assert.equal(harness.row.verdict_write_seq, 0);
  assert.equal(harness.writes.length, 0);
});

// #6422 removed beginCompletionFinalization's waiting window, so this test now
// drives applyCanonicalVerdict directly. The subject was never exit attribution
// — it is correction bookkeeping: an uncorrected write claims sequence one, and
// a later correction must advance the sequence rather than reuse it.
test('a canonical correction advances verdict_write_seq instead of reusing sequence one', async () => {
  const configDir = join(process.cwd(), '.tmp', `completion-finalization-5721-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const inserted = db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome) VALUES ('orbit', 'sequence fixture', 'running', '5721', CURRENT_TIMESTAMP, 'none')").run();
      const id = Number(inserted.lastInsertRowid);
      const first = queue.applyCanonicalVerdict(id, {
        verdict: 'partial', source: 'agent_report', verdictSource: 'completion_log',
        terminalReason: { state: 'PARTIAL', headline: 'Partial', evidence: { source: 'completion_log' } },
      });
      const afterFirst = db.prepare('SELECT verdict, verdict_write_seq FROM prompts WHERE id = ?').get(id);
      const corrected = queue.applyCanonicalVerdict(id, {
        verdict: 'shipped', source: 'agent_report', verdictSource: 'completion_log',
        correctionReason: 'late_completion_log_entry',
        terminalReason: { state: 'ALREADY_DONE', headline: 'No changes needed', evidence: {
          source: 'completion_log', completionLogEntryId: 'archive:block:5721', promptIdentifier: '5721',
          normalizedStatus: 'no change', sourceTimestamp: '2026-07-22'
        } },
      });
      const afterCorrection = db.prepare('SELECT verdict, verdict_write_seq FROM prompts WHERE id = ?').get(id);
      process.stdout.write(JSON.stringify({ first, afterFirst, corrected, afterCorrection }));
    `);
    assert.equal(result.first.changed, true);
    assert.equal(result.afterFirst.verdict_write_seq, 1);
    assert.equal(result.corrected.changed, true);
    assert.equal(result.afterCorrection.verdict, 'shipped');
    assert.equal(result.afterCorrection.verdict_write_seq, 2);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('remote reverification rejects stale worker evidence before downstream verdict gates', async () => {
  const configDir = join(process.cwd(), '.tmp', `canonical-worker-evidence-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    await writeFile(
      join(configDir, 'config.json'),
      JSON.stringify({ port: 4853, projects: { orbit: { path: process.cwd() } } }),
      'utf8',
    );
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const inserted = db.prepare("INSERT INTO prompts (project, content, status, verdict, verdict_source, prompt_number, started_at, expected_outcome) VALUES ('orbit', 'worker evidence fixture', 'partial', 'partial', 'inferred', '5721b', CURRENT_TIMESTAMP, 'none')").run();
      const id = Number(inserted.lastInsertRowid);
      const options = {
        verdict: 'shipped',
        source: 'git_commit',
        correctionReason: 'remote_reverification',
        evidence: { remoteReverification: true },
        terminalReason: { state: 'SHIPPED', headline: 'Remote-confirmed', evidence: {} },
      };
      const request = queue.prepareCanonicalVerdictGitEvidenceRequest(id, options);
      const stale = queue.applyCanonicalVerdict(id, {
        ...options,
        precomputedGitEvidence: { key: 'stale', commitResolutionAtRecord: null, postPublishAssertions: { passed: true } },
      });
      const valid = queue.applyCanonicalVerdict(id, {
        ...options,
        precomputedGitEvidence: { key: request.key, commitResolutionAtRecord: null, postPublishAssertions: { passed: true } },
      });
      process.stdout.write(JSON.stringify({ stale, valid, row: queue.getById(id) }));
    `);
    assert.equal(result.stale.rejected, true);
    assert.equal(result.stale.reason, 'stale-precomputed-git-evidence');
    assert.equal(result.valid.reason, 'completed_requires_started_run_evidence');
    assert.equal(result.row.verdict, 'partial');
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('authoritative no-change corrects a stale failed commit-expected row and clears diagnostic commit hashes', async () => {
  const configDir = join(process.cwd(), '.tmp', `authoritative-no-change-5956-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    // #6431 ("Verify commit evidence at settlement") resolves the row's commit
    // evidence at record time and rewrites terminal_reason.state to
    // COMMIT_EVIDENCE_UNVERIFIED when it cannot be checked — which erases the
    // ALREADY_DONE state the authoritative-no-change gate keys on. A placeholder
    // hash against an unregistered repo is a fixture artifact, not the real
    // shape: production rows carry a genuine diagnostic run commit in a
    // registered project. Register the project and use a real commit so the
    // fixture exercises the intended path.
    const diagnostic = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: process.cwd() }).toString().trim();
    await writeFile(
      join(configDir, 'config.json'),
      JSON.stringify({ port: 4853, projects: { orbit: { path: process.cwd() } } }),
      'utf8',
    );
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const diagnostic = ${JSON.stringify(diagnostic)};
      const decision = {
        version: 1,
        authoritative: true,
        process: { exitCode: 0, signal: null, killedByMonitor: false },
        integration: { state: 'already-done', mode: 'no-new-commits', changedPaths: [], diagnosticRunCommit: diagnostic },
        report: { status: 'Partial', summary: 'The fix already exists and no changes were needed.', declaration: 'partial-already-present', changedFiles: [] },
        blockers: [],
      };
      const reason = {
        state: 'ALREADY_DONE',
        headline: 'Already done — no change',
        retryable: false,
        evidence: { commit: null, alreadyDone: true, authoritativeNoChange: decision },
      };
      const inserted = db.prepare(\"INSERT INTO prompts (project, content, status, verdict, verdict_source, verdict_evidence, verdict_written_at, prompt_number, started_at, completed_at, expected_outcome, report_seen_at, report_status, report_summary, commit_verified_hash, reported_commit_hash, terminal_reason, finalization_evaluated_at) VALUES ('orbit', 'no-change fixture', 'failed', 'failed', 'evidence_timeout', ?, CURRENT_TIMESTAMP, '5956', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'commit', CURRENT_TIMESTAMP, 'Partial', 'The fix already exists and no changes were needed.', ?, ?, ?, CURRENT_TIMESTAMP)\").run(JSON.stringify({ source: 'evidence_timeout', evidence: {} }), diagnostic, diagnostic, JSON.stringify({ state: 'WORK_NOT_COMMITTED', evidence: {} }));
      const id = Number(inserted.lastInsertRowid);
      const write = queue.applyCanonicalVerdict(id, {
        verdict: 'shipped',
        source: 'agent_report',
        verdictSource: 'completion_log',
        evidence: { writer: 'authoritative-no-change-test', authoritativeNoChange: decision, commit: null },
        terminalReason: reason,
        correctionReason: 'authoritative_no_change',
        clearCommitEvidence: true,
      });
      const row = queue.getById(id);
      console.log(JSON.stringify({ write, row, terminalReason: JSON.parse(row.terminal_reason) }));
    `);
    assert.equal(result.write.changed, true);
    assert.equal(result.row.status, 'completed');
    assert.equal(result.row.verdict, 'shipped');
    assert.equal(result.terminalReason.state, 'ALREADY_DONE');
    assert.equal(result.row.commit_verified_hash, null);
    assert.equal(result.row.reported_commit_hash, null);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import { openBrokerControlDatabase, ensureBrokerControlLedgerSchema } from '../src/broker-control-ledger.js';
import { ensureLaunchAttemptSchema, insertClaimedLaunchAttempt } from '../src/launch-attempt-settlement.js';
import { ensureProcessOwnershipSchema } from '../src/verified-process-ownership.js';
import { prepareVerifiedRunnerLaunch, inspectVerifiedRunnerProcess, verifyExactRunnerProcessIdentity, releaseVerifiedRunnerProcess } from '../src/verified-process-runtime.js';
import { establishPtyGrantAuthority } from '../src/pty-grant-authority.js';
import { createPtyStreamRuntime } from '../src/pty-stream-ingest.js';
import { resolveCompletionCommit } from '../src/completion-capture-quality.js';
import { persistCompletionArtifact } from '../src/claude-completion-recovery.js';
import { verifyReportedCommitDirectly } from '../src/reported-commit-verification.js';
import { normalizeReportedCommit } from '../src/pty-two-signal.js';
import { evaluatePromptVerification } from '../src/completion-report-integrity.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {
  for (let i = 0; i < 300; i++) { if (predicate()) return; await delay(10); }
  assert.ok(predicate(), 'fixture condition reached');
}

test('real registration ingests verified report, closes exact PTY and releases only after exit once', { timeout: 30000 }, async () => {
  mkdirSync('.orbit/tmp', { recursive: true });
  const root = mkdtempSync(resolve('.orbit/tmp/close-7267-'));
  const dbPath = join(root, 'queue.db');
  const db = openBrokerControlDatabase(dbPath);
  ensureBrokerControlLedgerSchema(db);
  ensureLaunchAttemptSchema(db);
  ensureProcessOwnershipSchema(db);
  const broker = createAgentPtyBroker({ controlDbPath: dbPath, controlTimeoutMs: 5000 });
  const runtime = createPtyStreamRuntime();
  const git = args => execFileSync('git', ['-c', 'core.hooksPath=.fixture-hooks', ...args], { cwd: root, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  let proxy;
  let fixtureOwnership;
  try {
    git(['init', '-q']);
    writeFileSync(join(root, 'implementation.txt'), 'implemented');
    git(['add', 'implementation.txt']);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '[Orbit] Prompt #7267 — report fixture']);
    const hash = git(['rev-parse', 'HEAD']);
    const report = `<completion_report>\nSTATUS: Shipped\nSUMMARY: implemented\nFILES: implementation.txt\nCOMMIT: ${hash.slice(0, 7)}\nNOTES: none\nVERIFICATION: PASS | Recovery works | command: node check; result: passed\n</completion_report>`;
    const queueRowId = 7267;
    const launchAttemptId = 'attempt-7267';
    insertClaimedLaunchAttempt(db, { queueRowId, launchAttemptId });
    const prepared = prepareVerifiedRunnerLaunch(db, {
      queueRowId, launchAttemptId, project: 'orbit-fixture', runToken: 'run-7267',
      sessionId: 'fixture-7267', runnerType: 'fixture', serverInstanceId: 'server-7267', maxDurationMs: 600000,
    });
    assert.equal(prepared.ok, true);
    proxy = await broker.spawn({ nodePtyEntry: resolve('tests/fixtures/fake-report-pty-7267.cjs'),
      command: 'fixture', args: [], cwd: root, env: { ...process.env, ORBIT_FIXTURE_REPORT: report }, cols: 80, rows: 24 });
    const authority = await establishPtyGrantAuthority({
      db, queueRowId, launchAttemptId, pid: proxy.pid, prepared,
      registrationEvidence: { project: 'orbit-fixture', source: 'test-7267' }, pty: proxy,
      inspectProcess: (intent, options) => inspectVerifiedRunnerProcess(intent, { ...options, hasLiveHandle: () => true }),
      verifyExactIdentity: proof => verifyExactRunnerProcessIdentity(proof, { hasLiveHandle: () => true }), emit: () => {},
    });
    assert.equal(authority.ok, true, authority.reason);
    fixtureOwnership = authority.ownership;
    assert.equal(authority.attempt.authority_state, 'RUNNING_REGISTERED');
    const ownerState = () => db.prepare('SELECT ownership_state FROM runner_process_ownership WHERE queue_row_id = ?').get(queueRowId).ownership_state;
    let captured;
    let exits = 0;
    let settlements = 0;
    const stream = runtime.open('fixture-7267:attempt-7267', {
      commitLog: buf => { writeFileSync(join(root, 'raw.log'), buf, { flag: 'a' }); },
      onEvent: event => { if (event.metadata?.kind === 'completion_report') captured = event.metadata; },
    });
    proxy.onData(data => stream.push(data));
    proxy.onExit(() => { exits += 1; });
    proxy.write('emit-report');
    await until(() => captured);
    await persistCompletionArtifact(join(root, 'report.json'), { ...captured, identity: authority.ownership });
    assert.equal(evaluatePromptVerification({ promptText: '## Verification\n- Recovery works', report: captured.parsedReport, rawReport: captured.rawReport }).complete, true);
    const fullHash = await resolveCompletionCommit(root, captured.parsedReport.commit, async (_cwd, args) => ({ stdout: git(args) }));
    assert.equal(fullHash, hash);
    const verified = await verifyReportedCommitDirectly({
      projectRoot: root, promptNumber: '7267', reportedCommit: fullHash, normalizeReportedCommit,
      fetchCommit: async (_cwd, ref) => ({ hash: git(['rev-parse', ref]), message: git(['show', '-s', '--format=%B', ref]), files: ['implementation.txt'] }),
      sameCommitHash: (a, b) => a === b,
      isReachableFromHead: async (_cwd, ref) => { git(['merge-base', '--is-ancestor', ref, 'HEAD']); return true; },
      promptCommitMessageRegex: () => /#7267\b/, isCompletionLogOnlyFilePath: path => path.startsWith('COMPLETION_LOG'),
    });
    assert.equal(verified.ok, true);
    assert.equal((await proxy.terminateVerified({ ...authority.ownership, sessionId: 'other-slot-owner' }, 'SIGTERM', 'wrong-owner')).accepted, false);
    assert.equal((await proxy.terminateVerified(authority.ownership, 'SIGTERM', 'verified-report')).accepted, true);
    await delay(80);
    assert.equal(exits, 0);
    assert.equal(settlements, 0);
    assert.equal(ownerState(), 'registered');
    assert.equal((await proxy.terminateVerified(authority.ownership, 'SIGKILL', 'cleanup-grace-expired')).accepted, true);
    await until(() => exits === 1);
    // The production release primitive runs only after confirmed broker exit.
    const settle = () => {
      if (exits && releaseVerifiedRunnerProcess(db, { ...prepared, ownership: authority.ownership }, 'process-exited').ok) settlements += 1;
    };
    settle(); settle();
    assert.equal(settlements, 1);
    assert.equal(ownerState(), 'released');
  } finally {
    if (fixtureOwnership) {
      try { await proxy.terminateVerified(fixtureOwnership, 'SIGKILL', 'fixture-cleanup'); }
      catch { /* the verified fixture may already have exited */ }
    }
    await runtime.dispose();
    await broker.shutdownAndWait();
    db.close();
    try { rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); }
    catch (error) { if (error.code !== 'EBUSY') throw error; }
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

import { reconcileDurablePublicationRecord } from '../src/repository-publication-queue.js';

const execFileAsync = promisify(execFile);
const IMPLEMENTATION = 'a'.repeat(40);
const INTEGRATED = 'b'.repeat(40);

async function runDurableSettlementHarness() {
  const configDir = await mkdtemp(join(tmpdir(), 'orbit-integration-push-7030-'));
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
    const implementation = ${JSON.stringify(IMPLEMENTATION)};
    const integrated = ${JSON.stringify(INTEGRATED)};

    function addRow(id, status = 'partial') {
      const reason = status === 'finalizing_blocked'
        ? { state: 'FINALIZING_BLOCKED', reason: 'run_branch_conflict', headline: 'Conflict requires operator resolution' }
        : { state: 'REMOTE_STATUS_UNKNOWN', headline: 'Publication not confirmed' };
      db.prepare(\`
        INSERT INTO prompts
          (id, project, content, status, prompt_number, started_at, verdict,
           report_status, verdict_source, verdict_rank, verdict_write_seq,
           verdict_evidence, terminal_reason, run_commit_hash,
           integrated_commit_hash, integration_method, integration_push_state,
           push_result, push_error)
        VALUES (?, 'orbit', 'fixture', ?, ?, CURRENT_TIMESTAMP, 'partial',
                'Partial', 'completion_log', 40, 1, ?, ?, ?, ?, 'cherry_pick',
                'integrated-awaiting-push', ?, NULL)
      \`).run(
        id,
        status,
        String(id),
        JSON.stringify({ source: 'agent_report', evidence: { writer: 'completion-report' } }),
        JSON.stringify(reason),
        implementation,
        integrated,
        JSON.stringify({ attempted: false, category: 'publication-queued' }),
      );
      db.prepare(\`
        INSERT INTO prompt_verdict_history
          (queue_row_id, event_type, old_verdict, new_verdict, message, transition_key, write_seq)
        VALUES (?, 'terminal_verdict', NULL, 'partial', 'fixture report', 'initial-terminal', 1)
      \`).run(id);
      db.prepare(\`
        INSERT INTO run_integration_transactions
          (queue_row_id, project, canonical_ref, run_branch, run_commit_hash,
           observed_canonical_tip, integrated_commit_hash, integration_method,
           state, state_authority, outcome_log, created_at, updated_at)
        VALUES (?, 'orbit', 'refs/heads/master', ?, ?, ?, ?, 'cherry_pick',
                'row_recorded', 'log', '[]', 'fixture', 'fixture')
      \`).run(id, \`run/q\${id}\`, implementation, 'c'.repeat(40), integrated);
    }

    const runGit = (_root, args) => args[0] === 'rev-parse'
      ? { ok: true, status: 0, stdout: integrated, stderr: '' }
      : args[0] === 'merge-base'
        ? { ok: true, status: 0, stdout: '', stderr: '' }
        : { ok: false, status: 1, stdout: '', stderr: 'unexpected git command' };
    const publishState = {
      state: 'SHIPPED',
      commit: integrated,
      upstream: {
        fetchOk: true,
        containsCommit: true,
        fetchedAt: 'fixture-confirmed',
        remote: 'origin',
        ref: 'origin/master',
      },
    };
    const confirmedResult = {
      attempted: true,
      exitCode: 0,
      category: null,
      commit: integrated,
      publishState,
    };

    addRow(703001);
    const success = integration.settleDeferredIntegrationPublication({
      db,
      projectRoot: 'fixture-root',
      queueRowId: 703001,
      row: db.prepare('SELECT * FROM prompts WHERE id = 703001').get(),
      pushRequired: true,
      result: confirmedResult,
      runGit,
      settleShipped: (_push, confirmation) => queue.setVerdict(703001, 'shipped', {
        source: 'integration_evidence',
        correctionReason: 'remote_reverification',
        evidence: { writer: 'deferred-integration-publication', commit: integrated, publish: publishState, confirmation },
        terminalReason: { state: 'SHIPPED', headline: 'Shipped', evidence: { commit: integrated, publish: publishState } },
        broadcast: false,
      }),
    });

    addRow(703002);
    const failure = integration.settleDeferredIntegrationPublication({
      db,
      projectRoot: 'fixture-root',
      queueRowId: 703002,
      row: db.prepare('SELECT * FROM prompts WHERE id = 703002').get(),
      pushRequired: true,
      result: { attempted: true, exitCode: 1, category: 'remote-unavailable', reason: 'network unreachable' },
      error: 'network unreachable',
      runGit,
    });

    addRow(703004);
    let optimisticSettlementCalls = 0;
    const optimistic = integration.settleDeferredIntegrationPublication({
      db,
      projectRoot: 'fixture-root',
      queueRowId: 703004,
      row: db.prepare('SELECT * FROM prompts WHERE id = 703004').get(),
      pushRequired: true,
      result: { ok: true, attempted: true, exitCode: 0 },
      error: 'remote containment was not observed',
      runGit,
      settleShipped: () => { optimisticSettlementCalls += 1; return { changed: true }; },
    });

    addRow(703003, 'finalizing_blocked');
    let blockedSettlementCalls = 0;
    const blocked = integration.settleDeferredIntegrationPublication({
      db,
      projectRoot: 'fixture-root',
      queueRowId: 703003,
      row: db.prepare('SELECT * FROM prompts WHERE id = 703003').get(),
      pushRequired: true,
      result: confirmedResult,
      runGit,
      settleShipped: () => { blockedSettlementCalls += 1; return { changed: true }; },
    });

    const snapshot = id => db.prepare(\`
      SELECT status, verdict, report_status, integration_push_state,
             push_confirmed_at, push_remote, push_ref, push_error, push_result
        FROM prompts WHERE id = ?
    \`).get(id);
    console.log(JSON.stringify({
      success: { result: success, row: snapshot(703001) },
      failure: { result: failure, row: snapshot(703002) },
      optimistic: { result: optimistic, row: snapshot(703004), settlementCalls: optimisticSettlementCalls },
      blocked: { result: blocked, row: snapshot(703003), settlementCalls: blockedSettlementCalls },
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

test('#7030 a confirmed deferred publication advances push state and preserves the agent Partial', async () => {
  const result = await runDurableSettlementHarness();
  assert.equal(result.success.result.confirmation.confirmed, true);
  assert.equal(result.success.row.integration_push_state, 'pushed');
  assert.ok(result.success.row.push_confirmed_at);
  assert.equal(result.success.row.push_error, null);
  assert.equal(result.success.row.verdict, 'partial');
  assert.equal(result.success.row.status, 'partial');
  assert.equal(result.success.row.report_status, 'Partial');
});

test('#7030 a failed push stays awaiting publication with its real error', async () => {
  const result = await runDurableSettlementHarness();
  assert.equal(result.failure.result.confirmation.confirmed, false);
  assert.equal(result.failure.row.integration_push_state, 'integrated-awaiting-push');
  assert.equal(result.failure.row.push_confirmed_at, null);
  assert.equal(result.failure.row.push_error, 'network unreachable');
  assert.equal(result.failure.row.verdict, 'partial');
  assert.equal(result.failure.row.status, 'partial');
});

test('#7030 a successful process exit without containment proof never advances optimistically', async () => {
  const result = await runDurableSettlementHarness();
  assert.equal(result.optimistic.result.confirmation.confirmed, false);
  assert.equal(result.optimistic.settlementCalls, 0);
  assert.equal(result.optimistic.row.integration_push_state, 'integrated-awaiting-push');
  assert.equal(result.optimistic.row.push_confirmed_at, null);
  assert.equal(result.optimistic.row.push_error, 'remote containment was not observed');
  assert.equal(result.optimistic.row.verdict, 'partial');
});

test('#7030 finalizing_blocked records publication truth without auto-settling the conflict', async () => {
  const result = await runDurableSettlementHarness();
  assert.equal(result.blocked.result.settlementBlocked, true);
  assert.equal(result.blocked.settlementCalls, 0);
  assert.equal(result.blocked.row.integration_push_state, 'integrated-awaiting-push');
  assert.equal(result.blocked.row.push_confirmed_at, null);
  assert.equal(result.blocked.row.status, 'finalizing_blocked');
  assert.equal(result.blocked.row.verdict, 'partial');
});

test('#7030 already-published reconciliation carries exact and equivalent proof', async () => {
  const exact = await reconcileDurablePublicationRecord({
    item: { commit: INTEGRATED },
    upstreamRef: 'origin/master',
    runGit: async args => ({ status: args[0] === 'merge-base' ? 0 : 1 }),
  });
  assert.equal(exact.confirmation.confirmed, true);
  assert.equal(exact.confirmation.source, 'upstream-ancestry');
  assert.equal(exact.confirmation.equivalent, false);

  const equivalent = await reconcileDurablePublicationRecord({
    item: { commit: INTEGRATED },
    upstreamRef: 'origin/master',
    runGit: async args => args[0] === 'cherry'
      ? { status: 0, stdout: `- ${INTEGRATED}` }
      : { status: 1, stdout: '' },
  });
  assert.equal(equivalent.confirmation.confirmed, true);
  assert.equal(equivalent.confirmation.source, 'upstream-patch-equivalence');
  assert.equal(equivalent.confirmation.equivalent, true);
});

test('#7030 the live callback uses the atomic settlement and keeps the conflict veto', async () => {
  const source = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function _recordDeferredPublicationOutcome');
  const end = source.indexOf('function _recordPublicationOperatorAttention', start);
  assert.ok(start >= 0 && end > start);
  const callback = source.slice(start, end);
  assert.match(callback, /_isoSettleDeferredIntegrationPublication\(/);
  assert.match(callback, /source:\s*COMPLETION_VERDICT_SOURCES\.INTEGRATION_EVIDENCE/);
  assert.match(callback, /queueSetVerdict\(rowId, 'shipped'/);
  assert.match(callback, /reconciliationConfirmation\?\.confirmed === true/);
  assert.doesNotMatch(callback, /push\.ok === true/);
});

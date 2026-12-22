import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { resolveDisplayedOutcome } from '../src/displayed-outcome.js';
import { scanRow } from '../src/completion-integrity.js';

const execFileAsync = promisify(execFile);

test('manual shipped outcome is authoritative without fabricating a verified commit', () => {
  const result = resolveDisplayedOutcome({
    row: {
      id: 17,
      status: 'completed',
      verdict_source: 'manual',
      report_status: 'Shipped',
      terminal_reason: JSON.stringify({
        state: 'SHIPPED',
        headline: 'Manually marked shipped',
        evidence: { source: 'manual', manualOverride: true },
      }),
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.authoritativeShipped, true);
  assert.equal(result.manualOverride, true);
  assert.equal(result.verifiedOwnedTaskCommit, null);
  assert.equal(result.retryable, false);
});

test('verified run commit with retryable integration failure is pending integration, not partial', () => {
  const commit = 'a'.repeat(40);
  const result = resolveDisplayedOutcome({
    hasVerifiedOwnedTaskCommit: true,
    row: {
      id: 6012, status: 'partial', run_commit_hash: commit, commit_verified_hash: commit,
      integrated_commit_hash: null,
      terminal_reason: JSON.stringify({ state: 'WORKTREE_INTEGRATION_ERROR', retryable: true, evidence: { runBranch: 'run/q6012' } }),
    },
  });
  assert.equal(result.state, 'PENDING_INTEGRATION');
  assert.equal(result.status, 'pending_integration');
  assert.equal(result.retryable, true);
  assert.equal(result.runBranch, 'run/q6012');
});

test('verified conflicting isolated run is pending integration and preserves paths for a human', () => {
  const commit = 'b'.repeat(40);
  const result = resolveDisplayedOutcome({
    hasVerifiedOwnedTaskCommit: true,
    row: {
      id: 6013, status: 'partial', run_commit_hash: commit, commit_verified_hash: commit,
      integrated_commit_hash: null,
      terminal_reason: JSON.stringify({ state: 'FINALIZING_BLOCKED', reason: 'run_branch_conflict', retryable: false, evidence: { runBranch: 'run/q6013', conflictingPaths: ['src/server.js'] } }),
    },
  });
  assert.equal(result.state, 'PENDING_INTEGRATION');
  assert.equal(result.retryable, false);
  assert.deepEqual(result.conflictingPaths, ['src/server.js']);
});

test('a run without a commit remains partial', () => {
  const result = resolveDisplayedOutcome({
    hasVerifiedOwnedTaskCommit: false,
    row: { id: 6014, status: 'partial', verdict: 'partial', terminal_reason: JSON.stringify({ state: 'WORKTREE_INTEGRATION_ERROR', retryable: true }) },
  });
  assert.equal(result.state, 'WORK_NOT_COMMITTED');
  assert.equal(result.status, 'partial');
});

test('manual shipped resolution does not reopen completion-integrity error flags', async () => {
  const flags = await scanRow({
    id: 17,
    project: 'orbit',
    prompt_number: '5232',
    status: 'completed',
    verdict_source: 'manual',
    terminal_reason: JSON.stringify({ state: 'SHIPPED', evidence: { source: 'manual' } }),
  }, {
    attribution: { nonLogHash: null, attributedHash: '69eeca1f', attributedMessage: '[Orbit] Prompt #5231 — other work' },
    dirty: { files: ['src/example.js'] },
    outcomePaths: ['src/example.js'],
  });
  assert.deepEqual(flags, []);
});

test('manual verdict source persists through the canonical queue writer', async () => {
  const tempDir = join(process.cwd(), '.tmp', `manual-verdict-5266-${process.pid}-${Date.now()}`);
  await mkdir(tempDir, { recursive: true });
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(tempDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const inserted = db.prepare("INSERT INTO prompts (project, content, status, prompt_number) VALUES ('orbit', 'fixture', 'partial', '5232')").run();
    queue.applyCanonicalVerdict(inserted.lastInsertRowid, {
      status: 'completed',
      terminalReason: { state: 'SHIPPED', headline: 'Manually marked shipped', evidence: { source: 'manual' } },
      verdictSource: 'manual'
    });
    const row = db.prepare('SELECT status, terminal_reason, verdict_source FROM prompts WHERE id = ?').get(inserted.lastInsertRowid);
    process.stdout.write(JSON.stringify(row));
  `;
  try {
    const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
      cwd: process.cwd(),
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 4 * 1024 * 1024,
    });
    const row = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(row.status, 'completed');
    assert.equal(row.verdict_source, 'manual');
    assert.equal(JSON.parse(row.terminal_reason).state, 'SHIPPED');
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('desktop partial-card action order and server guards are wired statically', async () => {
  const [pipeline, dashboard, server, queue] = await Promise.all([
    readFile(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8'),
    readFile(new URL('../src/server.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/queue.js', import.meta.url), 'utf8'),
  ]);
  const branchStart = pipeline.indexOf('} else if (_rpIsRetryableTerminalStatus(item.status, item)) {');
  const branchEnd = pipeline.indexOf("} else if (item.status === 'waiting'", branchStart);
  assert.notEqual(branchStart, -1);
  assert.notEqual(branchEnd, -1);
  const actions = pipeline.slice(branchStart, branchEnd);
  const orderedLabels = ['Move to Shipped', '>Retry<', 'View Log', 'Dismiss (hides from feed'];
  let cursor = -1;
  for (const label of orderedLabels) {
    const next = actions.indexOf(label, cursor + 1);
    assert.ok(next > cursor, `${label} must appear in the required footer order`);
    cursor = next;
  }
  for (const state of ['WORK_NOT_COMMITTED', 'COMPLETED_NEEDS_SAFE_COMMIT', 'NEEDS_REBUILD', 'COMMITTED_LOCAL_UNPUSHED', 'WAITING_ON_YOU']) {
    assert.match(pipeline, new RegExp(state));
  }
  assert.match(pipeline, /PENDING_INTEGRATION[\s\S]*Integrate &amp; Push/);
  assert.match(pipeline, /Work is complete[\s\S]*retry the merge and push automatically/);
  assert.match(dashboard, /Move to Shipped[\s\S]*Retry[\s\S]*View Log/);
  assert.doesNotMatch(server, /check-with-apollo/);
  assert.match(server, /app\.post\('\/api\/queue\/:id\/resolve-shipped'[\s\S]*req\.body\?\.confirm !== true/);
  assert.match(server, /queueReconcileIntegrityFlags\(id,[\s\S]*INTEGRITY_ALL_CLASSES\)/);
  assert.match(server, /app\.post\('\/api\/queue\/:id\/integrate'/);
  assert.match(queue, /verdict_source IN \('completion_log', 'inferred', 'manual'\)/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function git(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return String(result.stdout || '').trim().toLowerCase();
}

test('integration transaction is the sole terminal authority for process-exit settlement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-settlement-authority-'));
  const repo = join(root, 'repo');
  const configDir = join(root, 'config');
  await mkdir(repo, { recursive: true });
  await mkdir(configDir, { recursive: true });
  try {
    git(repo, ['init', '-b', 'master']);
    git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
    git(repo, ['config', 'user.name', 'Orbit Test']);
    await writeFile(join(repo, 'fixture.txt'), 'base\n');
    git(repo, ['add', '--', 'fixture.txt']);
    git(repo, ['commit', '-m', 'base']);
    const baseline = git(repo, ['rev-parse', 'HEAD']);
    await writeFile(join(repo, 'fixture.txt'), 'delivered\n');
    git(repo, ['add', '--', 'fixture.txt']);
    git(repo, ['commit', '-m', '[Orbit] Prompt #6498 — settlement authority fixture']);
    const delivered = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['branch', 'run/q-complete', delivered]);

    const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
    const queueUrl = new URL('../src/queue.js', import.meta.url).href;
    const integrationUrl = new URL('../src/worktree-run-integration.js', import.meta.url).href;
    const configUrl = new URL('../src/config.js', import.meta.url).href;
    const toolsUrl = new URL('../src/tools.js', import.meta.url).href;
    const identity = JSON.stringify({
      canonicalRunIdentity: {
        projectRoot: repo,
        canonicalRef: 'refs/heads/master',
        runBranch: 'run/q-complete',
        baselineCommit: baseline,
      },
    });
    const script = `
      process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
      const config = await import(${JSON.stringify(configUrl)});
      config.saveConfig({ projects: { orbit: {
        path: ${JSON.stringify(repo)},
        settings: { worktree: { canonicalBranch: 'master' } },
        gitPublish: { mode: 'commit-only', branch: 'master' },
      } } });
      const queue = await import(${JSON.stringify(queueUrl)});
      const integration = await import(${JSON.stringify(integrationUrl)});
      await queue.initQueue();
      const db = queue.getDb();
      integration.ensureIntegrationTransactionSchema(db);
      const insertRow = db.prepare(\`
        INSERT INTO prompts
          (project, content, status, prompt_number, started_at, expected_outcome,
           run_commit_hash, commit_verified_hash, integrated_commit_hash,
           integration_method, metadata)
        VALUES ('orbit', 'fixture', 'finalizing', ?, CURRENT_TIMESTAMP, 'commit', ?, ?, ?, 'fast_forward', ?)
      \`);
      const incompleteId = Number(insertRow.run('6498a', ${JSON.stringify(delivered)}, ${JSON.stringify(delivered)}, ${JSON.stringify(delivered)}, ${JSON.stringify(identity)}).lastInsertRowid);
      const completeId = Number(insertRow.run('6498b', ${JSON.stringify(delivered)}, ${JSON.stringify(delivered)}, ${JSON.stringify(delivered)}, ${JSON.stringify(identity)}).lastInsertRowid);
      const insertTx = db.prepare(\`
        INSERT INTO run_integration_transactions
          (queue_row_id, project, canonical_ref, run_branch, run_commit_hash,
           observed_canonical_tip, integrated_commit_hash, integration_method,
           state, created_at, updated_at, completed_at)
        VALUES (?, 'orbit', 'refs/heads/master', 'run/q-complete', ?, ?, ?,
                'fast_forward', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?)
      \`);
      insertTx.run(incompleteId, ${JSON.stringify(delivered)}, ${JSON.stringify(delivered)}, ${JSON.stringify(delivered)}, 'planned', null);
      insertTx.run(completeId, ${JSON.stringify(delivered)}, ${JSON.stringify(delivered)}, ${JSON.stringify(delivered)}, 'complete', new Date().toISOString());
      db.prepare(\`UPDATE prompts
        SET status = 'failed', verdict = 'failed', report_status = 'Failed',
            verdict_source = 'inferred', verdict_write_seq = 1,
            verdict_evidence = '{"source":"git_commit","evidence":{"writer":"process-exit-attribution"}}'
        WHERE id = ?\`).run(completeId);
      db.prepare(\`INSERT INTO prompt_verdict_history
        (queue_row_id, event_type, old_verdict, new_verdict, message, transition_key, write_seq)
        VALUES (?, 'terminal_verdict', NULL, 'failed', 'initial false failure', 'initial-terminal', 1)\`).run(completeId);
      const settle = id => queue.applyCanonicalVerdict(id, {
        verdict: 'failed',
        source: 'classifier',
        evidence: {
          writer: 'process-exit-attribution',
          commit: ${JSON.stringify(delivered)},
          observedExitCode: -1073741510,
        },
        terminalReason: { state: 'FAILED', headline: 'PTY wrapper exited abnormally' },
        correctionReason: 'late_commit_attribution',
      });
      const incomplete = settle(incompleteId);
      const complete = settle(completeId);
      const tools = await import(${JSON.stringify(toolsUrl)});
      const executeTool = tools.createToolExecutor({
        projects: { orbit: { path: ${JSON.stringify(repo)}, completion_log: 'COMPLETION_LOG.md' } },
      }, {
        getCompletionEntries: () => [{
          number: '6498b', queueRowId: completeId, status: '❌ Failed', commit: 'none', notes: 'stale projection',
        }],
        getProjectionViewEntries: () => [],
      });
      const completionTool = await executeTool('orbit_get_completions', { project: 'orbit', number: '6498b' });
      const row = id => db.prepare('SELECT status, verdict, report_status, terminal_reason FROM prompts WHERE id = ?').get(id);
      console.log(JSON.stringify({ incomplete, complete, completionTool, incompleteRow: row(incompleteId), completeRow: row(completeId) }));
    `;
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
      cwd: process.cwd(),
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 8 * 1024 * 1024,
    });
    const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));

    assert.equal(result.incomplete.rejected, true);
    assert.equal(result.incomplete.reason, 'integration-settlement-incomplete');
    assert.equal(result.incompleteRow.verdict, null);
    assert.equal(result.incompleteRow.status, 'finalizing');
    assert.equal(result.completeRow.verdict, 'shipped', JSON.stringify(result, null, 2));
    assert.equal(result.completeRow.status, 'completed');
    assert.equal(result.completeRow.report_status, 'Shipped');
    const reason = JSON.parse(result.completeRow.terminal_reason);
    assert.equal(reason.state, 'SHIPPED');
    assert.equal(reason.evidence.integratedCommit, delivered);
    assert.equal(reason.evidence.postPublishAssertions.passed, true);
    assert.equal(result.complete.historyAppended, true);
    assert.equal(result.completionTool.entries[0].commit, delivered);
    assert.equal(result.completionTool.entries[0].status, '✅ Shipped');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

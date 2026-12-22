import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = process.cwd();
const electronDist = join(root, 'node_modules', 'electron', 'dist');
const electronNode = existsSync(join(electronDist, 'electron.exe'))
  ? join(electronDist, 'electron.exe')
  : join(electronDist, 'Electron.app', 'Contents', 'MacOS', 'Electron');
const queueUrl = new URL('../src/queue.js', import.meta.url).href;
const serverUrl = new URL('../src/server.js', import.meta.url).href;

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

async function createGitFixture(baseDir) {
  const repo = join(baseDir, 'repo');
  await mkdir(repo, { recursive: true });
  await git(repo, ['init', '-b', 'master']);
  await git(repo, ['config', 'user.name', 'Orbit Test']);
  await git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  await writeFile(join(repo, 'artifact.txt'), 'base\n');
  await git(repo, ['add', '--', 'artifact.txt']);
  await git(repo, ['commit', '-m', 'fixture base']);
  const baseline = await git(repo, ['rev-parse', 'HEAD']);

  await git(repo, ['checkout', '-b', 'run/q6278']);
  await writeFile(join(repo, 'artifact.txt'), 'unintegrated run result\n');
  await git(repo, ['add', '--', 'artifact.txt']);
  await git(repo, ['commit', '-m', 'fixture unintegrated run']);
  const runCommit = await git(repo, ['rev-parse', 'HEAD']);

  await git(repo, ['checkout', 'master']);
  await writeFile(join(repo, 'artifact.txt'), 'operator-verified canonical result\n');
  await git(repo, ['add', '--', 'artifact.txt']);
  await git(repo, ['commit', '-m', 'fixture canonical result']);
  const verifiedCommit = await git(repo, ['rev-parse', 'HEAD']);
  return { repo, baseline, runCommit, verifiedCommit };
}

async function runElectron(configDir, source) {
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    ${source}
  `;
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: root,
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).findLast(line => line.startsWith('RESULT=')).slice(7));
}

function insertPartialFixtureSource({ runCommit, verifiedCommit, baseline, evidence }) {
  return `
    const db = queue.getDb();
    const metadata = ${JSON.stringify(JSON.stringify({
      canonicalRunIdentity: { canonicalRef: 'refs/heads/master', runBranch: 'run/q6278' },
      worktreeIntegration: { changedPaths: ['artifact.txt'] },
    }))};
    const id = Number(db.prepare(\`
      INSERT INTO prompts
        (project, content, status, prompt_number, verdict, report_status,
         verdict_source, verdict_evidence, terminal_reason, started_at,
         expected_outcome, commit_verified_hash, run_commit_hash, initial_head, metadata)
      VALUES
        ('orbit', 'manual correction fixture', 'partial', '6278', 'partial', 'Partial',
         'result_file_recovery', '{"source":"result_file_recovery"}',
         '{"state":"WORK_NOT_COMMITTED"}', CURRENT_TIMESTAMP,
         'commit', '${verifiedCommit}', '${runCommit}', '${baseline}', ?)
    \`).run(metadata).lastInsertRowid);
    db.prepare(\`
      INSERT INTO prompt_run_commits
        (queue_row_id, project, commit_hash, commit_sequence, run_branch,
         baseline_commit, run_token, record_source)
      VALUES (?, 'orbit', ?, 1, 'run/q6278', ?, 'run-token-6278', 'test-fixture')
    \`).run(id, '${runCommit}', '${baseline}');
    const verdictResult = queue.setVerdict(id, 'shipped', {
      source: 'manual',
      verdictSource: 'manual',
      correctionReason: 'manual_override',
      evidence: ${JSON.stringify(evidence)},
      terminalReason: {
        state: 'SHIPPED',
        headline: 'Operator-marked shipped',
        evidence: { source: 'operator_verified_commit', manualOverride: true, commit: '${verifiedCommit}' },
      },
    });
    const row = db.prepare('SELECT status, verdict, report_status, verdict_source FROM prompts WHERE id = ?').get(id);
    const history = db.prepare(\`
      SELECT event_type, old_verdict, new_verdict, correction_reason
        FROM prompt_verdict_history WHERE queue_row_id = ? ORDER BY id
    \`).all(id);
    process.stdout.write('RESULT=' + JSON.stringify({ verdictResult, row, history }));
  `;
}

test('evidence-bearing manual override moves result-file-recovery Partial to Shipped', async () => {
  const configDir = join(root, '.orbit', 'tmp', `manual-verdict-6278-success-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const fixture = await createGitFixture(configDir);
    await writeFile(join(configDir, 'config.json'), JSON.stringify({
      projects: { orbit: { path: fixture.repo, gitPublish: { mode: 'commit-only' } } },
      settings: {},
    }));
    const result = await runElectron(configDir, insertPartialFixtureSource({
      ...fixture,
      evidence: { writer: 'manual-resolve-shipped', actor: 'operator', manualOverride: true, commit: fixture.verifiedCommit, commitVerified: true },
    }));

    assert.equal(result.verdictResult.applied, true, JSON.stringify(result.verdictResult));
    assert.equal(result.verdictResult.rejected, undefined);
    assert.equal(result.row.verdict, 'shipped');
    assert.equal(result.row.status, 'completed');
    // #7004: an explicit operator terminal override replaces the prior agent
    // outcome, so all three durable status fields must move together.
    assert.equal(result.row.report_status, 'Shipped');
    assert.equal(result.row.verdict_source, 'manual');
    assert.equal(result.history.some(event => event.old_verdict === 'partial' && event.new_verdict === 'shipped'), true);
  } finally {
    await rm(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('#7004 resolve-shipped aligns report status and the rebuilt feed stays out of Errors', async () => {
  const configDir = join(root, '.orbit', 'tmp', `manual-shipped-projection-7004-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const fixture = await createGitFixture(configDir);
    const config = { projects: { orbit: { path: fixture.repo, gitPublish: { mode: 'commit-only' } } }, settings: {} };
    await writeFile(join(configDir, 'config.json'), JSON.stringify(config));
    const result = await runElectron(configDir, `
      const server = await import(${JSON.stringify(serverUrl)});
      const db = queue.getDb();
      const insert = db.prepare(\`
        INSERT INTO prompts
          (project, content, status, prompt_number, verdict, report_status,
           verdict_source, terminal_reason, started_at, completed_at, expected_outcome)
        VALUES ('orbit', ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'none')
      \`);
      const failedId = Number(insert.run(
        'agent-reported failed fixture', 'failed', '7004-failed', 'failed', 'Failed',
        'completion_log', JSON.stringify({ state: 'FAILED', headline: 'Agent reported failed' }),
      ).lastInsertRowid);
      const controlId = Number(insert.run(
        'genuine failed control', 'failed', '7004-control', 'failed', 'Failed',
        'completion_log', JSON.stringify({ state: 'FAILED', headline: 'Genuine failure' }),
      ).lastInsertRowid);
      const legacyReason = {
        state: 'SHIPPED',
        headline: 'Operator-marked shipped — legacy',
        evidence: { source: 'operator_assertion', manualOverride: true, actor: 'dashboard-operator', resolvedAt: 'recorded' },
      };
      const legacyId = Number(insert.run(
        'legacy split fixture', 'completed', '7004-legacy', 'shipped', 'Failed',
        'manual', JSON.stringify(legacyReason),
      ).lastInsertRowid);

      const app = await server.createApp(${JSON.stringify(config)});
      const listener = app.listen(0, '127.0.0.1');
      await new Promise(resolve => listener.once('listening', resolve));
      const port = listener.address().port;
      const postResolution = async (id, note) => {
        const response = await fetch(\`http://127.0.0.1:\${port}/api/queue/\${id}/resolve-shipped\`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ confirm: true, note }),
        });
        return { status: response.status, body: await response.json() };
      };
      const resolved = await postResolution(failedId, 'Operator verified this failed report as shipped.');
      const repaired = await postResolution(legacyId, 'Re-enter the canonical repair path.');
      const readFeed = async () => {
        const response = await fetch(\`http://127.0.0.1:\${port}/queue/all?days=1&limit=100\`);
        return response.json();
      };
      const firstFeed = await readFeed();
      const rebuiltFeed = await readFeed();
      const pick = (payload, id) => payload.items.find(item => Number(item.queueRowId) === id);
      const rows = db.prepare('SELECT id, status, verdict, report_status, terminal_reason FROM prompts WHERE id IN (?, ?, ?) ORDER BY id').all(failedId, controlId, legacyId);
      await new Promise(resolve => listener.close(resolve));
      process.stdout.write('RESULT=' + JSON.stringify({
        resolved,
        repaired,
        ids: { failedId, controlId, legacyId },
        rows,
        first: { failed: pick(firstFeed, failedId), control: pick(firstFeed, controlId), legacy: pick(firstFeed, legacyId) },
        rebuilt: { failed: pick(rebuiltFeed, failedId), control: pick(rebuiltFeed, controlId), legacy: pick(rebuiltFeed, legacyId) },
      }));
      process.exit(0);
    `);

    assert.equal(result.resolved.status, 200, JSON.stringify(result.resolved.body));
    assert.equal(result.resolved.body.ok, true);
    assert.equal(result.resolved.body.reportStatus, 'Shipped');
    assert.equal(result.repaired.status, 200, JSON.stringify(result.repaired.body));
    assert.equal(result.repaired.body.alreadyResolved, true);
    assert.equal(result.repaired.body.repairedReportStatus, true);
    for (const row of result.rows.filter(row => row.id !== result.ids.controlId)) {
      assert.equal(row.status, 'completed');
      assert.equal(row.verdict, 'shipped');
      assert.equal(row.report_status, 'Shipped');
    }
    for (const feed of [result.first, result.rebuilt]) {
      for (const item of [feed.failed, feed.legacy]) {
        assert.equal(item.status, 'completed');
        assert.equal(item.verdict, 'shipped');
        assert.equal(item.reportStatus, 'Shipped');
        assert.equal(item.finalState, 'SHIPPED');
        assert.notEqual(item.pipelineOutcome?.kind, 'actionable_failure');
      }
      assert.equal(feed.control.status, 'failed');
      assert.equal(feed.control.finalState, 'FAILED');
      assert.equal(feed.control.pipelineOutcome?.kind, 'actionable_failure');
      assert.equal(feed.control.pipelineOutcome?.actionAvailable, true);
    }
  } finally {
    await rm(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('manual resolution can use the commit already attributed to the row', async () => {
  const configDir = join(root, '.orbit', 'tmp', `manual-verdict-6278-refusal-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const fixture = await createGitFixture(configDir);
    await writeFile(join(configDir, 'config.json'), JSON.stringify({
      projects: { orbit: { path: fixture.repo, gitPublish: { mode: 'commit-only' } } },
      settings: {},
    }));
    const result = await runElectron(configDir, insertPartialFixtureSource({
      ...fixture,
      evidence: { writer: 'manual-resolve-shipped', actor: 'operator', manualOverride: true },
    }));

    assert.equal(result.verdictResult.applied, true, JSON.stringify(result.verdictResult));
    assert.equal(result.verdictResult.rejected, undefined);
    assert.equal(result.row.verdict, 'shipped');
    assert.equal(result.row.status, 'completed');
    assert.equal(result.history.some(event => event.event_type.endsWith('_correction') && event.old_verdict === event.new_verdict), false);
  } finally {
    await rm(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('#6783 a killed run recycled to pending retains start evidence and accepts a verified manual ship', async () => {
  const configDir = join(root, '.orbit', 'tmp', `manual-verdict-6783-recycle-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const fixture = await createGitFixture(configDir);
    const config = { projects: { orbit: { path: fixture.repo, gitPublish: { mode: 'commit-only' } } }, settings: {} };
    await writeFile(join(configDir, 'config.json'), JSON.stringify(config));
    const result = await runElectron(configDir, `
      const server = await import(${JSON.stringify(serverUrl)});
      const db = queue.getDb();
      const startedAt = '2026-08-28 12:34:56';
      const metadata = ${JSON.stringify(JSON.stringify({
        canonicalRunIdentity: { canonicalRef: 'refs/heads/master', runBranch: 'run/q6783' },
        worktreeIntegration: { changedPaths: ['artifact.txt'] },
      }))};
      const id = Number(db.prepare(\`
        INSERT INTO prompts
          (project, content, status, prompt_number, started_at, expected_outcome,
           commit_verified_hash, reported_commit_hash, initial_head, metadata, error)
        VALUES
          ('orbit', 'killed then recycled fixture', 'failed', '6783', ?, 'commit',
           '${fixture.verifiedCommit}', '${fixture.verifiedCommit}', '${fixture.baseline}', ?, 'ghost-owner false liveness kill')
      \`).run(startedAt, metadata).lastInsertRowid);

      const recycled = queue.resetToPendingWithRetry(id, {
        clearCompletedAt: true,
        reason: 'capacity-wait recycle after killed run',
      });
      const pending = db.prepare('SELECT status, started_at, commit_verified_hash FROM prompts WHERE id = ?').get(id);

      const app = await server.createApp(${JSON.stringify(config)});
      const listener = app.listen(0, '127.0.0.1');
      await new Promise(resolve => listener.once('listening', resolve));
      const port = listener.address().port;
      const response = await fetch(\`http://127.0.0.1:\${port}/api/queue/\${id}/resolve-shipped\`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true, commit: '${fixture.verifiedCommit}', note: 'Verified specimen commit after recycle.' }),
      });
      const body = await response.json();
      const row = db.prepare('SELECT status, verdict, verdict_source, started_at, commit_verified_hash FROM prompts WHERE id = ?').get(id);
      await new Promise(resolve => listener.close(resolve));
      process.stdout.write('RESULT=' + JSON.stringify({ recycled, pending, status: response.status, body, row, startedAt }));
      process.exit(0);
    `);

    assert.equal(result.recycled.changed, 1);
    assert.equal(result.pending.status, 'pending');
    assert.equal(result.pending.started_at, result.startedAt);
    assert.equal(result.pending.commit_verified_hash, fixture.verifiedCommit);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.ok, true);
    assert.equal(result.row.status, 'completed');
    assert.equal(result.row.verdict, 'shipped');
    assert.equal(result.row.verdict_source, 'manual');
    assert.equal(result.row.started_at, result.startedAt);
    assert.equal(result.row.commit_verified_hash, fixture.verifiedCommit);
  } finally {
    await rm(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('#6848b resolve-shipped accepts a published commit after the first launch but before the last retry', async () => {
  const configDir = join(root, '.orbit', 'tmp', `manual-verdict-6848b-first-launch-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const fixture = await createGitFixture(configDir);
    await writeFile(join(fixture.repo, 'first-launch-window.txt'), 'implementation landed during the first attempt\n');
    await git(fixture.repo, ['add', '--', 'first-launch-window.txt']);
    await git(fixture.repo, ['commit', '-m', '[Orbit] Prompt #6848b — first launch attribution fixture']);
    const implementation = await git(fixture.repo, ['rev-parse', 'HEAD']);
    const remote = join(configDir, 'remote.git');
    await git(configDir, ['init', '--bare', remote]);
    await git(fixture.repo, ['remote', 'add', 'origin', remote]);
    await git(fixture.repo, ['push', '--no-verify', '-u', 'origin', 'master']);

    const config = { projects: { orbit: { path: fixture.repo, branch: 'master', gitPublish: { mode: 'commit-only' } } }, settings: {} };
    await writeFile(join(configDir, 'config.json'), JSON.stringify(config));
    const result = await runElectron(configDir, `
      const server = await import(${JSON.stringify(serverUrl)});
      const db = queue.getDb();
      const id = Number(db.prepare(\`
        INSERT INTO prompts
          (project, content, status, prompt_number, authoritative_prompt_number,
           verdict, verdict_source, report_status, started_at, created_at,
           expected_outcome, initial_head, terminal_reason, metadata)
        VALUES
          ('orbit', '[Orbit] Prompt #6848b — first launch attribution fixture',
           'failed', '6848b', '6848b', 'failed', 'inferred', 'Failed',
           '2099-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z',
           'commit', '${fixture.baseline}', '{"state":"WORK_NOT_COMMITTED"}',
           '{"runBranch":"run/q6848b"}')
      \`).run().lastInsertRowid);
      db.prepare(\`
        INSERT INTO prompt_launch_attempts
          (queue_row_id, launch_attempt_id, state, owner_boot_id, claimed_at, last_transition_at)
        VALUES (?, 'first-attempt', 'claimed', 'fixture-boot',
                '2000-01-01T00:01:00.000Z', '2000-01-01T00:01:00.000Z')
      \`).run(id);
      db.prepare(\`
        INSERT INTO prompt_run_commits
          (queue_row_id, project, commit_hash, commit_sequence, run_branch,
           baseline_commit, run_token, record_source)
        VALUES (?, 'orbit', ?, 1, 'run/q6848b', ?, 'fixture-token', 'test-fixture')
      \`).run(id, '${implementation}', '${fixture.baseline}');

      const app = await server.createApp(${JSON.stringify(config)});
      const listener = app.listen(0, '127.0.0.1');
      await new Promise(resolve => listener.once('listening', resolve));
      const port = listener.address().port;
      const response = await fetch(\`http://127.0.0.1:\${port}/api/queue/\${id}/resolve-shipped\`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true, commit: '${implementation}', note: 'Published implementation from the first attempt.' }),
      });
      const body = await response.json();
      const row = db.prepare('SELECT status, verdict, verdict_source, commit_verified_hash, terminal_reason, verdict_evidence FROM prompts WHERE id = ?').get(id);
      await new Promise(resolve => listener.close(resolve));
      process.stdout.write('RESULT=' + JSON.stringify({ status: response.status, body, row, implementation: '${implementation}' }));
      process.exit(0);
    `);

    console.log('resolve-shipped first-launch fixture response:', JSON.stringify({
      status: result.status,
      body: { ok: result.body?.ok, status: result.body?.status, verdictSource: result.body?.verdictSource },
      commitVerifiedHash: result.row?.commit_verified_hash,
    }));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.ok, true);
    assert.equal(result.row.status, 'completed');
    assert.equal(result.row.verdict, 'shipped');
    assert.equal(result.row.commit_verified_hash, result.implementation);
  } finally {
    await rm(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('#6783 retry reset does not invent start evidence for a never-started row', async () => {
  const configDir = join(root, '.orbit', 'tmp', `manual-verdict-6783-phantom-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runElectron(configDir, `
      const db = queue.getDb();
      const id = Number(db.prepare(\`
        INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome)
        VALUES ('orbit', 'never started recycle fixture', 'failed', '6783-phantom', NULL, 'commit')
      \`).run().lastInsertRowid);
      const recycled = queue.resetToPendingWithRetry(id, { reason: 'never-started retry fixture' });
      const row = db.prepare('SELECT status, started_at FROM prompts WHERE id = ?').get(id);
      const allowed = queue.canWriteCompletedStatus(row, {
        source: 'manual',
        evidence: { writer: 'manual-resolve-shipped', manualOverride: true, commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      });
      process.stdout.write('RESULT=' + JSON.stringify({ recycled, row, allowed }));
    `);

    assert.equal(result.recycled.changed, 1);
    assert.equal(result.row.status, 'pending');
    assert.equal(result.row.started_at, null);
    assert.equal(result.allowed, false);
  } finally {
    await rm(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('#6783 prompt-row recycle adapters never clear historical started_at evidence', async () => {
  const auditedFiles = [
    'src/queue.js',
    'src/server.js',
    'src/mcp-server.js',
    'src/routes/queue.js',
    'src/mechanical-stall-healer.js',
  ];
  const destructivePromptReset = /UPDATE\s+prompts\s+SET(?:(?!\bWHERE\b)[\s\S])*?\bstarted_at\s*=\s*NULL/i;
  for (const relativePath of auditedFiles) {
    const source = await readFile(join(root, relativePath), 'utf8');
    assert.doesNotMatch(source, destructivePromptReset, `${relativePath} must preserve row-level started_at evidence`);
  }
});

test('resolve-shipped returns non-2xx with the verdict refusal reason', async () => {
  const configDir = join(root, '.orbit', 'tmp', `manual-verdict-6278-route-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const fixture = await createGitFixture(configDir);
    const config = { projects: { orbit: { path: fixture.repo } }, settings: {} };
    await writeFile(join(configDir, 'config.json'), JSON.stringify(config));
    const result = await runElectron(configDir, `
      const server = await import(${JSON.stringify(serverUrl)});
      const db = queue.getDb();
      const id = Number(db.prepare(\`
        INSERT INTO prompts (project, content, status, prompt_number, expected_outcome)
        VALUES ('orbit', 'never started fixture', 'partial', '6278-route', 'commit')
      \`).run().lastInsertRowid);
      const app = await server.createApp(${JSON.stringify(config)});
      const listener = app.listen(0, '127.0.0.1');
      await new Promise(resolve => listener.once('listening', resolve));
      const port = listener.address().port;
      const response = await fetch(\`http://127.0.0.1:\${port}/api/queue/\${id}/resolve-shipped\`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true, note: 'Explicit operator assertion for refusal test.' }),
      });
      const body = await response.json();
      const row = db.prepare('SELECT status, verdict FROM prompts WHERE id = ?').get(id);
      await new Promise(resolve => listener.close(resolve));
      process.stdout.write('RESULT=' + JSON.stringify({ status: response.status, body, row }));
      process.exit(0);
    `);

    assert.equal(result.status, 409);
    assert.equal(result.body.reason, 'completed_requires_started_run_evidence');
    assert.match(result.body.error, /completed_requires_started_run_evidence/);
    assert.equal(result.row.verdict, null);
  } finally {
    await rm(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('#6311 resolve-shipped accepts a finalizing_blocked row through the confirmed route', async () => {
  const configDir = join(root, '.orbit', 'tmp', `manual-verdict-6311-blocked-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const fixture = await createGitFixture(configDir);
    const config = { projects: { orbit: { path: fixture.repo, gitPublish: { mode: 'commit-only' } } }, settings: {} };
    await writeFile(join(configDir, 'config.json'), JSON.stringify(config));
    const result = await runElectron(configDir, `
      const server = await import(${JSON.stringify(serverUrl)});
      const db = queue.getDb();
      const metadata = ${JSON.stringify(JSON.stringify({
        canonicalRunIdentity: { canonicalRef: 'refs/heads/master', runBranch: 'run/q6311' },
        worktreeIntegration: { changedPaths: ['artifact.txt'] },
      }))};
      const id = Number(db.prepare(\`
        INSERT INTO prompts
          (project, content, status, prompt_number, verdict, report_status,
           verdict_source, terminal_reason, started_at, expected_outcome,
           commit_verified_hash, reported_commit_hash, initial_head, metadata)
        VALUES
          ('orbit', 'blocked manual correction fixture', 'finalizing_blocked', '6311', 'partial', 'Partial',
           'result_file_recovery', '{"state":"FINALIZING_BLOCKED","headline":"integration conflict"}',
           CURRENT_TIMESTAMP, 'commit', '${fixture.verifiedCommit}', '${fixture.verifiedCommit}', '${fixture.baseline}', ?)
      \`).run(metadata).lastInsertRowid);
      const app = await server.createApp(${JSON.stringify(config)});
      const listener = app.listen(0, '127.0.0.1');
      await new Promise(resolve => listener.once('listening', resolve));
      const port = listener.address().port;
      const response = await fetch(\`http://127.0.0.1:\${port}/api/queue/\${id}/resolve-shipped\`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true, commit: '${fixture.verifiedCommit}', note: 'Operator confirmed the integrated result.' }),
      });
      const body = await response.json();
      const row = db.prepare('SELECT status, verdict, verdict_source FROM prompts WHERE id = ?').get(id);
      await new Promise(resolve => listener.close(resolve));
      process.stdout.write('RESULT=' + JSON.stringify({ status: response.status, body, row }));
      process.exit(0);
    `);

    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.ok, true);
    assert.equal(result.row.status, 'completed');
    assert.equal(result.row.verdict, 'shipped');
    assert.equal(result.row.verdict_source, 'manual');
  } finally {
    await rm(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

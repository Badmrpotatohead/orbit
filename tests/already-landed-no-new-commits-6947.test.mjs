import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratchRoot = resolve(projectRoot, '.orbit/tmp');

async function git(cwd, args) {
  const { stdout } = await execFile('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim().toLowerCase();
}

async function fixture(t) {
  await mkdir(scratchRoot, { recursive: true });
  const root = await mkdtemp(join(scratchRoot, 'already-landed-6947-'));
  const repo = join(root, 'repo');
  const origin = join(root, 'origin.git');
  const configDir = join(root, 'config');
  await mkdir(repo);
  await mkdir(origin);
  await mkdir(configDir);
  await git(repo, ['init', '-b', 'master']);
  await git(repo, ['config', 'user.email', 'orbit-tests@example.invalid']);
  await git(repo, ['config', 'user.name', 'Orbit Tests']);
  await writeFile(join(repo, 'base.txt'), 'base\n');
  await git(repo, ['add', '--', 'base.txt']);
  await git(repo, ['commit', '-m', 'base']);
  const base = await git(repo, ['rev-parse', 'HEAD']);
  await git(origin, ['init', '--bare', '--initial-branch=master']);
  await git(repo, ['remote', 'add', 'origin', origin]);
  await git(repo, ['push', '-u', 'origin', 'master']);

  await writeFile(join(repo, 'landed.txt'), 'published implementation\n');
  await git(repo, ['add', '--', 'landed.txt']);
  await git(repo, ['commit', '-m', '[Orbit] Prompt #6947 — published implementation']);
  const verified = await git(repo, ['rev-parse', 'HEAD']);
  await writeFile(join(repo, 'canonical.txt'), 'later canonical work\n');
  await git(repo, ['add', '--', 'canonical.txt']);
  await git(repo, ['commit', '-m', 'advance canonical']);
  const canonicalTip = await git(repo, ['rev-parse', 'HEAD']);
  await git(repo, ['push', 'origin', 'master']);

  await git(repo, ['switch', '-c', 'run/no-work']);
  await git(repo, ['commit', '--allow-empty', '-m', 'empty run head']);
  const emptyRunCommit = await git(repo, ['rev-parse', 'HEAD']);
  await git(repo, ['switch', 'master']);
  await git(repo, ['reset', '--hard', base]);

  await git(repo, ['switch', '-c', 'run/unpublished', canonicalTip]);
  await writeFile(join(repo, 'unpublished.txt'), 'not published\n');
  await git(repo, ['add', '--', 'unpublished.txt']);
  await git(repo, ['commit', '-m', '[Orbit] Prompt #6947 — unpublished guard']);
  const unpublished = await git(repo, ['rev-parse', 'HEAD']);
  await git(repo, ['switch', 'master']);

  await writeFile(join(configDir, 'config.json'), JSON.stringify({
    port: 4853,
    projects: {
      fixture: {
        path: repo,
        settings: { worktree: { canonicalBranch: 'master' } },
        gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
      },
    },
  }), 'utf8');
  t.after(() => rm(root, { recursive: true, force: true }));
  return { repo, configDir, base, verified, canonicalTip, emptyRunCommit, unpublished };
}

async function runCase(f, {
  promptNumber,
  verifiedCommit = null,
  reportedCommit = null,
  transactionCommit,
  initialHead,
  settle = true,
}) {
  const electronNode = join(projectRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const runTruthUrl = new URL('../src/run-truth.js', import.meta.url).href;
  const integrationUrl = new URL('../src/worktree-run-integration.js', import.meta.url).href;
  const source = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(f.configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    const { deriveSingleRunTruth } = await import(${JSON.stringify(runTruthUrl)});
    const { ensureIntegrationTransactionSchema } = await import(${JSON.stringify(integrationUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    ensureIntegrationTransactionSchema(db);
    const inserted = db.prepare(\`INSERT INTO prompts
      (project, content, status, prompt_number, started_at, expected_outcome,
       reported_commit_hash, commit_verified_hash, initial_head, push_result)
      VALUES ('fixture', 'already landed fixture', 'running', ?, CURRENT_TIMESTAMP,
              'commit', ?, ?, ?, ?)\`).run(
        ${JSON.stringify(String(promptNumber))},
        ${JSON.stringify(reportedCommit)},
        ${JSON.stringify(verifiedCommit)},
        ${JSON.stringify(initialHead)},
        JSON.stringify({ ok: true, confirmed: true, commit: ${JSON.stringify(verifiedCommit)} }),
      );
    const id = Number(inserted.lastInsertRowid);
    db.prepare(\`INSERT INTO run_integration_transactions
      (queue_row_id, project, canonical_ref, run_branch, run_commit_hash,
       observed_canonical_tip, integrated_commit_hash, integration_method,
       state, state_authority, outcome_log, created_at, updated_at)
      VALUES (?, 'fixture', 'refs/heads/master', 'run/no-work', ?, ?, ?,
              'no_new_commits', 'row_recorded', 'log', '[]', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)\`)
      .run(id, ${JSON.stringify(transactionCommit)}, ${JSON.stringify(f.canonicalTip)}, ${JSON.stringify(f.canonicalTip)});
    const rowBefore = queue.getById(id);
    const truth = await deriveSingleRunTruth(db, rowBefore, {
      projects: {
        fixture: {
          path: ${JSON.stringify(f.repo)},
          settings: { worktree: { canonicalBranch: 'master' } },
          gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
        },
      },
    });
    let settled = null;
    if (${settle ? 'true' : 'false'}) {
      const attributedCommit = ${JSON.stringify(verifiedCommit || reportedCommit)};
      settled = queue.beginCompletionFinalization(id, {
        processEnded: true,
        attributedCommit,
        observedVerdict: 'shipped',
        runTruth: truth,
      });
    }
    const row = queue.getById(id);
    const transaction = db.prepare('SELECT integration_method FROM run_integration_transactions WHERE queue_row_id = ?').get(id);
    process.stdout.write(JSON.stringify({ truth, settled, row, transaction }));
  `;
  const { stdout } = await execFile(electronNode, ['--input-type=module', '--eval', source], {
    cwd: projectRoot,
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

test('hostile: verified commit already on published canonical settles shipped despite no_new_commits transaction', async t => {
  const f = await fixture(t);
  const result = await runCase(f, {
    promptNumber: 6947,
    verifiedCommit: f.verified,
    reportedCommit: f.verified,
    transactionCommit: f.emptyRunCommit,
    initialHead: f.canonicalTip,
  });
  assert.equal(result.truth.integrated, 'yes');
  assert.equal(result.truth.provenance.commit, f.verified);
  assert.equal(result.truth.provenance.ref, 'refs/remotes/origin/master');
  assert.equal(result.row.verdict, 'shipped');
  assert.equal(result.row.status, 'completed');
  assert.doesNotMatch(result.row.terminal_reason || '', /WORK_NOT_INTEGRATED/);
});

test('guard: a bare reported commit cannot satisfy published-canonical ancestry', async t => {
  const f = await fixture(t);
  const result = await runCase(f, {
    promptNumber: '6947-reported',
    reportedCommit: f.verified,
    transactionCommit: f.canonicalTip,
    initialHead: f.canonicalTip,
  });
  assert.equal(result.truth.integrated, 'no');
  assert.equal(result.row.verdict, 'partial');
  assert.match(result.row.terminal_reason || '', /WORK_NOT_INTEGRATED|ATTRIBUTION_NONE/);
});

test('guard: verified commit absent from published canonical cannot settle integrated', async t => {
  const f = await fixture(t);
  const result = await runCase(f, {
    promptNumber: '6947-absent',
    verifiedCommit: f.unpublished,
    reportedCommit: f.unpublished,
    transactionCommit: f.unpublished,
    initialHead: f.canonicalTip,
  });
  assert.equal(result.truth.integrated, 'no');
  assert.equal(result.row.verdict, 'partial');
  assert.match(result.row.terminal_reason || '', /WORK_NOT_INTEGRATED/);
});

test('guard: a run with no verified commit remains no work, not already landed', async t => {
  const f = await fixture(t);
  const result = await runCase(f, {
    promptNumber: '6947-no-work',
    transactionCommit: f.canonicalTip,
    initialHead: f.canonicalTip,
  });
  assert.equal(result.truth.integrated, 'no');
  assert.equal(result.row.verdict, 'failed');
  assert.equal(result.row.integrated_commit_hash, null);
  assert.equal(result.transaction.integration_method, 'no_new_commits');
});

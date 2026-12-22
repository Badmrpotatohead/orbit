// #6477 — stranded-publication recovery pass: heals what can be healed,
// names what cannot, and is idempotent.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ensureIntegrationTransactionSchema } from '../src/worktree-run-integration.js';
import {
  ensureStrandedRecoverySchema,
  listStrandedPublicationRows,
  recoverStrandedPublicationRows,
} from '../src/stranded-publication-recovery.js';

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key)
      || ['GIT_INDEX_FILE', 'ORBIT_RUN_TOKEN', 'ORBIT_RUN_STATE_DIR', 'ORBIT_RUN_LINEAGE_DIR'].includes(key)) {
      delete env[key];
    }
  }
  return env;
}

function gitRunner(workRoot) {
  return (first, second, third) => {
    const projectRoot = Array.isArray(first) ? workRoot : first;
    const args = Array.isArray(first) ? first : second;
    const options = Array.isArray(first) ? (second || {}) : (third || {});
    try {
      const stdout = execFileSync('git', args, {
        cwd: projectRoot,
        env: cleanGitEnv(),
        encoding: 'utf8',
        windowsHide: true,
        timeout: options.timeout || 60_000,
        input: options.input,
      }).trim();
      return { ok: true, status: 0, stdout, stderr: '' };
    } catch (error) {
      return {
        ok: false,
        status: Number.isInteger(error.status) ? error.status : -1,
        stdout: String(error.stdout || ''),
        stderr: String(error.stderr || error.message || 'git failed'),
      };
    }
  };
}

function commit(db, { id, promptNumber, project, commitHash = null, content = null }) {
  db.prepare(`
    INSERT INTO prompts (id, prompt_number, authoritative_prompt_number, project, status, verdict,
      integration_push_state, integrated_commit_hash, push_confirmed_at, push_result, push_error, updated_at, content, metadata)
    VALUES (?, ?, ?, ?, 'completed', 'shipped', 'integrated-awaiting-push', ?, NULL, NULL, NULL, '2026-08-16 00:12:16', ?, '{}')
  `).run(id, promptNumber, String(promptNumber), project, commitHash, content);
  if (commitHash) {
    db.prepare(`
      INSERT INTO run_integration_transactions (
        queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
        integrated_commit_hash, state, created_at, updated_at)
      VALUES (?, ?, 'refs/heads/master', 'run/branch', ?, ?, ?, 'row_recorded', '2026-08-16 00:10:00', '2026-08-16 00:12:16')
    `).run(id, project, commitHash, commitHash, commitHash);
  }
}

test('recovery heals confirmed/not-required rows, names the rest, and is idempotent', async () => {
  const sandbox = mkdtempSync(join(process.cwd(), '.tmp-stranded-recovery-6477-'));
  const bareRoot = join(sandbox, 'origin.git');
  const workRoot = join(sandbox, 'work');
  const git = gitRunner(workRoot);
  try {
    // Real bare remote + work repository.
    execFileSync('git', ['init', '--bare', bareRoot], { env: cleanGitEnv(), windowsHide: true });
    mkdirSync(join(workRoot, 'src'), { recursive: true });
    git(['init']);
    git(['config', 'user.email', 'orbit-tests@example.com']);
    git(['config', 'user.name', 'Orbit Tests']);
    writeFileSync(join(workRoot, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(workRoot, 'src', 'server.js'), 'export const boot = true;\n');
    git(['add', '--', 'package.json', 'src/server.js']);
    git(['commit', '-m', 'base']);
    git(['remote', 'add', 'origin', bareRoot]);
    git(['push', '-u', 'origin', 'master']);

    const writeCommit = (message, body) => {
      writeFileSync(join(workRoot, 'src', 'server.js'), body);
      git(['add', '--', 'src/server.js']);
      git(['commit', '-m', message]);
      return git(['rev-parse', 'HEAD']).stdout.trim();
    };

    const c0 = git(['rev-parse', 'HEAD']).stdout.trim();
    // C1: integrated commit already on origin/master (heal = confirmation).
    const c1 = writeCommit('C1 published', 'export const boot = 1;\n');
    git(['push', 'origin', 'master']);
    // C3: side-branch commit whose content is later applied upstream by a
    // cherry-pick (C4). Row C heals as confirmed-rebased via git cherry.
    git(['checkout', '-b', 'side', c1]);
    const c3 = writeCommit('C3 side work', 'export const boot = 3;\n');
    git(['checkout', 'master']);
    git(['cherry-pick', c3]);
    // The cherry-pick must land under a DIFFERENT hash or this row stops
    // exercising the rebased path. master is at c1, which is also c3's parent,
    // so the replay reuses c3's tree, parent, author, message and — whenever the
    // two commits fall in the same second — its committer timestamp too, which
    // makes the new commit byte-identical to c3. The row then heals as plain
    // 'integration-publication-confirmed' by ancestry and the assertion below
    // fails on a fast host only. Re-messaging the replay makes the hashes differ
    // deterministically while leaving the patch identical, so `git cherry` still
    // reports equivalence and the rebased path is what gets measured.
    git(['commit', '--amend', '-m', 'C4 upstream replay of C3 side work']);
    git(['push', 'origin', 'master']);
    // C2: committed on local master AFTER the push; commit-only policy
    // (heal = not-required, since no remote push is performed).
    const c2 = writeCommit('C2 local only', 'export const boot = 2;\n');

    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE prompts (
        id INTEGER PRIMARY KEY,
        prompt_number TEXT,
        authoritative_prompt_number TEXT,
        project TEXT,
        status TEXT,
        verdict TEXT,
        integration_push_state TEXT,
        integrated_commit_hash TEXT,
        push_confirmed_at TEXT,
        push_result TEXT,
        push_error TEXT,
        run_commit_hash TEXT,
        updated_at TEXT,
        content TEXT,
        metadata TEXT
      );
    `);
    ensureIntegrationTransactionSchema(db);
    ensureStrandedRecoverySchema(db);
    commit(db, { id: 1, promptNumber: 'A', project: 'fixture', commitHash: c1 });
    commit(db, { id: 2, promptNumber: 'B', project: 'fixture', commitHash: c2 });
    commit(db, { id: 3, promptNumber: 'C', project: 'fixture', commitHash: c3 });
    commit(db, { id: 4, promptNumber: 'D', project: 'fixture', commitHash: null });
    commit(db, {
      id: 5,
      promptNumber: 'E',
      project: 'fixture',
      commitHash: c2,
      content: '[Fixture] Prompt #E — publish explicitly\ncomplexity: high\n\nRun `git push origin HEAD:master`.',
    });

    const summary = await recoverStrandedPublicationRows({
      db,
      projects: { fixture: { path: workRoot, gitPublish: { mode: 'commit-only', branch: 'master' } } },
      runGit: git,
      fetchUpstream: true,
    });

    assert.equal(summary.scanned, 5);
    assert.equal(summary.healed, 4, JSON.stringify(summary.rows));
    assert.equal(summary.named, 1, JSON.stringify(summary.rows));

    const get = id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    const rowA = get(1);
    assert.equal(rowA.integration_push_state, 'pushed', JSON.stringify(rowA));
    assert.ok(rowA.push_confirmed_at, 'confirmed row must record push_confirmed_at');
    assert.match(rowA.push_result, /integration-publication-confirmed/);

    const rowB = get(2);
    assert.equal(rowB.integration_push_state, 'not-required', JSON.stringify(rowB));
    assert.ok(rowB.push_confirmed_at);
    assert.match(rowB.push_result, /publication-not-required/);

    const rowE = get(5);
    assert.equal(rowE.integration_push_state, 'pushed', JSON.stringify(rowE));
    assert.ok(rowE.push_confirmed_at);
    assert.match(rowE.push_result, /integration-publication-pushed-by-recovery/);

    const rowC = get(3);
    assert.equal(rowC.integration_push_state, 'pushed', JSON.stringify(rowC));
    assert.match(rowC.push_result, /integration-publication-confirmed-rebased/);

    const rowD = get(4);
    assert.equal(rowD.integration_push_state, 'integrated-awaiting-push', 'nothing to publish: the row must stay and be named');
    assert.equal(rowD.push_confirmed_at, null);
    assert.match(rowD.push_error, /no integrated commit hash/);

    const log = db.prepare('SELECT outcome, reason FROM stranded_publication_recovery_log ORDER BY queue_row_id').all();
    assert.equal(log.length, 5);
    assert.equal(log.filter(entry => entry.outcome === 'healed').length, 4);
    assert.equal(log.filter(entry => entry.outcome === 'named').length, 1);

    // Idempotency: healed rows leave the stranded set. The named row remains
    // awaiting-push and is scanned again, but it is not re-healed.
    const second = await recoverStrandedPublicationRows({
      db,
      projects: { fixture: { path: workRoot, gitPublish: { mode: 'commit-only', branch: 'master' } } },
      runGit: git,
      fetchUpstream: true,
    });
    assert.equal(second.scanned, 1);
    assert.equal(second.healed, 0);
    assert.equal(listStrandedPublicationRows(db).length, 1, 'only the named row remains in awaiting-push');

    // A failed fetch must not hide an exact ancestor already visible in the
    // configured tracking ref. This is the stale-card shape from #7867.
    commit(db, { id: 6, promptNumber: 'F', project: 'fixture', commitHash: c1 });
    const fetchUnavailable = (...args) => {
      const gitArgs = Array.isArray(args[0]) ? args[0] : args[1];
      return gitArgs[0] === 'fetch'
        ? { ok: false, status: 1, stdout: '', stderr: 'fetch unavailable' }
        : git(...args);
    };
    const fallback = await recoverStrandedPublicationRows({
      db,
      projects: { fixture: { path: workRoot, gitPublish: { mode: 'push-upstream', branch: 'master' } } },
      runGit: fetchUnavailable,
      fetchUpstream: true,
    });
    assert.ok(fallback.rows.some(row => row.id === 6 && row.outcome === 'healed'));
    assert.equal(get(6).integration_push_state, 'pushed');
    assert.ok(get(6).push_confirmed_at);
    assert.equal(get(6).push_error, null);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

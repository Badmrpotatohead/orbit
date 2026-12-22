import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  completionRegistrationFeatureState,
  ensureCompletionRegistrationSchema,
  ensureCompletionMutationBackup,
  getCompletionRegistrationProjectionRows,
  reconcileCompletionHistory,
  repairGitReconcilerRegistrations,
  registerCompletionRecord,
  resetCompletionBackupGuardForTests,
} from '../src/completion-registration.js';
import { buildProjection } from '../src/completion-projection.js';
import { regenerateCompletionMarkdown } from '../src/completion-markdown.js';
import { parsePromptNumber } from '../src/completion-projection.js';
import {
  resetSharedPromptEvidenceCacheForTests,
  sharedPromptEvidenceCacheDiagnostics,
} from '../src/prompt-number-repo-floor.js';
import subjectFixtures from './fixtures/completion-subjects-last-200.mjs';

const execFileAsync = promisify(execFile);
const projectRoot = process.cwd();

function git(repo, args) {
  const env = { ...process.env };
  for (const key of [
    'GIT_INDEX_FILE',
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_CONFIG_PARAMETERS',
  ]) delete env[key];
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, env }).trim();
}

function createRepo(root) {
  const repo = join(root, 'imagestudio');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  const hooksDir = join(repo, '.git', 'no-hooks');
  mkdirSync(hooksDir, { recursive: true });
  git(repo, ['config', 'core.hooksPath', hooksDir]);
  return repo;
}

function cleanOutput(value) {
  return String(value || '').replace(/\x1b\[[0-9;]*m/g, '').trim();
}

function createCommit(repo, label, summary) {
  const filename = `prompt-${label}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`;
  writeFileSync(join(repo, filename), `${summary}\n`, 'utf8');
  git(repo, ['add', '--', filename]);
  git(repo, ['-c', 'core.hooksPath=.git/no-hooks', 'commit', '-m', `[ImageStudio] Prompt #${label} — ${summary}`]);
  return git(repo, ['rev-parse', 'HEAD']).toLowerCase();
}

function createDb(path) {
  const db = new Database(path);
  db.pragma('journal_mode = DELETE');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      prompt_number TEXT,
      status TEXT NOT NULL,
      reported_commit_hash TEXT,
      commit_verified_hash TEXT,
      report_summary TEXT,
      error TEXT,
      expected_outcome TEXT DEFAULT 'commit',
      completed_at TEXT,
      updated_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  ensureCompletionRegistrationSchema(db);
  return db;
}

function projectionCommits(repo) {
  const output = git(repo, ['log', '--format=%H%x1f%h%x1f%cI%x1f%an%x1f%s%x1e']);
  return output.split('\x1e').map((record) => record.trim()).filter(Boolean).map((record) => {
    const [hash, shortHash, committedAt, author, ...message] = record.split('\x1f');
    return { hash, shortHash, committedAt, author, message: message.join('\x1f') };
  });
}

function projectionRows(db, project) {
  const queueRows = db.prepare(`
    SELECT id, prompt_number, status, report_summary, content, expected_outcome,
           completed_at, updated_at, created_at, reported_commit_hash, commit_verified_hash
      FROM prompts WHERE project = ?
  `).all(project);
  return [...queueRows, ...getCompletionRegistrationProjectionRows(db, project, 100)];
}

test('shared-history-only collisions suffix while identical evidence remains idempotent', async () => {
  const root = join(projectRoot, `.tmp-completion-shared-history-${process.pid}-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  resetCompletionBackupGuardForTests();
  resetSharedPromptEvidenceCacheForTests();
  let db = null;
  try {
    const repo = createRepo(root);
    const dbPath = join(root, 'queue.db');
    const backupDir = join(root, 'backups');
    db = createDb(dbPath);
    createCommit(repo, '6195', 'completion from another machine');
    const localCommit = createCommit(repo, '6195', 'different local completion');

    assert.equal(
      db.prepare(`SELECT COUNT(*) AS n FROM completion_registrations WHERE project = 'imagestudio'`).get().n,
      0,
      'the collision evidence must exist only in shared history',
    );

    const first = await registerCompletionRecord({
      db,
      project: 'imagestudio',
      projectPath: repo,
      promptLabel: '6195',
      status: 'shipped',
      summary: 'different local completion',
      commitHash: localCommit,
      featureOverride: true,
      backupDir,
      logFn: () => {},
      projectConfig: { path: repo, completion_log: 'COMPLETION_LOG.md' },
    });
    assert.equal(first.registration.prompt_label, '6195a');
    assert.equal(
      first.registration.collision_reason,
      'Requested #6195 is occupied by different evidence; assigned #6195a.',
    );
    assert.equal(sharedPromptEvidenceCacheDiagnostics().git_scans, 1);

    const repeated = await registerCompletionRecord({
      db,
      project: 'imagestudio',
      projectPath: repo,
      promptLabel: '6195',
      status: 'shipped',
      summary: 'different local completion',
      commitHash: localCommit,
      featureOverride: true,
      backupDir,
      logFn: () => {},
      projectConfig: { path: repo, completion_log: 'COMPLETION_LOG.md' },
    });
    assert.equal(repeated.action, 'noop');
    assert.equal(repeated.registration.prompt_label, '6195a');
    assert.equal(sharedPromptEvidenceCacheDiagnostics().git_scans, 1, 'repeat registration must not rescan Git');
    assert.equal(
      db.prepare(`SELECT COUNT(*) AS n FROM completion_registrations WHERE project = 'imagestudio'`).get().n,
      1,
      'identical evidence must not allocate another suffix',
    );

    const logOnlyCommit = createCommit(repo, '6196', 'completion colliding with a shared log');
    writeFileSync(join(repo, 'COMPLETION_LOG.md'), [
      '## PROMPT #6196 — completion recorded by another node',
      '**Status:** ✅ Shipped',
      `**Commit:** ${'f'.repeat(40)}`,
    ].join('\n'), 'utf8');
    const logCollision = await registerCompletionRecord({
      db,
      project: 'imagestudio',
      projectPath: repo,
      promptLabel: '6196',
      status: 'shipped',
      summary: 'completion colliding with a shared log',
      commitHash: logOnlyCommit,
      featureOverride: true,
      backupDir,
      logFn: () => {},
      projectConfig: { path: repo, completion_log: 'COMPLETION_LOG.md' },
    });
    assert.equal(logCollision.registration.prompt_label, '6196a', 'completion-log-only evidence must also occupy its shared label');
  } finally {
    if (db?.open) db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('completion registration reconciles the #564-#567 gap, backs up, suffixes collisions, and is idempotent', async () => {
  const root = join(projectRoot, `.tmp-completion-5295-${process.pid}-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  resetCompletionBackupGuardForTests();
  let db = null;
  try {
    const repo = createRepo(root);
    const dbPath = join(root, 'queue.db');
    const backupDir = join(root, 'backups');
    db = createDb(dbPath);
    const commit564 = createCommit(repo, '564', 'existing queued completion');
    const row564 = db.prepare(`
      INSERT INTO prompts (project, content, prompt_number, status, reported_commit_hash, commit_verified_hash, report_summary, expected_outcome, completed_at, updated_at)
      VALUES ('imagestudio', '[ImageStudio] Prompt #564 — existing', '564', 'completed', ?, ?, 'existing', 'commit', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(commit564, commit564).lastInsertRowid;
    const row565 = db.prepare(`
      INSERT INTO prompts (project, content, prompt_number, status, report_summary, error, expected_outcome, completed_at, updated_at)
      VALUES ('imagestudio', '[ImageStudio] Prompt #565 — preflight', '565', 'partial', 'preflight script-hash mismatch', 'report-blocked', 'none', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run().lastInsertRowid;
    const commit566 = createCommit(repo, '566', 'external completion one');
    const commit567 = createCommit(repo, '567', 'external completion two');

    const beforeDryRun = readFileSync(dbPath);
    const dryRun = await reconcileCompletionHistory({
      db, project: 'imagestudio', projectPath: repo, featureOverride: true, backupDir, allHistory: true, logFn: () => {},
    });
    const afterDryRun = readFileSync(dbPath);
    assert.deepEqual(afterDryRun, beforeDryRun, 'dry-run must leave queue.db byte-identical');
    assert.equal(dryRun.mode, 'dry-run');
    assert.deepEqual(dryRun.proposed_changes.map((item) => item.prompt_label).sort(), ['566', '567']);
    assert.ok(dryRun.classifications.matched.some((item) => Number(item.queue_row_id) === Number(row564)));
    assert.ok(dryRun.classifications.row_without_commit.some((item) => Number(item.queue_row_id) === Number(row565)));

    const applied = await reconcileCompletionHistory({
      db, project: 'imagestudio', projectPath: repo, apply: true, featureOverride: true, backupDir, allHistory: true, logFn: () => {},
    });
    assert.equal(applied.applied_count, 2);
    assert.ok(applied.backup_path && existsSync(applied.backup_path));
    const backup = new Database(applied.backup_path, { readonly: true, fileMustExist: true });
    assert.equal(backup.pragma('quick_check', { simple: true }), 'ok');
    backup.close();

    const blocked = await registerCompletionRecord({
      db,
      project: 'imagestudio',
      projectPath: repo,
      promptLabel: '565',
      status: 'report-blocked',
      summary: 'preflight script-hash mismatch',
      queueRowId: Number(row565),
      notes: 'Commitless terminal registration.',
      featureOverride: true,
      backupDir,
      logFn: () => {},
    });
    assert.equal(blocked.registration.prompt_label, '565');
    assert.equal(blocked.registration.commit_hash, null);
    const blockedAgain = await registerCompletionRecord({
      db,
      project: 'imagestudio',
      projectPath: repo,
      promptLabel: '565',
      status: 'report-blocked',
      summary: 'preflight script-hash mismatch',
      queueRowId: Number(row565),
      featureOverride: true,
      backupDir,
      logFn: () => {},
    });
    assert.equal(blockedAgain.action, 'noop');

    const projection = buildProjection({
      commits: projectionCommits(repo),
      promptRows: projectionRows(db, 'imagestudio'),
      slug: 'imagestudio',
      displayName: 'Image Studio',
    });
    const baseExcerpt = projection.filter((entry) => ['564', '565', '566', '567'].includes(entry.number))
      .sort((a, b) => Number(a.number) - Number(b.number))
      .map((entry) => entry.number);
    assert.deepEqual(baseExcerpt, ['564', '565', '566', '567']);
    const completionLogPath = join(repo, 'COMPLETION_LOG.md');
    regenerateCompletionMarkdown({ entries: projection, mainPath: completionLogPath });
    const completionLog = readFileSync(completionLogPath, 'utf8');
    for (const label of baseExcerpt) assert.match(completionLog, new RegExp(`\\|\\s*#${label}\\s*\\|`));
    const logExcerpt = completionLog.split(/\r?\n/).filter((line) => /\|\s*#(?:564|565|566|567)\s*\|/.test(line));

    const idempotent = await reconcileCompletionHistory({
      db, project: 'imagestudio', projectPath: repo, featureOverride: true, backupDir, allHistory: true, logFn: () => {},
    });
    assert.equal(idempotent.proposal_count, 0);

    const duplicateCommit = createCommit(repo, '567', 'different evidence for occupied number');
    const collision = await registerCompletionRecord({
      db,
      project: 'imagestudio',
      projectPath: repo,
      promptLabel: '567',
      status: 'shipped',
      summary: 'different evidence for occupied number',
      commitHash: duplicateCommit,
      featureOverride: true,
      backupDir,
      logFn: () => {},
    });
    assert.equal(collision.registration.prompt_label, '567a');
    assert.equal(collision.registration.requested_prompt_label, '567');
    const collisionRows = db.prepare(`
      SELECT prompt_label, has_collision FROM completion_registrations
       WHERE project = 'imagestudio' AND prompt_label IN ('567', '567a') ORDER BY prompt_label
    `).all();
    assert.deepEqual(collisionRows, [
      { prompt_label: '567', has_collision: 1 },
      { prompt_label: '567a', has_collision: 1 },
    ]);
    const maxBase = db.prepare(`SELECT MAX(CAST(prompt_label AS INTEGER)) AS n FROM completion_registrations WHERE project = 'imagestudio'`).get().n;
    assert.equal(maxBase, 567, 'suffix collision must not advance the base counter');

    const finalIdempotent = await reconcileCompletionHistory({
      db, project: 'imagestudio', projectPath: repo, featureOverride: true, backupDir, allHistory: true, logFn: () => {},
    });
    assert.equal(finalIdempotent.proposal_count, 0);
    console.log(JSON.stringify({
      dry_run_proposals: dryRun.proposed_changes.map((item) => `#${item.prompt_label}`),
      row_without_commit: dryRun.classifications.row_without_commit.map((item) => `#${item.prompt_label}`),
      backup_path: applied.backup_path,
      projection_excerpt: baseExcerpt,
      completion_log_excerpt: logExcerpt,
      idempotent_proposals: finalIdempotent.proposal_count,
    }));

    const wrongCommit = createCommit(repo, '568', 'wrong subject tag');
    await assert.rejects(registerCompletionRecord({
      db,
      project: 'imagestudio',
      projectPath: repo,
      promptLabel: '569',
      status: 'shipped',
      summary: 'must refuse',
      commitHash: wrongCommit,
      featureOverride: true,
      backupDir,
      logFn: () => {},
    }), /requested #569.*tags #568/i);

    const blocker = join(root, 'backup-path-is-a-file');
    writeFileSync(blocker, 'not a directory', 'utf8');
    const countBeforeBackupFailure = db.prepare('SELECT COUNT(*) AS n FROM completion_registrations').get().n;
    await assert.rejects(registerCompletionRecord({
      db,
      project: 'imagestudio',
      projectPath: repo,
      promptLabel: '570',
      status: 'report-blocked',
      summary: 'must not mutate without backup',
      featureOverride: true,
      backupDir: blocker,
      logFn: () => {},
    }), /backup failed verification/i);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM completion_registrations').get().n, countBeforeBackupFailure);
    db.close();
    db = null;
  } finally {
    if (db?.open) db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('last-200 live Orbit and Image Studio subjects have explicit parser fixture expectations', () => {
  const subjects = Object.values(subjectFixtures).flat();
  assert.equal(subjects.length, 400);
  for (const fixture of subjects) {
    const parsed = parsePromptNumber(fixture.subject);
    if (fixture.prompt_label) {
      assert.equal(parsed, fixture.prompt_label, `must parse ${fixture.subject}`);
    } else {
      assert.equal(parsed, null, `fixture explicitly marks non-prompt: ${fixture.subject}`);
    }
  }
});

test('reconciler label-joins completed rows and reports grouped v2 proposals within the queue window', async () => {
  const root = join(projectRoot, `.tmp-completion-5310-${process.pid}-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  let db = null;
  try {
    const repo = createRepo(root);
    db = createDb(join(root, 'queue.db'));
    const hash564 = createCommit(repo, '564', 'semantic-first geometry probe');
    const hash565 = createCommit(repo, '565', 'seam-aware masks');
    createCommit(repo, '566', 'evidence one');
    createCommit(repo, '567', 'evidence two');
    const row564 = db.prepare(`
      INSERT INTO prompts (project, content, prompt_number, status, created_at)
      VALUES ('imagestudio', '[Image Studio] Prompt #564 — queued', '564', 'completed', '2000-01-01T00:00:00.000Z')
    `).run().lastInsertRowid;
    const row565 = db.prepare(`
      INSERT INTO prompts (project, content, prompt_number, status, created_at)
      VALUES ('imagestudio', '[Image Studio] Prompt #565 — queued', '565', 'completed', '2000-01-01T00:00:00.000Z')
    `).run().lastInsertRowid;

    const report = await reconcileCompletionHistory({ db, project: 'imagestudio', projectPath: repo, featureOverride: true, logFn: () => {} });
    assert.equal(report.schema_version, 2);
    assert.equal(report.date_range.source, 'oldest-queue-row');
    assert.deepEqual(report.classification_counts, { matched: 2, commit_without_row: 2, row_without_commit: 0 });
    assert.deepEqual(report.proposals.commit_without_row.map((item) => item.prompt_label).sort(), ['566', '567']);
    assert.equal(report.proposal_count, 2);
    assert.ok(report.classifications.matched.some((item) => Number(item.queue_row_id) === Number(row564) && item.commit_hash === hash564));
    assert.ok(report.classifications.matched.some((item) => Number(item.queue_row_id) === Number(row565) && item.commit_hash === hash565));
  } finally {
    if (db?.open) db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('feature gate is disabled by default and no longer has a one-project pilot default', () => {
  assert.deepEqual(completionRegistrationFeatureState('imagestudio', { env: {} }), {
    enabled: false,
    allowed: false,
    project: 'imagestudio',
    allowlist: ['*'],
  });
  const enabled = completionRegistrationFeatureState('imagestudio', { env: { ORBIT_COMPLETION_REGISTRATION_ENABLED: '1' } });
  assert.equal(enabled.allowed, true);
  const orbit = completionRegistrationFeatureState('orbit', { env: { ORBIT_COMPLETION_REGISTRATION_ENABLED: '1' } });
  assert.equal(orbit.allowed, true);
  const explicitlyRestricted = completionRegistrationFeatureState('orbit', { env: {
    ORBIT_COMPLETION_REGISTRATION_ENABLED: '1',
    ORBIT_COMPLETION_REGISTRATION_PROJECTS: 'imagestudio',
  } });
  assert.equal(explicitlyRestricted.allowed, false);
});

test('completion database backups are capped in the backups root', () => {
  const root = join(projectRoot, `.tmp-completion-backup-cap-${process.pid}-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  let db = null;
  try {
    const dbPath = join(root, 'queue.db');
    const backupDir = join(root, 'backups');
    db = createDb(dbPath);
    for (let i = 0; i < 5; i++) {
      resetCompletionBackupGuardForTests();
      ensureCompletionMutationBackup(db, { backupDir, now: new Date(Date.UTC(2026, 6, 19, 12, 0, 0, i)) });
    }
    const backups = readdirSync(backupDir).filter((name) => /^queue\.db\.completion-.*\.bak$/.test(name));
    assert.equal(backups.length, 3);
  } finally {
    if (db?.open) db.close();
    resetCompletionBackupGuardForTests();
    rmSync(root, { recursive: true, force: true });
  }
});

test('git reconciler repair previews final subject labels and author dates, then is idempotent', async () => {
  const root = join(projectRoot, `.tmp-completion-repair-5354-${process.pid}-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  let db = null;
  try {
    const repo = createRepo(root);
    db = createDb(join(root, 'queue.db'));
    const commit = createCommit(repo, '386', 'author-date fidelity');
    db.prepare(`INSERT INTO completion_registrations
      (project, prompt_label, requested_prompt_label, commit_hash, status, summary, source, identity_key, created_at)
      VALUES ('imagestudio', '246', '246', ?, 'shipped', 'old backfill', 'git-reconciler', 'imagestudio:commit:repair:prompt:246', '2026-07-17T00:32:00.000Z')`).run(commit);
    const authorAt = git(repo, ['show', '-s', '--format=%aI', commit]);

    const dryRun = await repairGitReconcilerRegistrations({ db, project: 'imagestudio', projectPath: repo, logFn: () => {} });
    assert.deepEqual(dryRun.label_repairs.map((row) => [row.old_label, row.new_label]), [['246', '386']]);
    assert.equal(dryRun.label_repairs[0].effective_at, authorAt);

    const applied = await repairGitReconcilerRegistrations({ db, project: 'imagestudio', projectPath: repo, apply: true, backupDir: join(root, 'backups'), logFn: () => {} });
    assert.equal(applied.applied_count, 1);
    assert.deepEqual(db.prepare(`SELECT prompt_label, requested_prompt_label, effective_at FROM completion_registrations`).get(), {
      prompt_label: '386', requested_prompt_label: '386', effective_at: authorAt,
    });
    assert.equal((await repairGitReconcilerRegistrations({ db, project: 'imagestudio', projectPath: repo, logFn: () => {} })).proposal_count, 0);
  } finally {
    if (db?.open) db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('transactional allocator previews 568 without consuming it and concurrent writers receive distinct numbers', async () => {
  const root = join(projectRoot, `.tmp-allocation-5295-${process.pid}-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  try {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root, projects: {} }));
    const env = { ...process.env, ORBIT_CONFIG_DIR: root, NO_COLOR: '1', NODE_DISABLE_COLORS: '1' };
    const initScript = `import { getDb, initQueue } from './src/queue.js'; await initQueue(); getDb().close();`;
    await execFileAsync(process.execPath, ['--input-type=module', '-e', initScript], { cwd: projectRoot, env, windowsHide: true });
    const dbPath = join(root, 'queue.db');
    const db = new Database(dbPath);
    db.prepare(`
      INSERT INTO completion_registrations
        (project, prompt_label, requested_prompt_label, status, summary, source, identity_key)
      VALUES ('imagestudio', '567', '567', 'shipped', 'seed', 'test', 'imagestudio:commit:seed:prompt:567')
    `).run();
    db.close();

    const previewScript = `
      import { getDb, getProjectionPromptRows, initQueue, previewNextPromptNumber } from './src/queue.js';
      await initQueue();
      console.log(JSON.stringify({
        next: previewNextPromptNumber('imagestudio'),
        labels: getProjectionPromptRows('imagestudio').map((row) => row.prompt_number),
      }));
      getDb().close();
    `;
    const preview = await execFileAsync(process.execPath, ['--input-type=module', '-e', previewScript], { cwd: projectRoot, env, windowsHide: true });
    const previewResult = JSON.parse(cleanOutput(preview.stdout).split(/\r?\n/).at(-1));
    assert.equal(previewResult.next, 568);
    assert.ok(previewResult.labels.includes('567'));
    const verifyPreview = new Database(dbPath, { readonly: true });
    assert.equal(verifyPreview.prepare(`SELECT COUNT(*) AS n FROM prompts WHERE project = 'imagestudio' AND prompt_number = '568'`).get().n, 0);
    verifyPreview.close();

    const assignScript = `
      import {
        assignAndEnqueue, configurePromptNumberAssignments, getDb, initQueue,
        waitForPromptNumberBlockForAllocation,
      } from './src/queue.js';
      await initQueue();
      configurePromptNumberAssignments({
        localNodeId: 'local-only', authorityNodeId: 'local-only', authorityReady: true,
      });
      try {
        const promptNumberAssignment = await waitForPromptNumberBlockForAllocation('imagestudio');
        const result = assignAndEnqueue(
          'imagestudio',
          '[ImageStudio] Prompt #NEXT — race test\\ncomplexity: low',
          null,
          'pending',
          null,
          { promptNumberAssignment },
        );
        console.log(JSON.stringify(result));
      } finally {
        getDb().close();
      }
    `;
    const [first, second] = await Promise.all([
      execFileAsync(process.execPath, ['--input-type=module', '-e', assignScript], { cwd: projectRoot, env, windowsHide: true }),
      execFileAsync(process.execPath, ['--input-type=module', '-e', assignScript], { cwd: projectRoot, env, windowsHide: true }),
    ]);
    const outputs = [first.stdout, second.stdout].map((stdout) => JSON.parse(cleanOutput(stdout).split(/\r?\n/).at(-1)));
    assert.deepEqual(outputs.map((item) => item.promptNumber).sort(), ['568', '569']);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

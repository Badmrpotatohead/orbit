import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import {
  assertGitImportEntrySchema,
  ensureGitImportEntrySchema,
  listGitImportEntries,
  upsertGitImportEntry,
} from '../src/git-import-entry-store.js';

const projectRoot = process.cwd();

function hash(character) {
  return character.repeat(40);
}

function entry(overrides = {}) {
  return {
    project: 'orbit',
    parseKind: 'native-format',
    sourceCommitHash: hash('a'),
    topologicalPosition: 2,
    importedPromptNumber: 42,
    description: 'Recovered native subject',
    subject: '[Orbit] Prompt #42 — Recovered native subject',
    committedAt: '2020-01-02T03:04:05-05:00',
    committedTz: '-05:00',
    sourceCommitState: 'present',
    lastSeenAt: '2020-02-03T04:05:06-05:00',
    ...overrides,
  };
}

function rawInsert(db, overrides = {}) {
  const row = {
    project: 'orbit',
    recordType: 'git-derived',
    parseKind: 'native-format',
    sourceCommitHash: hash('d'),
    topologicalPosition: 3,
    importedPromptNumber: 42,
    description: 'Derived metadata',
    subject: '[Orbit] Prompt #42 — Derived metadata',
    committedAt: '2020-01-02T03:04:05-05:00',
    committedTz: '-05:00',
    sourceCommitState: 'present',
    missingSince: null,
    lastSeenAt: '2020-02-03T04:05:06-05:00',
    earnedByOrbitPrompt: 0,
    queueRowId: null,
    terminalVerdict: null,
    ...overrides,
  };
  return db.prepare(`
    INSERT INTO git_import_entries (
      project, record_type, parse_kind, source_commit_hash,
      topological_position, imported_prompt_number, description, subject,
      committed_at, committed_tz, source_commit_state, missing_since, last_seen_at,
      earned_by_orbit_prompt, queue_row_id, terminal_verdict
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.project,
    row.recordType,
    row.parseKind,
    row.sourceCommitHash,
    row.topologicalPosition,
    row.importedPromptNumber,
    row.description,
    row.subject,
    row.committedAt,
    row.committedTz,
    row.sourceCommitState,
    row.missingSince,
    row.lastSeenAt,
    row.earnedByOrbitPrompt,
    row.queueRowId,
    row.terminalVerdict,
  );
}

test('git_import_entries is a hash-keyed, queue-less, verdict-less schema', () => {
  const db = new Database(':memory:');
  try {
    ensureGitImportEntrySchema(db);
    assert.equal(assertGitImportEntrySchema(db), true);

    const columns = db.prepare('PRAGMA table_info(git_import_entries)').all();
    assert.deepEqual(
      columns.filter((column) => Number(column.pk) > 0)
        .sort((left, right) => Number(left.pk) - Number(right.pk))
        .map((column) => column.name),
      ['project', 'record_type', 'source_commit_hash'],
    );
    assert.equal(columns.some((column) => column.name === 'created_at'), false);

    rawInsert(db);
    assert.throws(
      () => rawInsert(db, { sourceCommitHash: hash('e'), terminalVerdict: 'shipped' }),
      /CHECK constraint failed/i,
    );
    assert.throws(
      () => rawInsert(db, { sourceCommitHash: hash('f'), queueRowId: 42 }),
      /CHECK constraint failed/i,
    );
    assert.throws(
      () => rawInsert(db, { sourceCommitHash: hash('0'), earnedByOrbitPrompt: 1 }),
      /CHECK constraint failed/i,
    );
    assert.throws(
      () => rawInsert(db, { sourceCommitHash: hash('1'), recordType: 'completion' }),
      /CHECK constraint failed/i,
    );
    assert.throws(
      () => rawInsert(db, { sourceCommitHash: 'abcdef1' }),
      /CHECK constraint failed/i,
    );
    assert.throws(
      () => rawInsert(db, {
        sourceCommitHash: hash('2'),
        parseKind: 'foreign-format',
        importedPromptNumber: 42,
      }),
      /CHECK constraint failed/i,
    );
  } finally {
    db.close();
  }
});

test('same full commit hash reconciles in place and traversal ignores commit time', () => {
  const db = new Database(':memory:');
  try {
    ensureGitImportEntrySchema(db);
    upsertGitImportEntry(db, entry());
    const reconciled = upsertGitImportEntry(db, entry({
      description: 'Corrected recovered subject',
      lastSeenAt: '2020-03-04T05:06:07-05:00',
    }));
    assert.equal(reconciled.description, 'Corrected recovered subject');
    assert.equal(db.prepare(`
      SELECT COUNT(*) AS count FROM git_import_entries
       WHERE project = 'orbit' AND record_type = 'git-derived' AND source_commit_hash = ?
    `).get(hash('a')).count, 1);

    upsertGitImportEntry(db, entry({
      sourceCommitHash: hash('b'),
      topologicalPosition: 1,
      importedPromptNumber: null,
      parseKind: 'foreign-format',
      committedAt: '2030-01-02T03:04:05+09:00',
      committedTz: '+09:00',
      subject: 'Foreign commit',
      description: 'Foreign commit',
    }));
    assert.deepEqual(
      listGitImportEntries(db, 'orbit').map((row) => row.source_commit_hash),
      [hash('b'), hash('a')],
      'topological position, not committed_at, defines traversal order',
    );

    upsertGitImportEntry(db, entry({
      sourceCommitState: 'missing_from_current_history',
      missingSince: '2020-04-05T06:07:08-05:00',
    }));
    const restored = upsertGitImportEntry(db, entry({
      sourceCommitState: 'present',
      missingSince: null,
    }));
    assert.equal(restored.source_commit_state, 'restored');
    assert.equal(restored.missing_since, null);
    assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM git_import_entries`).get().count, 2);
  } finally {
    db.close();
  }
});

test('schema gate rejects a lookalike table without the exclusion contract', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE git_import_entries (project TEXT, source_commit_hash TEXT)`);
    assert.throws(() => ensureGitImportEntrySchema(db), /exclusion schema is missing columns/i);
  } finally {
    db.close();
  }
});

const integrationRoot = join(tmpdir(), `orbit-git-import-5565-${randomUUID()}`);
mkdirSync(integrationRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = join(integrationRoot, 'orbit-config');
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });

const queue = await import('../src/queue.js');
const { classifyProject } = await import('../src/completion-classifier.js');
await queue.initQueue();
const queueDb = queue.getDb();

function git(repo, args) {
  const env = { ...process.env };
  for (const key of [
    'GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS',
  ]) delete env[key];
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env,
  }).trim();
}

function createForeignRepo() {
  const repo = join(integrationRoot, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  const hooksDir = join(repo, '.git', 'no-hooks');
  mkdirSync(hooksDir, { recursive: true });
  git(repo, ['config', 'core.hooksPath', hooksDir]);
  writeFileSync(join(repo, 'seed.txt'), 'seed\n', 'utf8');
  git(repo, ['add', '--', 'seed.txt']);
  git(repo, ['-c', 'core.hooksPath=.git/no-hooks', 'commit', '-m', 'seed repository']);
  return repo;
}

after(() => {
  try { queueDb.close(); } catch { /* best-effort */ }
  rmSync(integrationRoot, { recursive: true, force: true });
});

test('derived prompt-number metadata is invisible to every real completion read path', () => {
  const project = 'git-import-exclusion';
  const repo = createForeignRepo();
  const real = queueDb.prepare(`
    INSERT INTO prompts (
      project, content, status, prompt_number, authoritative_prompt_number,
      started_at, completed_at, verdict, report_status, reported_commit_hash
    ) VALUES (?, ?, 'completed', '42', '42', ?, ?, 'shipped', 'Shipped', ?)
  `).run(
    project,
    '[Orbit] Prompt #42 — Real earned completion',
    '2020-01-01T00:00:00Z',
    '2020-01-01T00:01:00Z',
    hash('c'),
  );
  const realId = Number(real.lastInsertRowid);
  const beforeImport = queue.getByPromptNumber('42');
  assert.equal(beforeImport.id, realId);

  upsertGitImportEntry(queueDb, entry({
    project,
    sourceCommitHash: hash('d'),
    topologicalPosition: 0,
    importedPromptNumber: 42,
  }));

  const afterImport = queue.getByPromptNumber('42');
  assert.equal(afterImport.id, realId, 'real-completion lookup stays in the prompts identity space');
  assert.equal(afterImport.content, beforeImport.content);

  const dependent = queueDb.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, depends_on)
    VALUES (?, '[Orbit] Prompt #43 — Dependent', 'waiting', '43', '42')
  `).run(project);
  const dependentRow = queueDb.prepare('SELECT * FROM prompts WHERE id = ?').get(dependent.lastInsertRowid);
  assert.equal(queue.isPromptChainPreApproved(queueDb, dependentRow), true);
  queueDb.prepare(`UPDATE prompts SET status = 'cancelled', verdict = NULL, report_status = NULL WHERE id = ?`).run(realId);
  assert.equal(
    queue.isPromptChainPreApproved(queueDb, dependentRow),
    false,
    'derived imported_prompt_number cannot satisfy depends_on when the real row is not shipped',
  );
  queueDb.prepare(`UPDATE prompts SET status = 'completed', verdict = 'shipped', report_status = 'Shipped' WHERE id = ?`).run(realId);

  const shippedMetricRows = queue.getRecentCompleted(0).filter((row) => row.project === project);
  assert.deepEqual(shippedMetricRows.map((row) => row.id), [realId]);

  const healthInput = queue.getAll(project);
  assert.equal(healthInput.some((row) => row.id === realId), true);
  assert.equal(healthInput.length, 2, 'completion-health feeder contains only real prompt rows');

  const classification = classifyProject(project, {
    db: queueDb,
    config: {
      projects: {
        [project]: {
          path: repo,
          display_name: 'Git Import Exclusion',
          completion_log: 'COMPLETION_LOG.md',
        },
      },
    },
  });
  assert.equal(classification.counts.rows, 1);
  assert.equal(classification.counts.ghost, 1);
  assert.equal(classification.ghost[0].queueRowId, realId);
  assert.equal(
    classification.ghost.some((row) => row.sourceCommitHash === hash('d')),
    false,
    'ghost-ship classifier never receives git_import_entries rows',
  );

  assert.equal(queueDb.prepare(`SELECT COUNT(*) AS count FROM prompts WHERE project = ?`).get(project).count, 2);
  assert.equal(queueDb.prepare(`SELECT COUNT(*) AS count FROM git_import_entries WHERE project = ?`).get(project).count, 1);
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  markProjectFinding,
  ensureProjectFindingsSchema,
  searchProjectFindings,
} from '../src/project-findings.js';
import {
  archiveUnusedProjectFindingCandidates,
  prepareProjectFindingsBriefing,
} from '../src/project-findings-briefing.js';

const SCRATCH_ROOT = join(process.cwd(), '.orbit', 'tmp');

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function repositoryFixture() {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const root = mkdtempSync(join(SCRATCH_ROOT, 'findings-decay-'));
  git(root, ['init', '--initial-branch=master']);
  git(root, ['config', 'user.email', 'findings@example.test']);
  git(root, ['config', 'user.name', 'Findings test']);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'kept.js'), 'export const kept = true;\n');
  git(root, ['add', 'src/kept.js']);
  git(root, ['commit', '-m', 'initial']);
  return { root, head: git(root, ['rev-parse', 'HEAD']) };
}

function promptsFixture(db) {
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY,
    project TEXT NOT NULL,
    status TEXT,
    entry_type TEXT DEFAULT 'prompt',
    created_at TEXT NOT NULL
  )`);
}

function insertFinding(db, { id, originRun = 1, createdAt = '2025-01-01T00:00:00.000Z', observedCommit, archivedAt = null }) {
  db.prepare(`INSERT INTO project_findings
    (id, project, assertion, kind, scope, evidence, status, origin_run, observed_commit, fingerprint, created_at, archived_at)
    VALUES (?, 'orbit', ?, 'behavior', 'project', ?, 'confirmed', ?, ?, ?, ?, ?)`)
    .run(id, `${id} kept finding`, JSON.stringify([{ path: 'src/kept.js', commit: observedCommit }]), originRun, observedCommit, id, createdAt, archivedAt);
}

function insertRuns(db, count = 200) {
  const insert = db.prepare('INSERT INTO prompts (id, project, status, entry_type, created_at) VALUES (?, \'orbit\', \'completed\', \'prompt\', ?)');
  for (let id = 1; id <= count; id += 1) insert.run(id, `2026-05-${String(Math.min(id, 28)).padStart(2, '0')}T00:00:00.000Z`);
}

test('an old unbriefed candidate archives at the next briefing, while real and self citations differ', async () => {
  const { root, head } = repositoryFixture();
  const db = new DatabaseSync(':memory:');
  try {
    promptsFixture(db);
    ensureProjectFindingsSchema(db);
    insertRuns(db);
    insertFinding(db, { id: 'old-unbriefed', observedCommit: head });
    insertFinding(db, { id: 'real-citation', observedCommit: head });
    insertFinding(db, { id: 'self-citation', originRun: 5, observedCommit: head });
    db.prepare(`INSERT INTO project_findings_events (finding_id, project, action, run_id, actor, created_at)
      VALUES ('real-citation', 'orbit', 'cited', 150, 'test', '2026-05-15T00:00:00.000Z')`).run();
    db.prepare(`INSERT INTO project_findings_events (finding_id, project, action, run_id, actor, created_at)
      VALUES ('self-citation', 'orbit', 'cited', 5, 'test', '2026-05-15T00:00:00.000Z')`).run();

    const briefing = await prepareProjectFindingsBriefing({
      db, project: 'orbit', runId: 201, canonicalRoot: root,
      promptText: 'Review the kept finding in src/kept.js.', basePromptCharacters: 1_000,
      now: '2026-06-01T00:00:00.000Z',
    });

    assert.doesNotMatch(briefing.block, /old-unbriefed/);
    assert.match(briefing.block, /real-citation/);
    assert.doesNotMatch(briefing.block, /self-citation/);
    assert.ok(db.prepare("SELECT archived_at FROM project_findings WHERE id = 'old-unbriefed'").get().archived_at);
    assert.equal(db.prepare("SELECT archived_at FROM project_findings WHERE id = 'real-citation'").get().archived_at, null);
    assert.ok(db.prepare("SELECT archived_at FROM project_findings WHERE id = 'self-citation'").get().archived_at);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('usage-decay UPDATE binds every placeholder with and without a dispatched-run window', () => {
  for (const hasRunWindow of [false, true]) {
    const db = new DatabaseSync(':memory:');
    try {
      if (hasRunWindow) {
        promptsFixture(db);
        insertRuns(db);
      }
      ensureProjectFindingsSchema(db);
      insertFinding(db, { id: hasRunWindow ? 'window-candidate' : 'no-window-candidate', observedCommit: 'a'.repeat(40) });

      let captured = null;
      const wrappedDb = {
        exec: db.exec.bind(db),
        prepare(sql) {
          const statement = db.prepare(sql);
          if (!sql.includes('UPDATE project_findings AS f')) return statement;
          return {
            all(...params) {
              captured = { placeholders: (sql.match(/\?/g) || []).length, params: params.length };
              assert.equal(captured.params, captured.placeholders);
              return statement.all(...params);
            },
          };
        },
      };

      const id = hasRunWindow ? 'window-candidate' : 'no-window-candidate';
      assert.doesNotThrow(() => archiveUnusedProjectFindingCandidates(wrappedDb, {
        project: 'orbit', candidates: [{ id }], now: '2026-06-01T00:00:00.000Z',
      }));
      assert.ok(captured);
      assert.ok(db.prepare('SELECT archived_at FROM project_findings WHERE id = ?').get(id).archived_at);
    } finally {
      db.close();
    }
  }
});

test('archived findings stay out of default search and return with includeArchived', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureProjectFindingsSchema(db);
    insertFinding(db, { id: 'archived', observedCommit: 'a'.repeat(40), archivedAt: '2026-01-01T00:00:00.000Z' });
    assert.deepEqual(searchProjectFindings(db, { project: 'orbit', query: 'archived kept finding' }), []);
    assert.deepEqual(searchProjectFindings(db, { project: 'orbit', query: 'archived kept finding', includeArchived: true }).map(row => row.id), ['archived']);
  } finally {
    db.close();
  }
});

test('a real citation in the last 200 dispatched runs prevents archival even when older than 90 days', () => {
  const db = new DatabaseSync(':memory:');
  try {
    promptsFixture(db);
    ensureProjectFindingsSchema(db);
    insertRuns(db);
    insertFinding(db, { id: 'recent-run-use', observedCommit: 'a'.repeat(40) });
    db.prepare(`INSERT INTO project_findings_events (finding_id, project, action, run_id, actor, created_at)
      VALUES ('recent-run-use', 'orbit', 'cited', 150, 'test', '2025-01-01T00:00:00.000Z')`).run();
    assert.deepEqual(archiveUnusedProjectFindingCandidates(db, {
      project: 'orbit', candidates: [{ id: 'recent-run-use' }], now: '2026-06-01T00:00:00.000Z',
    }), []);
    assert.equal(db.prepare("SELECT archived_at FROM project_findings WHERE id = 'recent-run-use'").get().archived_at, null);
  } finally {
    db.close();
  }
});

test('a real citation unarchives and refreshes briefing usage, but self-citation does not', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureProjectFindingsSchema(db);
    insertFinding(db, { id: 'real', originRun: 1, observedCommit: 'a'.repeat(40), archivedAt: '2026-01-01T00:00:00.000Z' });
    insertFinding(db, { id: 'self', originRun: 2, observedCommit: 'a'.repeat(40), archivedAt: '2026-01-01T00:00:00.000Z' });
    markProjectFinding(db, { project: 'orbit', id: 'real', action: 'cited', runId: 3, actor: 'test' });
    markProjectFinding(db, { project: 'orbit', id: 'self', action: 'cited', runId: 2, actor: 'test' });
    const real = db.prepare("SELECT archived_at, last_briefed_at, last_briefed_run FROM project_findings WHERE id = 'real'").get();
    const self = db.prepare("SELECT archived_at, last_briefed_at, last_briefed_run FROM project_findings WHERE id = 'self'").get();
    assert.equal(real.archived_at, null);
    assert.ok(real.last_briefed_at);
    assert.equal(real.last_briefed_run, 3);
    assert.equal(self.archived_at, '2026-01-01T00:00:00.000Z');
    assert.equal(self.last_briefed_at, null);
    assert.equal(self.last_briefed_run, null);
  } finally {
    db.close();
  }
});

test('archival is limited to the supplied briefing candidates', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureProjectFindingsSchema(db);
    insertFinding(db, { id: 'candidate', observedCommit: 'a'.repeat(40) });
    insertFinding(db, { id: 'not-candidate', observedCommit: 'a'.repeat(40) });
    const archived = archiveUnusedProjectFindingCandidates(db, {
      project: 'orbit', candidates: [{ id: 'candidate' }], now: '2026-06-01T00:00:00.000Z',
    });
    assert.deepEqual(archived, ['candidate']);
    assert.ok(db.prepare("SELECT archived_at FROM project_findings WHERE id = 'candidate'").get().archived_at);
    assert.equal(db.prepare("SELECT archived_at FROM project_findings WHERE id = 'not-candidate'").get().archived_at, null);
  } finally {
    db.close();
  }
});

test('the Wiki renders an archived group with its count', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const wikiView = dashboard.slice(dashboard.indexOf('function _wikiFindingsSectionHtml'), dashboard.indexOf('function _wikiActivityRowHtml'));
  assert.match(wikiView, /const order = \['confirmed', 'lead', 'stale', 'retired', 'archived'\]/);
  assert.match(wikiView, /if \(finding\.archived_at\) groups\.archived\.push\(finding\)/);
  assert.match(wikiView, /\$\{rows\.length\}/);
});

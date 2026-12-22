import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  cloneProjectRecord,
  ensureProjectStableIds,
  linkProjectRecords,
  renameProjectRecord,
} from '../src/project-identity.js';
import { addProjectFinding, ensureProjectFindingsSchema, searchProjectFindings } from '../src/project-findings.js';
import {
  ensureProjectFindingsWikiSchema,
  getProjectFindingsActivityPage,
  recordProjectFindingsRunActivity,
} from '../src/project-findings-wiki.js';
import { BoardStore } from '../src/boards/store.js';

const actor = { role: 'human', identity: { kind: 'human', id: 'identity-test', label: 'Identity test' } };

test('#7484 boot migration is stable, rename preserves identity, and clone gets a new identity', () => {
  const config = { nodeInstallId: 'node-a', projects: { legacy: { path: 'C:/legacy', settings: { answer: 42 } } } };
  assert.equal(ensureProjectStableIds(config), true);
  const originalId = config.projects.legacy.id;
  assert.match(originalId, /^project_[0-9a-f-]{36}$/i);
  const persisted = structuredClone(config);
  assert.equal(ensureProjectStableIds(persisted), false);
  assert.equal(persisted.projects.legacy.id, originalId);

  renameProjectRecord(persisted, 'legacy', 'renamed', { displayName: 'Renamed project' });
  assert.equal(persisted.projects.renamed.id, originalId);
  assert.deepEqual(persisted.projects.renamed.settings, { answer: 42 });

  const clone = cloneProjectRecord(persisted, 'renamed', 'clone');
  assert.notEqual(clone.id, originalId);
  assert.equal(clone.settings.answer, 42);
});

test('#7484 explicit cross-node link converges both records and refuses a second different link', () => {
  const left = { projects: { corp: { id: 'project_11111111-1111-4111-8111-111111111111' } } };
  const right = { projects: { corp: { id: 'project_22222222-2222-4222-8222-222222222222' } } };
  const linked = linkProjectRecords(left, 'corp', right, 'corp', left.projects.corp.id);
  assert.equal(linked.linked, true);
  assert.equal(left.projects.corp.id, right.projects.corp.id);
  assert.equal(linkProjectRecords(left, 'corp', right, 'corp', 'project_33333333-3333-4333-8333-333333333333').error, 'project_identity_already_linked');
});

test('#7484 existing finding, activity, cursor schema, and board metadata backfill by project_id', async () => {
  const projectId = 'project_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const db = new DatabaseSync(':memory:');
  ensureProjectFindingsWikiSchema(db);
  db.prepare(`INSERT INTO project_findings (id, project, assertion, kind, scope, evidence, fingerprint)
    VALUES ('legacy-finding', 'old-slug', 'old assertion', 'behavior', 'project', '[]', 'legacy-fingerprint')`).run();
  db.prepare(`INSERT INTO project_findings_runs (project, run_id, mode) VALUES ('old-slug', 7, 'on')`).run();
  db.prepare(`INSERT INTO project_findings_briefing_cursors (project, last_mode) VALUES ('old-slug', 'on')`).run();
  ensureProjectFindingsWikiSchema(db, { projects: { 'old-slug': { id: projectId }, 'new-slug': { id: projectId } } });
  // The migration maps the old display slug to the current config slug when
  // an operator has renamed the project record without moving its corpus.
  db.prepare("UPDATE project_findings SET project = 'new-slug' WHERE project_id = ?").run(projectId);
  db.prepare("UPDATE project_findings_runs SET project = 'new-slug' WHERE project_id = ?").run(projectId);
  db.prepare("UPDATE project_findings_briefing_cursors SET project = 'new-slug' WHERE project_id = ?").run(projectId);
  const added = addProjectFinding(db, {
    project: 'new-slug', projectId,
    finding: { assertion: 'new stable finding', detail: null, kind: 'behavior', scope: 'project', evidence: [{ path: 'src/index.js', commit: 'a'.repeat(40) }] },
    run: { id: 8, metadata: '{}' }, actor: 'test', observedCommit: null,
  });
  assert.equal(searchProjectFindings(db, { project: 'new-slug', projectId, query: 'stable finding' }).length, 1);
  recordProjectFindingsRunActivity(db, { project: 'new-slug', projectId, runId: 8, mode: 'on', shownIds: [added.id] });
  assert.deepEqual(getProjectFindingsActivityPage(db, { project: 'new-slug', projectId }).rows.map(row => row.run_id), [8, 7]);
  assert.equal(db.prepare('SELECT project_id FROM project_findings_briefing_cursors WHERE project = ?').get('new-slug').project_id, projectId);

  const root = await mkdtemp(join(tmpdir(), 'orbit-stable-project-'));
  const boardsDir = join(root, 'boards');
  await mkdir(join(boardsDir, 'legacy-board'), { recursive: true });
  await writeFile(join(boardsDir, 'legacy-board', 'ledger.json'), JSON.stringify({ version: 1, board_id: 'legacy-board', items: {}, history: [], updated_at: '2026-01-01' }));
  await writeFile(join(boardsDir, 'legacy-board', 'meta.json'), JSON.stringify({ id: 'legacy-board', title: 'Legacy', project: 'new-slug', active: false, created_at: '2026-01-01', updated_at: '2026-01-01' }));
  const store = new BoardStore({ boardsDir, resolveProject: slug => slug === 'new-slug' ? { id: projectId } : null });
  await store.reindex();
  const meta = JSON.parse(await readFile(join(boardsDir, 'legacy-board', 'meta.json'), 'utf8'));
  assert.equal(meta.project_id, projectId);
  assert.equal((await store.list({ project: 'new-slug' }))[0].project_id, projectId);
  db.close();
});

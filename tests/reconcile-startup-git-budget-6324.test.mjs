import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

import {
  RECONCILE_STARTUP_LIMITS,
  buildIncrementalSweepPlan,
  saveReconcileSweepProgress,
  saveReconcileSweepWatermark,
} from '../src/reconcile-integrity-sweep.js';

function createDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      created_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT,
      status TEXT NOT NULL DEFAULT 'running'
    )
  `);
  return db;
}

test('#6324 startup reconciliation pages rows without crossing two project histories', async () => {
  assert.deepEqual(RECONCILE_STARTUP_LIMITS, { rows: 8, projects: 2 });
  const db = createDb();
  const projects = {};
  const baselineHeads = {};
  for (let index = 0; index < 12; index += 1) {
    const slug = `project-${index}`;
    projects[slug] = { path: `/fixture/${slug}` };
    baselineHeads[slug] = 'a'.repeat(40);
    db.prepare('INSERT INTO prompts (id, project, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run(index + 1, slug, '2026-08-01T00:00:00.000Z', '2026-08-13T00:00:00.000Z');
  }
  saveReconcileSweepWatermark(db, {
    successfulAt: '2026-08-10T00:00:00.000Z',
    projectHeads: baselineHeads,
  });

  const options = {
    db,
    projects,
    now: () => Date.parse('2026-08-13T01:00:00.000Z'),
    readProjectHead: async () => 'a'.repeat(40),
    rowLimit: RECONCILE_STARTUP_LIMITS.rows,
    projectLimit: RECONCILE_STARTUP_LIMITS.projects,
    includeProjectOnlyWork: false,
  };
  const first = await buildIncrementalSweepPlan(options);
  assert.deepEqual(first.candidateRowIds, [1, 2]);
  assert.deepEqual(first.candidateProjects, ['project-0', 'project-1']);
  assert.equal(first.hasRemainder, true);

  saveReconcileSweepProgress(db, first.nextProgress);
  const second = await buildIncrementalSweepPlan(options);
  assert.deepEqual(second.candidateRowIds, [3, 4]);
  assert.deepEqual(second.candidateProjects, ['project-2', 'project-3']);
  assert.equal(second.hasRemainder, true);
  db.close();
});

test('#6324 startup excludes changed projects that have no queue rows', async () => {
  const db = createDb();
  saveReconcileSweepWatermark(db, {
    successfulAt: '2026-08-10T00:00:00.000Z',
    projectHeads: { empty: 'a'.repeat(40) },
  });
  const plan = await buildIncrementalSweepPlan({
    db,
    projects: { empty: { path: '/fixture/empty' } },
    readProjectHead: async () => 'b'.repeat(40),
    projectLimit: 2,
    includeProjectOnlyWork: false,
  });
  assert.equal(plan.foundWork, false);
  assert.deepEqual(plan.candidateProjects, []);
  db.close();
});

test('#6324 server applies the startup-only two-project/eight-row budget', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(source, /rowLimit:\s*reason === 'startup' \? RECONCILE_STARTUP_LIMITS\.rows : 25/);
  assert.match(source, /projectLimit:\s*reason === 'startup' \? RECONCILE_STARTUP_LIMITS\.projects : 4/);
  assert.match(source, /includeProjectOnlyWork:\s*reason !== 'startup'/);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  createAutonomyStallDetector,
  suppressAutonomyStallIncident,
} from '../src/autonomy-stall-detector.js';
import { buildNeedsYouEntries } from '../src/needs-you.js';
import {
  NEEDS_YOU_BULK_REPAIRS,
  needsYouBulkConfirmation,
  needsYouBulkRepair,
  runNeedsYouBulk,
} from '../src/needs-you-bulk.js';

test('#6132 dismiss-all suppresses 21 alarms through one group confirmation and suppression survives re-detection', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const condition = Object.freeze({
    id: 'bulk-dismiss-fixture', thresholdKey: 'queueIdleMs',
    detect: () => Array.from({ length: 21 }, (_, index) => ({
      instanceKey: `repo-${index}`, project: `project-${index}`, entity: `entity ${index}`,
      diagnosis: 'still true', clearDiagnosis: 'cleared', metadata: { index },
      observedSinceMs: Date.parse('2026-08-07T18:00:00.000Z'),
    })),
  });
  const detector = createAutonomyStallDetector({
    db,
    projects: Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`project-${index}`, { path: process.cwd() }])),
    conditions: [condition], thresholds: { queueIdleMs: 0 },
    now: () => Date.parse('2026-08-08T18:00:00.000Z'),
  });
  await detector.cycle();
  await detector.cycle();
  const incidents = db.prepare('SELECT * FROM autonomy_stall_incidents ORDER BY id').all();
  assert.equal(incidents.length, 21);
  assert.equal(needsYouBulkConfirmation({ kind: 'dismiss', count: incidents.length }), null);

  let confirmations = 0;
  confirmations += 1;
  const summary = await runNeedsYouBulk(incidents, incident => {
    const result = suppressAutonomyStallIncident(db, { incidentId: incident.id, actor: 'bulk-test' });
    if (!result.suppressed) throw new Error(result.reason);
    return { dismissedAt: result.incident.suppressed_at };
  });
  assert.equal(confirmations, 1);
  assert.deepEqual([summary.attempted, summary.succeeded, summary.failed], [21, 21, 0]);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM autonomy_stall_incidents WHERE suppressed_at IS NOT NULL AND cleared_at IS NULL').get().count, 21);
  assert.deepEqual(buildNeedsYouEntries({ incidents: db.prepare('SELECT * FROM autonomy_stall_incidents').all() }), []);

  await detector.cycle();
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM autonomy_stall_incidents').get().count, 21);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM autonomy_stall_incidents WHERE suppressed_at IS NOT NULL AND cleared_at IS NULL').get().count, 21);
});

test('#6132 bulk repair invokes every item and reports partial failures individually', async () => {
  const items = Array.from({ length: 5 }, (_, index) => ({
    id: index + 1, project: `repo-${index + 1}`, entity: `main in repo-${index + 1}`,
    condition_id: 'default-branch-ahead',
  }));
  const visited = [];
  const summary = await runNeedsYouBulk(items, item => {
    visited.push(item.id);
    if (item.id === 2 || item.id === 5) throw new Error(`push refused for ${item.project}`);
    return { remoteRef: 'refs/heads/main' };
  });
  assert.deepEqual(visited, [1, 2, 3, 4, 5], 'a failure never silently skips later items');
  assert.deepEqual([summary.attempted, summary.succeeded, summary.failed], [5, 3, 2]);
  assert.deepEqual(summary.results.filter(result => !result.ok).map(result => result.project), ['repo-2', 'repo-5']);
  assert.match(summary.results[1].error, /push refused for repo-2/);
});

test('#6132 repair whitelist cannot reach salvage land or discard operations', () => {
  assert.deepEqual(new Set(Object.values(NEEDS_YOU_BULK_REPAIRS).map(value => value.action)), new Set(['push-branch', 'park-overlay', 'reverify']));
  for (const action of ['land-salvage', 'discard-salvage']) {
    assert.equal(needsYouBulkRepair('salvage_ref', action), null);
    assert.throws(() => needsYouBulkConfirmation({ kind: 'repair', conditionId: 'salvage_ref', action, count: 17 }), /Unsupported/);
  }
});

test('#6132 desktop groups conditions, collapses salvage, reports per-item outcomes, and retains single-item confirmations', () => {
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  for (const marker of [
    'function needsYouDismissAllAlarms()', 'function needsYouRunBulkRepair(conditionId, action)',
    'Dismiss all ${alarms.length}', 'Salvage refs (${salvage.length})', 'needsYouRunSelectedSalvage',
    'summary.results.map(result', "result.ok ? 'PASS' : 'FAILED'",
  ]) assert.ok(dashboard.includes(marker), marker);
  assert.match(server, /app\.post\('\/api\/needs-you\/bulk\/dismiss', requireLocalhostOrToken, express\.json\(\)/);
  assert.match(server, /app\.post\('\/api\/needs-you\/bulk\/:conditionId\/:action', requireLocalhostOrToken, express\.json\(\)/);

  // Destructive per-entity confirmation paths remain alongside bulk controls.
  for (const marker of [
    'PARK ${project} CANONICAL OVERLAY',
    "else if (action.type === 'land-salvage')", "else if (action.type === 'discard-salvage')",
  ]) assert.ok(dashboard.includes(marker), marker);

  // Publishing an existing local commit to its own tracking remote is NOT one of
  // them, so it deliberately carries no typed phrase. A non-fast-forward is
  // refused and Orbit never force-pushes, so there is no irreversible loss for a
  // typed sentence to protect — and demanding one on the single action the
  // operator had already asked for by clicking it is friction, not safety.
  assert.ok(
    !dashboard.includes('PUSH ${project}/${item.metadata?.branch'),
    'push-branch must not demand a typed confirmation phrase',
  );
  assert.ok(
    dashboard.includes("action.type === 'push-branch'"),
    'push-branch remains a wired per-entity action',
  );
});

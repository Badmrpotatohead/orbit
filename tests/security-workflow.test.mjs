import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createSecurityService } from '../src/security/service.js';
import { createSecurityStore } from '../src/security/store.js';

function fixture(now = '2026-09-12T00:00:00.000Z') {
  const db = new Database(':memory:');
  const store = createSecurityStore(db, { now: () => now, idFactory: (() => { let n = 0; return () => `wf-${++n}`; })() });
  return { db, store };
}

function completeResult(findings = [], extra = {}) {
  return { status: 'completed', findings, coverage: [
    { scanner: 'secrets', path: 'src', status: 'scanned' },
    { scanner: 'sast', path: 'src', status: 'scanned' },
  ], surfaces: [{ path: 'src', status: 'scanned' }], ...extra };
}

function secretFinding() {
  return {
    type: 'secret', scanner: 'secrets', ruleId: 'aws-access-key', container: 'module:config',
    title: 'A saved password is in the code', impact: 'Someone who finds it could reuse it.', severity: 'urgent',
    path: 'src/config.js', occurrences: [{ path: 'src/config.js', line: 3, evidence: 'AKIAIOSFODNN7EXAMPLE' }],
  };
}

test('schedule remains pinned to its baseline after store reload and due claim', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-workflow-'));
  const dbPath = join(root, 'security.db');
  try {
    const db1 = new Database(dbPath);
    const store1 = createSecurityStore(db1, { now: () => '2026-09-12T00:00:00.000Z', idFactory: (() => { let n = 0; return () => `schedule-${++n}`; })() });
    const run = store1.createRun({ projects: ['api'], profile: 'standard', depth: 'working-tree' });
    const schedule = store1.createSchedule({ baselineId: run.baseline.id, nextRunAt: '2026-09-12T00:00:01.000Z' });
    db1.close();

    const db2 = new Database(dbPath);
    const store2 = createSecurityStore(db2, { now: () => '2026-09-12T00:00:02.000Z' });
    const restored = store2.getSchedule(schedule.id);
    assert.equal(restored.baseline_id, run.baseline.id);
    assert.equal(restored.enabled, true);
    assert.equal(store2.claimDueSchedules({ at: '2026-09-12T00:00:02.000Z' }).length, 1);
    assert.equal(store2.getSchedule(schedule.id).baseline_id, run.baseline.id);
    db2.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('manual audits compare on a baseline without joining its recurring trend series', () => {
  const { db, store } = fixture();
  const manual = store.createRun({ projects: ['api'], profile: 'standard', depth: 'working-tree', trigger: 'manual' });
  store.reconcileProjectResult(manual.id, 'api', completeResult());
  assert.equal(store.getTrends({ baselineId: manual.baseline.id }).points.length, 0);

  const recurring = store.createRun({ projects: ['api'], profile: 'standard', depth: 'working-tree', baselineId: manual.baseline.id, trigger: 'recurring' });
  store.reconcileProjectResult(recurring.id, 'api', completeResult());
  assert.deepEqual(store.getTrends({ baselineId: manual.baseline.id }).points.map(point => point.run_id), [recurring.id]);
  db.close();
});

test('ambient shipped commit is scanned once and deduplicated by project and commit', async () => {
  const { db, store } = fixture();
  let scans = 0;
  const service = createSecurityService({
    store,
    scanProject: async () => completeResult(),
    scanIntroductions: async () => { scans += 1; return { status: 'completed', introductionsOnly: true, findings: [], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] }; },
    resolveProject: async () => ({ path: '/tmp' }),
    getProjects: () => ({ api: { display_name: 'API', path: '/tmp' } }),
    getQueueRow: async (id) => ({ id, project: 'api', verdict: 'shipped', commit_verified_hash: '0123456789abcdef0123456789abcdef01234567' }),
    startScheduler: false,
  });
  try {
    await service.handleQueueMutation({ project: 'api', rowIds: ['queue-1'] });
    await service.handleQueueMutation({ project: 'api', rowIds: ['queue-1'] });
    assert.equal(scans, 1);
    assert.equal(store.listRuns({ limit: 10 }).filter((run) => run.kind === 'ambient').length, 1);
  } finally { await service.dispose(); db.close(); }
});

test('marked secret code cannot become fully resolved until rotation is recorded', () => {
  const { db, store } = fixture();
  const first = store.createRun({ projects: ['api'], profile: 'standard' });
  store.reconcileProjectResult(first.id, 'api', completeResult([secretFinding()]));
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  store.markFixed(finding.id, { actor: 'operator' });
  assert.equal(store.getFinding(finding.id).state, 'marked-resolved');
  assert.equal(store.getFinding(finding.id).series[0].fullyResolved, false);

  const second = store.createRun({ projects: ['api'], profile: 'standard' });
  store.reconcileProjectResult(second.id, 'api', completeResult());
  const codeGone = store.getFinding(finding.id);
  assert.equal(codeGone.state, 'verified-resolved');
  assert.equal(codeGone.rotationConfirmed, false);
  assert.equal(codeGone.series[0].fullyResolved, false);
  store.recordRotation(finding.id, { actor: 'operator' });
  assert.equal(store.getFinding(finding.id).series[0].fullyResolved, true);
  db.close();
});

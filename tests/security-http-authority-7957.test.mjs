import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import Database from 'better-sqlite3';
import { createSecurityStore } from '../src/security/store.js';
import { mountSecurityRoutes } from '../src/routes/security.js';

function fixture(t) {
  const db = new Database(':memory:'), store = createSecurityStore(db);
  db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT); INSERT INTO prompts VALUES (1, \'alpha\'), (2, \'beta\'); CREATE TABLE queue_approval_receipts (id TEXT);');
  const subjects = {};
  for (const project of ['alpha', 'beta']) {
    const run = store.createRun({ projects: [project], baselinePolicy: 'fork' });
    store.reconcileProjectResult(run.id, project, { status: 'completed', coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }], findings: [{
      type: 'code', ruleId: 'fixture', path: 'auth.js', container: 'auth', title: 'Fixture', severity: 'important', occurrences: [] } ] });
    const finding = store.listFindings({ project, includeSetAside: true })[0];
    const fix = store.createFix({ findingId: finding.id, project, baselineId: run.baselineId,
      queueId: project === 'alpha' ? 1 : 2, status: 'preview', previewHash: 'fixture-preview' });
    const plan = store.createPlan({ runId: run.id, baselineId: run.baselineId,
      phases: [{ label: 'Fixture', steps: [{ n: 1, project, findingId: finding.id, fixId: fix.id }] }] });
    const schedule = store.createSchedule({ baselineId: run.baselineId, nextRunAt: '2099-01-01T00:00:00Z' });
    subjects[project] = { run, finding, fix, plan, schedule };
  }
  const calls = [];
  const service = new Proxy({ fixes: new Proxy({}, { get: (_, key) => async () => { calls.push(`fixes.${key}`); return { allowed: true }; } }) }, {
    get: (object, key) => object[key] || (() => { calls.push(key); return { allowed: true }; }),
  });
  const app = express();
  app.use((req, res, next) => { if (req.headers['x-fixture-scope']) req.tokenEntry = { scope: req.headers['x-fixture-scope'] }; next(); });
  mountSecurityRoutes(app, { getDb: () => db, service, startScheduler: false,
    requireLocalhost: (req, res, next) => next(), account: { readiness: () => { calls.push('readiness'); return {}; } } });
  t.after(() => db.close());
  return { app, db, calls, subjects, snapshot: () => db.prepare('SELECT total_changes() AS n').get().n };
}
async function serve(t, app) {
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}
async function request(base, path, { method = 'GET', body = {}, scope = 'project:alpha' } = {}) {
  return fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...(scope ? { 'x-fixture-scope': scope } : {}) },
    ...(!['GET', 'HEAD'].includes(method) ? { body: JSON.stringify(body) } : {}) });
}

test('every Security route denies cross-project or global access before service/store/queue effects', async t => {
  const f = fixture(t), base = await serve(t, f.app), beta = f.subjects.beta;
  const routes = (f.app._router || f.app.router).stack.filter(layer => layer.route).map(layer => layer.route);
  assert.ok(routes.length > 30);
  for (const route of routes) {
    const method = Object.keys(route.methods)[0].toUpperCase();
    let id = route.path.includes('/runs/:id') ? beta.run.id : route.path.includes('/findings/:id') ? beta.finding.id
      : route.path.includes('/fixes/:id') ? beta.fix.id : route.path.includes('/plans/:id') ? beta.plan.id : beta.schedule.id;
    const path = route.path.replace(':project', 'beta').replace(':id', id).replace(':step', '1').replace(':tool', 'semgrep');
    const before = f.snapshot();
    const response = await request(base, path, { method, body: { projects: ['beta'], project: 'beta', runId: beta.run.id, baselineId: beta.run.baselineId } });
    assert.equal(response.status, 403, `${method} ${route.path}`);
    assert.equal((await response.json()).code, 'security_scope_denied');
    assert.equal(f.snapshot(), before, `${route.path} wrote persisted state`);
    assert.equal(f.calls.length, 0, `${route.path} reached service access`);
  }
});

test('scoped own subjects work while alternate query/body/baseline and indirect pointers remain denied', async t => {
  const f = fixture(t), base = await serve(t, f.app), a = f.subjects.alpha, b = f.subjects.beta;
  for (const path of [`/api/security/findings/${a.finding.id}`, `/api/security/runs/${a.run.id}`, `/api/security/fixes/${a.fix.id}`, `/api/security/plans/${a.plan.id}`]) {
    assert.equal((await request(base, path)).status, 200);
  }
  f.calls.length = 0;
  const attempts = [
    [`/api/security/findings/${a.finding.id}?project=beta`, {}],
    ['/api/security/runs', { method: 'POST', body: { projects: ['alpha', 'beta'] } }],
    ['/api/security/runs', { method: 'POST', body: {} }],
    ['/api/security/runs', { method: 'POST', body: { projects: ['alpha'], baselineId: b.run.baselineId } }],
    ['/api/security/plans', { method: 'POST', body: { runId: a.run.id, findingIds: [b.finding.id] } }],
    [`/api/security/findings/${a.finding.id}/triage`, { method: 'POST', body: { kind: 'deferred', projectId: 'beta' } }],
    [`/api/security/projects/alpha/cost-policy`, { method: 'PATCH', body: { thresholds: { selection: { project: 'beta' } } } }],
  ];
  for (const [path, options] of attempts) {
    const before = f.snapshot();
    assert.equal((await request(base, path, options)).status, 403, path);
    assert.equal(f.snapshot(), before);
  }
  storeCrossPointer(f, a.fix.id);
  const before = f.snapshot();
  assert.equal((await request(base, `/api/security/fixes/${a.fix.id}`)).status, 403);
  assert.equal(f.snapshot(), before);
  assert.equal(f.calls.length, 0);
  const row = f.db.prepare('SELECT plan_json FROM security_plans WHERE id=?').get(a.plan.id);
  const payload = JSON.parse(row.plan_json); payload.phases[0].steps[0].findings = [b.finding.id];
  f.db.prepare('UPDATE security_plans SET plan_json=? WHERE id=?').run(JSON.stringify(payload), a.plan.id);
  const prior = f.snapshot();
  assert.equal((await request(base, `/api/security/plans/${a.plan.id}/export`)).status, 403);
  assert.equal(f.snapshot(), prior); assert.equal(f.calls.length, 0);
});
function storeCrossPointer(f, id) {
  const row = f.db.prepare('SELECT payload_json FROM security_fixes WHERE id=?').get(id);
  f.db.prepare('UPDATE security_fixes SET payload_json=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(row.payload_json), queueId: 2 }), id);
}

test('local desktop and full tokens retain access; standalone readonly mutations are denied', async t => {
  const f = fixture(t), base = await serve(t, f.app), b = f.subjects.beta;
  for (const scope of [null, 'full', 'readonly']) assert.equal((await request(base, `/api/security/findings/${b.finding.id}`, { scope })).status, 200);
  f.calls.length = 0;
  const before = f.snapshot();
  assert.equal((await request(base, `/api/security/findings/${b.finding.id}/restore`, { method: 'POST', scope: 'readonly' })).status, 403);
  assert.equal(f.snapshot(), before); assert.equal(f.calls.length, 0);
});

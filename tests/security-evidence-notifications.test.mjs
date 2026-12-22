import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import express from 'express';
import { mountSecurityRoutes } from '../src/routes/security.js';
import { createSecurityStore } from '../src/security/store.js';
import { getSecurityChecklistCatalog } from '../src/security/checklist.js';
import { createSecurityVaultProvider } from '../src/security/vault-matcher.js';
import { createSecurityNotificationBridge } from '../src/modules/security-notifications.js';

function fixture() {
  const db = new Database(':memory:');
  let date = Date.parse('2026-09-12T12:00:00Z');
  const store = createSecurityStore(db, { now: () => new Date(date).toISOString() });
  const finish = () => {
    date += 1000;
    const run = store.createRun({ projects: ['api'], profile: 'standard' });
    store.reconcileProjectResult(run.id, 'api', { status: 'completed', findings: [], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] });
    return run;
  };
  return { db, store, finish };
}

test('complete ASVS catalog retains all 70 Level 1 and 345 cumulative Level 3 controls', () => {
  const l1 = getSecurityChecklistCatalog();
  assert.equal(l1.controls.length, 70);
  assert.ok(l1.controls.every(control => control.level === 1));
  assert.equal(getSecurityChecklistCatalog({ level: 3 }).controls.length, 345);
  assert.equal(l1.sourceSha256, '98c8fe911b9edb403af8ee05d3ce8201ecac2659e313b053890a62847cdcf680');
  assert.match(l1.note, /not a certification/);
});

test('checklist evidence is scoped, append-only, version checked, redacted and becomes stale after a new audit', () => {
  const { db, store, finish } = fixture();
  try {
    const run = finish();
    const scope = { baselineId: run.baselineId, projectId: 'api' };
    const controlId = store.getChecklist(scope).controls[0].controlId;
    const request = { ...scope, controlId, status: 'evidence-recorded', evidence: 'Reviewed test report. token: ghp_' + 'x'.repeat(36), actor: 'untrusted-caller', expectedVersion: 0 };
    const saved = store.recordChecklistAssessment(request);
    assert.equal(saved.version, 1);
    assert.equal(saved.actor, 'operator');
    assert.equal(saved.stale, false);
    assert.ok(!saved.evidence.includes('ghp_' + 'x'.repeat(36)));
    assert.throws(() => store.recordChecklistAssessment(request), { code: 'VERSION_CONFLICT' });
    assert.throws(() => store.recordChecklistAssessment({ ...request, projectId: 'outside' }), { code: 'checklist_scope_mismatch' });
    assert.throws(() => store.recordChecklistAssessment({ ...request, expectedVersion: 1, evidence: '' }), /evidence or a reason/);
    const updated = store.recordChecklistAssessment({ ...request, expectedVersion: 1, status: 'needs-work', evidence: 'A rendering path remains untested.' });
    assert.equal(updated.version, 2);
    assert.equal(db.prepare('SELECT count(*) n FROM security_checklist_evidence').get().n, 2);
    finish();
    assert.equal(store.getChecklist(scope).controls.find(c => c.controlId === controlId).assessment.stale, true);
  } finally { db.close(); }
});

test('Vault provider only exposes in-memory global and selected-project values with explicit coverage limits', async () => {
  const snapshot = { secrets: {
    github: { key: 'global-fixture-credential-6408', service: 'github', disabled: true },
    'api-key::project::api': { key: 'api-fixture-credential-6408', project_id: 'api' },
    'other::project::other': { key: 'other-project-private-value', project_id: 'other' },
    short: { key: 'tiny' },
    oversized: { key: 'x'.repeat(33_000) },
  } };
  const result = await createSecurityVaultProvider({ loadSnapshot: async () => snapshot })({ project: 'api' });
  assert.equal(result.status, 'limited');
  assert.deepEqual(result.entries.map(entry => entry.value), ['global-fixture-credential-6408', 'api-fixture-credential-6408']);
  assert.equal(result.entries[0].provider, 'GitHub');
  assert.ok(result.entries.every(entry => /^[a-f0-9]{64}$/.test(entry.id)));
  assert.ok(!JSON.stringify(result).includes('other-project-private-value'));
  const metadataOnly = await createSecurityVaultProvider({ loadSnapshot: async () => ({ secrets: { short: { key: 'tiny' }, flag: { key: 'true' } } }) })({ project: 'api' });
  assert.equal(metadataOnly.status, 'ready');
  assert.deepEqual(metadataOnly.entries, []);
  const unavailable = await createSecurityVaultProvider({ loadSnapshot: async () => { throw new Error('sensitive error'); } })({ project: 'api' });
  assert.equal(unavailable.status, 'unavailable');
  assert.deepEqual(unavailable.entries, []);
  assert.ok(!JSON.stringify(unavailable).includes('sensitive error'));
});

test('scan notification survives store recreation and repeated result delivery without duplication', () => {
  const { db, store, finish } = fixture();
  try {
    const run = finish();
    assert.equal(store.listSecurityNotifications().length, 1);
    store.reconcileProjectResult(run.id, 'api', { status: 'completed', findings: [], coverage: [] });
    const reloaded = createSecurityStore(db);
    const notifications = reloaded.listSecurityNotifications();
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].meta.runId, run.id);
    assert.equal(reloaded.listSecurityNotifications({ after: notifications[0].sequence }).length, 0);
  } finally { db.close(); }
});

test('notification bridge replays backlog without resetting persisted read state', async () => {
  const existing = { id: 'security-1', isRead: true };
  const store = { notifications: { items: [existing] }, addNotification(item) { this.notifications.items.push(item); } };
  const requests = [];
  const bridge = createSecurityNotificationBridge({ getStore: () => store, fetchImpl: async url => {
    requests.push(url);
    return { ok: true, json: async () => ({ notifications: [
      { id: 'security-1', sequence: 1, category: 'security' },
      { id: 'security-2', sequence: 2, category: 'security', message: 'Review the audit.' },
    ] }) };
  } });
  await bridge.refresh();
  await bridge.refresh();
  assert.equal(store.notifications.items.length, 2);
  assert.equal(existing.isRead, true);
  assert.equal(requests[1], '/api/security/notifications?after=2');
});

test('checklist HTTP endpoints enforce locality, origin, scope and optimistic evidence versions', async () => {
  const { db, finish } = fixture();
  const run = finish();
  const app = express();
  const mounted = mountSecurityRoutes(app, { getDb: () => db, getConfig: () => ({ projects: { api: { path: '/unused' } } }),
    resolveProject: () => ({path:'/unused'}), requireLocalhost: (req, res, next) => req.headers['x-test-deny'] ? res.sendStatus(403) : next(),
    account: { readiness: async () => ({available:false}) }, startScheduler: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const path = `/api/security/checklist?baselineId=${run.baselineId}&project=api`;
  try {
    const response = await fetch(url + path);
    assert.equal(response.status, 200);
    const catalog = await response.json();
    assert.equal(catalog.controls.length, 70);
    assert.equal((await fetch(url + path, {headers:{'x-test-deny':'1'}})).status, 403);
    const request = {baselineId:run.baselineId,project:'api',controlId:catalog.controls[0].controlId,status:'needs-work',evidence:'Validation test is missing.',expectedVersion:0};
    const post = headers => fetch(url + '/api/security/checklist/assessments', {method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(request)});
    assert.equal((await post({origin:'https://unrelated.invalid'})).status, 403);
    assert.equal((await post({})).status, 200);
    assert.equal((await post({})).status, 409);
    assert.equal((await fetch(url + `/api/security/checklist?baselineId=${run.baselineId}&project=outside`)).status, 409);
  } finally {
    mounted.dispose();
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
});

test('notification bridge drains multiple reconnect pages without waiting for another event', async () => {
  const items = [];
  const requests = [];
  let backlog = [];
  const bridge = createSecurityNotificationBridge({
    getStore: () => ({ notifications: { items }, addNotification: item => items.push(item) }),
    fetchImpl: async url => {
      const after = Number(new URL(url, 'http://127.0.0.1').searchParams.get('after'));
      requests.push(after);
      return { ok: true, json: async () => ({ notifications: backlog.filter(item => item.sequence > after).slice(0, 100) }) };
    },
  });
  backlog = [{ id: 'security-1', sequence: 1, category: 'security' }];
  await bridge.refresh();
  backlog = Array.from({ length: 205 }, (_, i) => ({ id: `security-${i + 2}`, sequence: i + 2, category: 'security' }));
  await bridge.refresh();
  assert.equal(items.length, 206);
  assert.deepEqual(requests, [0, 1, 101, 201]);
});

test('campaign HTTP actions refuse missing native authority and await portable export', async () => {
  const calls = [];
  const service = {
    campaignStep: async (id, step) => ({ step: { id, n: step, status: 'pending' } }),
    previewCampaignStep: async (id, step) => ({ fix: { id: 'preview', previewHash: 'reviewed-hash' }, step: { id, n: step } }),
    approveCampaignStep: async (id, step, approval) => { calls.push({ id, step, approval }); return { fix: { status: 'queued' } }; },
    verifyCampaignStep: async () => ({ run: { kind: 'targeted' } }),
    confirmCampaignRotation: async () => ({ finding: { rotationConfirmed: true } }),
    exportPlan: async () => { await Promise.resolve(); return '# Portable reviewed plan\n\nNo score or grade is implied.\n'; },
    dispose() {},
  };
  const app = express();
  const mounted = mountSecurityRoutes(app, { service, requireLocalhost: (req, res, next) => req.headers['x-test-deny'] ? res.sendStatus(403) : next(), startScheduler: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/security/plans/plan-1`;
  const post = (action, body = {}, headers = {}) => fetch(`${base}/steps/2/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('approve')).status, 503);
    assert.equal((await post('approve', { previewHash: 'reviewed-hash', approveAll: true })).status, 503);
    assert.equal((await post('approve', { previewHash: 'reviewed-hash' }, { origin: 'https://unrelated.invalid' })).status, 403);
    assert.equal((await post('approve', { previewHash: 'reviewed-hash' }, { 'x-test-deny': '1' })).status, 403);
    assert.equal(calls.length, 0);
    assert.equal((await post('preview', { findingId: 'different-finding' })).status, 400);
    assert.equal((await (await post('preview')).json()).fix.previewHash, 'reviewed-hash');
    assert.equal((await post('approve', { previewHash: 'reviewed-hash' })).status, 503);
    assert.deepEqual(calls, [], 'a fake HTTP service cannot manufacture native approval authority');
    assert.equal((await post('verify')).status, 202);
    assert.equal((await post('rotation', { confirmed: true })).status, 400);
    assert.equal((await post('rotation')).status, 200);
    const report = await fetch(`${base}/export`);
    assert.match(report.headers.get('content-type'), /text\/markdown/);
    assert.match(report.headers.get('content-disposition'), /orbit-security-fix-plan.md/);
    assert.match(await report.text(), /^# Portable reviewed plan\n/);
  } finally {
    mounted.dispose();
    await new Promise(resolve => server.close(resolve));
  }
});

test('suppression HTTP choices cannot broaden scope or bypass locality and origin guards', async () => {
  const calls = [];
  const service = {
    triage: (id, body) => { calls.push({ action: 'triage', id, body }); return { id }; },
    disablePatternSuppression: id => { calls.push({ action: 'disable', id }); return { id }; },
    dispose() {},
  };
  const app = express();
  const mounted = mountSecurityRoutes(app, { service, requireLocalhost: (req, res, next) => req.headers['x-test-deny'] ? res.sendStatus(403) : next(), startScheduler: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/security/findings/finding-1`;
  const post = (action, body, headers = {}) => fetch(`${base}/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const choice = { kind: 'not_problem', reason: 'Reviewed safe fixture', suppressPattern: true };
  try {
    assert.equal((await post('triage', { ...choice, project: 'all-projects' })).status, 400);
    assert.equal((await post('triage', { ...choice, actor: 'someone-else' })).status, 400);
    assert.equal((await post('triage', { ...choice, suppressPattern: 'true' })).status, 400);
    assert.equal((await post('triage', choice, { origin: 'https://unrelated.invalid' })).status, 403);
    assert.equal((await post('suppression/disable', {}, { 'x-test-deny': '1' })).status, 403);
    assert.equal((await post('suppression/disable', {}, { origin: 'https://unrelated.invalid' })).status, 403);
    assert.equal((await post('suppression/disable', { policyId: 'another-policy' })).status, 400);
    assert.deepEqual(calls, []);
    assert.equal((await post('triage', choice)).status, 200);
    assert.equal((await post('suppression/disable', {})).status, 200);
    assert.deepEqual(calls, [{ action: 'triage', id: 'finding-1', body: choice }, { action: 'disable', id: 'finding-1' }]);
  } finally {
    mounted.dispose();
    await new Promise(resolve => server.close(resolve));
  }
});

test('approved future-match choice round-trips through HTTP, SQLite inheritance and disable', async () => {
  const db = new Database(':memory:');
  const store = createSecurityStore(db);
  const code = container => ({ type: 'code', scanner: 'sast', ruleId: 'orbit.security.eval', severity: 'important',
    title: 'Review dynamic evaluation', path: 'src/parser.js', container, occurrences: [{ path: 'src/parser.js', line: 3, evidence: 'eval(input)' }] });
  const observe = containers => {
    const run = store.createRun({ projects: ['api'], profile: 'standard' });
    store.reconcileProjectResult(run.id, 'api', { status: 'completed', findings: containers.map(code), coverage: [{ scanner: 'sast', path: '.', status: 'scanned' }] });
  };
  observe(['first']);
  const source = store.listFindings({ project: 'api' })[0];
  const app = express();
  const mounted = mountSecurityRoutes(app, { getDb: () => db, getConfig: () => ({ projects: { api: { path: '/unused' } } }),
    resolveProject: () => ({ path: '/unused' }), requireLocalhost: (_req, _res, next) => next(),
    account: { readiness: async () => ({ available: false }) }, startScheduler: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/security`;
  const post = (path, body = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const before = await (await fetch(`${base}/findings/${source.id}`)).json();
    assert.equal(before.finding.suppressionEligible, true);
    const response = await post(`/findings/${source.id}/triage`, { kind: 'not_problem', reason: 'Reviewed a trusted-input fixture', suppressPattern: true });
    assert.equal(response.status, 200);
    const enabled = (await response.json()).finding.triage.patternSuppression;
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.project, 'api');
    assert.equal(enabled.path, 'src/parser.js');
    assert.equal(enabled.ruleId, 'orbit.security.eval');
    observe(['first', 'second']);
    const dashboard = await (await fetch(base + '/dashboard')).json();
    const inherited = dashboard.findings.find(item => item.container === 'second');
    assert.equal(inherited.triage.patternSuppression.id, enabled.id);
    assert.equal(inherited.triage.inheritedFrom, enabled.sourceDecisionId);
    assert.equal(inherited.codeVerified, false);
    assert.equal((await post(`/findings/${inherited.id}/suppression/disable`)).status, 200);
    observe(['first', 'second', 'third']);
    const after = await (await fetch(base + '/dashboard')).json();
    assert.equal(after.findings.find(item => item.container === 'third').triage, null);
    assert.equal(after.findings.find(item => item.container === 'second').triage.patternSuppression.enabled, false);
    assert.equal((await post(`/findings/${inherited.id}/restore`)).status, 200);
    assert.equal((await (await fetch(`${base}/findings/${inherited.id}`)).json()).finding.triage, null);
  } finally {
    mounted.dispose();
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
});

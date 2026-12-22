import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { createSecurityStore } from '../src/security/store.js';
import { createSecurityService } from '../src/security/service.js';

function fixture() {
  let now = new Date('2026-09-12T00:00:00.000Z');
  let id = 0;
  const db = new Database(':memory:');
  const store = createSecurityStore(db, { now: () => now.toISOString(), idFactory: () => `state-${++id}` });
  const serviceOptions = {
    store,
    scanProject: async () => ({ status: 'completed', findings: [], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }], surfaces: [] }),
    resolveProject: async () => ({ project: { path: process.cwd() } }),
    getProjects: () => ({ api: { name: 'API' } }),
    queueFix: async () => ({ success: false }),
    approveQueueRow: async () => ({ ok: false }),
    getQueueRow: async () => null,
  };
  return { db, store, serviceOptions, advance(ms) { now = new Date(now.getTime() + ms); } };
}

function secretFinding() {
  return {
    type: 'secret', scanner: 'secrets', ruleId: 'github-token', title: 'A saved credential is exposed',
    impact: 'Someone could reuse this credential.', severity: 'urgent', path: 'src/config.js', container: 'module:config',
    occurrences: [{ path: 'src/config.js', line: 4, evidence: 'masked-token' }],
  };
}

test('missing campaign targets remain pending instead of becoming set aside', async (t) => {
  const { db, store, serviceOptions } = fixture();
  t.after(() => db.close());
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(run.id, 'api', { status: 'completed', findings: [], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] });
  const plan = store.createPlan({ runId: run.id, baselineId: run.baseline.id, phases: [{ label: 'Review', steps: [{ n: 1, title: 'Missing finding', findings: ['missing-finding'] }] }] });
  const service = createSecurityService(serviceOptions);
  t.after(() => service.dispose());
  assert.equal(service.getPlan(plan.id).steps[0].status, 'pending');
});

test('secret fix plan exposes rotation_needed after code verification', async (t) => {
  const { db, store, serviceOptions, advance } = fixture();
  t.after(() => db.close());
  const first = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(first.id, 'api', { status: 'completed', findings: [secretFinding()], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] });
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  advance(1_000);
  const verify = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(verify.id, 'api', { status: 'completed', findings: [], coverage: [{ scanner: 'secrets', path: 'src/config.js', status: 'scanned' }] });
  const plan = store.createPlan({ runId: verify.id, baselineId: verify.baseline.id, phases: [{ label: 'Secret', steps: [{ n: 1, title: 'Rotate', findings: [finding.id] }] }] });
  const service = createSecurityService(serviceOptions);
  t.after(() => service.dispose());
  assert.equal(service.getPlan(plan.id).steps[0].status, 'rotation_needed');
});

test('enabling halt requires pause integration and pauses on an introduced secret', async (t) => {
  const first = fixture();
  t.after(() => first.db.close());
  const withoutPause = createSecurityService(first.serviceOptions);
  t.after(() => withoutPause.dispose());
  assert.throws(() => withoutPause.updatePreferences({ haltOnSecretIntroduction: true }), { code: 'queue_unavailable' });
  assert.deepEqual(first.store.getPreferences(), { haltOnSecretIntroduction: false, haltOnCostAutomationIntroduction: false });

  const { db, store, serviceOptions } = fixture();
  t.after(() => db.close());
  const pauses = [];
  const service = createSecurityService({
    ...serviceOptions,
    pauseProject: async (project, detail) => pauses.push({ project, detail }),
    getQueueRow: async () => ({ project: 'api', verdict: 'shipped', commit_verified_hash: 'a'.repeat(40) }),
    scanIntroductions: async () => ({ status: 'completed', introductionsOnly: true, findings: [secretFinding()], coverage: [{ scanner: 'secrets', path: 'src/config.js', status: 'scanned' }] }),
  });
  t.after(() => service.dispose());
  assert.deepEqual(service.updatePreferences({ haltOnSecretIntroduction: true }), { haltOnSecretIntroduction: true, haltOnCostAutomationIntroduction: false });
  await service.handleQueueMutation({ project: 'api', rowIds: [7], changedFields: ['verdict'] });
  assert.equal(pauses.length, 1);
  assert.equal(pauses[0].project, 'api');
  assert.equal(pauses[0].detail.type, 'security-secret-introduction');
});

test('recovery converts unfinished projects to partial with a coverage gap', async (t) => {
  const { db, store, serviceOptions } = fixture();
  t.after(() => db.close());
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  const service = createSecurityService(serviceOptions);
  t.after(() => service.dispose());
  service.recoverInterrupted();
  const recovered = service.runResults(run.id);
  assert.equal(recovered.run.status, 'partial');
  assert.ok(recovered.coverage.some((entry) => entry.status === 'gap'));
  assert.equal(recovered.findings.length, 0);
});

test('run results include only findings positively observed by that exact audit', async (t) => {
  const { db, store, serviceOptions, advance } = fixture();
  t.after(() => db.close());
  const first = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(first.id, 'api', { status: 'completed', findings: [secretFinding()], coverage: [{ scanner: 'secrets', path: 'src/config.js', status: 'scanned' }] });
  const service = createSecurityService(serviceOptions);
  t.after(() => service.dispose());
  assert.equal(service.runResults(first.id).findings.length, 1);

  advance(1_000);
  const incomplete = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(incomplete.id, 'api', { status: 'partial', findings: [], coverage: [{ scanner: 'secrets', path: '.', status: 'gap', reason: 'A local path was unavailable.' }] });
  assert.equal(service.runResults(incomplete.id).findings.length, 0);
  assert.equal(store.getFinding(service.runResults(first.id).findings[0].id, { baselineId: first.baseline.id }).state, 'open');

  advance(1_000);
  const resolved = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(resolved.id, 'api', { status: 'completed', findings: [], coverage: [{ scanner: 'secrets', path: 'src/config.js', status: 'scanned' }] });
  assert.equal(service.runResults(resolved.id).findings.length, 0);
  assert.equal(store.getFinding(service.runResults(first.id).findings[0].id, { baselineId: first.baseline.id }).state, 'verified-resolved');
});

test('exact ignored-path evidence and retired redaction rules resolve false findings without rotation', async (t) => {
  const { db, store, serviceOptions, advance } = fixture();
  t.after(() => db.close());
  const first = store.createRun({ projects: ['api'], kind: 'full' });
  const ignored = { ...secretFinding(), ruleId: 'bearer-token', path: '.mcp.json', container: 'file:.mcp.json', occurrences: [{ path: '.mcp.json', line: 7, evidence: 'masked-token' }] };
  const redactionOnly = { ...secretFinding(), ruleId: 'orbit-path', path: '.gitignore', container: 'file:.gitignore', occurrences: [{ path: '.gitignore', line: 110, evidence: 'masked-path' }] };
  store.reconcileProjectResult(first.id, 'api', { status: 'completed', findings: [ignored, redactionOnly], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] });

  advance(1_000);
  const cleanup = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(cleanup.id, 'api', { status: 'partial', findings: [], coverage: [
    { scanner: 'secrets', path: '.mcp.json', status: 'not_applicable', reason: 'Git-ignored path is outside repository scan scope' },
    { scanner: 'secrets', path: '.gitignore', status: 'scanned' },
    { scanner: 'sast', path: '.', status: 'gap', reason: 'Semgrep is unavailable' },
  ] });
  const service = createSecurityService(serviceOptions);
  t.after(() => service.dispose());
  const dashboard = await service.dashboard();
  assert.deepEqual(dashboard.summary, { urgent: 0, important: 0, smaller: 0 });
  assert.equal(service.runResults(cleanup.id).findings.length, 0);
  for (const finding of dashboard.findings) {
    assert.equal(finding.state, 'verified-resolved');
    assert.equal(finding.rotationConfirmed, false);
    assert.equal(finding.history.some((event) => event.runId === cleanup.id && /outside repository|rule retired/.test(event.reason)), true);
  }
  assert.equal(service.runResults(cleanup.id).coverage.some((entry) => entry.status === 'gap'), true);
});


test('a regressed finding cannot inherit a previous fix completion in a campaign', async (t) => {
  const { db, store, serviceOptions, advance } = fixture();
  t.after(() => db.close());
  const first = store.createRun({ projects: ['api'], kind: 'full' });
  const evidence = secretFinding();
  store.reconcileProjectResult(first.id, 'api', { status: 'completed', findings: [evidence], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] });
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  const fix = store.createFix({ findingId: finding.id, project: 'api', status: 'rotation_needed' });
  const plan = store.createPlan({ runId: first.id, baselineId: first.baseline.id, phases: [{ label: 'Secret', steps: [{ n: 1, title: 'Review', findings: [finding.id] }] }] });
  const service = createSecurityService(serviceOptions);
  t.after(() => service.dispose());
  assert.equal(service.getPlan(plan.id).steps[0].status, 'pending');
  store.updateFix(fix.id, { status: 'confirmed' });
  assert.equal(service.getPlan(plan.id).steps[0].status, 'pending');
  advance(1_000);
  const verify = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(verify.id, 'api', { status: 'completed', findings: [], coverage: [{ scanner: 'secrets', path: 'src/config.js', status: 'scanned' }] });
  store.recordRotation(finding.id);
  assert.equal(service.getPlan(plan.id).steps[0].status, 'confirmed');
  advance(1_000);
  const regression = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(regression.id, 'api', { status: 'completed', findings: [evidence], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] });
  assert.equal(service.getPlan(plan.id).steps[0].status, 'pending');
  assert.notEqual(service.getPlan(plan.id).status, 'completed');
});


test('shared dependency work stays adjacent with separate per-project approvals', async (t) => {
  const { db, store, serviceOptions } = fixture();
  t.after(() => db.close());
  const run = store.createRun({ projects: ['api', 'web'], kind: 'full' });
  for (const project of ['api', 'web']) {
    store.reconcileProjectResult(run.id, project, { status: 'completed', findings: [{
      type: 'cve', scanner: 'dependencies', ruleId: 'npm:shared-advisory', title: 'Update shared dependency',
      impact: 'A dependency has a published weakness.', severity: 'important', path: 'package-lock.json',
      container: 'shared-package', occurrences: [{ path: 'package-lock.json', evidence: 'shared-package 1.0.0' }],
    }], coverage: [{ scanner: 'dependencies', path: 'package-lock.json', status: 'scanned' }] });
  }
  const service = createSecurityService(serviceOptions);
  t.after(() => service.dispose());
  const plan = service.createPlan({ runId: run.id });
  assert.equal(plan.steps.length, 2);
  for (const step of plan.steps) {
    assert.deepEqual(step.relatedProjects, ['api', 'web']);
    assert.equal(step.findings.length, 1);
    assert.equal(step.status, 'pending');
  }
  assert.equal(store.listFixes({}).length, 0);
});


test('restart retries interrupted automatic verification while preserving its run record', async (t) => {
  const { db, store, serviceOptions } = fixture();
  t.after(() => db.close());
  const first = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(first.id, 'api', { status: 'completed', findings: [secretFinding()], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] });
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  const interrupted = store.createRun({ projects: ['api'], kind: 'targeted', findingId: finding.id });
  store.updateRun(interrupted.id, {status:'running'});
  const fix = store.createFix({ findingId: finding.id, project: 'api', queueId: 7, status: 'shipped', verificationRunId: interrupted.id });
  const service = createSecurityService({...serviceOptions,getQueueRow:async()=>({verdict:'shipped',commit_verified_hash:'a'.repeat(40)})});
  t.after(() => service.dispose());
  service.recoverInterrupted();
  assert.equal(store.getRun(interrupted.id).status, 'partial');
  assert.equal(store.getFix(fix.id).verificationRunId, null);
  assert.deepEqual(store.getFix(fix.id).interruptedVerificationRunIds, [interrupted.id]);
  await service.tick();
  const next=store.getFix(fix.id).verificationRunId;
  assert.ok(next);assert.notEqual(next,interrupted.id);
  await service.waitForRun(next);
  assert.equal(service.finding(finding.id).codeVerified, true);
});


test('an ambient discovery can be explicitly verified without creating a trend point', async (t) => {
  const { db, store, serviceOptions } = fixture();
  t.after(() => db.close());
  const ambient = store.createRun({ projects: ['api'], kind: 'ambient', profile: 'ambient' });
  store.reconcileProjectResult(ambient.id, 'api', { status: 'completed', introductionsOnly: true, findings: [secretFinding()], coverage: [{ scanner: 'secrets', path: 'src/config.js', status: 'scanned' }] });
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  const service = createSecurityService(serviceOptions);
  t.after(() => service.dispose());
  const verification = await service.verify(finding.id);
  assert.equal(verification.kind, 'targeted');
  assert.equal(verification.scope.profile, 'standard');
  assert.equal(verification.baselineId, ambient.baseline.id);
  await service.waitForRun(verification.id);
  assert.equal(service.finding(finding.id).codeVerified, true);
  assert.equal(service.trends().series.length, 0);
});

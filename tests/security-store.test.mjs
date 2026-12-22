import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { createSecurityStore, securityStoreInternals } from '../src/security/store.js';

function fixture() {
  let clock = new Date('2026-09-12T00:00:00.000Z');
  let id = 0;
  const db = new Database(':memory:');
  const store = createSecurityStore(db, {
    now: () => clock.toISOString(),
    idFactory: () => `id-${++id}`,
  });
  return { db, store, advance(ms) { clock = new Date(clock.getTime() + ms); } };
}

function fullResult(overrides = {}) {
  return {
    status: 'completed',
    coverage: [{ scanner: 'secrets', path: 'src', status: 'scanned' }],
    surfaces: [{ path: 'src', status: 'scanned' }],
    findings: [],
    ...overrides,
  };
}

function secretFinding(line = 10) {
  return {
    type: 'secret', ruleId: 'aws-access-key', title: 'A saved key is in the code', impact: 'The key can be reused.', severity: 'urgent',
    path: 'src/config.js', container: 'module:config', occurrences: [{ path: 'src/config.js', line, evidence: 'AKIA1234567890123456' }],
    remediation: { type: 'secret', steps: ['Move it to the vault', 'Rotate the key'] },
  };
}

test('default baselines record the runtime-scope scanner revision', () => {
  const { db, store } = fixture();
  try {
    const run = store.createRun({ projects: ['api'], profile: 'deep' });
    assert.equal(run.baseline.scope.engineRevision, 'security-v9');
  } finally { db.close(); }
});

test('the current scanner revision starts a comparison seam from a v6 baseline', () => {
  const { db, store } = fixture();
  try {
    const previous = store.createRun({
      projects: ['api'],
      profile: 'deep',
      scope: { engineRevision: 'security-v6' },
    });
    const current = store.createRun({
      projects: ['api'],
      profile: 'deep',
      baselinePolicy: 'fork',
      baselineReason: 'Scanner behavior changed.',
    });
    assert.notEqual(current.baselineId, previous.baselineId);
    assert.equal(current.baseline.scope.engineRevision, 'security-v9');
    assert.equal(current.seam.fromBaselineId, previous.baselineId);
    assert.equal(current.seam.toBaselineId, current.baselineId);
  } finally { db.close(); }
});

test('a new semantic container cannot falsely clear an observed legacy file-wide finding', () => {
  const { store, db } = fixture();
  try {
    const first = store.createRun({ projects: ['api'], kind: 'full' });
    store.reconcileProjectResult(first.id, 'api', fullResult({findings:[{...secretFinding(),container:'src/config.js'}]}));
    const finding = store.listFindings({project:'api'})[0];
    const target = store.createRun({projects:['api'],kind:'targeted',findingId:finding.id,baselineId:first.baselineId});
    store.reconcileProjectResult(target.id,'api',fullResult({findings:[
      {...secretFinding(),container:'src/config.js::function:one'},
      {...secretFinding(20),container:'src/config.js::function:two'},
    ]}));
    assert.equal(store.getFinding(finding.id).state, 'open');
    assert.equal(store.listFindings({project:'api'}).length, 1);
  } finally { db.close(); }
});

test('createRun accepts the service-facing shape and getRun includes result coverage', () => {
  const { store } = fixture();
  const created = store.createRun({ projects: ['api'], profile: 'default', depth: 'full', model: 'local', provider: 'sivants', kind: 'full', trigger: 'manual' });
  assert.equal(created.status, 'queued');
  assert.equal(created.scope.projectIds[0], 'api');
  assert.equal(created.scope.provider, 'sivants');
  assert.equal(store.getRun(created.id).projects[0].status, 'pending');
});

test('coverage accounting metadata is persisted and secret-like values are scrubbed', () => {
  const { store } = fixture();
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(run.id, 'api', fullResult({
    coverage: [{
      scanner: 'deep', path: '.', status: 'scanned', reason: 'Model review accounting.',
      metadata: { attemptedFiles: 60, scannedFiles: 48, note: 'password=should-not-persist' },
    }],
  }));
  const [entry] = store.getRun(run.id).projects[0].result.coverage;
  assert.equal(entry.metadata.attemptedFiles, 60);
  assert.equal(entry.metadata.scannedFiles, 48);
  assert.equal(entry.metadata.note.includes('should-not-persist'), false);
});

test('partial coverage does not clear a finding and masks secret evidence', () => {
  const { store } = fixture();
  const first = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(first.id, 'api', { status: 'partial', coverage: [{ scanner: 'secrets', path: 'src', status: 'gap', reason: 'scanner timed out' }], surfaces: [], findings: [secretFinding()] });
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  assert.equal(finding.state, 'open');
  assert.equal(finding.occurrences[0].evidence, '[redacted]');
  assert.equal(store.getRun(first.id).status, 'partial');

  const second = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(second.id, 'api', fullResult());
  const resolved = store.getFinding(finding.id);
  assert.equal(resolved.state, 'verified-resolved');
  assert.equal(resolved.series[0].fullyResolved, false);
  store.recordRotation(finding.id, { actor: 'chris', credentialRef: 'aws-prod-key' });
  assert.equal(store.getFinding(finding.id).series[0].fullyResolved, true);
});

test('partial result can resolve a covered scanner while a related gap blocks its sibling', () => {
  const { store } = fixture();
  const first = store.createRun({ projects: ['api'], kind: 'full' });
  const code = { type: 'code', ruleId: 'model:auth', title: 'Auth review', impact: 'Review access control.', severity: 'important', path: 'src/auth.js', container: 'route:/login', scanner: 'sast', occurrences: [{ path: 'src/auth.js', line: 4, evidence: 'missing guard' }] };
  store.reconcileProjectResult(first.id, 'api', fullResult({ status: 'completed', findings: [secretFinding(), code], coverage: [{ scanner: 'secrets', path: 'src', status: 'scanned' }, { scanner: 'sast', path: 'src', status: 'scanned' }] }));
  const findings = store.listFindings({ project: 'api', includeSetAside: true });
  const secret = findings.find((finding) => finding.type === 'secret');
  const model = findings.find((finding) => finding.type === 'code');

  const second = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(second.id, 'api', fullResult({ status: 'partial', coverage: [{ scanner: 'secrets', path: 'src', status: 'scanned' }, { scanner: 'sast', path: 'src', status: 'gap', reason: 'optional review unavailable' }] }));
  assert.equal(store.getFinding(secret.id).state, 'verified-resolved');
  assert.equal(store.getFinding(model.id).state, 'open');
});

test('finding identity survives line movement and result replay is idempotent', () => {
  const { store } = fixture();
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  const result = fullResult({ findings: [secretFinding(10)], digest: 'same' });
  const applied = store.reconcileProjectResult(run.id, 'api', result);
  assert.equal(applied.idempotent, false);
  assert.equal(store.reconcileProjectResult(run.id, 'api', result).idempotent, true);
  assert.equal(store.listFindings({ project: 'api', includeSetAside: true }).length, 1);

  const run2 = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(run2.id, 'api', fullResult({ findings: [secretFinding(99)] }));
  assert.equal(store.listFindings({ project: 'api', includeSetAside: true }).length, 1);
});

test('late conflicting results are suppressed after a terminal project result', () => {
  const { store } = fixture();
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(run.id, 'api', fullResult({ digest: 'final' }));
  const late = store.reconcileProjectResult(run.id, 'api', fullResult({ digest: 'different', findings: [secretFinding()] }));
  assert.equal(late.ignored, true);
  assert.equal(store.listFindings({ project: 'api', includeSetAside: true }).length, 0);
});

test('a newer applied run suppresses a late older run result', () => {
  const { store, advance } = fixture();
  const seed = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(seed.id, 'api', fullResult({ findings: [secretFinding()] }));
  const older = store.createRun({ projects: ['api'], kind: 'full' });
  advance(1_000);
  const newer = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(newer.id, 'api', fullResult());
  assert.equal(store.getFinding(store.listFindings({ project: 'api', includeSetAside: true })[0].id).state, 'verified-resolved');
  const late = store.reconcileProjectResult(older.id, 'api', fullResult({ findings: [secretFinding()] }));
  assert.equal(late.ignored, true);
  assert.equal(late.reason, 'older-run-result-suppressed');
  assert.equal(store.getFinding(store.listFindings({ project: 'api', includeSetAside: true })[0].id).state, 'verified-resolved');
});

test('raw secret material is masked in result, triage, and fix persistence', () => {
  const { db, store } = fixture();
  const raw = 'AKIA1234567890123456';
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(run.id, 'api', fullResult({ findings: [secretFinding()], coverage: [{ scanner: 'secrets', path: 'src', status: 'gap', reason: `password=${raw}` }] }));
  const storedResult = db.prepare('SELECT result_json FROM security_run_projects WHERE run_id = ?').get(run.id).result_json;
  assert.equal(storedResult.includes(raw), false);
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  store.triageFinding(finding.id, { kind: 'risk_accepted', reason: `password=${raw}`, notes: `token=${raw}`, actor: 'operator' });
  const storedTriage = db.prepare('SELECT reason, notes FROM security_triage WHERE finding_id = ?').get(finding.id);
  assert.equal(JSON.stringify(storedTriage).includes(raw), false);
  store.createFix({ findingId: finding.id, type: 'secret', description: `password=${raw}`, preview: { before: raw }, status: 'preview' });
  const storedFix = db.prepare('SELECT payload_json FROM security_fixes WHERE finding_id = ?').get(finding.id).payload_json;
  assert.equal(storedFix.includes(raw), false);
});

test('a relevant root gap vetoes a narrower scanned surface', () => {
  const { store } = fixture();
  const seed = store.createRun({ projects: ['api'], kind: 'full' });
  const code = { type: 'code', scanner: 'sast', ruleId: 'guard', title: 'Guard', impact: 'Access risk.', severity: 'important', path: 'src/auth.js', container: 'route:/login', occurrences: [{ path: 'src/auth.js', line: 2, evidence: 'missing guard' }] };
  store.reconcileProjectResult(seed.id, 'api', fullResult({ findings: [code], coverage: [{ scanner: 'sast', path: 'src', status: 'scanned' }] }));
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  const verify = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(verify.id, 'api', fullResult({ status: 'partial', coverage: [{ scanner: 'sast', path: '.', status: 'gap', reason: 'root scan incomplete' }, { scanner: 'sast', path: 'src', status: 'scanned' }] }));
  assert.equal(store.getFinding(finding.id).state, 'open');
});

test('same-line distinct occurrences remain distinct without storing source evidence', () => {
  const { db, store } = fixture();
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  const finding = { type: 'secret', ruleId: 'keys', title: 'Keys', impact: 'Exposure.', severity: 'urgent', path: 'src/config.js', container: 'module:config', occurrences: [{ path: 'src/config.js', line: 5, evidence: 'AKIA1111111111111111' }, { path: 'src/config.js', line: 5, evidence: 'AKIA2222222222222222' }] };
  store.reconcileProjectResult(run.id, 'api', fullResult({ findings: [finding] }));
  const item = store.listFindings({ project: 'api', includeSetAside: true })[0];
  assert.equal(item.occurrences.length, 2);
  const rows = db.prepare('SELECT evidence_hash, masked_evidence FROM security_finding_occurrences WHERE finding_id = ?').all(item.id);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.masked_evidence === '[redacted]'));
  assert.ok(rows.every((row) => !row.evidence_hash.includes('AKIA')));
});

test('regression of an exposed secret clears prior rotation confirmation', () => {
  const { store } = fixture();
  const first = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(first.id, 'api', fullResult({ findings: [secretFinding()] }));
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  const verify = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(verify.id, 'api', fullResult());
  store.recordRotation(finding.id, { actor: 'operator' });
  assert.equal(store.getFinding(finding.id).rotationConfirmed, true);
  const regression = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(regression.id, 'api', fullResult({ findings: [secretFinding(20)] }));
  assert.equal(store.getFinding(finding.id).state, 'regressed');
  assert.equal(store.getFinding(finding.id).rotationConfirmed, false);
});

test('a new secret digest clears rotation confirmation even while the finding stays open', () => {
  const { store } = fixture();
  const first = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(first.id, 'api', fullResult({ findings: [secretFinding()] }));
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  store.recordRotation(finding.id, { actor: 'operator' });
  assert.equal(store.getFinding(finding.id).state, 'open');
  assert.equal(store.getFinding(finding.id).rotationConfirmed, true);

  const replacement = { ...secretFinding(), occurrences: [{ path: 'src/config.js', line: 11, evidence: 'AKIA9999999999999999' }] };
  const second = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(second.id, 'api', fullResult({ findings: [replacement] }));
  const afterReplacement = store.getFinding(finding.id);
  assert.equal(afterReplacement.state, 'open');
  assert.equal(afterReplacement.rotationConfirmed, false);

  const third = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(third.id, 'api', fullResult({ findings: [replacement] }));
  assert.equal(store.getFinding(finding.id).rotationConfirmed, false);
});

test('the same secret digest keeps rotation confirmation across line movement', () => {
  const { store } = fixture();
  const first = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(first.id, 'api', fullResult({ findings: [secretFinding(10)] }));
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  store.recordRotation(finding.id, { actor: 'operator' });
  const second = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(second.id, 'api', fullResult({ findings: [secretFinding(99)] }));
  assert.equal(store.getFinding(finding.id).rotationConfirmed, true);
});

test('unrotated secret remains in the open dwell interval after code verification', () => {
  const { store, advance } = fixture();
  const first = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(first.id, 'api', fullResult({ findings: [secretFinding()] }));
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  advance(2_000);
  const verify = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(verify.id, 'api', fullResult());
  const codeVerified = store.getFinding(finding.id);
  assert.equal(codeVerified.state, 'verified-resolved');
  assert.ok(codeVerified.series[0].open_since);
  assert.equal(codeVerified.series[0].dwell_ms, 0);
  advance(3_000);
  store.recordRotation(finding.id, { actor: 'operator' });
  const fullyResolved = store.getFinding(finding.id);
  assert.equal(fullyResolved.rotationConfirmed, true);
  assert.equal(fullyResolved.series[0].open_since, null);
  assert.equal(fullyResolved.series[0].dwell_ms, 5_000);
});

test('ambient claims deduplicate commits and never resolve absence or create trends', () => {
  const { store } = fixture();
  const claim = store.claimAmbientRevision('api', 'abc123');
  assert.equal(claim.claimed, true);
  assert.equal(store.claimAmbientRevision('api', 'abc123').claimed, false);
  const run = store.createRun({ id: claim.runId, projects: ['api'], kind: 'ambient', profile: 'ambient', trigger: 'commit' });
  const finding = { type: 'secret', ruleId: 'ambient-key', title: 'Key', impact: 'Exposure.', severity: 'urgent', path: 'src/config.js', container: 'module:config', occurrences: [{ path: 'src/config.js', line: 1, evidence: 'AKIA1234567890123456' }] };
  store.reconcileProjectResult(run.id, 'api', { status: 'completed', introductionsOnly: true, coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }], findings: [finding] });
  const item = store.listFindings({ project: 'api', includeSetAside: true })[0];
  const later = store.createRun({ projects: ['api'], kind: 'ambient', profile: 'ambient', trigger: 'commit' });
  store.reconcileProjectResult(later.id, 'api', { status: 'completed', introductionsOnly: true, coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }], findings: [] });
  assert.equal(store.getFinding(item.id).state, 'open');
  assert.equal(store.getTrends({ baselineId: run.baselineId }).points.length, 0);
  assert.equal(store.finishAmbientRevision('api', 'abc123', claim.runId).finished, true);
});

test('ambient scanner revision metadata is preserved without becoming a numeric revision', () => {
  const { db, store } = fixture();
  const run = store.createRun({ projects: ['api'], kind: 'ambient', profile: 'ambient', trigger: 'commit' });
  store.reconcileProjectResult(run.id, 'api', {
    status: 'completed',
    introductionsOnly: true,
    revision: { commit: 'abc123', previousCommit: '0000000', mergeCommit: false, initialCommit: false },
    coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }],
    findings: [],
  });
  const row = db.prepare('SELECT revision, result_json FROM security_run_projects WHERE run_id = ?').get(run.id);
  assert.equal(row.revision, 1);
  assert.match(row.result_json, /"sourceRevision"/);
  assert.match(row.result_json, /"commit":"abc123"/);
});

test('secret introduction halt preference defaults off and persists', () => {
  const { store } = fixture();
  assert.deepEqual(store.getPreferences(), { haltOnSecretIntroduction: false, haltOnCostAutomationIntroduction: false });
  assert.deepEqual(store.updatePreferences({ haltOnSecretIntroduction: true }), { haltOnSecretIntroduction: true, haltOnCostAutomationIntroduction: false });
  assert.deepEqual(store.getPreferences(), { haltOnSecretIntroduction: true, haltOnCostAutomationIntroduction: false });
  assert.throws(() => store.updatePreferences({ haltOnSecretIntroduction: 'yes' }), /must be boolean/);
});

test('targeted run only resolves its target and triage remains reversible history', () => {
  const { store } = fixture();
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(run.id, 'api', fullResult({ findings: [secretFinding()] }));
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  store.triageFinding(finding.id, { kind: 'risk_accepted', reason: 'Compensating control exists.', actor: 'chris' });
  assert.equal(store.listFindings({ project: 'api' }).length, 0);
  assert.equal(store.listFindings({ project: 'api', includeSetAside: true }).length, 1);
  store.restoreFinding(finding.id, { actor: 'chris' });
  assert.equal(store.listFindings({ project: 'api' }).length, 1);

  const targeted = store.createRun({ projects: ['api'], kind: 'targeted', findingId: finding.id });
  store.reconcileProjectResult(targeted.id, 'api', fullResult({ coverage: [{ scanner: 'secrets', path: 'src/config.js', status: 'scanned' }] }));
  assert.equal(store.getFinding(finding.id).state, 'verified-resolved');
  assert.equal(store.getTrends({ baselineId: targeted.baseline.id }).points.some((p) => p.run_id === targeted.id), false);
});

test('targeted run reuses a multi-project baseline and keeps execution scope separate', () => {
  const { store } = fixture();
  const full = store.createRun({ projects: ['api', 'web'], kind: 'full' });
  store.reconcileProjectResult(full.id, 'api', fullResult({ findings: [secretFinding()] }));
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  const targeted = store.createRun({ projects: ['api'], kind: 'targeted', findingId: finding.id, baselineId: full.baseline.id, scope: { ...full.baseline.scope, paths: ['src/config.js'], rules: ['aws-access-key'] } });
  assert.equal(targeted.baselineId, full.baseline.id);
  assert.deepEqual(targeted.scope.projectIds, ['api']);
  assert.deepEqual(targeted.scope.paths, ['src/config.js']);
  assert.equal(store.listBaselines().length, 1);
});

test('plans, fixes, schedules, and approval receipts are persistent and scoped', () => {
  const { store, advance } = fixture();
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(run.id, 'api', fullResult({ findings: [secretFinding()] }));
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  const fix = store.createFix({ findingId: finding.id, type: 'secret', previewHash: 'p1', status: 'draft' });
  assert.equal(store.getFix(fix.id).previewHash, 'p1');
  assert.equal(Object.hasOwn(store.getFix(fix.id), 'payload_json'), false);
  assert.equal(store.updateFix(fix.id, { status: 'approved' }).status, 'approved');
  const plan = store.createPlan({ runId: run.id, baselineId: run.baseline.id, summary: 'Fix the saved key.', phases: [{ label: 'First', why: 'Reduce exposure.', steps: [{ n: 1, title: 'Rotate key', findings: [finding.id] }] }] });
  assert.match(store.buildPlanMarkdown(plan.id), /No score or grade/);
  const schedule = store.createSchedule({ baselineId: run.baseline.id, nextRunAt: '2026-09-12T00:00:01Z' });
  advance(2_000);
  assert.equal(store.claimDueSchedules({ at: '2026-09-12T00:00:02Z' }).length, 1);
  const receipt = store.issueApprovalReceipt({ findingId: finding.id, previewId: fix.id, previewHash: 'p1', scopeHash: 's1', actor: 'chris', expiresAt: '2026-09-13T00:00:00Z' });
  assert.equal(store.consumeApprovalReceipt(receipt.id, { executionId: 'q1', previewHash: 'p1', scopeHash: 's1' }).status, 'consumed');
  assert.throws(() => store.consumeApprovalReceipt(receipt.id, { executionId: 'q2', previewHash: 'p1', scopeHash: 's1' }), /expired or already used/);
  assert.equal(store.getSchedule(schedule.id).enabled, true);
});

test('plans and schedules reject missing baseline references', () => {
  const { store } = fixture();
  assert.throws(() => store.createSchedule({ baselineId: 'missing', nextRunAt: '2026-09-12T00:00:01Z' }), /baseline not found/);
  assert.throws(() => store.createPlan({ runId: 'missing', baselineId: 'missing' }), /run not found/);
});

test('plans can be listed and campaign status can be paused and resumed', () => {
  const { store } = fixture();
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  const plan = store.createPlan({ runId: run.id, baselineId: run.baseline.id, summary: 'Campaign', phases: [] });
  assert.deepEqual(store.listPlans({ baselineId: run.baseline.id }).map((item) => item.id), [plan.id]);
  assert.throws(() => store.setCampaignStatus(plan.id, 'paused'), /not an active campaign/);
  assert.equal(store.setCampaignStatus(plan.id, 'campaign').status, 'campaign');
  assert.equal(store.setCampaignStatus(plan.id, 'paused').status, 'paused');
  assert.equal(store.setCampaignStatus(plan.id, 'campaign').status, 'campaign');
  assert.throws(() => store.setCampaignStatus(plan.id, 'completed'), /invalid campaign status/);
});

test('finding identity excludes line while occurrence identity distinguishes line and evidence', () => {
  assert.equal(securityStoreInternals.findingIdentity('api', { type: 'code', ruleId: 'x', container: 'route:/login' }), securityStoreInternals.findingIdentity('api', { type: 'code', ruleId: 'x', container: 'route:/login', line: 4 }));
  assert.equal(securityStoreInternals.occurrenceIdentity('f', { path: 'a.js', line: 1, evidence: 'bad' }), securityStoreInternals.occurrenceIdentity('f', { path: 'a.js', line: 200, evidence: 'bad' }));
  assert.notEqual(securityStoreInternals.occurrenceIdentity('f', { path: 'a.js', line: 1, evidence: 'secret-a' }), securityStoreInternals.occurrenceIdentity('f', { path: 'a.js', line: 1, evidence: 'secret-b' }));
});

test('rotation preserves open source dwell and each baseline keeps its own elapsed interval', () => {
  const { store, db, advance } = fixture();
  try {
    const first = store.createRun({ projects: ['api'], profile: 'standard' });
    store.reconcileProjectResult(first.id, 'api', fullResult({ findings: [secretFinding()] }));
    const id = store.listFindings({ baselineId: first.baselineId })[0].id;
    advance(2000);
    const second = store.createRun({ projects: ['api'], profile: 'history', baselinePolicy: 'fork' });
    store.reconcileProjectResult(second.id, 'api', fullResult({ findings: [secretFinding()] }));
    const old = store.listFindings({ baselineId: first.baselineId })[0];
    const fresh = store.listFindings({ baselineId: second.baselineId })[0];
    assert.equal(old.recurrenceCount, 1);
    assert.equal(fresh.recurrenceCount, 1);
    assert.notEqual(old.firstSeenAt, fresh.firstSeenAt);
    assert.equal(store.getFinding(id, { baselineId: first.baselineId }).firstSeenAt, old.firstSeenAt);
    assert.equal(store.getFinding(id, { baselineId: 'unrelated' }), null);
    assert.deepEqual(fresh.history.map(event => event.runId), [second.id]);
    advance(1000);
    store.recordRotation(id);
    assert.ok(store.getFinding(id).series.every(series => series.open_since));
    advance(1000);
    const verify = store.createRun({ projects: ['api'], kind: 'targeted', findingId: id, baselineId: first.baselineId });
    store.reconcileProjectResult(verify.id, 'api', fullResult());
    advance(1000);
    store.recordRotation(id);
    const series = store.getFinding(id).series;
    assert.equal(series.find(item => item.baseline_id === first.baselineId).dwell_ms, 4000);
    assert.equal(series.find(item => item.baseline_id === first.baselineId).open_since, null);
    assert.equal(series.find(item => item.baseline_id === second.baselineId).dwell_ms, 0);
    assert.equal(series.find(item => item.baseline_id === second.baselineId).open_since, fresh.firstSeenAt);
  } finally { db.close(); }
});

test('ambient reintroduction reopens verified findings and emits one durable recurrence notification', () => {
  const { store, db, advance } = fixture();
  try {
    const first = store.createRun({ projects: ['api'], kind: 'ambient', profile: 'ambient' });
    store.reconcileProjectResult(first.id, 'api', fullResult({ findings: [secretFinding()] }));
    const id = store.listFindings({ baselineId: first.baselineId })[0].id;
    advance(1000);
    const verify = store.createRun({ projects: ['api'], kind: 'targeted', findingId: id, baselineId: first.baselineId });
    store.reconcileProjectResult(verify.id, 'api', fullResult());
    store.recordRotation(id);
    assert.equal(store.getFinding(id).state, 'verified-resolved');
    advance(1000);
    const again = store.createRun({ projects: ['api'], kind: 'ambient', profile: 'ambient' });
    const result = fullResult({ findings: [secretFinding()], introductionsOnly: true });
    store.reconcileProjectResult(again.id, 'api', result);
    store.reconcileProjectResult(again.id, 'api', result);
    const observed = store.getFinding(id);
    assert.equal(observed.state, 'regressed');
    assert.equal(observed.rotationConfirmed, false);
    assert.equal(observed.recurrenceCount, 2);
    assert.equal(store.listSecurityNotifications().filter(item => item.meta.runId === again.id).length, 1);
    advance(1000);
    const unchanged = store.createRun({ projects: ['api'], kind: 'ambient', profile: 'ambient' });
    store.reconcileProjectResult(unchanged.id, 'api', result);
    assert.equal(store.getFinding(id).state, 'regressed');
    assert.equal(store.getFinding(id).recurrenceCount, 2);
    assert.equal(store.listSecurityNotifications().filter(item => item.meta.runId === unchanged.id).length, 0);
  } finally { db.close(); }
});

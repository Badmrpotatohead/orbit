import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createSecurityStore } from '../src/security/store.js';

function fixture(path = ':memory:') {
  const db = new Database(path);
  const store = createSecurityStore(db);
  return { db, store };
}

function result(findings = []) {
  return { status: 'completed', findings, coverage: [{ scanner: 'sast', path: 'src', status: 'scanned' }], surfaces: [{ path: 'src', status: 'scanned' }] };
}

function codeFinding({ project = 'api', path = 'src/logger.js', container = 'function:report', ruleId = 'orbit.security.sensitive-console', scanner = 'sast', severity = 'important' } = {}) {
  return { project, type: 'code', scanner, ruleId, container, title: 'Sensitive diagnostic', impact: 'Logs may expose a credential.', severity, path, occurrences: [{ path, line: 2, evidence: 'masked' }], remediation: {} };
}

function run(store, projects, findings) {
  const created = store.createRun({ projects, kind: 'full', baselinePolicy: 'fork' });
  store.reconcileProjectResult(created.id, projects[0], result(findings));
  return created;
}

test('explicit not-problem suppression is scoped and inherited records remain reviewable', () => {
  const { db, store } = fixture();
  try {
    const sourceRun = run(store, ['api'], [codeFinding()]);
    const source = store.listFindings({ project: 'api', includeSetAside: true })[0];
    const triaged = store.triageFinding(source.id, { kind: 'not_problem', reason: 'This diagnostic is intentionally local.', actor: 'alex', suppressPattern: true });
    assert.equal(triaged.suppressionEligible, true);
    assert.equal(triaged.triage.patternSuppression.enabled, true);
    assert.equal(triaged.triage.patternSuppression.project, 'api');
    assert.equal(triaged.triage.patternSuppression.path, 'src/logger.js');
    assert.equal(triaged.triage.patternSuppression.ruleId, 'orbit.security.sensitive-console');
    assert.equal(triaged.triage.patternSuppression.scanner, 'sast');
    assert.equal(triaged.triage.inheritedFrom, null);
    const sourceDecision = triaged.triage.patternSuppression.sourceDecisionId;
    assert.ok(Number.isInteger(sourceDecision));

    run(store, ['api'], [codeFinding({ container: 'function:otherReport' })]);
    const inherited = store.listFindings({ project: 'api', includeSetAside: true }).find(item => item.container === 'function:otherReport');
    assert.equal(inherited.triage.kind, 'not_problem');
    assert.equal(inherited.triage.inheritedFrom, sourceDecision);
    assert.equal(inherited.triage.patternSuppression.id, triaged.triage.patternSuppression.id);
    assert.equal(inherited.state, 'open');
    assert.equal(store.listFindings({ project: 'api' }).some(item => item.id === inherited.id), false);
    assert.equal(store.getRun(sourceRun.id).status, 'completed');
  } finally { db.close(); }
});

test('suppression never crosses project, file, rule, or scanner scope', () => {
  const { db, store } = fixture();
  try {
    run(store, ['api'], [codeFinding()]);
    const source = store.listFindings({ project: 'api', includeSetAside: true })[0];
    store.triageFinding(source.id, { kind: 'not_problem', reason: 'Local diagnostic only.', actor: 'alex', suppressPattern: true });
    run(store, ['web'], [codeFinding({ project: 'web', container: 'function:webReport' })]);
    run(store, ['api'], [codeFinding({ path: 'src/other.js', container: 'function:otherFile' })]);
    run(store, ['api'], [codeFinding({ ruleId: 'orbit.security.eval', container: 'function:evalReport' })]);
    run(store, ['api'], [codeFinding({ scanner: 'deep', container: 'function:deepReport' })]);
    for (const item of store.listFindings({ includeSetAside: true })) {
      if (item.id === source.id) continue;
      assert.equal(item.triage, null, `unexpected inherited decision for ${item.project}/${item.path}/${item.ruleId}/${item.scanner}`);
    }
  } finally { db.close(); }
});

test('suppression eligibility rejects risk accepted, secrets, urgent, and route authorization findings', () => {
  const { db, store } = fixture();
  try {
    const findings = [
      { kind: 'risk_accepted', eligible: true, finding: codeFinding() },
      { kind: 'not_problem', eligible: false, finding: { ...codeFinding({ severity: 'urgent', container: 'function:urgent' }) } },
      { kind: 'not_problem', eligible: false, finding: { ...codeFinding({ ruleId: 'orbit.security.authorization.route', container: 'route:GET /admin' }) } },
      { kind: 'not_problem', eligible: false, finding: { type: 'secret', scanner: 'secrets', ruleId: 'github-pat', container: 'module:config', title: 'Saved key', impact: 'Credential exposure.', severity: 'urgent', path: 'src/config.js', occurrences: [{ path: 'src/config.js', line: 1, evidence: 'masked' }], remediation: {} } },
    ];
    for (const { kind, eligible, finding } of findings) {
      run(store, ['api'], [finding]);
      const row = store.listFindings({ project: 'api', includeSetAside: true }).find(item => item.path === finding.path && item.ruleId === finding.ruleId && item.type === finding.type && item.container === finding.container);
      assert.equal(row.suppressionEligible, eligible);
      assert.throws(() => store.triageFinding(row.id, { kind, reason: 'Review this finding separately.', actor: 'alex', suppressPattern: true }), error => error.code === 'SUPPRESSION_NOT_ELIGIBLE' && error.status === 400);
    }
  } finally { db.close(); }
});

test('restoring an inherited finding records an exclusion and does not immediately re-inherit it', () => {
  const { db, store } = fixture();
  try {
    run(store, ['api'], [codeFinding()]);
    const source = store.listFindings({ project: 'api', includeSetAside: true })[0];
    const sourceDecision = store.triageFinding(source.id, { kind: 'not_problem', reason: 'Known diagnostic.', actor: 'alex', suppressPattern: true });
    run(store, ['api'], [codeFinding({ container: 'function:second' })]);
    const inherited = store.listFindings({ project: 'api', includeSetAside: true }).find(item => item.container === 'function:second');
    const policyId = inherited.triage.patternSuppression.id;
    store.restoreFinding(inherited.id, { actor: 'alex' });
    assert.equal(store.getFinding(inherited.id).triage, null);
    run(store, ['api'], [codeFinding({ container: 'function:second' })]);
    assert.equal(store.getFinding(inherited.id).triage, null);
    const exclusion = db.prepare('SELECT * FROM security_pattern_suppression_exclusions WHERE finding_id = ? AND suppression_id = ?').get(inherited.id, policyId);
    assert.ok(exclusion);
    assert.equal(sourceDecision.triage.patternSuppression.enabled, true);
  } finally { db.close(); }
});

test('disabling a source policy persists disabled state and stops future inheritance', () => {
  const { db, store } = fixture();
  try {
    run(store, ['api'], [codeFinding()]);
    const source = store.listFindings({ project: 'api', includeSetAside: true })[0];
    const triaged = store.triageFinding(source.id, { kind: 'not_problem', reason: 'Known diagnostic.', actor: 'alex', suppressPattern: true });
    const disabled = store.disablePatternSuppression(source.id, { actor: 'casey' });
    assert.equal(disabled.id, source.id);
    assert.equal(disabled.patternSuppression.id, triaged.triage.patternSuppression.id);
    assert.equal(disabled.patternSuppression.enabled, false);
    const sourceAfter = store.getFinding(source.id);
    assert.equal(sourceAfter.patternSuppression.enabled, false);
    assert.equal(sourceAfter.triage.suppressPattern, false);
    run(store, ['api'], [codeFinding({ container: 'function:newReport' })]);
    const future = store.listFindings({ project: 'api', includeSetAside: true }).find(item => item.container === 'function:newReport');
    assert.equal(future.triage, null);
    assert.throws(() => store.disablePatternSuppression('missing', { actor: 'casey' }), error => error.code === 'FINDING_NOT_FOUND' && error.status === 404);
  } finally { db.close(); }
});

test('suppression policy, source decision, and disabled state survive SQLite reopen', async () => {
  const directory = await mkdtemp('/tmp/orbit-security-suppression-');
  const file = join(directory, 'security.sqlite');
  try {
    let fixtureState = fixture(file);
    run(fixtureState.store, ['api'], [codeFinding()]);
    const source = fixtureState.store.listFindings({ project: 'api', includeSetAside: true })[0];
    fixtureState.store.triageFinding(source.id, { kind: 'not_problem', reason: 'Persisted local decision.', actor: 'alex', suppressPattern: true });
    fixtureState.store.disablePatternSuppression(source.id, { actor: 'casey' });
    fixtureState.db.close();
    fixtureState = fixture(file);
    const restored = fixtureState.store.getFinding(source.id);
    assert.equal(restored.patternSuppression.enabled, false);
    assert.equal(restored.triage.patternSuppression.sourceDecisionId > 0, true);
    assert.equal(restored.triage.patternSuppression.actor, 'alex');
    fixtureState.db.close();
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('restoring a source disables its policy and later opt-in preserves the old decision audit', () => {
  const { db, store } = fixture();
  try {
    run(store, ['api'], [codeFinding()]);
    const source = store.listFindings({ project: 'api', includeSetAside: true })[0];
    const first = store.triageFinding(source.id, { kind: 'not_problem', reason: 'First explicit decision.', actor: 'alex', suppressPattern: true });
    const firstPolicy = first.triage.patternSuppression;
    run(store, ['api'], [codeFinding({ container: 'function:inherited' })]);
    const inherited = store.listFindings({ project: 'api', includeSetAside: true }).find(item => item.container === 'function:inherited');
    const oldInheritedFrom = inherited.triage.inheritedFrom;
    store.restoreFinding(source.id, { actor: 'casey' });
    assert.equal(store.getFinding(source.id).patternSuppression.enabled, false);
    const second = store.triageFinding(source.id, { kind: 'not_problem', reason: 'Second explicit decision.', actor: 'drew', suppressPattern: true });
    assert.notEqual(second.triage.patternSuppression.id, firstPolicy.id);
    assert.equal(second.triage.patternSuppression.actor, 'drew');
    assert.equal(store.getFinding(inherited.id).triage.inheritedFrom, oldInheritedFrom);
    assert.equal(store.getFinding(inherited.id).triage.patternSuppression.id, firstPolicy.id);
    assert.equal(store.getFinding(inherited.id).triage.patternSuppression.enabled, false);
    run(store, ['api'], [codeFinding({ container: 'function:later' })]);
    const later = store.listFindings({ project: 'api', includeSetAside: true }).find(item => item.container === 'function:later');
    assert.equal(later.triage.inheritedFrom, second.triage.patternSuppression.sourceDecisionId);
  } finally { db.close(); }
});

test('real route-surface findings cannot opt into future suppression', () => {
  const { db, store } = fixture();
  try {
    run(store, ['api'], [codeFinding({ scanner: 'surfaces', ruleId: 'orbit.security.authorization.route', container: 'route:GET /admin' })]);
    const route = store.listFindings({ project: 'api', includeSetAside: true })[0];
    assert.equal(route.suppressionEligible, false);
    assert.throws(() => store.triageFinding(route.id, { kind: 'not_problem', reason: 'Review this route independently.', actor: 'alex', suppressPattern: true }), error => error.code === 'SUPPRESSION_NOT_ELIGIBLE' && error.status === 400);
  } finally { db.close(); }
});

test('an inherited finding that escalates to urgent returns to normal review', () => {
  const { db, store } = fixture();
  try {
    run(store, ['api'], [codeFinding({ ruleId: 'orbit.security.eval', container: 'function:report' })]);
    const source = store.listFindings({ project: 'api', includeSetAside: true })[0];
    store.triageFinding(source.id, { kind: 'not_problem', reason: 'Known local diagnostic.', actor: 'alex', suppressPattern: true });
    run(store, ['api'], [codeFinding({ ruleId: 'orbit.security.eval', container: 'function:other' })]);
    const inherited = store.listFindings({ project: 'api', includeSetAside: true }).find(item => item.container === 'function:other');
    assert.equal(inherited.triage.inheritedFrom > 0, true);
    run(store, ['api'], [codeFinding({ ruleId: 'orbit.security.eval', container: 'function:other', severity: 'urgent' })]);
    const escalated = store.getFinding(inherited.id);
    assert.equal(escalated.severity, 'urgent');
    assert.equal(escalated.suppressionEligible, false);
    assert.equal(escalated.triage, null);
    assert.equal(store.listFindings({ project: 'api' }).some(item => item.id === inherited.id), true);
  } finally { db.close(); }
});

test('a restored inherited child stays visible after the source policy is re-enabled', () => {
  const { db, store } = fixture();
  try {
    run(store, ['api'], [codeFinding()]);
    const source = store.listFindings({ project: 'api', includeSetAside: true })[0];
    store.triageFinding(source.id, { kind: 'not_problem', reason: 'Known local diagnostic.', actor: 'alex', suppressPattern: true });
    run(store, ['api'], [codeFinding({ container: 'function:child' })]);
    const child = store.listFindings({ project: 'api', includeSetAside: true }).find(item => item.container === 'function:child');
    store.restoreFinding(child.id, { actor: 'casey' });
    store.restoreFinding(source.id, { actor: 'casey' });
    store.triageFinding(source.id, { kind: 'not_problem', reason: 'Re-enabled after review.', actor: 'drew', suppressPattern: true });
    assert.equal(store.getFinding(child.id).triage, null);
    assert.equal(store.listFindings({ project: 'api' }).some(item => item.id === child.id), true);
  } finally { db.close(); }
});

test('legacy suppress_pattern triage flags remain inert without a policy row', () => {
  const { db, store } = fixture();
  try {
    run(store, ['api'], [codeFinding()]);
    const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
    db.prepare(`INSERT INTO security_triage (finding_id, kind, reason, actor, suppress_pattern, created_at)
      VALUES (?, 'risk_accepted', 'Legacy record', 'legacy', 1, ?)`).run(finding.id, new Date().toISOString());
    const loaded = store.getFinding(finding.id);
    assert.equal(loaded.patternSuppression, null);
    assert.equal(loaded.triage.suppressPattern, false);
    assert.equal(loaded.triage.patternSuppression, null);
  } finally { db.close(); }
});

test('an inherited identity returns to review when its path or scanner scope changes', () => {
  const { db, store } = fixture();
  try {
    run(store, ['api'], [codeFinding()]);
    const source = store.listFindings({ project: 'api', includeSetAside: true })[0];
    store.triageFinding(source.id, { kind: 'not_problem', reason: 'Known local diagnostic.', actor: 'alex', suppressPattern: true });
    run(store, ['api'], [
      codeFinding({ container: 'function:path-shift' }),
      codeFinding({ container: 'function:scanner-shift' }),
    ]);
    const inherited = store.listFindings({ project: 'api', includeSetAside: true });
    const pathShift = inherited.find(item => item.container === 'function:path-shift');
    const scannerShift = inherited.find(item => item.container === 'function:scanner-shift');
    assert.equal(pathShift.triage.inheritedFrom > 0, true);
    assert.equal(scannerShift.triage.inheritedFrom > 0, true);
    run(store, ['api'], [
      codeFinding({ container: 'function:path-shift', path: 'src/other.js' }),
      codeFinding({ container: 'function:scanner-shift', scanner: 'deep' }),
    ]);
    assert.equal(store.getFinding(pathShift.id).triage, null);
    assert.equal(store.getFinding(scannerShift.id).triage, null);
    assert.equal(store.listFindings({ project: 'api' }).some(item => item.id === pathShift.id), true);
    assert.equal(store.listFindings({ project: 'api' }).some(item => item.id === scannerShift.id), true);
  } finally { db.close(); }
});

test('a previously known untriaged identity is not retroactively inherited on a new baseline', () => {
  const { db, store } = fixture();
  try {
    const original = run(store, ['api'], [codeFinding({ container: 'function:old' })]);
    const old = store.listFindings({ project: 'api', includeSetAside: true })[0];
    assert.equal(old.triage, null);
    const source = run(store, ['api'], [codeFinding({ container: 'function:source' })]);
    const sourceFinding = store.listFindings({ project: 'api', includeSetAside: true }).find(item => item.container === 'function:source');
    store.triageFinding(sourceFinding.id, { kind: 'not_problem', reason: 'Only this pattern is accepted.', actor: 'alex', suppressPattern: true });
    const newBaseline = store.createRun({ projects: ['api'], kind: 'full', baselinePolicy: 'fork' });
    store.reconcileProjectResult(newBaseline.id, 'api', result([codeFinding({ container: 'function:old' })]));
    const current = store.getFinding(old.id, { baselineId: newBaseline.baselineId });
    assert.equal(current.triage, null);
    assert.equal(store.getFinding(sourceFinding.id).triage.patternSuppression.enabled, true);
    assert.equal(store.getRun(original.id).status, 'completed');
    assert.equal(store.getRun(source.id).status, 'completed');
  } finally { db.close(); }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { createSecurityStore } from '../src/security/store.js';
import { createSecurityService } from '../src/security/service.js';
import { createSecurityFixService } from '../src/security/fixes.js';
import { buildSupportedPatch, recurrenceCount } from '../src/security/patches.js';
import { scanSecrets } from '../src/security/scanners.js';

function secretFinding() {
  return { type: 'secret', scanner: 'secrets', ruleId: 'key', container: 'module:config', title: 'Saved key', impact: 'The key can be reused.', severity: 'urgent', path: 'src/config.js', occurrences: [{ path: 'src/config.js', line: 2, evidence: 'masked' }] };
}

function codeFinding(ruleId, path) {
  return { type: 'code', scanner: 'sast', ruleId, container: `function:${ruleId}`, title: `Unsafe ${ruleId}`, impact: 'The control can be bypassed.', severity: 'important', path, occurrences: [{ path, line: 2, evidence: 'masked' }] };
}

function fakePreview(store, findingId, id, previewHash = `hash-${id}`) {
  const baselineId = store.getFinding(findingId)?.baselineId || null;
  return store.createFix({ id, findingId, baselineId, project: 'api', type: 'code', status: 'preview', title: 'Reviewed change', previewHash, preview: { before: 'masked', after: 'masked' }, expectedFiles: [], beforeFiles: {}, baseCommit: 'fixture', description: 'Review', steps: [], failureCondition: 'stop' });
}

function fixture() {
  const db = new Database(':memory:');
  const store = createSecurityStore(db, { idFactory: (() => { let n = 0; return () => `campaign-${++n}`; })() });
  const service = createSecurityService({
    store,
    scanProject: async () => ({ status: 'completed', findings: [], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] }),
    resolveProject: async () => ({ path: process.cwd() }),
    getProjects: () => ({ api: { name: 'API', path: process.cwd() } }),
    getKnownSecrets: async () => ({ status: 'ready', entries: [] }),
    queueFix: async () => ({ success: false }),
    approveQueueRow: async () => ({ ok: false }),
  });
  return { db, store, service };
}

test('campaign start expands secret work into Orbit code and user rotation steps', async (t) => {
  const { db, store, service } = fixture();
  t.after(() => { void service.dispose(); db.close(); });
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(run.id, 'api', { status: 'completed', findings: [secretFinding()], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] });
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  const plan = service.createPlan({ runId: run.id });
  assert.equal(plan.steps.length, 1, 'draft remains compact and reviewable');
  const campaign = service.startCampaign(plan.id);
  assert.equal(campaign.status, 'campaign');
  assert.deepEqual(campaign.steps.map((step) => step.kind), ['secret-code', 'rotation']);
  assert.equal(campaign.steps[1].who, 'Only you');
  assert.equal(campaign.steps[1].userAction, 'confirm-rotation');
  assert.equal(campaign.steps[1].dependsOn, campaign.steps[0].n);
  const rotation = await service.campaignStep(plan.id, campaign.steps[1].n);
  assert.equal(rotation.action, undefined);
  assert.equal(rotation.step.status, 'pending');
  assert.equal(finding.project, 'api');
  assert.equal(typeof service.finding(finding.id).recurrenceCount, 'number');
});

test('rotation campaign action requires verified code and then starts targeted verification', async (t) => {
  const { db, store, service } = fixture();
  t.after(() => { void service.dispose(); db.close(); });
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(run.id, 'api', { status: 'completed', findings: [secretFinding()], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] });
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  const plan = service.createPlan({ runId: run.id });
  const campaign = service.startCampaign(plan.id);
  await assert.rejects(service.confirmCampaignRotation(plan.id, campaign.steps[1].n), { code: 'campaign_dependency_pending' });
  const verification = await service.verify(finding.id);
  await service.waitForRun(verification.id);
  const result = await service.confirmCampaignRotation(plan.id, campaign.steps[1].n);
  assert.equal(result.run.kind, 'targeted');
  await service.waitForRun(result.run.id);
  assert.equal(service.getPlan(plan.id).steps.at(-1).status, 'confirmed');
  assert.equal(service.finding(finding.id).rotationConfirmed, true);
});

test('supported patches reject arbitrary scanner replacement text and never guess auth changes', () => {
  const finding = { type: 'secret', remediation: { supportedPatch: { kind: 'replacement', path: 'src/config.js', before: 'TOKEN=old', after: 'TOKEN=$TOKEN_FROM_ENV' } } };
  assert.equal(buildSupportedPatch('prefix\nTOKEN=old\nsuffix', finding), null);
  assert.equal(buildSupportedPatch('TOKEN=old\nTOKEN=old', finding), null);
  assert.equal(buildSupportedPatch('requireAuth(user)', { type: 'code', remediation: {} }), null);
});

test('explicit innerHTML transform is bounded to a direct assignment', () => {
  const finding = { type: 'code', path: 'src/view.js', occurrences: [{ path: 'src/view.js', line: 1 }], remediation: { supportedTransform: 'innerHTML-to-textContent' } };
  const patch = buildSupportedPatch('element.innerHTML = value;', finding);
  assert.equal(patch.after, 'textContent');
  assert.equal(Object.hasOwn(patch, 'content'), false);
  assert.match(patch.failure, /trusted markup/);
  assert.equal(buildSupportedPatch('element.innerHTML = value;\nother.innerHTML = value;', finding), null);
  assert.equal(buildSupportedPatch('element.innerHTML = value;', { ...finding, occurrences: [] }), null);
  assert.equal(buildSupportedPatch('/* express() */\nconst token = "ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";', { type: 'secret', path: 'src/server.js', occurrences: [{ path: 'src/server.js', line: 2 }] }), null);
});

test('mechanical console cleanup removes one standalone sensitive identifier statement only', () => {
  const finding = { type: 'code', path: 'src/server.js', occurrences: [{ path: 'src/server.js', line: 2 }], remediation: { mechanical: true, risk: 'low', supportedTransform: 'remove-sensitive-console' } };
  const source = 'function report(token) {\n  console.log(token);\n  return token.length;\n}\n';
  const patch = buildSupportedPatch(source, finding);
  assert.equal(patch.source, 'typescript-mechanical-sensitive-console-template');
  assert.equal(patch.after, '');
  assert.equal(Object.hasOwn(patch, 'content'), false);
  assert.equal(buildSupportedPatch('if (enabled)\n  console.log(token);\n  doWork();\n', finding), null);
  assert.equal(buildSupportedPatch('console.log(token);\nconsole.debug(token);\n', finding), null);
  assert.equal(buildSupportedPatch('console.log(getToken());\n', finding), null);
  assert.equal(buildSupportedPatch('console.log(token, user);\n', finding), null);
});

test('real secret scanner finding produces a bounded TypeScript server patch preview', async (t) => {
  const root = await mkdtemp('/tmp/orbit-security-patch-');
  await mkdir(join(root, 'src'));
  const token = 'ghp_' + 'aB3dE5fG7hI9jK2mN4pQ6rS8tU0vW1xYzA'.repeat(2).slice(0, 36);
  await writeFile(join(root, 'src/server.js'), `import express from 'express';\nconst token = "${token}";\nexport const app = express();\n`);
  const git = (args) => execFileSync('git', ['-c', 'core.hooksPath=.git/isolated-fixture-hooks', ...args], { cwd: root, stdio: 'pipe' }).toString();
  git(['init', '-q']); git(['config', 'core.hooksPath', '.git/isolated-fixture-hooks']); git(['add', '.']); git(['-c', 'user.name=Security Test', '-c', 'user.email=security@example.invalid', 'commit', '-qm', 'fixture']);
  const scanned = await scanSecrets({ root });
  const scannedFinding = scanned.findings.find(finding => finding.type === 'secret');
  assert.ok(scannedFinding, 'scanner must supply the source finding');
  const db = new Database(':memory:');
  const store = createSecurityStore(db);
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(run.id, 'api', { status: 'completed', findings: [scannedFinding], coverage: scanned.coverage });
  const service = createSecurityService({
    store, scanProject: async () => ({ status: 'completed', findings: [], coverage: [] }),
    resolveProject: async () => ({ path: root }), getProjects: () => ({ api: { path: root } }),
    getKnownSecrets: async () => ({ status: 'ready', entries: [] }),
  });
  t.after(async () => { await service.dispose(); db.close(); await rm(root, { recursive: true, force: true }); });
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  const preview = await service.fixes.preview(finding.id);
  assert.equal(preview.previewKind, 'supported-replacement');
  assert.match(preview.preview.after, /process\.env\.ORBIT_TOKEN/);
  assert.match(preview.steps.join('\n'), /ORBIT_TOKEN/);
  assert.match(preview.steps.join('\n'), /rotate/i);
  assert.ok(!JSON.stringify(preview).includes(token));
});

test('real scanProject code finding produces a bound preview and task while raw approval is refused', async (t) => {
  const root = await mkdtemp('/tmp/orbit-security-sast-patch-');
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/view.js'), 'export function render(element, value) {\n  element.innerHTML = value;\n}\n');
  const git = (args) => execFileSync('git', ['-c', 'core.hooksPath=.git/isolated-fixture-hooks', ...args], { cwd: root, stdio: 'pipe' }).toString();
  git(['init', '-q']); git(['config', 'core.hooksPath', '.git/isolated-fixture-hooks']); git(['add', '.']); git(['-c', 'user.name=Security Test', '-c', 'user.email=security@example.invalid', 'commit', '-qm', 'fixture']);
  const runCommand = async ({ command, args }) => {
    if (command !== 'semgrep') return { code: 0, stdout: '' };
    if (args[0] === '--version') return { code: 0, stdout: '1.0.0' };
    const materialized = args.at(-1);
    const path = `${materialized}/src/view.js`;
    return { code: 0, stdout: JSON.stringify({ results: [{ check_id: 'orbit.security.innerhtml', path, start: { line: 2 }, extra: { message: 'Review HTML insertion.', lines: 'element.innerHTML = value;', severity: 'WARNING' } }], paths: { scanned: [path] } }) };
  };
  const scanned = await (await import('../src/security/scanners.js')).scanProject({ project: { path: root }, root, runCommand });
  const scannedFinding = scanned.findings.find(finding => finding.ruleId === 'orbit.security.innerhtml');
  assert.ok(scannedFinding?.remediation?.supportedTransform, 'Semgrep normalization must preserve the supported transform marker');
  const db = new Database(':memory:'); const store = createSecurityStore(db);
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(run.id, 'api', { status: scanned.status, findings: scanned.findings, coverage: scanned.coverage, surfaces: scanned.surfaces });
  const { resolveExpectedOutcomeAssignment } = await import('../src/queue.js');
  const queue = new Map();
  const service = createSecurityService({ store, scanProject: async () => ({ status: 'completed', findings: [], coverage: [] }), resolveProject: async () => ({ path: root }), getProjects: () => ({ api: { path: root } }), getKnownSecrets: async () => ({ status: 'ready', entries: [] }), queueFix: async input => { const id = queue.size + 1; const outcome = resolveExpectedOutcomeAssignment(input.content, { metadata: input.metadata }); queue.set(id, { id, status: 'pending_approval', ...input, expected_outcome: outcome.expectedOutcome, outcome_paths: outcome.serializedOutcomePaths }); return { success: true, id }; }, approveQueueRow: async () => ({ ok: true }), getQueueRow: async id => queue.get(id) });
  t.after(async () => { await service.dispose(); db.close(); await rm(root, { recursive: true, force: true }); });
  const finding = store.listFindings({ project: 'api', includeSetAside: true }).find(item => item.ruleId === 'orbit.security.innerhtml');
  const preview = await service.fixes.preview(finding.id);
  assert.equal(preview.previewKind, 'supported-replacement');
  assert.equal(preview.preview.after, 'textContent');
  assert.match(preview.failureCondition, /trusted markup/);
  assert.deepEqual(preview.expectedFiles, ['src/view.js']);
  await assert.rejects(service.fixes.approve(preview.id, { previewHash: preview.previewHash }), { code: 'automated_approval_not_permitted' });
  assert.equal(queue.size, 0);
  await service.fixes.stage(preview.id, { previewHash: preview.previewHash });
  const approved = await service.fixes.get(preview.id);
  assert.equal(approved.status, 'queued');
  const payload = [...queue.values()][0];
  assert.match(payload.content, /textContent/);
  assert.match(payload.content, /trusted markup/);
  assert.equal(payload.metadata.security.expectedFiles[0], 'src/view.js');
  assert.equal(payload.metadata.security.findingId, finding.id);
  assert.equal(payload.metadata.security.previewHash, preview.previewHash);
  assert.match(payload.content, /FAILURE CONDITIONS/);
});

test('real normalized sensitive-console finding produces a bounded cleanup preview', async (t) => {
  const root = await mkdtemp('/tmp/orbit-security-console-patch-');
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/server.js'), 'export function report(token) {\n  console.log(token);\n  return token.length;\n}\n');
  const git = (args) => execFileSync('git', ['-c', 'core.hooksPath=.git/isolated-fixture-hooks', ...args], { cwd: root, stdio: 'pipe' }).toString();
  git(['init', '-q']); git(['config', 'core.hooksPath', '.git/isolated-fixture-hooks']); git(['add', '.']); git(['-c', 'user.name=Security Test', '-c', 'user.email=security@example.invalid', 'commit', '-qm', 'fixture']);
  const runCommand = async ({ command, args }) => {
    if (command !== 'semgrep') return { code: 0, stdout: '' };
    if (args[0] === '--version') return { code: 0, stdout: '1.0.0' };
    const materialized = args.at(-1);
    const path = `${materialized}/src/server.js`;
    return { code: 0, stdout: JSON.stringify({ results: [{ check_id: 'orbit.security.sensitive-console', path, start: { line: 2 }, extra: { message: 'Do not write credential-like values to console logs.', lines: 'console.log(token);', severity: 'WARNING' } }], paths: { scanned: [path] } }) };
  };
  const scanned = await (await import('../src/security/scanners.js')).scanProject({ project: { path: root }, root, runCommand });
  const scannedFinding = scanned.findings.find(finding => finding.ruleId === 'orbit.security.sensitive-console');
  assert.equal(scannedFinding?.remediation?.supportedTransform, 'remove-sensitive-console');
  assert.equal(scannedFinding?.remediation?.mechanical, true);
  const db = new Database(':memory:'); const store = createSecurityStore(db);
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(run.id, 'api', { status: scanned.status, findings: scanned.findings, coverage: scanned.coverage, surfaces: scanned.surfaces });
  const service = createSecurityService({ store, scanProject: async () => ({ status: 'completed', findings: [], coverage: [] }), resolveProject: async () => ({ path: root }), getProjects: () => ({ api: { path: root } }), getKnownSecrets: async () => ({ status: 'ready', entries: [] }) });
  t.after(async () => { await service.dispose(); db.close(); await rm(root, { recursive: true, force: true }); });
  const finding = store.listFindings({ project: 'api', includeSetAside: true }).find(item => item.ruleId === 'orbit.security.sensitive-console');
  const preview = await service.fixes.preview(finding.id);
  assert.equal(preview.previewKind, 'supported-replacement');
  assert.equal(preview.preview.after, '');
  assert.match(preview.preview.before, /console\.log\(token\)/);
  assert.match(preview.steps.join('\n'), /log access|retention/i);
  assert.match(service.fixes.promptFor(preview), /standalone statement removed/);
});

test('plan adds a grouped fourth quick-cleanup phase while retaining individual steps', async (t) => {
  const { db, store, service } = fixture();
  t.after(() => { void service.dispose(); db.close(); });
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  const cleanup = (path, line) => ({ type: 'code', scanner: 'sast', ruleId: 'orbit.security.sensitive-console', container: `function:${path}`, title: 'Sensitive console output', impact: 'Logs may expose a credential.', severity: 'important', path, occurrences: [{ path, line, evidence: 'console.log(token)' }], remediation: { mechanical: true, risk: 'low', supportedTransform: 'remove-sensitive-console' } });
  const cve = { type: 'cve', scanner: 'dependencies', ruleId: 'npm:demo', container: 'demo', title: 'Update demo', impact: 'An advisory affects this dependency.', severity: 'important', path: 'package-lock.json', occurrences: [{ path: 'package-lock.json', line: 1, evidence: 'masked' }], remediation: {} };
  store.reconcileProjectResult(run.id, 'api', { status: 'completed', findings: [secretFinding(), cve, codeFinding('orbit.security.eval', 'src/auth.js'), cleanup('src/a.js', 2), cleanup('src/b.js', 2)], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] });
  const plan = service.createPlan({ runId: run.id });
  assert.deepEqual(plan.phases.map(phase => phase.label), ['First — remove saved credentials', 'Then — update affected dependencies', 'Then — careful changes, one at a time', 'Last — quick cleanups']);
  const quick = plan.phases.at(-1).steps;
  assert.equal(quick.length, 2);
  assert.equal(new Set(quick.map(step => step.batch.id)).size, 1);
  assert.equal(quick[0].batch.count, 2);
  assert.equal(quick[0].batch.approval, 'one scoped approval per fix');
  assert.deepEqual(new Set(quick[0].relatedFindingIds), new Set(quick.flatMap(step => step.findings)));
  assert.ok(plan.phases[2].steps.every(step => step.kind === 'code'));
});

test('recurrence QA is tied to observed lifecycle events, not occurrence line count', () => {
  const history = [
    { reason: 'finding introduced by scan' },
    { reason: 'finding disappeared from scan' },
    { to: 'regressed' },
    { to_state: 'regressed' },
  ];
  assert.equal(recurrenceCount({ history }), 3);
  assert.equal(recurrenceCount({ occurrences: [{}, {}, {}], history: [] }), 0);
  const fixes = createSecurityFixService({ store: { getFinding: () => null }, resolveProject: () => null });
  assert.match(fixes.promptFor({ title: 'Recurring', findingId: 'f', baseCommit: 'abc', expectedFiles: ['x'], beforeFiles: {}, reviewEvidence: {}, description: 'Review', steps: [], preview: { after: null }, failureCondition: 'stop', qaStressTestRequired: true, recurrenceCount: 3 }), /existing QA capability/);
});

test('project scans receive scoped Vault matching state without serializing entries', async (t) => {
  const { db, store } = fixture();
  t.after(() => db.close());
  let requested; let received;
  const service = createSecurityService({
    store,
    scanProject: async (input) => { received = input.knownSecretsResult; return { status: 'completed', findings: [], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] }; },
    resolveProject: async () => ({ path: process.cwd() }),
    getProjects: () => ({ api: { path: process.cwd() } }),
    getKnownSecrets: async (input) => { requested = input; return { status: 'ready', entries: [{ id: 'vault-id', value: 'secret-value-1234', provider: 'Vault' }] }; },
  });
  t.after(() => service.dispose());
  const run = await service.start({ projects: ['api'] });
  await service.waitForRun(run.id);
  assert.deepEqual(requested, { project: 'api' });
  assert.equal(received.entries[0].id, 'vault-id');
  assert.equal(JSON.stringify(store.getRun(run.id)).includes('secret-value-1234'), false);
});

test('scheduled scans with an old engine revision pause and leave a durable notice', async (t) => {
  const { db, store, service } = fixture();
  t.after(() => { void service.dispose(); db.close(); });
  const oldRun = store.createRun({ projects: ['api'], profile: 'standard', depth: 'working-tree', scope: { engineRevision: 'security-v1' } });
  const oldBaseline = store.getBaseline(oldRun.baselineId);
  const schedule = store.createSchedule({ baselineId: oldBaseline.id, nextRunAt: new Date(Date.now() - 1000).toISOString() });
  await service.tick();
  assert.equal(store.getSchedule(schedule.id).enabled, false);
  const notice = store.listSecurityNotifications({}).find(item => item.meta?.project === 'api');
  assert.match(notice.message, /fresh scan and recreate the schedule/);
});

test('campaign approval refuses missing native authority before preview and campaign checks', async (t) => {
  const { db, store, service } = fixture();
  t.after(() => { void service.dispose(); db.close(); });
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(run.id, 'api', { status: 'completed', findings: [secretFinding()], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] });
  const finding = store.listFindings({ project: 'api', includeSetAside: true })[0];
  const plan = service.startCampaign(service.createPlan({ runId: run.id }).id);
  const codeStep = plan.steps.find(step => step.kind === 'secret-code');
  const fix = fakePreview(store, finding.id, 'bound-preview');
  store.updatePlanStep(plan.id, codeStep.n, { fixId: fix.id, status: 'preview' });
  await assert.rejects(service.approveCampaignStep(plan.id, codeStep.n, {}), { code: 'automated_approval_not_permitted' });
  service.pauseCampaign(plan.id);
  await assert.rejects(service.approveCampaignStep(plan.id, codeStep.n, { previewHash: fix.previewHash }), { code: 'automated_approval_not_permitted' });
});

test('campaign approval rejects a preview bound to another step', async (t) => {
  const { db, store, service } = fixture();
  t.after(() => { void service.dispose(); db.close(); });
  const run = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(run.id, 'api', { status: 'completed', findings: [codeFinding('auth-a', 'src/a.js'), codeFinding('auth-b', 'src/b.js')], coverage: [{ scanner: 'sast', path: '.', status: 'scanned' }] });
  const findings = store.listFindings({ project: 'api', includeSetAside: true }).sort((a, b) => a.path.localeCompare(b.path));
  const plan = service.startCampaign(service.createPlan({ runId: run.id }).id);
  const first = plan.steps.find(step => step.findingId === findings[0].id);
  const second = plan.steps.find(step => step.findingId === findings[1].id);
  const fix = fakePreview(store, findings[0].id, 'wrong-step');
  fakePreview(store, findings[0].id, 'newer-preview');
  store.updatePlanStep(plan.id, first.n, { fixId: fix.id, status: 'preview' });
  assert.equal((await service.campaignStep(plan.id, first.n)).fix.id, fix.id, 'step DTO uses its bound preview, not the latest finding fix');
  store.updatePlanStep(plan.id, second.n, { fixId: fix.id, status: 'preview' });
  await assert.rejects(service.approveCampaignStep(plan.id, second.n, { previewHash: fix.previewHash }), { code: 'automated_approval_not_permitted' });
});

test('campaign projection and verification stay on the plan baseline', async (t) => {
  const { db, store, service } = fixture();
  t.after(() => { void service.dispose(); db.close(); });
  const findingInput = codeFinding('baseline-specific', 'src/checked.js');
  const first = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(first.id, 'api', { status: 'completed', findings: [findingInput], coverage: [{ scanner: 'sast', path: '.', status: 'scanned' }] });
  const second = store.createRun({ projects: ['api'], profile: 'history', baselinePolicy: 'fork', kind: 'full' });
  store.reconcileProjectResult(second.id, 'api', { status: 'completed', findings: [findingInput], coverage: [{ scanner: 'sast', path: '.', status: 'scanned' }] });
  const secondVerification = store.createRun({ projects: ['api'], profile: 'history', kind: 'full' });
  store.reconcileProjectResult(secondVerification.id, 'api', { status: 'completed', findings: [], coverage: [{ scanner: 'sast', path: '.', status: 'scanned' }] });
  const finding = store.listFindings({ baselineId: first.baselineId, project: 'api', includeSetAside: true })[0];
  assert.equal(store.getFinding(finding.id, { baselineId: first.baselineId }).state, 'open');
  assert.equal(store.getFinding(finding.id, { baselineId: second.baselineId }).state, 'verified-resolved');
  const plan = service.startCampaign(service.createPlan({ runId: first.id }).id);
  const step = await service.campaignStep(plan.id, 1);
  assert.equal(step.plan.baselineId, first.baselineId);
  assert.equal(step.step.status, 'pending');
  const verification = await service.verify(finding.id, { baselineId: first.baselineId });
  assert.equal(verification.baselineId, first.baselineId);
});

test('campaign previews cannot cross-bind fixes from another baseline', async (t) => {
  const root = await mkdtemp('/tmp/orbit-security-baseline-preview-');
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/server.js'), 'import express from "express";\nconst token = "ghp_aB3dE5fG7hI9jK2mN4pQ6rS8tU0vW1xYzA";\nexport const app = express();\n');
  const git = args => execFileSync('git', ['-c', 'core.hooksPath=.git/isolated-fixture-hooks', ...args], { cwd: root, stdio: 'pipe' }).toString();
  git(['init', '-q']); git(['config', 'core.hooksPath', '.git/isolated-fixture-hooks']); git(['add', '.']); git(['-c', 'user.name=Security Test', '-c', 'user.email=security@example.invalid', 'commit', '-qm', 'fixture']);
  const db = new Database(':memory:'); const store = createSecurityStore(db);
  const service = createSecurityService({ store, scanProject: async () => ({ status: 'completed', findings: [], coverage: [] }), resolveProject: async () => ({ path: root }), getProjects: () => ({ api: { path: root } }), queueFix: async () => ({ success: false }), approveQueueRow: async () => ({ ok: false }) });
  const input = { ...secretFinding(), path: 'src/server.js', occurrences: [{ path: 'src/server.js', line: 2, evidence: 'masked' }] };
  const runA = store.createRun({ projects: ['api'], kind: 'full' });
  store.reconcileProjectResult(runA.id, 'api', { status: 'completed', findings: [input], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] });
  const runB = store.createRun({ projects: ['api'], profile: 'history', baselinePolicy: 'fork', kind: 'full' });
  store.reconcileProjectResult(runB.id, 'api', { status: 'completed', findings: [input], coverage: [{ scanner: 'secrets', path: '.', status: 'scanned' }] });
  const findingA = store.listFindings({ baselineId: runA.baselineId, project: 'api', includeSetAside: true })[0];
  const planA = service.startCampaign(service.createPlan({ runId: runA.id }).id);
  const previewA = await service.previewCampaignStep(planA.id, 1);
  assert.equal(previewA.fix.baselineId, runA.baselineId);
  const findingB = store.listFindings({ baselineId: runB.baselineId, project: 'api', includeSetAside: true })[0];
  assert.equal(findingB.id, findingA.id);
  const planB = service.startCampaign(service.createPlan({ runId: runB.id }).id);
  const previewB = await service.previewCampaignStep(planB.id, 1);
  assert.equal(previewB.fix.baselineId, runB.baselineId);
  store.updatePlanStep(planA.id, 1, { fixId: previewB.fix.id, status: 'preview' });
  await assert.rejects(service.approveCampaignStep(planA.id, 1, { previewHash: previewB.fix.previewHash }), { code: 'automated_approval_not_permitted' });
  t.after(async () => { await service.dispose(); db.close(); await rm(root, { recursive: true, force: true }); });
});

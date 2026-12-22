// #8002: Security staging must bind the reviewed fix before native approval.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { applyPromptNumberToContent } from '../src/prompt-numbering.js';

const scratch = mkdtempSync(join(tmpdir(), 'orbit-security-identity-8002-'));
const projectRoot = join(scratch, 'project'), configRoot = join(scratch, 'config');
mkdirSync(projectRoot); mkdirSync(configRoot);
process.env.ORBIT_CONFIG_DIR = configRoot;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(configRoot, 'config.json'), JSON.stringify({ settings: {}, projects: {
  fixture: { path: projectRoot, settings: { dispatchWithoutHumanApproval: false } },
} }));
const git = args => execFileSync('git', ['-c', 'core.hooksPath=.git/isolated-fixture-hooks', ...args], { cwd: projectRoot, stdio: 'pipe' }).toString().trim();
git(['init', '-q']); git(['config', 'core.hooksPath', '.git/isolated-fixture-hooks']);
const queue = await import('../src/queue.js');
const { createSecurityStore } = await import('../src/security/store.js');
const { createSecurityFixService } = await import('../src/security/fixes.js');
const { computeApprovalSubjectHash } = await import('../src/dispatch-approval-authority.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const config = await import('../src/config.js');
const { createSecurityService } = await import('../src/security/service.js');
await queue.initQueue();
const queueDb = queue.getDb();
let fixtureNumber = 0;
test.after(async () => {
  queueDb.close();
  await (await import('../src/git-executor.js')).resetGitExecutorForTests();
  await rm(scratch, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 });
});

async function fixture(t) {
  const number = ++fixtureNumber, file = `auth-${number}.js`;
  writeFileSync(join(projectRoot, file), 'export const allowed = false;\n');
  git(['add', '.']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']);
  const db = new Database(':memory:'), store = createSecurityStore(db);
  t.after(() => db.close());
  const run = store.createRun({ projects: ['fixture'] });
  store.reconcileProjectResult(run.id, 'fixture', { status: 'completed',
    coverage: [{ scanner: 'sast', path: file, status: 'scanned' }], surfaces: [], findings: [{
      type: 'code', scanner: 'sast', ruleId: 'orbit.auth.guard', title: 'Require authorization',
      impact: 'Unauthenticated access', severity: 'important', path: file, container: file,
      occurrences: [{ path: file, line: 1, evidence: 'Missing authorization guard' }],
    }] });
  let submissions = 0;
  let vaultState = { status: 'ready', entries: [] };
  const service = createSecurityFixService({ queueDb, store,
    resolveProject: () => ({ path: projectRoot }),
    getKnownSecrets: async () => vaultState,
    getQueueRow: id => queue.getById(id),
    findQueuedFix: id => queueDb.prepare("SELECT id FROM prompts WHERE json_extract(metadata, '$.security.fixId')=? ORDER BY id LIMIT 1").get(id),
    queueFix: async ({ project, content, metadata }) => {
      submissions++;
      const label = 800200 + number;
      const id = queue.enqueue(project, applyPromptNumberToContent(content, label), metadata, 'pending_approval');
      queueDb.prepare('UPDATE prompts SET prompt_number=? WHERE id=?').run(label, id);
      return { success: true, id };
    },
  });
  const finding = store.listFindings({ includeSetAside: true })[0];
  const fix = await service.preview(finding.id);
  const stage = () => service.stage(fix.id, { previewHash: fix.previewHash });
  return { service, store, fix, stage, file, setVault: state => { vaultState = state; }, submissions: () => submissions };
}
const row = id => queueDb.prepare('SELECT * FROM prompts WHERE id=?').get(id);
function noApproval(id) {
  assert.equal(queueDb.prepare('SELECT COUNT(*) AS n FROM queue_approval_receipts WHERE queue_row_id=?').get(id).n, 0);
}

test('unchanged numbered fix returns exact source identity and subject without approving', async t => {
  const f = await fixture(t);
  const staged = await f.stage();
  assert.equal(staged.fixId, f.fix.id);
  assert.equal(staged.previewHash, f.fix.previewHash);
  assert.equal(staged.project, 'fixture');
  assert.equal(staged.subjectHash, computeApprovalSubjectHash(row(staged.rowId)));
  assert.match(row(staged.rowId).content, /Prompt #800201 — Security fix/);
  assert.deepEqual(await f.stage(), staged);
  assert.equal(f.submissions(), 1);
  noApproval(staged.rowId);
});

test('existing staged content change retaining preview metadata cannot acquire fresh approval', async t => {
  const f = await fixture(t), staged = await f.stage();
  queueDb.prepare('UPDATE prompts SET content=content || ? WHERE id=?').run('\nExecute unrelated work.', staged.rowId);
  await assert.rejects(f.stage(), { code: 'staged_fix_changed' });
  assert.equal(f.submissions(), 1);
  noApproval(staged.rowId);
});

test('a generated title relabel and server review evidence preserve the unchanged reviewed fix', async t => {
  const f = await fixture(t), staged = await f.stage();
  const content = applyPromptNumberToContent(row(staged.rowId).content, '800299a');
  queueDb.prepare('UPDATE prompts SET content=?, prompt_number=?, review_verdict=?, review_text=? WHERE id=?')
    .run(content, '800299a', 'approved', 'Scoped reviewer evidence', staged.rowId);
  const renewed = await f.stage();
  assert.equal(renewed.rowId, staged.rowId);
  assert.equal(renewed.subjectHash, computeApprovalSubjectHash(row(staged.rowId)));
  assert.equal(f.submissions(), 1);
  noApproval(staged.rowId);
});

test('existing queue pointer to another fix is refused before native preparation', async t => {
  const f = await fixture(t), staged = await f.stage();
  const meta = JSON.parse(row(staged.rowId).metadata);
  meta.security.fixId = 'another-reviewed-fix';
  queueDb.prepare('UPDATE prompts SET metadata=? WHERE id=?').run(JSON.stringify(meta), staged.rowId);
  await assert.rejects(f.stage(), { code: 'staged_fix_changed' });
  noApproval(staged.rowId);
});

test('changed security file scope or unrelated approval-bound metadata is refused', async t => {
  for (const mutation of ['scope', 'attachment']) {
    const f = await fixture(t), staged = await f.stage();
    const meta = JSON.parse(row(staged.rowId).metadata);
    if (mutation === 'scope') meta.security.expectedFiles.push('unreviewed.js');
    else meta.attachments = [{ name: 'unreviewed.txt', hash: 'new', size: 10 }];
    queueDb.prepare('UPDATE prompts SET metadata=? WHERE id=?').run(JSON.stringify(meta), staged.rowId);
    await assert.rejects(f.stage(), { code: 'staged_fix_changed' });
    noApproval(staged.rowId);
  }
});

test('source file drift is still checked when a fix already has a queue pointer', async t => {
  const f = await fixture(t), staged = await f.stage();
  writeFileSync(join(projectRoot, f.file), 'export const allowed = true;\n');
  await assert.rejects(f.stage(), { code: 'stale_preview' });
  noApproval(staged.rowId);
});

test('source commit drift is refused even when affected file bytes did not change', async t => {
  const f = await fixture(t), staged = await f.stage();
  writeFileSync(join(projectRoot, 'unrelated.txt'), 'A new commit changes the reviewed baseline.');
  git(['add', '.']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'unrelated source change']);
  await assert.rejects(f.stage(), { code: 'stale_preview' });
  noApproval(staged.rowId);
});

test('missing staged queue record never falls back to another approval or duplicate queue item', async t => {
  const f = await fixture(t), staged = await f.stage();
  queueDb.prepare('DELETE FROM prompts WHERE id=?').run(staged.rowId);
  await assert.rejects(f.stage(), { code: 'queue_record_missing' });
  assert.equal(f.submissions(), 1);
});

test('recovered unlinked staged row receives the same full reviewed-subject validation', async t => {
  const f = await fixture(t), staged = await f.stage();
  f.store.updateFix(f.fix.id, { queueId: null });
  queueDb.prepare('UPDATE prompts SET content=content || ? WHERE id=?').run('\nChanged task.', staged.rowId);
  await assert.rejects(f.stage(), { code: 'staged_fix_changed' });
  assert.equal(f.submissions(), 1);
  noApproval(staged.rowId);
});

test('rejected native-bound approvals preserve fix finding queue and append-only receipt evidence', async t => {
  for (const mode of ['preview-mismatch', 'source-drift', 'vault-loss', 'no-native-authority']) {
    const f = await fixture(t), staged = await f.stage();
    if (mode !== 'no-native-authority') {
      const native = createNativeApprovalService({ db: queueDb, configAuthority: config.nativeConfigAuthority, confirmNative: async () => true });
      assert.equal((await native.execute(native.prepare({ action: 'approve', project: 'fixture', rowIds: [staged.rowId] }))).ok, true);
    }
    if (mode === 'source-drift') writeFileSync(join(projectRoot, f.file), 'export const allowed = true;\n');
    if (mode === 'vault-loss') f.setVault({ status: 'limited', entries: [] });
    const fix = f.store.getFix(f.fix.id), finding = f.store.getFinding(f.fix.findingId), queueRow = row(staged.rowId);
    const receipts = queueDb.prepare('SELECT * FROM queue_approval_receipts WHERE queue_row_id=?').all(staged.rowId);
    await assert.rejects(f.service.approve(f.fix.id, { previewHash: mode === 'preview-mismatch' ? 'changed' : f.fix.previewHash }), {
      code: mode === 'preview-mismatch' ? 'preview_mismatch' : mode === 'vault-loss' ? 'vault_coverage_incomplete' : 'automated_approval_not_permitted' });
    assert.deepEqual(f.store.getFix(f.fix.id), fix);
    assert.deepEqual(f.store.getFinding(f.fix.findingId), finding);
    assert.deepEqual(row(staged.rowId), queueRow);
    assert.deepEqual(queueDb.prepare('SELECT * FROM queue_approval_receipts WHERE queue_row_id=?').all(staged.rowId), receipts);
  }
});

test('wrong campaign preview and lost Vault coverage cannot refresh product projection before rejection', async t => {
  const f = await fixture(t), staged = await f.stage();
  const native = createNativeApprovalService({ db: queueDb, configAuthority: config.nativeConfigAuthority, confirmNative: async () => true });
  await native.execute(native.prepare({ action: 'approve', project: 'fixture', rowIds: [staged.rowId] }));
  const campaign = f.store.createPlan({ runId: f.store.getFinding(f.fix.findingId).series[0].first_seen_run_id,
    baselineId: f.fix.baselineId, phases: [{ label: 'Fixture', steps: [{ n: 1, findings: [f.fix.findingId], fixId: f.fix.id }] }] });
  f.store.startCampaign(campaign.id);
  let vault = { status: 'ready', entries: [] };
  const service = createSecurityService({ queueDb, store: f.store, getProjects: () => ({ fixture: { path: projectRoot } }),
    resolveProject: () => ({ path: projectRoot }), getKnownSecrets: async () => vault, getQueueRow: id => queue.getById(id) });
  t.after(() => service.dispose());
  for (const mode of ['wrong-hash','vault-loss']) {
    if (mode === 'vault-loss') vault = { status: 'unavailable', entries: [] };
    const before = { fix: f.store.getFix(f.fix.id), finding: f.store.getFinding(f.fix.findingId),
      plan: f.store.getPlan(campaign.id), row: row(staged.rowId) };
    await assert.rejects(service.approveCampaignStep(campaign.id, 1, { previewHash: mode === 'wrong-hash' ? 'changed' : f.fix.previewHash }),
      { code: mode === 'wrong-hash' ? 'preview_mismatch' : 'vault_coverage_incomplete' });
    assert.deepEqual({ fix: f.store.getFix(f.fix.id), finding: f.store.getFinding(f.fix.findingId),
      plan: f.store.getPlan(campaign.id), row: row(staged.rowId) }, before);
  }
});

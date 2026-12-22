import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'orbit-dispatch-setting-'));
process.env.ORBIT_CONFIG_DIR = root;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
const path = join(root, 'config.json');
writeFileSync(path, JSON.stringify({ projectsRoot: root, settings: {},
  projects: { fixture: { path: root, settings: { dispatchWithoutHumanApproval: false } } } }));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows SQLite handles close on process exit. */ } });
const config = await import('../src/config.js');
const queue = await import('../src/queue.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const { cloneProjectRecord } = await import('../src/project-identity.js');
const { mountSettingsRoutes } = await import('../src/routes/settings.js');
await queue.initQueue();
const routes = new Map();
const live = config.loadConfig();
const app = Object.fromEntries(['get', 'post', 'patch', 'put', 'delete'].map(method => [method,
  (route, ...handlers) => routes.set(`${method} ${route}`, handlers.at(-1))]));
mountSettingsRoutes({ app, config: live, requireLocalhost(_req, _res, next) { next(); },
  broadcastDeployEvent() {}, syncProjectsFromDisk() {}, getRemoteMcpDevBypassStatus() { return false; },
  resolveSivantsJwt() { return null; }, resolveCodexBinary() {}, resolveGeminiBinary() {},
  antigravityHealthCheck: async () => ({ ok: true }), getClaudePath() {}, getClaudeCliFound() { return false; },
  normalizePromptReviewSettings: value => value, normalizePromptReviewModel: value => value,
  PROMPT_REVIEW_KEY_SERVICE: 'fixture', __dirname: root });
async function invoke(route, body) {
  let status = 200, payload;
  await routes.get(route)({ body, params: { slug: 'fixture' }, headers: { 'sec-fetch-site': 'same-origin',
    'x-orbit-actor': 'operator', 'x-orbit-surface': 'dashboard' } }, {
    status(code) { status = code; return this; }, json(value) { payload = value; return this; } });
  return { status, payload };
}
test('real settings routes refuse direct/bulk/nested opt-in before any persisted/live mutation', async () => {
  for (const [route, body] of [
    ['post /projects/:slug/settings', { autoExecute: true, settings: { dispatchWithoutHumanApproval: true } }],
    ['post /config/settings', { nested: { dispatchWithoutHumanApproval: 'true' }, queuePollInterval: 999 }],
    ['patch /api/settings', { projects: { fixture: { settings: { dispatchWithoutHumanApproval: 1 } } } }],
  ]) {
    const before = readFileSync(path, 'utf8'), liveBefore = structuredClone(live);
    const result = await invoke(route, body);
    assert.equal(result.status, 403);
    assert.equal(result.payload.code, 'dispatch_auto_approval_human_authorization_required');
    assert.equal(readFileSync(path, 'utf8'), before);
    assert.deepEqual(live, liveBefore);
  }
});
test('canonical persistence gate rejects every enable spelling and bulk false-to-true write', () => {
  for (const value of [true, 'true', 1, '1']) {
    const before = readFileSync(path, 'utf8');
    assert.throws(() => config.mutateConfig(cfg => {
      cfg.projects.fixture.settings.dispatchWithoutHumanApproval = value;
      cfg.projects.fixture.display_name = 'must roll back';
    }), { code: 'dispatch_auto_approval_human_authorization_required' });
    assert.equal(readFileSync(path, 'utf8'), before);
    const cfg = config.loadConfig();
    cfg.projects.fixture.settings.dispatchWithoutHumanApproval = value;
    assert.throws(() => config.saveConfig(cfg), { code: 'dispatch_auto_approval_human_authorization_required' });
    assert.equal(readFileSync(path, 'utf8'), before);
  }
  assert.throws(() => config.mutateConfig(cfg => {
    cfg.settings.nested = { dispatchWithoutHumanApproval: true };
  }), { code: 'dispatch_auto_approval_human_authorization_required' });
});
test('chained enable-then-approve attack fails at both persistence and receipt authority', async () => {
  const result = await invoke('post /projects/:slug/settings', { settings: { dispatchWithoutHumanApproval: true } });
  assert.equal(result.status, 403);
  const id = queue.enqueue('fixture', '[Fixture] Prompt #NEXT — chained attack\ncomplexity: low', null, 'pending_approval');
  const before = queue.getDb().prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  assert.equal(queue.approvePrompt(id, { actor: 'operator', surface: 'dashboard' }).ok, false);
  assert.deepEqual(queue.getDb().prepare('SELECT * FROM prompts WHERE id = ?').get(id), before);
  assert.equal(queue.getDb().prepare('SELECT count(*) AS n FROM queue_approval_receipts WHERE queue_row_id = ?').get(id).n, 0);
});
test('copy/import destinations default false and authenticated disabling preserves audit evidence', async () => {
  const native = createNativeApprovalService({ db: queue.getDb(), configAuthority: config.nativeConfigAuthority, confirmNative: async () => true });
  await native.execute(native.prepare({ action: 'enable-policy', project: 'fixture' }));
  config.mutateConfig(cfg => {
    cloneProjectRecord(cfg, 'fixture', 'copy');
    cfg.projects.imported = { path: root, settings: { dispatchWithoutHumanApproval: true } };
  });
  const copied = config.loadConfig();
  assert.equal(copied.projects.copy.settings.dispatchWithoutHumanApproval, false);
  assert.equal(copied.projects.imported.settings.dispatchWithoutHumanApproval, false);
  assert.equal(copied.projects.fixture.settings.dispatchWithoutHumanApproval, true);
  const originalEvidence = copied.dispatchWithoutHumanApprovalAudit[0];
  const result = await invoke('post /projects/:slug/settings', { settings: { dispatchWithoutHumanApproval: false } });
  assert.equal(result.status, 200);
  const disabled = config.loadConfig();
  assert.deepEqual(disabled.dispatchWithoutHumanApprovalAudit[0], originalEvidence);
  assert.equal(disabled.dispatchWithoutHumanApprovalAudit.at(-1).newValue, false);
  assert.equal(disabled.dispatchWithoutHumanApprovalAudit.at(-1).authority, 'authenticated-config-write');
});

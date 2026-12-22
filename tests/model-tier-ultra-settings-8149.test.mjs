import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'orbit-ultra-settings-8149-'));
process.env.ORBIT_CONFIG_DIR = root;
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root, projects: {}, settings: {} }));
const { buildRetrySuccessorMetadata } = await import('../src/retry-successor.js');
const { initQueue, getDb } = await import('../src/queue.js');
await initQueue();
const { mountSettingsRoutes } = await import('../src/routes/settings.js');
const { loadConfig, mutateConfig } = await import('../src/config.js');
const { _validateModelProfileConfig } = await import('../src/model-profile-utils.js');
after(() => { try { getDb().close(); } finally { rmSync(root, { recursive: true, force: true }); } });

const routes = new Map();
const events = [];
const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method =>
  [method, (path, ...handlers) => routes.set(`${method} ${path}`, handlers.at(-1))]));
mountSettingsRoutes({ app, config: {}, requireLocalhost: (_req, _res, next) => next(),
  broadcastDeployEvent: event => events.push(event), syncProjectsFromDisk: () => {}, getRemoteMcpDevBypassStatus: () => false,
  resolveSivantsJwt: () => null, resolveCodexBinary: () => null, resolveGeminiBinary: () => null,
  antigravityHealthCheck: async () => ({ ok: true }), getClaudePath: () => null, getClaudeCliFound: () => false,
  normalizePromptReviewSettings: value => value, normalizePromptReviewModel: value => value,
  PROMPT_REVIEW_KEY_SERVICE: 'gemini', __dirname: fileURLToPath(new URL('../src', import.meta.url)),
});
async function invoke(method, path, body = {}, params = {}) {
  const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(payload) { this.payload = payload; return this; } };
  await routes.get(`${method} ${path}`)({ body, params, ip: '127.0.0.1', headers: {} }, response);
  return response;
}
const enabled = { provider: 'anthropic', model: 'claude-opus-5', effort: 'xhigh', ultracode: true };
function seed(tiers = { high: enabled }) {
  mutateConfig(config => { config.modelTiers = structuredClone(tiers); });
}

test('partial tier POST corrects the MERGED tier and preserves sibling settings', async () => {
  seed({ high: enabled, low: { provider: 'openai', model: 'gpt-6-luna', effort: 'medium' } });
  const result = await invoke('post', '/config/model-tiers', { high: { model: 'claude-opus-4-6' } });
  assert.equal(result.statusCode, 200);
  assert.equal(result.payload.ok, true);
  assert.deepEqual(loadConfig().modelTiers.high, { ...enabled, model: 'claude-opus-4-6', effort: 'max', ultracode: false });
  assert.equal(loadConfig().modelTiers.low.effort, 'medium');
  assert.equal(result.payload.modelTiers.high.ultracode, false);
  assert.ok(events.some(event => event.type === 'model-tiers-changed'));
});

test('valid Ultra saves pass; Luna, gpt-5.5, custom and provider corrections also return 200', async () => {
  for (const [tier, effort, ultracode] of [
    [{ provider: 'openai', model: 'gpt-5.6', effort: 'ultra', ultracode: true }, 'ultra', false],
    [{ provider: 'openai', model: 'gpt-6-luna', effort: 'ultra' }, 'max', false],
    [{ provider: 'openai', model: 'gpt-5.5', effort: 'ultra' }, 'xhigh', false],
    [{ ...enabled, custom: 'private-claude' }, 'default', false],
    [{ ...enabled, model: 'claude-sonnet-4-5' }, 'default', false],
    [enabled, 'xhigh', true],
  ]) {
    seed({});
    const result = await invoke('post', '/config/model-tiers', { medium: tier });
    assert.equal(result.statusCode, 200);
    assert.equal(loadConfig().modelTiers.medium.effort, effort);
    assert.equal(loadConfig().modelTiers.medium.ultracode, ultracode);
  }
  for (const key of ['local', 'coordinatorReview']) {
    const result = await invoke('post', '/config/model-tiers', { [key]: enabled });
    assert.equal(result.statusCode, 200);
    assert.equal(loadConfig().modelTiers[key].ultracode, false);
  }
});

test('wrong ultracode and effort types reject atomically', async () => {
  seed();
  for (const patch of [{ ultracode: 'true' }, { ultracode: null }, { ultracode: 1 }, { effort: true }, { effort: null }]) {
    const result = await invoke('post', '/config/model-tiers', { high: patch });
    assert.equal(result.statusCode, 400);
    assert.deepEqual(loadConfig().modelTiers.high, enabled);
  }
  assert.throws(() => _validateModelProfileConfig({ high: { ultracode: 'true' } }), /must be a boolean/);
  assert.throws(() => _validateModelProfileConfig({ high: { effort: 3 } }), /must be a string/);
});

test('profile save retains boolean ultracode; profile apply corrects the merged destination tier', async () => {
  seed();
  const full = await invoke('post', '/config/model-tier-profiles', { name: 'Ultra profile', config: { high: enabled } });
  assert.equal(full.statusCode, 200);
  assert.equal(full.payload.profile.config.high.ultracode, true);
  const patch = await invoke('post', '/config/model-tier-profiles', { name: 'Partial profile', config: { high: { model: 'claude-opus-4-6' } } });
  const result = await invoke('post', '/config/model-tier-profiles/:id/apply', {}, { id: String(patch.payload.profile.id) });
  assert.equal(result.statusCode, 200);
  assert.equal(events.at(-2).type, 'model-tiers-changed');
  assert.equal(events.at(-1).type, 'queue-updated');
  assert.deepEqual(loadConfig().modelTiers.high, { ...enabled, model: 'claude-opus-4-6', effort: 'max', ultracode: false });
  assert.equal(result.payload.modelTiers.high.ultracode, false);
  const restore = await invoke('post', '/config/model-tier-profiles/:id/apply', {}, { id: String(full.payload.profile.id) });
  assert.equal(restore.statusCode, 200);
  assert.deepEqual(loadConfig().modelTiers.high, enabled);
});

test('retry successor strips both launch-only resolution records', () => {
  const predecessor = { id: 8149, metadata: {
    resolvedUltracode: { requested: true, applied: true, skipReason: null },
    codexEffortApplied: { requested: 'ultra', applied: 'ultra', clampReason: null }, keep: true } };
  const metadata = buildRetrySuccessorMetadata(predecessor);
  assert.equal(metadata.resolvedUltracode, undefined);
  assert.equal(metadata.codexEffortApplied, undefined);
  assert.equal(metadata.keep, true);
  const source = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  const start = source.indexOf('const STALE_KEYS = [');
  const end = source.indexOf('];', start) + 2;
  const sameRow = Function(`${source.slice(start, end)};return STALE_KEYS;`)();
  assert.ok(sameRow.includes('resolvedUltracode'));
  assert.ok(sameRow.includes('codexEffortApplied'));
});

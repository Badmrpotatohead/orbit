import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MODEL_REGISTRY_VIEWS } from '../src/model-registry.js';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const root = join(fileURLToPath(new URL('../.orbit/tmp/', import.meta.url)), `effort-api-8150-${randomUUID()}`);
const orbitDir = join(root, 'orbit-config');
const projectRoot = join(root, 'project');
const project = 'effort-api-fixture';
mkdirSync(orbitDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
execFileSync('git', ['init'], { cwd: projectRoot, windowsHide: true, stdio: 'ignore' });
process.env.ORBIT_CONFIG_DIR = orbitDir;
writeFileSync(join(projectRoot, 'COMPLETION_LOG.md'), '# Completion Log\n', 'utf8');
writeFileSync(join(orbitDir, 'config.json'), JSON.stringify({
  settings: { requireQueueApproval: true, requirePromptReview: false },
  modelTiers: { low: { provider: 'openai', model: 'gpt-6.1-sol', effort: 'high' } },
  curatedModels: MODEL_REGISTRY_VIEWS.curatedModels,
  projects: { [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' } },
}, null, 2));

const queue = await import('../src/queue.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
const { routingMetadata } = await import('../src/prompt-routing-plan.js');
await queue.initQueue();
test.after(() => { try { queue.getDb().close(); } finally { rmSync(root, { recursive: true, force: true }); } });
queue.configurePromptNumberAssignments({ localNodeId: 'effort-test-primary', authorityNodeId: 'effort-test-primary', authorityReady: true });

function noopApp() {
  return { get() {}, post() {}, use() {}, delete() {} };
}

let nextNumber = 1;
const config = {
  settings: { requireQueueApproval: true, requirePromptReview: false },
  modelTiers: { low: { provider: 'openai', model: 'gpt-6.1-sol', effort: 'high' } },
  curatedModels: MODEL_REGISTRY_VIEWS.curatedModels,
  projects: { [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md', settings: {} } },
};
const { executeMcpTool } = mountMcpServer({
  app: noopApp(),
  config,
  pkg: { version: '0.0.0-test' },
  _qaRegistry: {},
  _internalServerToken: 'test-token',
  broadcastDeployEvent: () => {},
  spawnClaudeCode: () => {},
  activeCodeProcesses: new Map(),
  killProcessTree: () => {},
  _kickOffMemtracePreflight: () => {},
  getSpawnEnv: () => ({}),
  getRemoteMcpDevBypassStatus: () => ({ active: false }),
  _getOnboardingUrls: () => ({ orbitUrl: 'http://localhost:4853' }),
  _getMcpDiscoveryUrls: () => ({ protectedResourceUrl: 'http://localhost:4853/.well-known/oauth-protected-resource' }),
  shouldEscalateLowPromptReview: () => false,
  _isPromptLabelTaken: () => false,
  _isPromptNumberTaken: () => false,
  _findAvailablePromptSuffix: () => null,
  memtraceProxy: null,
  callSivants: async () => ({}),
  callGeminiReview: async () => ({}),
  callReviewFallback: async () => ({}),
  computePrimaryIsDeepSeek: () => false,
  parseComplexityLevel: () => 'low',
  getLocalNodeName: () => 'integration-test-node',
  isLocalhost: () => true,
  enrichWithColor: (value) => value,
  getProjectColor: () => null,
  applyPromptNumberToContent: (content, number) => content.replace(/#NEXT/i, `#${number}`),
  detectClaudeFailure: () => null,
  runOauthDebugTest: async () => ({}),
  getClaudePath: () => null,
  getCachedOauthSecret: () => null,
  normalizePromptReviewSettings: (settings) => settings || {},
  promptReviewTierForComplexity: () => 'low',
  LOW_PROMPT_REVIEW_ESCALATION_NOTE: '',
  getNextPromptNumber: () => nextNumber,
  reserveNextPromptNumber: () => nextNumber++,
  executeShellExec: async () => ({}),
  setQueuePauseState: () => {},
  deployFns: {},
  notifyFns: {},
  requireDestructiveOpApproval: async () => ({ approved: false }),
  uiActionQueue: new Map(),
});

function parseToolResult(result) {
  const text = result?.content?.[0]?.text;
  assert.equal(typeof text, 'string');
  return JSON.parse(text);
}

const content = '[Orbit] Prompt #NEXT — API fixture\ncomplexity: low\n\nDo the bounded task.';

test('shared local MCP executor validates effort against the current tier and preserves metadata', async () => {
  const { createToolExecutor } = await import('../src/tools.js');
  const execute = createToolExecutor(config);
  const result = await execute('orbit_queue_prompt', { project, content, effort: 'ultra', ultracode: false });
  assert.equal(result.queued, true, JSON.stringify(result));
  const entry = queue.getById(result.id);
  assert.equal(entry.model, null, 'tier selection must remain live instead of becoming an operator model');
  assert.equal(routingMetadata(entry.metadata).effortOverride.effort, 'ultra');
  const rejected = await execute('orbit_queue_prompt', { project, content, ultracode: true });
  assert.match(rejected.error, /capable Claude/);
});
test('MCP enqueue persists an independent override; effort-only edits preserve approval status without CAS or a fresh review', async () => {
  const result = await executeMcpTool('orbit_queue_prompt', { project, content, effort: 'ultra', ultracode: false });
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  const queued = parseToolResult(result);
  const before = queue.getById(queued.id);
  assert.equal(routingMetadata(before.metadata).effortOverride.effort, 'ultra');
  assert.equal(routingMetadata(before.metadata).effortOverride.ultracode, false);
  assert.ok(!before.content.includes('ultracode'));
  queue.getDb().prepare("UPDATE prompts SET status='waiting', review_status='done', review_text='Reviewed.' WHERE id=?").run(before.id);
  const edited = await executeMcpTool('orbit_edit_prompt', { project, prompt_id: before.id, effort: 'default' });
  assert.equal(edited.isError, undefined, edited.content?.[0]?.text);
  const resultBody = parseToolResult(edited);
  assert.equal(resultBody.applied, true);
  assert.equal(resultBody.effortPlan.appliedEffort, null);
  const afterRow = queue.getById(before.id);
  assert.equal(afterRow.status, 'waiting');
  assert.equal(afterRow.review_status, 'done');
  assert.equal(afterRow.review_text, 'Reviewed.');
  assert.equal(afterRow.content, before.content);
  assert.equal(routingMetadata(afterRow.metadata).effortOverride.ultracode, false);
  const rejected = await executeMcpTool('orbit_edit_prompt', { project, prompt_id: before.id, content: before.content + '\nChanged.' });
  assert.equal(rejected.isError, true);
  assert.equal(parseToolResult(rejected).code, 'EXPECTED_CONTENT_REVISION_REQUIRED');
});

test('MCP refuses provider-incompatible effort before allocation and supports explicit structured model routing', async () => {
  const count = queue.getDb().prepare('SELECT COUNT(*) n FROM prompts').get().n;
  const rejected = await executeMcpTool('orbit_queue_prompt', { project, content, ultracode: true });
  assert.equal(rejected.isError, true);
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) n FROM prompts').get().n, count);
  const accepted = await executeMcpTool('orbit_queue_prompt', { project, content, model: 'claude-opus-5', effort: 'xhigh', ultracode: true });
  assert.equal(accepted.isError, undefined, accepted.content?.[0]?.text);
  const entry = queue.getById(parseToolResult(accepted).id);
  assert.equal(entry.model, 'claude-opus-5');
  assert.equal(routingMetadata(entry.metadata).effortOverride.ultracode, true);
});

const { mountQueueRoutes } = await import('../src/routes/queue.js');
const routes = new Map();
const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method =>
  [method, (path, ...handlers) => routes.set(`${method} ${path}`, handlers.at(-1))]));
const events = [];
mountQueueRoutes({ app, config, requireLocalhost: () => {}, requireLocalhostOrToken: () => {},
  getExecutionSlotStatus: () => ({}), shouldEscalateLowPromptReview: () => false,
  broadcastDeployEvent: event => events.push(event), activeCodeProcesses: new Map(), _pipelineDismissedIds: new Set(),
  getLocalNodeName: () => 'test', _kickOffMemtracePreflight: () => {},
  queuePromptWithAtomicNumber: async (slug, content, status, model, metadata) => ({
    success: true, id: queue.enqueue(slug, content, metadata, status, model), status, content,
  }),
  normalizePromptReviewSettings: settings => ({ ...settings, enabled: false }),
});
function invoke(method, path, id, body) {
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  return Promise.resolve(routes.get(`${method} ${path}`)({ params: { id: String(id), project }, body }, res)).then(() => res);
}
test('REST effort route merges fields, broadcasts and returns a conflict after claim', async () => {
  const id = queue.enqueue(project, content, { effortOverride: { ultracode: false } }, 'queued');
  let response = await invoke('patch', '/api/queue/:id/effort', id, { effort: 'ultra' });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.applied, true);
  assert.equal(routingMetadata(queue.getById(id).metadata).effortOverride.ultracode, false);
  assert.ok(events.some(event => event.type === 'queue-updated' && event.queueRowId === id));
  queue.getDb().prepare("UPDATE prompts SET status='launching' WHERE id=?").run(id);
  response = await invoke('patch', '/api/queue/:id/effort', id, { effort: 'high' });
  assert.equal(response.statusCode, 409);
  assert.equal(response.body.applied, false);
  response = await invoke('get', '/api/queue/:id/effort', id);
  assert.equal(response.body.effortPlan.appliedEffort, 'ultra');
});
test('REST enqueue validates the resolved plan and stores override solely in metadata', async () => {
  const accepted = await invoke('post', '/prompt/:project', null, { content, effort: 'ultra', ultracode: false });
  assert.equal(accepted.statusCode, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.success, true);
  const entry = queue.getById(accepted.body.id);
  assert.equal(entry.content, content);
  assert.equal(routingMetadata(entry.metadata).effortOverride.effort, 'ultra');
  const count = queue.getDb().prepare('SELECT COUNT(*) n FROM prompts').get().n;
  const rejected = await invoke('post', '/prompt/:project', null, { content, ultracode: true });
  assert.equal(rejected.statusCode, 400);
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) n FROM prompts').get().n, count);
});

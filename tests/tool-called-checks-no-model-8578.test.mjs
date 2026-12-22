// #8578 — drift_check, the coordinator advisor and coordinator_decompose start
// when a connected agent calls an Orbit tool. The agent is already a model, so
// each tool returns the raw material and Orbit makes no model call of its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const root = join(tmpdir(), `orbit-8578-${randomUUID()}`);
const orbitDir = join(root, 'orbit-config');
const projectRoot = join(root, 'project');
const project = 'orbit-8578';
mkdirSync(orbitDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir;
writeFileSync(join(projectRoot, 'CLAUDE.md'), '# Rules\nAlways tag prompts with a routing header.\n', 'utf8');
writeFileSync(join(projectRoot, 'COMPLETION_LOG.md'), [
  '# Completion Log', '',
  '## PROMPT #12 — Add widget',
  '**Status:** ✅ Shipped', '**Date:** 2026-11-01', '**Commit:** abc123',
  '**Files changed:** a.js', '**Notes:** shipped without a routing tag', '',
].join('\n'), 'utf8');
const git = (...a) => execFileSync('git', a, { cwd: projectRoot, stdio: 'pipe' });
git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
git('add', '-A'); git('commit', '-q', '-m', 'init');
const diskConfig = {
  settings: {},
  projects: { [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md', settings: {} } },
};
writeFileSync(join(orbitDir, 'config.json'), JSON.stringify(diskConfig, null, 2));

const queue = await import('../src/queue.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
const { createToolExecutor } = await import('../src/tools.js');
await queue.initQueue();

let modelCalls = 0;
const throwingCallSivants = async () => { modelCalls++; throw new Error('callSivants must not be reached'); };

const { executeMcpTool } = mountMcpServer({
  app: { get() {}, post() {}, use() {}, delete() {} },
  config: diskConfig,
  pkg: { version: '0.0.0-test' },
  _qaRegistry: {}, _internalServerToken: 'test-token',
  broadcastDeployEvent: () => {}, spawnClaudeCode: () => {},
  activeCodeProcesses: new Map(), killProcessTree: () => {}, _kickOffMemtracePreflight: () => {},
  getSpawnEnv: () => ({}), getRemoteMcpDevBypassStatus: () => ({ active: false }),
  _getOnboardingUrls: () => ({ orbitUrl: 'http://localhost:4853' }),
  _getMcpDiscoveryUrls: () => ({ protectedResourceUrl: 'http://localhost:4853/x' }),
  shouldEscalateLowPromptReview: () => false, _isPromptLabelTaken: () => false,
  _isPromptNumberTaken: () => false, _findAvailablePromptSuffix: () => null,
  memtraceProxy: null,
  callSivants: throwingCallSivants, callGeminiReview: throwingCallSivants, callReviewFallback: throwingCallSivants,
  computePrimaryIsDeepSeek: () => false, parseComplexityLevel: () => 'low',
  getLocalNodeName: () => 'test-node', isLocalhost: () => true, enrichWithColor: v => v, getProjectColor: () => null,
  applyPromptNumberToContent: c => c, detectClaudeFailure: () => null, runOauthDebugTest: async () => ({}),
  getClaudePath: () => null, getCachedOauthSecret: () => null, normalizePromptReviewSettings: s => s || {},
  promptReviewTierForComplexity: () => 'low', LOW_PROMPT_REVIEW_ESCALATION_NOTE: '',
  getNextPromptNumber: () => 1, reserveNextPromptNumber: () => 1, executeShellExec: async () => ({}),
  setQueuePauseState: () => {}, deployFns: {}, notifyFns: {}, requireDestructiveOpApproval: async () => ({ approved: false }),
  uiActionQueue: new Map(),
});

const parse = result => JSON.parse(result.content[0].text);

test('orbit_check_drift returns the raw data and never calls a model', async () => {
  const execute = createToolExecutor(diskConfig, { callSivants: throwingCallSivants });
  const result = await execute('orbit_check_drift', { project });
  assert.equal(modelCalls, 0);
  assert.ok(!result.error, result.error);
  assert.deepEqual(result.findings, []);
  assert.ok(result.checked_at);
  const input = result.drift_input;
  assert.match(input.claude_md, /routing header/);
  assert.equal(String(input.completion_entries[0].number), '12');
  assert.match(input.completion_entries[0].notes, /without a routing tag/);
  assert.ok(Array.isArray(input.model_tiers));
  assert.ok(input.finding_schema.rule && input.finding_schema.finding);
  assert.match(input.instruction, /prompt numbers/);
});

test('orbit_check_drift still works when no callSivants is threaded at all', async () => {
  const result = await createToolExecutor(diskConfig)('orbit_check_drift', { project });
  assert.ok(result.drift_input);
});

test('orbit_decompose returns decompose_input and advisor_review_input without a model call', async () => {
  const result = await executeMcpTool('orbit_decompose', { task: 'Build the widget system', project, max_subtasks: 3 });
  assert.equal(modelCalls, 0);
  assert.ok(!result.isError, result.content?.[0]?.text);
  const body = parse(result);
  assert.equal(body.status, 'decomposing');
  assert.ok(Number.isInteger(body.job_id));
  const input = body.decompose_input;
  assert.equal(input.task, 'Build the widget system');
  assert.equal(input.max_subtasks, 3);
  assert.match(input.project_rules, /routing header/);
  assert.ok(input.rules.length >= 5);
  assert.deepEqual(Object.keys(input.submit_schema.subtasks[0]).sort(), ['complexity', 'depends_on', 'files_touched', 'phase', 'prompt', 'title']);
  assert.equal(body.advisor_review_input.audit_criteria.length, 4);
  assert.ok(body.advisor_review_input.revision_schema.subtasks);
  assert.equal(queue.getCoordinator(body.job_id).status, 'decomposing');
});

test('submitting a plan stores it at Gate 1, with the advisor revision, and still makes no model call', async () => {
  const first = parse(await executeMcpTool('orbit_decompose', { task: 'Build the widget system', project }));
  const subtasks = [
    { title: 'Build the widget core', prompt: 'Implement the widget core in src/widget.js with full unit tests and a README section describing it.', phase: 1, files_touched: ['src/widget.js'], depends_on: [], complexity: 'medium' },
    { title: 'Wire widget into app', prompt: 'After phase 1 completes, wire the widget core into the app shell in src/app.js and update the docs.', phase: 2, files_touched: ['src/app.js'], depends_on: [0], complexity: 'low' },
  ];
  const submitted = await executeMcpTool('orbit_decompose', {
    task: 'Build the widget system', project, job_id: first.job_id, shared_context: 'widgets', subtasks,
    advisor_revision: { shared_context: 'widgets v2', subtasks: subtasks.map(s => ({ ...s, title: `${s.title} (revised)` })), summary: 'clearer titles', changes: ['retitled'] },
  });
  assert.equal(modelCalls, 0);
  assert.ok(!submitted.isError, submitted.content?.[0]?.text);
  const body = parse(submitted);
  assert.equal(body.status, 'pending_gate1');
  assert.equal(body.subtasks, 2);
  assert.equal(body.advisor_applied, true);
  const coord = queue.getCoordinator(first.job_id);
  assert.equal(coord.status, 'pending_gate1');
  assert.equal(coord.shared_context, 'widgets v2');
  const advisor = JSON.parse(coord.advisor);
  assert.equal(advisor.applied, true);
  assert.equal(advisor.summary, 'clearer titles');
  assert.equal(advisor.raw.subtasks[0].title, 'Build the widget core');
});

test('an unresolvable prose gate is handed back to the agent and the job stays resubmittable', async () => {
  const first = parse(await executeMcpTool('orbit_decompose', { task: 'Gate test', project }));
  const bad = [{ title: 'Only subtask here', prompt: 'Proceed only after Phase 9 passes every gate, then do the work described in this long prompt text.', phase: 1 }];
  const rejected = await executeMcpTool('orbit_decompose', { task: 'Gate test', project, job_id: first.job_id, subtasks: bad });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /resubmit/);
  assert.equal(queue.getCoordinator(first.job_id).status, 'decomposing');
  const good = [{ title: 'Only subtask here', prompt: 'Do the work described in this long prompt text without any gating conditions at all.', phase: 1 }];
  const ok = await executeMcpTool('orbit_decompose', { task: 'Gate test', project, job_id: first.job_id, subtasks: good });
  assert.ok(!ok.isError, ok.content?.[0]?.text);
  assert.equal(modelCalls, 0);
});

test('no provider call remains anywhere in the three tools or the advisor module', () => {
  const read = p => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');
  const advisor = read('coordinator-advisor.js') + read('coordinator-decompose-submit.js');
  assert.doesNotMatch(advisor, /callSivants|callGemini|callAnthropic|runCoordinatorAdvisor/);
  const mcp = read('mcp-server.js');
  const region = mcp.slice(mcp.indexOf("if (name === 'orbit_decompose') {"), mcp.indexOf("if (name === 'orbit_run_script') {"));
  assert.ok(region.length > 500);
  assert.doesNotMatch(region, /callSivants|callGemini|chatOnce|runCoordinatorAdvisor/);
  const tools = read('tools.js');
  const drift = tools.slice(tools.indexOf("if (name === 'orbit_check_drift') {"), tools.indexOf("if (name === 'orbit_get_presence_checks') {"));
  assert.ok(drift.length > 500);
  assert.doesNotMatch(drift, /callSivants|callGemini/);
});

test('the three call types are gone from the dispatch tables', async () => {
  const cfg = await import('../src/config.js');
  for (const type of ['drift_check', 'advisor', 'coordinator_decompose']) {
    assert.ok(!(type in cfg.SIVANTS_MODEL_DEFAULTS), type);
    assert.ok(!(type in cfg.SIVANTS_DEEPSEEK_CALLTYPE_TIER), type);
    assert.ok(!cfg.SIVANTS_HAIKU_HELPER_CALL_TYPES.includes(type), type);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const root = join(tmpdir(), `orbit-confirm-mcp-${randomUUID()}`);
const orbitDir = join(root, 'orbit-config');
const projectRoot = join(root, 'project');
const project = 'orbit-confirm-mcp';
mkdirSync(orbitDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir;
writeFileSync(join(projectRoot, 'COMPLETION_LOG.md'), '# Completion Log\n', 'utf8');
writeFileSync(join(orbitDir, 'config.json'), JSON.stringify({
  settings: { requireQueueApproval: true, requirePromptReview: false },
  projects: { [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' } },
}, null, 2));

const queue = await import('../src/queue.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
const { hashRevisionContent } = await import('../src/clean-worktree-requirement-resolver.js');
await queue.initQueue();

function noopApp() {
  return { get() {}, post() {}, use() {}, delete() {} };
}

let nextNumber = 1;
const config = {
  settings: { requireQueueApproval: true, requirePromptReview: false },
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

function prompt(label, directive) {
  return `[Orbit] Prompt #NEXT — ${label}\ncomplexity: low\n\n${directive}`;
}

test('MCP ambiguity response documents and executes both confirmation actions end-to-end', async () => {
  const standardError = await executeMcpTool('orbit_queue_prompt', {
    project,
    content: prompt('standard answer fixture', 'Run this prompt as a coordinator for the listed workstreams.'),
  });
  assert.equal(standardError.isError, true);
  const standardAmbiguity = parseToolResult(standardError);
  assert.equal(standardAmbiguity.code, 'ERR_COORDINATOR_AMBIGUITY');
  assert.equal(standardAmbiguity.confirm_id, standardAmbiguity.id);
  assert.deepEqual(standardAmbiguity.confirmation.standard.arguments, {
    project,
    confirm_id: standardAmbiguity.id,
    confirmation_action: 'confirm-as-standard',
  });
  assert.match(standardAmbiguity.message, /orbit_queue_prompt\(\{ project:/);
  assert.match(standardAmbiguity.message, /confirm-as-coordinator/);

  const standardResult = parseToolResult(await executeMcpTool(
    'orbit_queue_prompt',
    standardAmbiguity.confirmation.standard.arguments,
  ));
  assert.equal(standardResult.status, 'pending_approval');
  const standardRow = queue.getDb().prepare(`
    SELECT status, coordinator_answer, coordinator_confirmation_action_id
      FROM prompts WHERE id = ?
  `).get(standardAmbiguity.id);
  assert.equal(standardRow.status, 'pending_approval');
  assert.equal(standardRow.coordinator_answer, 0);
  const standardAction = queue.getDb().prepare('SELECT * FROM prompt_confirmation_actions WHERE id = ?')
    .get(standardRow.coordinator_confirmation_action_id);
  assert.equal(standardAction.action, 'confirm-as-standard');
  assert.equal(standardAction.actor, 'mcp-submitter');

  const coordinatorError = await executeMcpTool('orbit_queue_prompt', {
    project,
    content: prompt('coordinator answer fixture', 'Execute this prompt as a coordinator across two independent tasks.'),
  });
  assert.equal(coordinatorError.isError, true);
  const coordinatorAmbiguity = parseToolResult(coordinatorError);
  const coordinatorResult = parseToolResult(await executeMcpTool(
    'orbit_queue_prompt',
    coordinatorAmbiguity.confirmation.coordinator.arguments,
  ));
  assert.equal(coordinatorResult.status, 'pending_approval');
  const coordinatorRow = queue.getDb().prepare(`
    SELECT status, coordinator_answer, coordinator_confirmation_action_id
      FROM prompts WHERE id = ?
  `).get(coordinatorAmbiguity.id);
  assert.equal(coordinatorRow.status, 'pending_approval');
  assert.equal(coordinatorRow.coordinator_answer, 1);
  const coordinatorAction = queue.getDb().prepare('SELECT * FROM prompt_confirmation_actions WHERE id = ?')
    .get(coordinatorRow.coordinator_confirmation_action_id);
  assert.equal(coordinatorAction.action, 'confirm-as-coordinator');
  assert.equal(coordinatorAction.coordinator_answer, 1);
});

test('MCP confirm_id records and releases a clean-worktree confirmation', async () => {
  const enqueued = queue.assignAndEnqueue(project, prompt('clean-worktree answer fixture', 'Require a clean repository because for safety.'), {}, 'pending_confirmation');
  const revisionId = `user_${hashRevisionContent(enqueued.content).slice(0, 24)}`;
  queue.getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify({
    cleanWorktreeGate: { outcome: 'BLOCKED_NEEDS_USER_RESOLUTION', sourceRevisionId: revisionId },
  }), enqueued.id);

  const result = parseToolResult(await executeMcpTool('orbit_queue_prompt', {
    project, confirm_id: enqueued.id, confirmation_action: 'run-shared-worktree',
  }));
  assert.equal(result.status, 'pending');
  const row = queue.getDb().prepare('SELECT status, metadata FROM prompts WHERE id = ?').get(enqueued.id);
  assert.equal(row.status, 'pending');
  assert.equal(JSON.parse(row.metadata).cleanWorktreeResolutionRecord.cleanWorktreeResolution, 'user-approved-ignore-unjustified-gate');
  assert.equal(config.projects[project].cleanWorktreeDefaultResolution, 'run-shared-worktree');
  queue.updateStatus(enqueued.id, 'cancelled', 'test cleanup');

  const second = parseToolResult(await executeMcpTool('orbit_queue_prompt', {
    project, content: prompt('second clean-worktree fixture', 'Require a clean repository because for safety.'),
  }));
  const secondRow = queue.getDb().prepare('SELECT metadata FROM prompts WHERE id = ?').get(second.id);
  assert.equal(JSON.parse(secondRow.metadata).cleanWorktreeResolutionRecord.cleanWorktreeResolution, 'user-approved-ignore-unjustified-gate');
  queue.updateStatus(second.id, 'cancelled', 'test cleanup');
});

test.after(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

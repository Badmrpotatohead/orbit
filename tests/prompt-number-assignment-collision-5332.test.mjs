import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const root = join(tmpdir(), `orbit-assigned-number-collision-${randomUUID()}`);
const orbitDir = join(root, 'orbit-config');
const projectRoot = join(root, 'imagestudio');
const project = 'imagestudio';
mkdirSync(orbitDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir;

// Ten labels exist only in display history while the local assignment ledger
// still points below them, matching the Reach allocator incident.
const completionLogPath = join(projectRoot, 'COMPLETION_LOG.md');
const occupied = Array.from({ length: 10 }, (_, i) => String(587 + i));
writeFileSync(completionLogPath, `# Completion Log\n\n${occupied.map(n => `## PROMPT #${n} — committed`).join('\n\n')}\n`, 'utf8');
writeFileSync(join(orbitDir, 'config.json'), JSON.stringify({
  settings: { requireQueueApproval: true, requirePromptReview: false },
  projects: { [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' } },
}, null, 2));

const queue = await import('../src/queue.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
await queue.initQueue();
const PRIMARY = '11111111-1111-4111-8111-111111111111';
queue.configurePromptNumberAssignments({
  localNodeId: PRIMARY,
  authorityNodeId: PRIMARY,
  authorityReady: true,
  inspectAuthorityEvidence: async () => ({
    ok: true,
    repo: { logNums: occupied, gitNums: [] },
  }),
});

function noopApp() {
  return { get() {}, post() {}, use() {}, delete() {} };
}

function isPromptNumberTaken(slug, number, { excludePromptId = null } = {}) {
  const label = String(number);
  if (readFileSync(completionLogPath, 'utf8').includes(`#${label}`)) return 'completion_log';
  const row = queue.getDb().prepare(`
    SELECT id FROM prompts
     WHERE project = ?
       AND prompt_number = ?
       AND status != 'cancelled'
       ${excludePromptId == null ? '' : 'AND id != ?'}
     LIMIT 1
  `).get(slug, label, ...(excludePromptId == null ? [] : [excludePromptId]));
  return row ? 'queue_history' : false;
}

const config = {
  settings: { requireQueueApproval: true, requirePromptReview: false },
  projects: { [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md', settings: {} } },
};
const { executeMcpTool } = mountMcpServer({
  app: noopApp(), config, pkg: { version: '0.0.0-test' }, _qaRegistry: {}, _internalServerToken: 'test-token',
  broadcastDeployEvent: () => {}, spawnClaudeCode: () => {}, activeCodeProcesses: new Map(), killProcessTree: () => {},
  _kickOffMemtracePreflight: () => {}, getSpawnEnv: () => ({}), getRemoteMcpDevBypassStatus: () => ({ active: false }),
  _getOnboardingUrls: () => ({ orbitUrl: 'http://localhost:4853' }), _getMcpDiscoveryUrls: () => ({ protectedResourceUrl: 'http://localhost:4853/.well-known/oauth-protected-resource' }),
  shouldEscalateLowPromptReview: () => false, _isPromptLabelTaken: () => false, _isPromptNumberTaken: isPromptNumberTaken,
  _getTakenPromptLabels: () => new Set(occupied),
  _findAvailablePromptSuffix: () => null, memtraceProxy: null, callSivants: async () => ({}), callGeminiReview: async () => ({}),
  callReviewFallback: async () => ({}), computePrimaryIsDeepSeek: () => false, parseComplexityLevel: () => 'low',
  getLocalNodeName: () => 'test-node', isLocalhost: () => true, enrichWithColor: (value) => value, getProjectColor: () => null,
  applyPromptNumberToContent: (content, number) => content.replace(/#NEXT/i, `#${number}`), detectClaudeFailure: () => null,
  runOauthDebugTest: async () => ({}), getClaudePath: () => null, getCachedOauthSecret: () => null,
  normalizePromptReviewSettings: (settings) => settings || {}, promptReviewTierForComplexity: () => 'low', LOW_PROMPT_REVIEW_ESCALATION_NOTE: '',
  getNextPromptNumber: () => 1, reserveNextPromptNumber: () => 1, executeShellExec: async () => ({}), setQueuePauseState: () => {},
  deployFns: {}, notifyFns: {}, requireDestructiveOpApproval: async () => ({ approved: false }), uiActionQueue: new Map(),
});

test('taken-set reconciliation creates one queue row above log-only collisions', async () => {
  queue.getDb().prepare(`
    INSERT INTO completion_registrations (project, prompt_label, requested_prompt_label, status, summary, source, identity_key)
    VALUES (?, '586', '586', 'shipped', 'seed', 'test', 'imagestudio:seed:586')
  `).run(project);

  const toolResult = await executeMcpTool('orbit_queue_prompt', {
    project,
    content: '[Image Studio] Prompt #NEXT — log collision fixture\ncomplexity: low\naudit: false\n\nQueue this safely.',
  });
  const response = JSON.parse(toolResult.content[0].text);
  assert.equal(toolResult.isError, undefined, toolResult.content[0].text);

  assert.equal(response.assignedNumber, '597');
  assert.deepEqual(response.allocation_collisions.map(collision => collision.number), occupied);
  assert.match(response.warning, /#596/);
  const rows = queue.getDb().prepare(`SELECT prompt_number, status, metadata FROM prompts WHERE project = ? ORDER BY id`).all(project);
  assert.deepEqual(rows.map((row) => [row.prompt_number, row.status]), [
    ['597', 'pending_approval'],
  ]);
  assert.equal(queue.getDb().prepare(`SELECT count(*) AS count FROM prompt_number_assignments WHERE project = ? AND state != 'orphaned'`).get(project).count, 1);
  assert.deepEqual(JSON.parse(rows[0].metadata).skippedCollisionNumbers.map(collision => collision.number), occupied);
});

test('simultaneous source-node requests retain unique canonical assignments', async () => {
  const remoteSource = '22222222-2222-4222-8222-222222222222';
  const assignments = await Promise.all(Array.from({ length: 12 }, (_, index) =>
    queue.issuePromptNumberAssignment({
      project,
      sourceNodeId: remoteSource,
      authorityNodeId: PRIMARY,
      requesterFloor: 1,
      requestKey: `remote-collision-${index}`,
      sourceTakenLabels: occupied,
    })));
  const numbers = assignments.map(assignment => assignment.canonicalNumber);
  assert.equal(new Set(numbers).size, 12);
  assert.equal(numbers.every(number => number > 596), true);
  assert.equal(queue.getDb().prepare(`SELECT count(*) AS count FROM prompts WHERE project = ?`).get(project).count, 1);
});

test.after(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

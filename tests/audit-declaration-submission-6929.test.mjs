import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(tmpdir(), `orbit-audit-declaration-${randomUUID()}`);
const configDir = join(root, 'orbit-config');
const projectRoot = join(root, 'project');
const project = '__audit_declaration_6929__';
const auditPath = 'context/audits/audit-6929-declared.md';
const strayAuditPath = 'context/audits/audit-6929-unrequested.md';
mkdirSync(configDir, { recursive: true });
mkdirSync(join(projectRoot, 'context', 'audits'), { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  projectsRoot: root,
  settings: { requireQueueApproval: false, requirePromptReview: false },
  projects: { [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' } },
}, null, 2));

const queue = await import('../src/queue.js');
const { registerAuditForSettledRow, detectAndInsertAuditFast } = await import('../src/audit-auto-queue.js');
const { applyPromptNumberToContent } = await import('../src/prompt-numbering.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
const { reconcileProjectRuleFiles } = await import('../src/project-rule-file-service.js');
await queue.initQueue();
queue.configurePromptNumberBlockLeases({
  localNodeId: '69290000-0000-4000-8000-000000000001',
  authorityNodeId: '69290000-0000-4000-8000-000000000001',
  authorityReady: true,
});

const config = {
  settings: { requireQueueApproval: false, requirePromptReview: false },
  projects: { [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' } },
};

function noopApp() {
  return { get() {}, post() {}, use() {}, delete() {} };
}

const { executeMcpTool } = mountMcpServer({
  app: noopApp(), config, pkg: { version: '0.0.0-test' }, _qaRegistry: {}, _internalServerToken: 'test-token',
  broadcastDeployEvent: () => {}, spawnClaudeCode: () => {}, activeCodeProcesses: new Map(), killProcessTree: () => {},
  _kickOffMemtracePreflight: () => {}, getSpawnEnv: () => ({}), getRemoteMcpDevBypassStatus: () => ({ active: false }),
  _getOnboardingUrls: () => ({ orbitUrl: 'http://localhost:4853' }), _getMcpDiscoveryUrls: () => ({ protectedResourceUrl: 'http://localhost:4853/.well-known/oauth-protected-resource' }),
  shouldEscalateLowPromptReview: () => false, _isPromptLabelTaken: () => false, _isPromptNumberTaken: () => false,
  _findAvailablePromptSuffix: () => null, memtraceProxy: null, callSivants: async () => ({}), callGeminiReview: async () => ({}),
  callReviewFallback: async () => ({}), computePrimaryIsDeepSeek: () => false, parseComplexityLevel: () => 'low',
  getLocalNodeName: () => 'test-node', isLocalhost: () => true, enrichWithColor: value => value, getProjectColor: () => null,
  applyPromptNumberToContent, detectClaudeFailure: () => null,
  runOauthDebugTest: async () => ({}), getClaudePath: () => null, getCachedOauthSecret: () => null,
  normalizePromptReviewSettings: settings => settings || {}, promptReviewTierForComplexity: () => 'low', LOW_PROMPT_REVIEW_ESCALATION_NOTE: '',
  getNextPromptNumber: () => 1, reserveNextPromptNumber: () => 1, executeShellExec: async () => ({}), setQueuePauseState: () => {},
  deployFns: {}, notifyFns: {}, requireDestructiveOpApproval: async () => ({ approved: false }), uiActionQueue: new Map(),
});

function toolText(result) {
  return result.content?.[0]?.text || '';
}

test('#6929 requires an explicit audit answer and preserves the registration write guard', async () => {
  const undeclared = await executeMcpTool('orbit_queue_prompt', {
    project,
    content: '[Orbit] Prompt #NEXT — Audit Center copy\ncomplexity: low\n\nDiscuss the audit surface.',
  });
  assert.equal(undeclared.isError, true, 'an unanswered audit mention must block submission');
  assert.match(toolText(undeclared), /Missing parts: audit/);
  assert.match(toolText(undeclared), /audit: true/);
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS total FROM prompts WHERE project = ?').get(project).total, 0);

  const notAnAudit = await executeMcpTool('orbit_queue_prompt', {
    project,
    content: '[Orbit] Prompt #NEXT — Audit Center copy\ncomplexity: low\naudit: false\n\nDiscuss the audit surface.',
  });
  assert.equal(notAnAudit.isError, undefined, toolText(notAnAudit));

  const declared = await executeMcpTool('orbit_queue_prompt', {
    project,
    content: `[Orbit] Prompt #NEXT — Review registration\ncomplexity: low\naudit: true\n\nWrite findings to ${auditPath}.`,
  });
  assert.equal(declared.isError, undefined, toolText(declared));
  const declaredResponse = JSON.parse(toolText(declared));
  writeFileSync(join(projectRoot, ...auditPath.split('/')), '# Declared audit\n\nFindings.\n', 'utf8');
  const declaredRow = queue.getById(declaredResponse.id);
  const registered = registerAuditForSettledRow(project, declaredRow, { path: projectRoot });
  assert.equal(registered?.inserted, false, 'the declared audit should fulfill its queue-time registration');
  assert.equal(registered?.id != null, true, 'the declared audit registration must be reused');

  writeFileSync(join(projectRoot, ...strayAuditPath.split('/')), '# Unrequested audit\n\nInternal notes.\n', 'utf8');
  assert.equal(
    detectAndInsertAuditFast(project, `Wrote ${strayAuditPath}`, { path: projectRoot }),
    null,
    'a markdown file without a declaration must not register',
  );
  assert.equal(
    queue.getDb().prepare('SELECT COUNT(*) AS total FROM audits WHERE project_slug = ?').get(project).total,
    1,
    'the write guard must leave the unrequested file invisible',
  );
});

test('#6929 regenerates the canonical session contract with the audit declaration rule', () => {
  const ruleProject = join(root, 'rule-project');
  mkdirSync(ruleProject, { recursive: true });
  const first = reconcileProjectRuleFiles({
    projectConfig: { display_name: 'Audit Fixture', path: ruleProject },
    projectPath: ruleProject,
    slug: 'audit-fixture',
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  const agentsPath = join(ruleProject, 'AGENTS.md');
  assert.equal(existsSync(agentsPath), true);
  assert.match(readFileSync(agentsPath, 'utf8'), /If the operator asked you for an audit, write it to `context\/audits\/` and declare it so Orbit registers it\. Do NOT declare audits you decided to write on your own\./);
  const inspection = reconcileProjectRuleFiles({
    projectConfig: { display_name: 'Audit Fixture', path: ruleProject },
    projectPath: ruleProject,
    slug: 'audit-fixture',
    dryRun: true,
  });
  assert.equal(inspection.overall, 'current', 'regenerated agent files must remain canonical');
});

test.after(() => {
  try { queue.getDb().prepare('DELETE FROM audits WHERE project_slug = ?').run(project); } catch { /* best effort */ }
  try { queue.getDb().prepare('DELETE FROM prompts WHERE project = ?').run(project); } catch { /* best effort */ }
  try { queue.getDb().close(); } catch { /* already closed */ }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* database cleanup is best effort on Windows */ }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const fixtureRoot = join(tmpdir(), `orbit-recovery-apply-${randomUUID()}`);
const configDir = join(fixtureRoot, '.orbit');
mkdirSync(configDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  projectsRoot: fixtureRoot,
  projects: { 'recovery-fixture': { path: fixtureRoot, completion_log: 'COMPLETION_LOG.md' } },
}));

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const { mountQueueRoutes } = await import('../src/routes/queue.js');

let applyHandler;
const app = {
  get() {}, patch() {}, put() {}, delete() {},
  post(path, ...callbacks) {
    if (path === '/api/queue/:queueRowId/recovery/apply') applyHandler = callbacks.at(-1);
  },
};
const config = { projects: { 'recovery-fixture': { path: fixtureRoot, completion_log: 'COMPLETION_LOG.md' } }, settings: {}, modelTiers: {} };
mountQueueRoutes({
  app, config,
  requireLocalhost() {}, requireLocalhostOrToken() {}, requireLocalhostOrTokenOrSivantsJwt() {},
  activeCodeProcesses: new Map(), _pipelineDismissedIds: new Set(), broadcastDeployEvent() {},
  spawnClaudeCode() {}, markDashboardReady() {}, isPromptShipped() { return false; }, hasCompletionLogEntry() { return false; },
  parsePromptNumber(content) { return String(content || '').match(/#(\d+)/)?.[1] || null; },
  getExecutionSlotStatus() { return { available: true, project: {}, global: {} }; },
  shouldEscalateLowPromptReview() { return false; },
});

function addRow(number, status) {
  const id = queue.enqueue('recovery-fixture', `[Orbit] Prompt #${number} — recovery fixture`, {}, status);
  db.prepare('UPDATE prompts SET prompt_number = ?, authoritative_prompt_number = ? WHERE id = ?').run(String(number), String(number), id);
  return id;
}

test('recovery apply refuses while another run is active in the same project', () => {
  const recoveryRowId = addRow(60141, 'completed');
  const activeRowId = addRow(60142, 'running');
  let statusCode = 200;
  let body;
  applyHandler({ params: { queueRowId: String(recoveryRowId) }, headers: {}, body: {} }, {
    status(code) { statusCode = code; return this; },
    json(value) { body = value; return value; },
  });
  assert.equal(statusCode, 409);
  assert.equal(body.code, 'PROJECT_RUN_ACTIVE');
  assert.equal(body.activeQueueRowId, activeRowId);
  assert.equal(body.error, 'A run is active in this project — apply after it finishes.');
});

test.after(() => {
  try { db.close(); } catch { /* best-effort */ }
  try { rmSync(fixtureRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
});

import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const fixtureRoot = join(tmpdir(), `orbit-cancel-owner-${randomUUID()}`);
const configDir = join(fixtureRoot, '.orbit');
mkdirSync(configDir, { recursive: true });
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  projectsRoot: fixtureRoot,
  projects: {
    fixture: { path: fixtureRoot, completion_log: 'COMPLETION_LOG.md' },
  },
}));
process.env.ORBIT_CONFIG_DIR = configDir;

const queue = await import('../../src/queue.js');
const locks = await import('../../src/spawn-lock.js');
const { mountQueueRoutes } = await import('../../src/routes/queue.js');
const { matchOperatorCancellationSettlement } = await import('../../src/operator-cancellation-ownership.js');

await queue.initQueue();
const id = queue.enqueue('fixture', '[Orbit] PROMPT #5865j — cancel ownership', {}, 'pending');
const sessionId = `fixture--q${id}`;
const launchAttemptId = `attempt-${randomUUID()}`;
queue.getDb().prepare(`
  UPDATE prompts
     SET status = 'running',
         prompt_number = '5865j',
         authoritative_prompt_number = '5865j',
         started_at = NULL,
         owner_pid = 4242,
         owner_session_id = ?,
         launch_attempt_id = ?
   WHERE id = ?
`).run(sessionId, launchAttemptId, id);

const entry = {
  slug: 'fixture',
  queueRowId: id,
  sessionId,
  launchAttemptId,
  pid: 4242,
  exitCode: null,
  _child: {},
};
const activeCodeProcesses = new Map([[sessionId, entry]]);
let cancelHandler;
let killCalls = 0;
const app = {
  get() {},
  patch() {},
  put() {},
  delete() {},
  post(path, ...callbacks) {
    if (path === '/queue/:project/:id/cancel') cancelHandler = callbacks.at(-1);
  },
};
mountQueueRoutes({
  app,
  config: {
    projects: { fixture: { path: fixtureRoot, completion_log: 'COMPLETION_LOG.md' } },
    settings: {},
    modelTiers: {},
  },
  requireLocalhost() {},
  requireLocalhostOrToken() {},
  requireLocalhostOrTokenOrSivantsJwt() {},
  activeCodeProcesses,
  _pipelineDismissedIds: new Set(),
  broadcastDeployEvent() {},
  spawnClaudeCode() {},
  killProcessTree() { killCalls++; },
  markDashboardReady() {},
  isPromptShipped() { return false; },
  hasCompletionLogEntry() { return false; },
  parsePromptNumber() { return '5865j'; },
  getExecutionSlotStatus() { return { available: true }; },
  shouldEscalateLowPromptReview() { return false; },
});

assert.equal(typeof cancelHandler, 'function');
assert.equal(locks.acquireLock(sessionId), true);

async function invokeCancel() {
  let body;
  let statusCode = 200;
  await cancelHandler(
    { params: { project: 'fixture', id: String(id) }, headers: {}, body: {} },
    {
      status(code) { statusCode = code; return this; },
      json(value) { body = value; return this; },
    },
  );
  return { body, statusCode };
}

try {
  const first = await invokeCancel();
  assert.equal(first.statusCode, 200);
  assert.equal(first.body.settling, true);
  assert.equal(first.body.deleted, false);
  assert.equal(killCalls, 1);
  assert.equal(queue.getById(id).status, 'cancelled');
  assert.equal(activeCodeProcesses.get(sessionId), entry);
  assert.equal(entry.pid, 4242);
  assert.equal(entry.exitCode, null);
  assert.equal(locks.isLocked(sessionId), true);

  const duplicate = await invokeCancel();
  assert.equal(duplicate.body.alreadyCancelled, true);
  assert.equal(killCalls, 1);
  assert.equal(queue.getById(id).status, 'cancelled');
  assert.equal(locks.isLocked(sessionId), true);

  entry.exitCode = 143;
  entry.pid = null;
  const settlement = matchOperatorCancellationSettlement({
    row: queue.getById(id),
    entry,
    activeEntry: activeCodeProcesses.get(sessionId),
    sessionId,
    launchAttemptId,
    exitedPid: 4242,
  });
  assert.equal(settlement.ok, true);
  assert.equal(settlement.archiveRowOnExit, true);
  assert.equal(queue.archivePrompt(id), true);
  assert.equal(queue.getById(id).status, 'cancelled');
  assert.equal(queue.getAll('fixture').some(row => row.id === id), false);
  assert.equal(queue.getAllHistory('fixture').some(row => row.id === id), true);

  console.log(JSON.stringify({
    ok: true,
    firstSettling: first.body.settling,
    duplicateNoOp: duplicate.body.alreadyCancelled,
    killCalls,
    lockHeldUntilExit: true,
    deferredArchive: true,
  }));
} finally {
  locks.releaseLock(sessionId);
  try { queue.getDb().close(); } catch { /* fixture cleanup only */ }
  rmSync(fixtureRoot, { recursive: true, force: true });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import express from 'express';

const fixtureRoot = join(tmpdir(), `orbit-orphan-cancel-${randomUUID()}`);
const configDir = join(fixtureRoot, '.orbit');
mkdirSync(configDir, { recursive: true });
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  projectsRoot: fixtureRoot,
  projects: {},
}));
process.env.ORBIT_CONFIG_DIR = configDir;

const queue = await import('../src/queue.js');
const { mountQueueRoutes } = await import('../src/routes/queue.js');

await queue.initQueue();
test.after(() => {
  try { queue.getDb().close(); } catch { /* fixture cleanup only */ }
  rmSync(fixtureRoot, { recursive: true, force: true });
});

function makeResponseApp(config) {
  const app = express();
  app.use(express.json());
  mountQueueRoutes({
    app,
    config,
    requireLocalhost() {},
    requireLocalhostOrToken() {},
    requireLocalhostOrTokenOrSivantsJwt() {},
    activeCodeProcesses: new Map(),
    _pipelineDismissedIds: new Set(),
    broadcastDeployEvent() {},
    spawnClaudeCode() {},
    killProcessTree() {},
    markDashboardReady() {},
    isPromptShipped() { return false; },
    hasCompletionLogEntry() { return false; },
    parsePromptNumber() { return null; },
    getExecutionSlotStatus() { return { available: true }; },
    shouldEscalateLowPromptReview() { return false; },
  });
  return app;
}

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('HTTP queue cancellation retains durable row identity after project deletion', async () => {
  const config = {
    projects: {
      fixture: { path: fixtureRoot, completion_log: 'COMPLETION_LOG.md' },
      other: { path: fixtureRoot, completion_log: 'COMPLETION_LOG.md' },
    },
    settings: {},
    modelTiers: {},
  };
  const app = makeResponseApp(config);

  await withServer(app, async (baseUrl) => {
    const orphanId = queue.enqueue('fixture', '[Orbit] PROMPT #6045 — orphan cancel', {}, 'pending_approval');
    delete config.projects.fixture;

    const cancelled = await fetch(`${baseUrl}/queue/fixture/${orphanId}/cancel`, { method: 'POST' });
    assert.equal(cancelled.status, 200);
    assert.deepEqual(await cancelled.json(), {
      ok: true,
      cancelled: true,
      superseded: false,
      archived: true,
      deleted: false,
      cleanupRequired: false,
      settling: false,
    });
    assert.equal(queue.getAll('fixture').some((row) => row.id === orphanId), false);
    assert.equal(queue.getAllHistory('fixture').some((row) => row.id === orphanId), true);

    const repeat = await fetch(`${baseUrl}/queue/fixture/${orphanId}/cancel`, { method: 'POST' });
    assert.equal(repeat.status, 200);
    assert.equal((await repeat.json()).alreadyCancelled, true);

    const wrongSlugId = queue.enqueue('fixture', '[Orbit] PROMPT #6045 — wrong slug', {}, 'pending');
    const wrongSlug = await fetch(`${baseUrl}/queue/other/${wrongSlugId}/cancel`, { method: 'POST' });
    assert.equal(wrongSlug.status, 404);
    assert.equal(queue.getById(wrongSlugId).status, 'pending');

    const registeredId = queue.enqueue('other', '[Orbit] PROMPT #6045 — registered cancel', {}, 'pending');
    const registered = await fetch(`${baseUrl}/queue/other/${registeredId}/cancel`, { method: 'POST' });
    assert.equal(registered.status, 200);
    assert.equal((await registered.json()).cancelled, true);
    assert.equal(queue.getAll('other').some((row) => row.id === registeredId), false);
  });
});

test('bulk cancellation permits deleted-project rows but ignores a mismatched slug', async () => {
  const config = { projects: {}, settings: {}, modelTiers: {} };
  const app = makeResponseApp(config);
  await withServer(app, async (baseUrl) => {
    const fixtureId = queue.enqueue('fixture', '[Orbit] PROMPT #6045 — orphan bulk cancel', {}, 'pending');
    const otherId = queue.enqueue('other', '[Orbit] PROMPT #6045 — bulk wrong slug', {}, 'pending');
    const response = await fetch(`${baseUrl}/queue/fixture/bulk-cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [fixtureId, otherId] }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).cancelled, 1);
    assert.equal(queue.getById(fixtureId).status, 'cancelled');
    assert.equal(queue.getById(otherId).status, 'pending');

    const forceId = queue.enqueue('fixture', '[Orbit] PROMPT #6045 — orphan force cancel', {}, 'pending');
    // A deleted project must reach the existing force-cancel policy rather than
    // failing at registration lookup; policy eligibility remains unchanged.
    queue.getDb().prepare("UPDATE prompts SET status = 'running' WHERE id = ?").run(forceId);
    const forceCancelled = await fetch(`${baseUrl}/queue/fixture/${forceId}/force-cancel`, { method: 'POST' });
    assert.equal(forceCancelled.status, 409);
    assert.match((await forceCancelled.json()).error, /Force cancel unlocks/);
    assert.equal(queue.getById(forceId).status, 'running');

    const forceWrongSlugId = queue.enqueue('other', '[Orbit] PROMPT #6045 — force wrong slug', {}, 'pending');
    const forceWrongSlug = await fetch(`${baseUrl}/queue/fixture/${forceWrongSlugId}/force-cancel`, { method: 'POST' });
    assert.equal(forceWrongSlug.status, 404);
    assert.equal(queue.getById(forceWrongSlugId).status, 'pending');
  });
});

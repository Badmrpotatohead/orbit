import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const testRoot = resolve('.orbit/tmp', `node-authority-offline-queue-6148-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
writeFileSync(resolve(testRoot, 'config.json'), JSON.stringify({
  projectsRoot: testRoot,
  projects: { orbit: { path: testRoot } },
}));
process.env.ORBIT_CONFIG_DIR = testRoot;

const queue = await import('../src/queue.js');
const { queuePrompt } = await import('../src/prompt.js');
const {
  configureOfflineAuthorityRuntime,
  decideOfflineAuthorityContinuation,
  detectOfflineAuthority,
  reconcileOfflineAuthorityOnReconnect,
} = await import('../src/node-authority-offline.js');

const NODE = '22222222-2222-4222-8222-222222222222';
const appConfig = { projects: { orbit: { path: testRoot } } };

await queue.initQueue();

test.after(() => {
  reconcileOfflineAuthorityOnReconnect();
  try { queue.getDb().close(); } catch { /* already closed */ }
  rmSync(testRoot, { recursive: true, force: true });
});

test('real queue artifacts require the one-time decision and persist offline provenance', async () => {
  queue.configurePromptNumberBlockLeases({
    localNodeId: NODE,
    authorityNodeId: NODE,
    authorityReady: true,
  });
  configureOfflineAuthorityRuntime({ nodeId: NODE, now: () => '2026-08-08T12:01:00.000Z' });
  detectOfflineAuthority();

  const blockedForDecision = await queuePrompt(
    'orbit',
    '[Orbit] Prompt #NEXT — waits for the offline decision',
    appConfig,
  );
  assert.equal(blockedForDecision.success, false);
  assert.equal(blockedForDecision.code, 'offline_authority_confirmation_required');

  const decision = decideOfflineAuthorityContinuation(true);
  assert.equal(decision.allowed, true);
  const queued = await queuePrompt(
    'orbit',
    '[Orbit] Prompt #NEXT — continues from the local block',
    appConfig,
  );
  assert.equal(queued.success, true);
  const row = queue.getById(queued.id);
  const metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
  assert.equal(metadata.provenance, `offline-${NODE}-2026-08-08T12:01:00.000Z`);
  assert.equal(metadata.promptNumberAllocation, 'primary-live-assignment');
});

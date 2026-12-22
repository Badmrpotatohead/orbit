import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

assert.ok(process.env.ORBIT_CONFIG_DIR, 'run through scripts/run-electron-node-script.mjs');
process.env.ORBIT_SANDBOX = '1';
process.env.ORBIT_BOOT_BUDGET_WINDOW_MS = '3000';
process.env.ORBIT_EVENT_LOOP_STARTUP_GRACE_MS = '1';
process.env.ORBIT_EVENT_LOOP_THROTTLE_MS = '1';

const { vaultPath, vaultKeyPath } = await import('../../src/paths.js');
const { encryptVault } = await import('../../src/vault-cipher.js');
const { getLogPath } = await import('../../src/logger.js');
const { ensureExecutable } = await import('../../src/file-permissions.js');

const password = 'verify-event-loop-offenders-5286';
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });
writeFileSync(vaultKeyPath, password, 'utf8');
writeFileSync(vaultPath, JSON.stringify(encryptVault({
  schemaVersion: 2,
  secretIndex: { fields: ['service', 'project_id'] },
  secrets: {
    found: {
      service: 'found',
      key: 'found-value',
      label: 'found',
      project_id: null,
      projects: [],
      disabled: false,
      createdAt: new Date().toISOString(),
      lastAccessed: new Date().toISOString(),
    },
  },
}, password), null, 2), 'utf8');

const { initQueue } = await import('../../src/queue.js');
const { createApp } = await import('../../src/server.js');
await initQueue();

const app = await createApp({
  projects: {},
  settings: {
    port: 0,
    requireQueueApproval: true,
    promptReview: { enabled: false },
    remoteMcpDevBypass: { enabled: false },
  },
  modelTiers: {},
});

const server = await new Promise((resolve, reject) => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  listener.on('error', reject);
});

try {
  const origin = `http://127.0.0.1:${server.address().port}`;
  const healthStarted = performance.now();
  const healthResponse = await fetch(`${origin}/health`);
  const healthMs = performance.now() - healthStarted;
  assert.equal(healthResponse.status, 200);
  assert.equal((await healthResponse.json()).ok, true);

  const vaultStarted = performance.now();
  const vaultResponse = await fetch(`${origin}/vault/found`);
  const vaultMs = performance.now() - vaultStarted;
  assert.equal(vaultResponse.status, 200);
  assert.deepEqual(await vaultResponse.json(), { service: 'found', key: 'found-value' });

  const vaultWriteResponse = await fetch(`${origin}/vault/created`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'created-value', label: 'Created' }),
  });
  assert.equal(vaultWriteResponse.status, 200);
  assert.deepEqual(await vaultWriteResponse.json(), { ok: true });
  const createdResponse = await fetch(`${origin}/vault/created`);
  assert.equal(createdResponse.status, 200);
  assert.deepEqual(await createdResponse.json(), { service: 'created', key: 'created-value' });

  const hookPath = join(process.env.ORBIT_CONFIG_DIR, 'pre-commit');
  writeFileSync(hookPath, '#!/bin/sh\nexit 0\n', 'utf8');
  assert.equal(await ensureExecutable(hookPath), true);
  if (process.platform !== 'win32') assert.notEqual(statSync(hookPath).mode & 0o111, 0);

  await new Promise(resolve => setTimeout(resolve, 3_400));
  const logText = readFileSync(getLogPath(), 'utf8');
  const summaryLine = logText.split(/\r?\n/).find(line => line.includes('event-loop-boot-budget-summary')) || '';
  assert.ok(summaryLine, 'boot-budget summary was not emitted');
  const summary = JSON.parse(summaryLine.slice(summaryLine.indexOf('{')));
  const targetedHardBreaches = [...summary.topByTotalBlockedMs, ...summary.topByMaxSingleBlockMs]
    .filter(entry => /GET \/(?:api\/)?health|(?:GET|POST) \/vault\//.test(entry.culprit) || /execSync:chmod|chmod \+x/.test(entry.culprit))
    .filter(entry => entry.maxSingleBlockMs > 250);
  assert.deepEqual(targetedHardBreaches, []);

  console.log(JSON.stringify({
    ok: true,
    verification: 'event-loop-offenders-5286',
    healthMs: Number(healthMs.toFixed(1)),
    vaultMs: Number(vaultMs.toFixed(1)),
    summary,
  }));
} finally {
  await new Promise(resolve => server.close(resolve));
}

process.exit(0);

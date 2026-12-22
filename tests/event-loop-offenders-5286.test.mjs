import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

const tempOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-event-loop-5286-'));
process.env.ORBIT_CONFIG_DIR = tempOrbitDir;

const { encryptVault } = await import('../src/vault-cipher.js');
const { vaultPath, vaultKeyPath } = await import('../src/paths.js');
const { assertNoEventLoopBlock } = await import('../src/event-loop-guardrail.js');
const { ensureExecutable } = await import('../src/file-permissions.js');
const { createHealthLivenessCache } = await import('../src/health-liveness-cache.js');
const {
  getVaultSecretStatusOffThread,
  setVaultSecretOffThread,
  shutdownVaultWorkerForTest,
} = await import('../src/vault-worker-client.js');

const password = 'event-loop-5286-test-password';

function writeTestVault() {
  mkdirSync(tempOrbitDir, { recursive: true });
  writeFileSync(vaultKeyPath, password, 'utf8');
  const data = {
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
        createdAt: '2026-07-16T00:00:00.000Z',
        lastAccessed: new Date().toISOString(),
      },
    },
  };
  writeFileSync(vaultPath, JSON.stringify(encryptVault(data, password), null, 2), 'utf8');
}

function between(text, start, end) {
  const from = text.indexOf(start);
  assert.notEqual(from, -1, `missing source marker: ${start}`);
  const to = text.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `missing source marker: ${end}`);
  return text.slice(from, to);
}

test.after(async () => {
  await shutdownVaultWorkerForTest();
  rmSync(tempOrbitDir, { recursive: true, force: true });
});

test('controlled blocking fixture still fails the 250ms event-loop guardrail', async () => {
  await assert.rejects(
    assertNoEventLoopBlock(() => {
      const until = performance.now() + 300;
      while (performance.now() < until) { /* deliberate regression fixture */ }
    }, 250, { label: '5286-deliberate-block', probeMs: 5 }),
    /budget exceeded .*culprit="unattributed-main-loop"/,
  );
});

test('pre-commit executable bit is applied without blocking the event loop', async () => {
  const hookPath = join(tempOrbitDir, 'pre-commit');
  writeFileSync(hookPath, '#!/bin/sh\nexit 0\n', 'utf8');
  const changed = await assertNoEventLoopBlock(
    () => ensureExecutable(hookPath),
    250,
    { label: 'pre-commit:chmod', probeMs: 5 },
  );
  assert.equal(changed, true);
  if (process.platform !== 'win32') assert.notEqual(statSync(hookPath).mode & 0o111, 0);

  const calls = [];
  const fallback = await ensureExecutable(hookPath, {
    chmodFn: async () => { throw new Error('fixture chmod failure'); },
    execFileFn: async (...args) => { calls.push(args); },
  });
  assert.equal(fallback, true);
  assert.equal(calls[0][0], 'chmod');
  assert.deepEqual(calls[0][1], ['+x', hookPath]);
});

test('vault decrypt and write operations stay off the request thread', async () => {
  writeTestVault();
  const found = await assertNoEventLoopBlock(
    () => getVaultSecretStatusOffThread('found', null, { timeoutMs: 15_000 }),
    250,
    { label: 'GET /vault/:service', probeMs: 5 },
  );
  assert.equal(found.readiness.ok, true);
  assert.deepEqual(found.result, { status: 'ok', value: 'found-value' });

  const write = await assertNoEventLoopBlock(
    () => setVaultSecretOffThread('created', 'created-value', 'Created', null, { timeoutMs: 15_000 }),
    250,
    { label: 'POST /vault/:service', probeMs: 5 },
  );
  assert.equal(write.readiness.ok, true);
  assert.deepEqual(write.result, { ok: true });

  const created = await getVaultSecretStatusOffThread('created', null, { timeoutMs: 15_000 });
  assert.deepEqual(created.result, { status: 'ok', value: 'created-value' });
});

test('health liveness reads only the cached snapshot inside the 250ms budget', async () => {
  const cache = createHealthLivenessCache();
  cache.refresh(() => ({
    ok: true,
    status: 'ok',
    projectionBackpressure: { projects: Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [i, { pending: i }])) },
  }));
  const payload = await assertNoEventLoopBlock(
    () => cache.read({ uptime: 42, uptime_seconds: 42, isLocalhost: true }),
    250,
    { label: 'GET /health', probeMs: 5 },
  );
  assert.equal(payload.ok, true);
  assert.equal(payload.uptime, 42);
  assert.equal(Object.keys(payload.projectionBackpressure.projects).length, 2_000);
});

test('server wiring contains no targeted synchronous offender in the changed paths', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const chmodPath = between(server, '// Ensure executable without blocking', '// Refuse PTY unless');
  assert.match(chmodPath, /await ensureExecutable\(preCommitPath\)/);
  assert.doesNotMatch(chmodPath, /chmodSync|execSync/);

  const healthPath = between(server, 'function sendFastHealth', "app.get('/api/diagnostics/projection-backpressure'");
  assert.match(healthPath, /_healthLivenessCache\.read/);
  assert.doesNotMatch(healthPath, /buildFastHealthPayload|getRelayStatus|\.diagnostics\(|countRunningQueueSessions|process\.memoryUsage/);

  const vaultRoutes = between(server, "app.get('/vault'", "app.post('/api/sivants/save-token'");
  assert.match(vaultRoutes, /getVaultSecretStatusOffThread/);
  assert.match(vaultRoutes, /setVaultSecretOffThread/);
  assert.doesNotMatch(vaultRoutes, /\b(?:loadVault|getSecret|getSecretStatus|setSecret|deleteSecret|disableSecret)\s*\(/);
});

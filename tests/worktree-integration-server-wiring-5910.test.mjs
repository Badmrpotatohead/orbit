import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('isolated integration publishes the CAS-landed commit without requiring the detached live HEAD to contain it', () => {
  const integratedSignal = server.indexOf("source: 'isolated-integration-signal'");
  const ordinaryHeadGate = server.indexOf('_commitReachableFromHeadAsync(projectRoot, _durableVerifiedCommit)', integratedSignal);
  assert.ok(integratedSignal > 0, 'server must select durable integrated_commit_hash for publication');
  assert.ok(ordinaryHeadGate > integratedSignal, 'only the non-integrated verified commit may use live-HEAD reachability');
  assert.match(server.slice(integratedSignal - 900, integratedSignal + 400), /integrated_commit_hash/);
});

test('the runtime passes normalized worktree config into both provisioning and pooled pre-handoff verification', () => {
  assert.match(server, /await\s+_isoProvisionRunWorktreeAsync\(\{[\s\S]{0,300}worktreeConfig:\s*_isolationClaimCtx\?\.worktreeConfig/);
  assert.match(server, /poolSlotLimit:\s*_isoMaxRunWorktreesFor\(projectConfig\)/);
});

test('preferred canary slot failures remain row/slot scoped while required mode may pause', () => {
  const warmup = server.slice(
    server.indexOf("stage: 'pool-warmup'"),
    server.indexOf('const _isolationClaimHook', server.indexOf("stage: 'pool-warmup'")),
  );
  assert.match(warmup, /worktreeConfig\.isolation === 'required'/);
  assert.match(warmup, /slot quarantined, no shared-tree fallback/);
});

test('isolated API runners project and publish their canonical completion after integration', () => {
  const apiFinalizer = server.indexOf('await _finalizeApiExecutorIsolation({');
  const apiProjection = server.indexOf('const _apiProjectionEligible', apiFinalizer);
  const apiTerminalWrite = server.indexOf("if (_apiStatus === 'completed')", apiProjection);
  assert.ok(apiFinalizer > 0, 'API executor must use the isolated finalizer');
  assert.ok(apiProjection > apiFinalizer, 'API projection must follow durable integration');
  assert.ok(apiTerminalWrite > apiProjection, 'canonical projection must run before the API terminal row is published');
  const block = server.slice(apiProjection, apiTerminalWrite);
  assert.match(block, /_isoProjectCompletionEntry\(\{/);
  assert.match(block, /runPostCompletionAutoPush\(/);
  assert.match(block, /task REMAINS integrated; scheduling retries/);
});

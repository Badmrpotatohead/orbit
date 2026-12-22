// #7185 — the server-reachable run/salvage reconciler entry points must stay
// off the server thread.
//
// These are source-shape assertions on purpose. The behavioural proof lives in
// the runtime tripwire (tests/launch-containment-7185.test.mjs) and in
// scripts/launch-containment-stress-7185.mjs, which measures the real
// event-loop hold against a repository with 100 run branches. What a reviewer
// cannot see, and what this file pins, is that nobody re-imports the
// synchronous entry points into server.js — the single change that would put a
// whole-repository Git scan back on the event loop without failing anything.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const read = name => readFileSync(join(repoRoot, name), 'utf8');

test('server.js reaches the run-branch reconciler only through the worker', () => {
  const server = read('src/server.js');
  const importBlock = server.slice(0, server.indexOf('\nfunction '));
  for (const symbol of [
    'reconcileRunBranches',
    'landRunBranch',
    'landVerifiedDeadOwnerRunBranch',
    'listSalvageRefs',
    'discardSalvageRef',
  ]) {
    assert.ok(
      !new RegExp(`^\\s*${symbol},\\s*$`, 'm').test(importBlock),
      `server.js must not import the synchronous ${symbol}; use the worker-backed twin`,
    );
  }
  for (const asyncSymbol of [
    'reconcileRunBranchesAsync',
    'landRunBranchAsync',
    'listSalvageRefsAsync',
    'discardSalvageRefAsync',
  ]) {
    assert.match(server, new RegExp(`\\b${asyncSymbol}\\b`),
      `server.js must use ${asyncSymbol}`);
  }
});

test('the git executor worker owns every reconciler task', () => {
  const worker = read('src/git-executor-worker.js');
  for (const task of [
    'reconcile-run-branches',
    'land-run-branch',
    'list-salvage-refs',
    'discard-salvage-ref',
    'land-verified-dead-owner-run-branch',
  ]) {
    assert.match(worker, new RegExp(`'${task}'`), `git-executor-worker.js must handle '${task}'`);
  }
});

test('the reconciler accepts injected identities so no database crosses the worker boundary', () => {
  const reconciler = read('src/run-branch-reconciler.js');
  assert.match(reconciler, /function resolveIdentities\(db, projectSlug, identities\)/);
  assert.match(reconciler, /identities: injectedIdentities = null/);

  const asyncModule = read('src/run-branch-reconciler-async.js');
  assert.match(asyncModule, /export function readRunBranchIdentities\(db, projectSlug\)/);
  // The payload must carry plain rows, never a handle.
  assert.ok(!/\bdb\s*,\s*$/m.test(asyncModule.slice(asyncModule.indexOf('runGitTaskInWorker'))),
    'no database handle may be placed in a worker payload');
});

test('ensureIntegrationWorktree is awaited, not called synchronously', () => {
  const integration = read('src/worktree-run-integration.js');
  assert.match(integration, /export async function ensureIntegrationWorktree\(/,
    'the integration worktree refresh must be asynchronous');
  const callSites = [...integration.matchAll(/(\w+\s*=\s*)(await\s+)?ensureIntegrationWorktree\(/g)];
  assert.ok(callSites.length >= 4, `expected the four known call sites, found ${callSites.length}`);
  for (const site of callSites) {
    assert.ok(site[2], `ensureIntegrationWorktree must be awaited at "${site[0].trim()}"`);
  }
  // reset --hard and checkout --detach are the two blocks the 2026-09-05
  // reconciliation measured at ~33s and ~16s on the server thread.
  assert.match(integration, /const reset = await runGit\(worktreePath, \['reset', '--hard', tipCommit\]/);
  assert.match(integration, /const detach = await runGit\(worktreePath, \['checkout', '--detach', tipCommit\]/);
});

test('the tripwire is installed on both synchronous subprocess seams', () => {
  const facade = read('src/instrumented-child-process.js');
  for (const entry of ['spawnSync', 'execFileSync', 'execSync']) {
    assert.match(
      facade,
      new RegExp(`export function ${entry}\\([^)]*\\) \\{\\s*\\n\\s*assertNoServerThreadSubprocess\\(`),
      `${entry} must consult the tripwire before spawning`,
    );
  }
  const guard = read('src/launch-subprocess-guard.js');
  assert.match(guard, /export function runSynchronousSubprocess\(kind, command, invoke\) \{\s*\n\s*assertNoServerThreadSubprocess\(kind, command\);/,
    'defaultRunGit spawns through this seam and must be covered too');
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  startGitTruthReconcilerScheduler,
  stopGitTruthReconcilerScheduler,
} from '../src/git-truth-reconciler-scheduler.js';

function fakeTimers() {
  return {
    setTimeoutFn(callback, delay) { return { callback, delay, unref() {} }; },
    clearTimeoutFn() {},
    setIntervalFn(callback, delay) { return { callback, delay, unref() {} }; },
    clearIntervalFn() {},
  };
}

test('automatic git-truth sweeps never enumerate projects for synchronous branch reports', async () => {
  stopGitTruthReconcilerScheduler();
  let sweeps = 0;
  const projects = new Proxy({}, {
    ownKeys() {
      throw new Error('automatic path attempted to enumerate project Git refs');
    },
  });
  const scheduler = startGitTruthReconcilerScheduler({
    intervalMs: 60_000,
    loadConfigFn: () => ({ projects, settings: { gitTruthReconciler: {} } }),
    getDbFn: () => ({}),
    setVerdictFn: () => {},
    createReconcilerFn: ({ projects: received }) => {
      assert.equal(received, projects);
      return {
        async sweep() {
          sweeps += 1;
          return { scanned: 0, healed: 0, conflicts: 0, diagnostics: 0 };
        },
      };
    },
    logger: () => {},
    ...fakeTimers(),
  });

  await new Promise(resolve => setImmediate(resolve));
  for (let attempt = 0; attempt < 64; attempt += 1) {
    await scheduler.run(`stress-${attempt}`);
  }

  assert.equal(sweeps, 65, 'startup plus every repeated trigger remains responsive');
  scheduler.stop();
});

test('synchronous run-branch reconciliation is reachable only from explicit operator surfaces', () => {
  const root = process.cwd();
  const scheduler = readFileSync(join(root, 'src', 'git-truth-reconciler-scheduler.js'), 'utf8');
  const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  const cli = readFileSync(join(root, 'src', 'index.js'), 'utf8');

  assert.doesNotMatch(scheduler, /reconcileRunBranches|mayHaveRunOrSalvageRefs|countRunBranchGitSpawns/);
  const terminalListener = server.slice(
    server.indexOf('queueSetTerminalTransitionListener(({ afterRow }) =>'),
    server.indexOf('const AUTONOMY_SWEEP_MIN_INTERVAL_MS'),
  );
  assert.doesNotMatch(terminalListener, /reconcileRunBranches|requestRunBranchReconciliation/);
  assert.match(server, /reconcile-run-branches[\s\S]*reconcileRunBranches/);
  assert.match(cli, /command\('reconcile \[project\]'\)[\s\S]*reconcileRunBranches/);
});

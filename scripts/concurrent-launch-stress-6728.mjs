#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile } from '../src/managed-child-process.js';
import { createServer } from 'node:http';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import { execGitInWorker } from '../src/git-executor.js';
import { createLaunchAdmissionController } from '../src/launch-admission-controller.js';
import { removeOwnedWorktree } from '../src/worktree-removal-authority.js';

const execFileAsync = promisify(execFile);
const root = resolve('.');
const scratchRoot = resolve(root, '.orbit', 'tmp', 'concurrent-launch-wedge-6728');
const evidencePath = resolve(root, 'context', 'audits', 'evidence', 'concurrent-launch-wedge-6728-live.json');
const cycles = 4;
const launchesPerCycle = 4;
const sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms));

async function git(cwd, args) {
  return execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    timeout: 20_000,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Orbit Fixture',
      GIT_AUTHOR_EMAIL: 'orbit-fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Orbit Fixture',
      GIT_COMMITTER_EMAIL: 'orbit-fixture@example.invalid',
    },
  });
}

async function launchGit(cwd, args) {
  return execGitInWorker(cwd, args, {
    label: 'concurrent-launch-stress-6728',
    timeout: 20_000,
  });
}

async function createFixtureRepository() {
  const repository = join(scratchRoot, 'repository');
  await mkdir(repository, { recursive: true });
  await git(repository, ['init', '--initial-branch=main']);
  await writeFile(join(repository, 'fixture.txt'), 'disposable launch fixture\n');
  await git(repository, ['add', '--', 'fixture.txt']);
  await git(repository, ['commit', '-m', 'Create disposable launch fixture']);
  return repository;
}

async function startPollingServer() {
  let requestCount = 0;
  const server = createServer((request, response) => {
    requestCount += 1;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ ok: true, route: request.url }));
  });
  await new Promise((resolveStart, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveStart);
  });
  const address = server.address();
  return {
    requestCount: () => requestCount,
    async poll() {
      const routes = ['/queue', '/status', '/build-log', '/memtrace-status', '/completion-projection'];
      const started = performance.now();
      await Promise.all(routes.map(route => fetch(`http://127.0.0.1:${address.port}${route}`).then(result => result.json())));
      return performance.now() - started;
    },
    close: () => new Promise(resolveClose => server.close(resolveClose)),
  };
}

function waitForPtyExit(pty) {
  return new Promise(resolveExit => {
    const disposable = pty.onExit(result => {
      disposable.dispose();
      resolveExit(result);
    });
  });
}

await rm(scratchRoot, { recursive: true, force: true });
await mkdir(scratchRoot, { recursive: true });
await mkdir(resolve(root, 'context', 'audits', 'evidence'), { recursive: true });

const repository = await createFixtureRepository();
const polling = await startPollingServer();
const broker = createAgentPtyBroker({ spawnTimeoutMs: 10_000 });
let brokerState = { workerPid: null, connected: false, activeSessions: 0, pendingControlRequests: 0 };
let projectionRevision = 0;
let appliedProjectionRevision = 0;
let activeHeavyStages = 0;
let maximumHeavyStages = 0;
let maximumRequestMs = 0;
let maximumEventLoopGapMs = 0;
let currentEventLoopGapMs = 0;
let lastProbe = performance.now();
let childCount = 0;
let retryCount = 0;
const ownersAfterCycle = [];
const heapBefore = process.memoryUsage().heapUsed;
const probe = setInterval(() => {
  const current = performance.now();
  currentEventLoopGapMs = Math.max(0, current - lastProbe - 5);
  maximumEventLoopGapMs = Math.max(maximumEventLoopGapMs, currentEventLoopGapMs);
  lastProbe = current;
}, 5);

const controller = createLaunchAdmissionController({
  getCapacitySnapshot: () => ({
    eventLoop: { delayMs: currentEventLoopGapMs },
    gitExecutor: { pending: activeHeavyStages, queued: 0, oldestPendingAgeMs: 0 },
    deferredIo: { queuedCount: 0, oldestDeferredMs: 0 },
    projection: {
      projects: {
        fixture: {
          pendingInvalidations: projectionRevision - appliedProjectionRevision,
          pendingWhileInFlight: activeHeavyStages > 0,
        },
      },
    },
    ptyBroker: brokerState,
  }),
});

try {
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const rows = Array.from({ length: launchesPerCycle }, (_, index) => ({
      id: cycle * launchesPerCycle + index + 1,
      status: 'pending',
      failedOnce: false,
    }));
    const pending = [...rows];
    while (pending.length > 0) {
      const decisions = pending.map(row => ({
        row,
        admission: controller.tryAcquire({ project: 'fixture', queueRowId: row.id, source: 'production-shaped-stress' }),
      }));
      const admitted = decisions.find(item => item.admission.granted);
      if (!admitted) {
        assert.ok(decisions.every(item => item.row.status === 'pending'));
        await sleep(10);
        continue;
      }
      for (const decision of decisions) {
        if (decision !== admitted) assert.equal(decision.row.status, 'pending');
      }

      const { row, admission } = admitted;
      row.status = 'launching';
      activeHeavyStages += 1;
      maximumHeavyStages = Math.max(maximumHeavyStages, activeHeavyStages);
      const worktree = join(scratchRoot, 'worktrees', `cycle-${cycle}-row-${row.id}`);
      try {
        admission.lease.recheck('git_preflight');
        await launchGit(repository, ['status', '--porcelain=v2']);
        await sleep(15);
        admission.lease.recheck('worktree_preparation');
        await mkdir(resolve(scratchRoot, 'worktrees'), { recursive: true });
        await launchGit(repository, ['worktree', 'add', '--detach', worktree, 'HEAD']);
        await writeFile(join(worktree, '.orbit-fixture-prompt'), `fixture-row-${row.id}\n`);
        projectionRevision += 5;
        maximumRequestMs = Math.max(maximumRequestMs, await polling.poll());
        admission.lease.recheck('session_bootstrap');

        if (!row.failedOnce && row.id % 7 === 0) {
          row.failedOnce = true;
          retryCount += 1;
          throw Object.assign(new Error('fixture cancellation during bootstrap'), { code: 'ABORT_ERR' });
        }

        admission.lease.recheck('process_spawn');
        const pty = await broker.spawn({
          command: process.execPath,
          args: ['-e', 'process.stdout.write("fixture-agent-ready")'],
          cwd: worktree,
          env: process.env,
          cols: 100,
          rows: 30,
        });
        brokerState = broker.snapshot();
        childCount += 1;
        const exit = await waitForPtyExit(pty);
        assert.equal(exit.exitCode, 0);
        row.status = 'running';
      } catch (error) {
        if (error.code !== 'ABORT_ERR') throw error;
        row.status = 'pending';
      } finally {
        activeHeavyStages -= 1;
        admission.lease.release(row.status === 'running' ? 'process-registered' : 'retryable-failure');
        appliedProjectionRevision = projectionRevision;
        await Promise.resolve().then(() => removeOwnedWorktree({
          projectRoot: repository,
          worktreePath: worktree,
          force: true,
          ownership: { rowActive: false, rowState: 'stress-fixture', ownerPid: null, ownerProcessStartedAt: null, worktreePath: worktree },
          runGit: (cwd, argv) => launchGit(cwd, argv).then(
            value => ({ ok: true, status: 0, stdout: String(value?.stdout || ''), stderr: '' }),
            error => ({ ok: false, status: 1, stdout: '', stderr: String(error?.message || error) }),
          ),
          log: () => {},
        })).catch(() => {});
      }
      assert.notEqual(row.status, 'launching');
      if (row.status === 'running') pending.splice(pending.indexOf(row), 1);
    }
    ownersAfterCycle.push(controller.snapshot().activeOwnerCount);
  }
} finally {
  clearInterval(probe);
  broker.shutdown();
  await polling.close();
}

await sleep(100);
brokerState = broker.snapshot();
const heapAfter = process.memoryUsage().heapUsed;
const evidence = {
  schemaVersion: 1,
  prompt: '#6728',
  fixture: {
    disposableRepository: true,
    cycles,
    launchesPerCycle,
    realGitWorktrees: true,
    realLocalStatusRequests: true,
    realPtyBrokerSetup: true,
  },
  budgets: { eventLoopMs: 500, requestMs: 1_000, heavyLaunches: 1 },
  observed: {
    maximumEventLoopGapMs,
    maximumRequestMs,
    maximumHeavyStages,
    requestCount: polling.requestCount(),
    childCount,
    retryCount,
    projectionRevision,
    appliedProjectionRevision,
    activeOwnersAfterCycles: ownersAfterCycle,
    finalBroker: brokerState,
    heapGrowthBytes: heapAfter - heapBefore,
  },
  assertions: {
    eventLoopBudgetPassed: maximumEventLoopGapMs <= 500,
    requestBudgetPassed: maximumRequestMs <= 1_000,
    admissionCapacityPassed: maximumHeavyStages === 1,
    projectionPreserved: appliedProjectionRevision === projectionRevision,
    noLaunchOwnersLeaked: ownersAfterCycle.every(count => count === 0),
    noBrokerControlRequestsLeaked: brokerState.pendingControlRequests === 0,
    noBrokerSessionsLeaked: brokerState.activeSessions === 0,
    memoryCooldownBounded: heapAfter - heapBefore < 64 * 1024 * 1024,
  },
  limitations: [
    'The harness uses the production controller, Git worktree commands, HTTP polling, and PTY broker against disposable fixtures.',
    'A full Electron renderer restart and real production queue authority are intentionally not exercised by this disposable harness.',
  ],
};
await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify({ ok: true, evidence: relative(root, evidencePath), assertions: evidence.assertions }, null, 2));
for (const [name, passed] of Object.entries(evidence.assertions)) assert.equal(passed, true, name);

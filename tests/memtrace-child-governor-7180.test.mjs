// Prompt #7180 — the freshness catch-up path used to spawn one `memtrace mcp`
// child per repository per reconcile cycle with no concurrency bound. These
// tests pin the three invariants that make the 17- and 23-process piles
// impossible: one client per cycle, a hard cap of two governed children, and a
// guaranteed kill for any child that outlives its timeout.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';

// The governor deliberately unrefs its lease and wait timers so it can never
// hold a host process open. Several tests below wait only on those timers, so
// the suite keeps one referenced handle alive for its own duration.
const keepAlive = setInterval(() => {}, 60_000);
after(() => clearInterval(keepAlive));
import {
  MEMTRACE_CHILD_CAP,
  MEMTRACE_CHILD_LANES,
  MemtraceChildGovernor,
} from '../src/memtrace-child-governor.js';
import {
  MEMTRACE_FRESHNESS_STATES,
  MemtraceFreshnessReconciler,
  isMemtraceBackendBusy,
  openOwnerRoutedMemtraceSession,
} from '../src/memtrace-freshness.js';

const HEAD_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function testGovernor(overrides = {}) {
  const killed = [];
  const governor = new MemtraceChildGovernor({
    hookProcessExit: false,
    isAlive: () => true,
    killTree: async (pid) => { killed.push(pid); return true; },
    killTreeSync: (pid) => { killed.push(pid); return { ok: true }; },
    ...overrides,
  });
  return { governor, killed };
}

function repoAt(index) {
  return {
    repo_id: `Repo${index}`,
    display_name: `Repo${index}`,
    path: `C:\\Sivants Projects\\Repo${index}`,
    current_branch: 'main',
    graph_head_sha: HEAD_A,
    graph_head_at: '2026-09-05T10:00:00Z',
  };
}

/**
 * A stand-in `memtrace mcp` owner. Every constructed client counts as one
 * spawned child process.
 */
function countingClientFactory({ spawns, pid = 4242, hangOnIndex = false } = {}) {
  return async () => {
    spawns.count += 1;
    const transport = { pid: pid + spawns.count, async close() {} };
    const client = {
      async listTools() {
        return { tools: ['list_watched_paths', 'watch_directory', 'index_directory', 'check_job_status'].map(name => ({ name })) };
      },
      async callTool(request) {
        spawns.calls.push(request.name);
        if (request.name === 'list_watched_paths') return { structuredContent: { paths: [] } };
        if (request.name === 'watch_directory') return { structuredContent: { ok: true } };
        if (request.name === 'index_directory') {
          if (hangOnIndex) return new Promise(() => {});
          return { structuredContent: { job_id: `job-${spawns.calls.length}` } };
        }
        if (request.name === 'check_job_status') return { structuredContent: { status: 'done', stage: 'done' } };
        throw new Error(`unexpected tool ${request.name}`);
      },
      async close() {},
    };
    return { client, transport };
  };
}

function sessionOptions({ spawns, governor, repositories, hangOnIndex = false, leaseTimeoutMs = null }) {
  return {
    command: 'C:\\OrbitData\\memtrace.exe',
    installationSource: 'orbit-local',
    cwd: 'C:\\Sivants Projects\\Repo0',
    workspaceName: 'core',
    repositories,
    verifyOwner: async () => ({ state: 'correct', ownerPid: 4242 }),
    clientFactory: countingClientFactory({ spawns, hangOnIndex }),
    governor,
    leaseTimeoutMs,
    sleepFn: () => Promise.resolve(),
  };
}

test('a reconcile cycle over many stale repositories spawns exactly one MCP client', async () => {
  const { governor } = testGovernor();
  const spawns = { count: 0, calls: [] };
  const repos = [0, 1, 2, 3, 4].map(repoAt);
  const live = new Map(repos.map(repo => [repo.repo_id, { ...repo }]));

  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => HEAD_B,
    isAncestor: async () => true,
    openIndexSession: async () => openOwnerRoutedMemtraceSession(
      sessionOptions({ spawns, governor, repositories: repos }),
    ),
    refreshRepository: async (repoId) => ({ repo: live.get(repoId), jobs: [], episodes: [] }),
    sleepFn: () => Promise.resolve(),
  });

  // Every repository's graph advances to the live Git HEAD through the shared client.
  const originalOpen = reconciler.openIndexSession;
  reconciler.openIndexSession = async (...args) => {
    const session = await originalOpen(...args);
    const request = session.requestIncrementalIndex.bind(session);
    session.requestIncrementalIndex = async (indexRequest) => {
      const result = await request(indexRequest);
      live.set(indexRequest.repoId, { ...live.get(indexRequest.repoId), graph_head_sha: HEAD_B });
      return result;
    };
    return session;
  };

  const snapshot = await reconciler.reconcile(repos, { source: 'startup' });

  assert.equal(spawns.count, 1, 'one client per cycle, not one per repository');
  assert.equal(spawns.calls.filter(name => name === 'index_directory').length, 5);
  assert.equal(snapshot.repositories.length, 5);
  for (const status of snapshot.repositories) {
    assert.equal(status.state, MEMTRACE_FRESHNESS_STATES.CURRENT);
  }
  assert.equal(governor.activeCount, 0, 'the cycle releases its governed slot');
});

test('the catch-up session is closed and its child force-killed on every exit path', async () => {
  const { governor, killed } = testGovernor();
  const spawns = { count: 0, calls: [] };
  const repos = [repoAt(0)];
  const session = await openOwnerRoutedMemtraceSession(sessionOptions({ spawns, governor, repositories: repos }));
  assert.equal(governor.activeCount, 1);
  await session.close();
  assert.equal(governor.activeCount, 0);
  assert.deepEqual(killed, [4243], 'a child still alive after a graceful close is force-killed');
});

test('a hanging catch-up child is killed when its lease timeout elapses', async () => {
  const { governor, killed } = testGovernor();
  const spawns = { count: 0, calls: [] };
  const repos = [repoAt(0)];
  const session = await openOwnerRoutedMemtraceSession(sessionOptions({
    spawns, governor, repositories: repos, hangOnIndex: true, leaseTimeoutMs: 25,
  }));

  await assert.rejects(
    session.requestIncrementalIndex({ path: repos[0].path, repoId: 'Repo0', branch: 'main' }),
    error => error?.code === 'MEMTRACE_CHILD_TIMEOUT',
  );
  assert.deepEqual(killed, [4243]);
  assert.equal(governor.activeCount, 0, 'a timed-out lease never keeps its slot');
  await session.close();
});

test('a child tracked after its lease settled is killed instead of leaking', async () => {
  const { governor, killed } = testGovernor();
  const lease = await governor.acquire(MEMTRACE_CHILD_LANES.STATUS, { label: 'probe' });
  await governor.release(lease, 'done');
  lease.track({ pid: 7777 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(killed, [7777]);
});

test('at most two self-spawned Memtrace children are alive when registration and catch-up overlap', async () => {
  const { governor } = testGovernor();
  assert.equal(governor.cap, MEMTRACE_CHILD_CAP);

  const catchUp = await governor.acquire(MEMTRACE_CHILD_LANES.CATCH_UP, { label: 'catch-up' });
  const registration = await governor.acquire(MEMTRACE_CHILD_LANES.REGISTRATION, { label: 'registration' });
  assert.equal(governor.activeCount, 2);

  // A second catch-up child cannot exist even under a generous wait.
  await assert.rejects(
    governor.acquire(MEMTRACE_CHILD_LANES.CATCH_UP, { label: 'second catch-up', waitMs: 20 }),
    error => error?.code === 'MEMTRACE_CHILD_BUSY',
  );
  // Nor can an opportunistic status probe push the total past the cap.
  await assert.rejects(
    governor.acquire(MEMTRACE_CHILD_LANES.STATUS, { label: 'status probe' }),
    error => error?.code === 'MEMTRACE_CHILD_BUSY',
  );
  assert.equal(governor.activeCount, 2);

  // A queued waiter is admitted the moment a slot frees, and never before.
  const queued = governor.acquire(MEMTRACE_CHILD_LANES.CATCH_UP, { label: 'queued catch-up', waitMs: 1_000 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(governor.activeCount, 2);
  await governor.release(catchUp, 'done');
  const admitted = await queued;
  assert.equal(governor.activeCount, 2);

  await governor.release(admitted, 'done');
  await governor.release(registration, 'done');
  assert.equal(governor.activeCount, 0);
});

test('a persistent Cortex child yields its slot to structural catch-up work', async () => {
  const { governor, killed } = testGovernor();
  const cortex = await governor.acquire(MEMTRACE_CHILD_LANES.CORTEX, { label: 'cortex' });
  cortex.track({ pid: 5150 });
  const registration = await governor.acquire(MEMTRACE_CHILD_LANES.REGISTRATION, { label: 'registration' });
  assert.equal(governor.activeCount, 2);

  const catchUp = await governor.acquire(MEMTRACE_CHILD_LANES.CATCH_UP, { label: 'catch-up', waitMs: 500 });
  assert.equal(governor.activeCount, 2, 'eviction keeps the cap, it does not raise it');
  assert.equal(cortex.isActive(), false);
  assert.deepEqual(killed, [5150]);

  await governor.release(catchUp, 'done');
  await governor.release(registration, 'done');
});

test('a Memtrace daemon generation change force-kills every attached child', async () => {
  const { governor, killed } = testGovernor();
  governor.setGeneration(1000, 'initial');
  const lease = await governor.acquire(MEMTRACE_CHILD_LANES.CATCH_UP, { label: 'catch-up' });
  lease.track({ pid: 8181 });
  governor.setGeneration(2000, 'daemon restarted');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(killed, [8181]);
  assert.equal(governor.activeCount, 0);
});

test('process-exit teardown kills tracked children synchronously', () => {
  const { governor, killed } = testGovernor();
  const lease = governor._createLease(MEMTRACE_CHILD_LANES.CATCH_UP, { maxConcurrent: 1, waitMs: 0, timeoutMs: 0, evictable: false, priority: 40 }, {});
  lease.track({ pid: 9191 });
  governor.killAllSync('process-exit');
  assert.deepEqual(killed, [9191]);
  assert.equal(governor.activeCount, 0);
});

test('a failed repository is not retried in the same cycle and cools down across cycles', async () => {
  const { governor } = testGovernor();
  const spawns = { count: 0, calls: [] };
  const repos = [repoAt(0)];
  let clock = 0;
  let indexAttempts = 0;

  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => HEAD_B,
    isAncestor: async () => true,
    retryLimit: 2,
    failureCooldownMs: 60_000,
    now: () => clock,
    openIndexSession: async () => {
      const session = await openOwnerRoutedMemtraceSession(sessionOptions({ spawns, governor, repositories: repos }));
      session.requestIncrementalIndex = async () => {
        indexAttempts += 1;
        throw Object.assign(new Error('derived-store lease conflict while replay is busy'), { code: 'MEMTRACE_INDEXING_BLOCKED' });
      };
      return session;
    },
    refreshRepository: async () => ({ repo: repos[0], jobs: [], episodes: [] }),
    sleepFn: () => Promise.resolve(),
  });

  const first = await reconciler.reconcile(repos, { source: 'startup' });
  assert.equal(indexAttempts, 2, 'the existing per-repo retry budget still applies through the shared client');
  assert.equal(first.repositories[0].state, MEMTRACE_FRESHNESS_STATES.BLOCKED_INDEXING);

  clock = 30_000;
  const second = await reconciler.reconcile(repos, { source: 'periodic' });
  assert.equal(indexAttempts, 2, 'a cooled-down repository is not re-attempted');
  assert.equal(spawns.count, 1, 'a cycle with no eligible work opens no client at all');
  assert.match(second.repositories[0].explanation, /next attempt is held off/);

  clock = 120_000;
  await reconciler.reconcile(repos, { source: 'periodic' });
  assert.equal(indexAttempts, 4, 'catch-up resumes once the cooldown elapses');
});

test('catch-up waits for daemon warmup before opening its client, and never cancels the cycle', async () => {
  const { governor } = testGovernor();
  const spawns = { count: 0, calls: [] };
  const repos = [repoAt(0)];
  const order = [];
  const live = { ...repos[0] };

  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => HEAD_B,
    isAncestor: async () => true,
    waitForBackendIdle: async () => { order.push('waited'); },
    openIndexSession: async () => {
      order.push('opened');
      const session = await openOwnerRoutedMemtraceSession(sessionOptions({ spawns, governor, repositories: repos }));
      const request = session.requestIncrementalIndex.bind(session);
      session.requestIncrementalIndex = async (indexRequest) => {
        const result = await request(indexRequest);
        live.graph_head_sha = HEAD_B;
        return result;
      };
      return session;
    },
    refreshRepository: async () => ({ repo: live, jobs: [], episodes: [] }),
    sleepFn: () => Promise.resolve(),
  });

  const snapshot = await reconciler.reconcile(repos, { source: 'startup' });
  assert.deepEqual(order, ['waited', 'opened']);
  assert.equal(snapshot.repositories[0].state, MEMTRACE_FRESHNESS_STATES.CURRENT);
});

test('catch-up defers without opening a client while the backend remains busy', async () => {
  const repos = [repoAt(0)];
  let opened = 0;
  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => HEAD_B,
    isAncestor: async () => true,
    waitForBackendIdle: async () => false,
    openIndexSession: async () => {
      opened += 1;
      throw new Error('must not open while busy');
    },
    refreshRepository: async () => ({ repo: repos[0], jobs: [], episodes: [] }),
  });

  const snapshot = await reconciler.reconcile(repos, { source: 'startup' });
  assert.equal(opened, 0);
  assert.equal(snapshot.repositories[0].state, MEMTRACE_FRESHNESS_STATES.STALE);
});

test('a readiness probe that throws or reports an unknown backend still lets catch-up run', async () => {
  const { governor } = testGovernor();
  const spawns = { count: 0, calls: [] };
  const repos = [repoAt(0)];
  const live = { ...repos[0] };

  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => HEAD_B,
    isAncestor: async () => true,
    waitForBackendIdle: async () => { throw new Error('health probe unavailable'); },
    openIndexSession: async () => {
      const session = await openOwnerRoutedMemtraceSession(sessionOptions({ spawns, governor, repositories: repos }));
      const request = session.requestIncrementalIndex.bind(session);
      session.requestIncrementalIndex = async (indexRequest) => {
        const result = await request(indexRequest);
        live.graph_head_sha = HEAD_B;
        return result;
      };
      return session;
    },
    refreshRepository: async () => ({ repo: live, jobs: [], episodes: [] }),
    sleepFn: () => Promise.resolve(),
  });

  const snapshot = await reconciler.reconcile(repos, { source: 'startup' });
  assert.equal(spawns.count, 1);
  assert.equal(snapshot.repositories[0].state, MEMTRACE_FRESHNESS_STATES.CURRENT);
});

test('backend busy detection reads warmup signals but never guesses from silence', () => {
  assert.equal(isMemtraceBackendBusy(null), false);
  assert.equal(isMemtraceBackendBusy({ status: 'ok' }), false);
  assert.equal(isMemtraceBackendBusy({ status: 'warming' }), true);
  assert.equal(isMemtraceBackendBusy({ status: 'ok', indexing: true }), true);
  assert.equal(isMemtraceBackendBusy({ status: 'ok', active_jobs: 3 }), true);
  assert.equal(isMemtraceBackendBusy({ status: 'ok', active_jobs: 0 }), false);
});

test('a second trigger while a cycle is running does not open a second client', async () => {
  const { governor } = testGovernor();
  const spawns = { count: 0, calls: [] };
  const repos = [repoAt(0)];
  const live = { ...repos[0] };
  let releaseIndex;
  let indexStarted;
  const gate = new Promise(resolve => { releaseIndex = resolve; });
  const started = new Promise(resolve => { indexStarted = resolve; });

  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => HEAD_B,
    isAncestor: async () => true,
    openIndexSession: async () => {
      const session = await openOwnerRoutedMemtraceSession(sessionOptions({ spawns, governor, repositories: repos }));
      const request = session.requestIncrementalIndex.bind(session);
      session.requestIncrementalIndex = async (indexRequest) => {
        indexStarted();
        await gate;
        const result = await request(indexRequest);
        live.graph_head_sha = HEAD_B;
        return result;
      };
      return session;
    },
    refreshRepository: async () => ({ repo: live, jobs: [], episodes: [] }),
    sleepFn: () => Promise.resolve(),
  });

  const first = reconciler.reconcile(repos, { source: 'startup' });
  await started;
  const second = await reconciler.reconcile(repos, { source: 'periodic' });
  assert.equal(spawns.count, 1);
  assert.equal(second.repositories[0].state, MEMTRACE_FRESHNESS_STATES.CATCHING_UP);
  releaseIndex();
  await first;
  assert.equal(spawns.count, 1);
  assert.equal(governor.activeCount, 0);
});

test('a cycle with nothing stale opens no Memtrace child at all', async () => {
  const { governor } = testGovernor();
  const spawns = { count: 0, calls: [] };
  const repos = [repoAt(0), repoAt(1)];
  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => HEAD_A,
    isAncestor: async () => true,
    openIndexSession: async () => openOwnerRoutedMemtraceSession(sessionOptions({ spawns, governor, repositories: repos })),
    refreshRepository: async () => ({ repo: repos[0], jobs: [], episodes: [] }),
  });
  const snapshot = await reconciler.reconcile(repos, { source: 'periodic' });
  assert.equal(spawns.count, 0);
  assert.equal(snapshot.repositories.every(status => status.state === MEMTRACE_FRESHNESS_STATES.CURRENT), true);
});

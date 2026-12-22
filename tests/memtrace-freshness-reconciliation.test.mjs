import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MEMTRACE_FRESHNESS_STATES,
  MemtraceFreshnessReconciler,
  evaluateMemtraceFreshness,
  extractProvenGraphHead,
  isMemtraceStoreMembershipError,
  openOwnerRoutedMemtraceSession,
  runOwnerRoutedMemtraceOperation,
  summarizeMemtraceFreshness,
} from '../src/memtrace-freshness.js';
import { validateMemtraceWorkspaceIdentity } from '../src/memtrace-workspace.js';

const HEAD_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const HEAD_C = 'cccccccccccccccccccccccccccccccccccccccc';

function repo(overrides = {}) {
  return {
    repo_id: 'Orbit',
    display_name: 'Orbit',
    path: 'C:\\Sivants Projects\\Orbit',
    current_branch: 'orbit/workspace',
    graph_head_sha: HEAD_A,
    graph_head_at: '2026-08-24T10:00:00Z',
    ...overrides,
  };
}

function immediateSleep() {
  return Promise.resolve();
}

test('a graph behind Git after downtime triggers targeted incremental owner catch-up', async () => {
  let liveRepo = repo();
  const calls = [];
  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => HEAD_B,
    isAncestor: async () => true,
    requestIncrementalIndex: async request => {
      calls.push(request);
      liveRepo = { ...liveRepo, graph_head_sha: HEAD_B, graph_head_at: '2026-08-24T11:00:00Z' };
      return { structuralComplete: true, jobs: [] };
    },
    refreshRepository: async () => ({ repo: liveRepo, jobs: [], episodes: [] }),
    sleepFn: immediateSleep,
  });

  const snapshot = await reconciler.reconcile([liveRepo], { source: 'startup' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    path: liveRepo.path,
    repoId: 'Orbit',
    branch: 'orbit/workspace',
    targetHead: HEAD_B,
    incremental: true,
    clearExisting: false,
  });
  assert.equal(snapshot.repositories[0].state, MEMTRACE_FRESHNESS_STATES.CURRENT);
});

test('a current watcher-maintained graph does not trigger indexing', async () => {
  let calls = 0;
  const watched = repo({ graph_head_sha: null });
  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => HEAD_B,
    readFallbackEvidence: async () => ({
      jobs: [],
      episodes: [{ repo_id: 'Orbit', branch: 'orbit/workspace', source_type: 'working_tree', base_commit_sha: HEAD_B, reference_time: '2026-08-24T11:00:00Z' }],
    }),
    requestIncrementalIndex: async () => { calls += 1; },
  });

  const snapshot = await reconciler.reconcile([watched]);
  assert.equal(calls, 0);
  assert.equal(snapshot.repositories[0].state, MEMTRACE_FRESHNESS_STATES.CURRENT);
  assert.equal(snapshot.repositories[0].watcherMaintained, true);
});

test('a large-store startup skip does not suppress targeted catch-up', async () => {
  let calls = 0;
  let liveRepo = repo({ startup_auto_index_skipped: true, store_size_bytes: 99_000_000_000 });
  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => HEAD_B,
    isAncestor: async () => true,
    requestIncrementalIndex: async () => {
      calls += 1;
      liveRepo = { ...liveRepo, graph_head_sha: HEAD_B };
      return { structuralComplete: true, jobs: [] };
    },
    refreshRepository: async () => ({ repo: liveRepo, jobs: [], episodes: [] }),
  });
  const snapshot = await reconciler.reconcile([liveRepo]);
  assert.equal(calls, 1);
  assert.equal(snapshot.repositories[0].state, MEMTRACE_FRESHNESS_STATES.CURRENT);
});

test('concurrent reconciliation triggers remain single-flight per repository and branch', async () => {
  let releaseIndex;
  let markIndexStarted;
  let calls = 0;
  let liveRepo = repo();
  const indexGate = new Promise(resolve => { releaseIndex = resolve; });
  const indexStarted = new Promise(resolve => { markIndexStarted = resolve; });
  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => HEAD_B,
    isAncestor: async () => true,
    requestIncrementalIndex: async () => {
      calls += 1;
      markIndexStarted();
      await indexGate;
      liveRepo = { ...liveRepo, graph_head_sha: HEAD_B };
      return { structuralComplete: true, jobs: [] };
    },
    refreshRepository: async () => ({ repo: liveRepo, jobs: [], episodes: [] }),
  });

  const first = reconciler.reconcile([liveRepo], { source: 'startup' });
  await indexStarted;
  const second = reconciler.reconcile([liveRepo], { source: 'periodic' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  releaseIndex();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(reconciler.snapshot().repositories[0].state, MEMTRACE_FRESHNESS_STATES.CURRENT);
});

function fakeOwnerClient({ jobStages = ['embeddings'], watched = [] } = {}) {
  const calls = [];
  return {
    calls,
    client: {
      async listTools() {
        return { tools: ['list_watched_paths', 'watch_directory', 'index_directory', 'check_job_status'].map(name => ({ name })) };
      },
      async callTool(request) {
        calls.push(request);
        if (request.name === 'list_watched_paths') return { structuredContent: { paths: watched } };
        if (request.name === 'watch_directory') return { structuredContent: { ok: true } };
        if (request.name === 'index_directory') return { structuredContent: { job_id: 'job-1' } };
        if (request.name === 'check_job_status') {
          const stage = jobStages.shift() || 'done';
          return { structuredContent: { job_id: 'job-1', status: stage === 'done' ? 'done' : 'running', stage, target_head_sha: HEAD_B } };
        }
        throw new Error(`unexpected tool ${request.name}`);
      },
      async close() {},
    },
    transport: { async close() {} },
  };
}

test('catch-up uses Orbit packaged MCP owner, restores every workspace watcher, and never bypasses foreign-install protection', async () => {
  const fake = fakeOwnerClient();
  let factoryOptions = null;
  const members = [repo(), repo({ repo_id: 'BLC', display_name: 'BLC', path: 'C:\\Sivants Projects\\BLC', current_branch: 'master' })];
  const result = await runOwnerRoutedMemtraceOperation({
    command: 'C:\\OrbitData\\memtrace.exe',
    commandArgs: [],
    installationSource: 'orbit-local',
    cwd: members[0].path,
    env: {
      MEMTRACE_ALLOW_FOREIGN_INSTALL_WRITES: '1',
      MEMTRACE_NO_REPLAY: '1',
      MEMTRACE_SKIP_EMBED: '1',
    },
    workspaceName: 'core',
    repositories: members,
    indexRequest: { path: members[0].path, repoId: 'Orbit', branch: 'orbit/workspace' },
    verifyOwner: async () => ({ state: 'correct', ownerPid: 4242 }),
    clientFactory: async options => {
      factoryOptions = options;
      return fake;
    },
    sleepFn: immediateSleep,
  });

  assert.deepEqual(factoryOptions.args, ['mcp', '--workspace', 'core']);
  assert.equal(factoryOptions.env.MEMTRACE_OWNER_ATTACH, '1');
  assert.equal(factoryOptions.env.MEMTRACE_ALLOW_FOREIGN_INSTALL_WRITES, undefined);
  assert.equal(factoryOptions.env.MEMTRACE_NO_REPLAY, undefined);
  assert.equal(factoryOptions.env.MEMTRACE_SKIP_EMBED, undefined);
  assert.equal(fake.calls.filter(call => call.name === 'watch_directory').length, 2);
  const indexCall = fake.calls.find(call => call.name === 'index_directory');
  assert.deepEqual(indexCall.arguments, {
    path: members[0].path,
    repo_id: 'Orbit',
    branch: 'orbit/workspace',
    incremental: true,
    clear_existing: false,
    skip_embed: false,
    defer_replay: false,
  });
  assert.equal(result.structuralComplete, true);
  assert.equal(result.secondaryWarming, true);
});

test('parent-mode catch-up attaches from the folder-group root after live data-dir and roster verification', async () => {
  const fake = fakeOwnerClient();
  const parentRoot = 'C:\\Sivants Projects';
  const orbitRepo = repo();
  let factoryOptions = null;
  const verifyOwner = async () => ({
    ...validateMemtraceWorkspaceIdentity({
      workspaceMode: 'parent',
      workspacePath: parentRoot,
      projectRoot: orbitRepo.path,
      repos: [orbitRepo],
      health: { data_dir: `${parentRoot}\\.memdb` },
      responsive: true,
    }),
    ownerPid: 4242,
  });

  const result = await runOwnerRoutedMemtraceOperation({
    command: 'C:\\OrbitData\\memtrace.exe',
    installationSource: 'orbit-local',
    cwd: orbitRepo.path,
    workspaceMode: 'parent',
    workspacePath: parentRoot,
    repositories: [orbitRepo],
    verifyOwner,
    clientFactory: async options => {
      factoryOptions = options;
      return fake;
    },
  });

  assert.deepEqual(factoryOptions.args, ['mcp']);
  assert.equal(factoryOptions.cwd, parentRoot);
  assert.equal(result.ok, true);
  assert.equal(result.ownerPid, 4242);
});

test('a verified parent identity remains eligible when a slow port scan cannot resolve its PID', async () => {
  const fake = fakeOwnerClient();
  const logs = [];
  const result = await runOwnerRoutedMemtraceOperation({
    command: 'C:\\OrbitData\\memtrace.exe',
    installationSource: 'orbit-local',
    cwd: 'C:\\Sivants Projects\\Orbit',
    workspaceMode: 'parent',
    workspacePath: 'C:\\Sivants Projects',
    verifyOwner: async () => ({ state: 'correct', identityEvidence: { reposResult: true, orbitPresent: true, actualDataDir: true } }),
    clientFactory: async () => fake,
    log: line => logs.push(line),
  });

  assert.equal(result.ok, true);
  assert.equal(result.ownerPid, null);
  assert.deepEqual(logs, []);
});

test('owner verification failures log the exact failed identity precondition', async () => {
  const logs = [];
  await assert.rejects(runOwnerRoutedMemtraceOperation({
    command: 'C:\\OrbitData\\memtrace.exe',
    installationSource: 'orbit-local',
    cwd: 'C:\\Sivants Projects\\Orbit',
    workspaceMode: 'parent',
    workspacePath: 'C:\\Sivants Projects',
    verifyOwner: async () => ({ state: 'inconclusive', failedPrecondition: 'orbitPresent', message: 'roster did not contain Orbit' }),
    log: line => logs.push(line),
  }), error => error?.code === 'MEMTRACE_OWNER_MISMATCH' && error?.ownerVerification?.precondition === 'orbitPresent');
  assert.match(logs[0], /"precondition":"orbitPresent"/);
});

test('owner PID changing during MCP attach blocks before index_directory is called', async () => {
  const fake = fakeOwnerClient();
  let checks = 0;
  await assert.rejects(runOwnerRoutedMemtraceOperation({
    command: 'C:\\OrbitData\\memtrace.exe',
    installationSource: 'orbit-local',
    cwd: 'C:\\Sivants Projects\\Orbit',
    workspaceName: 'core',
    repositories: [repo()],
    indexRequest: { path: repo().path, repoId: 'Orbit', branch: 'orbit/workspace' },
    verifyOwner: async () => ({ state: 'correct', ownerPid: ++checks === 1 ? 4242 : 4343 }),
    clientFactory: async () => fake,
  }), error => error?.code === 'MEMTRACE_OWNER_MISMATCH');
  assert.equal(fake.calls.some(call => call.name === 'index_directory'), false);
});

test('a global Memtrace installation is rejected before an MCP process can spawn', async () => {
  let spawned = false;
  await assert.rejects(runOwnerRoutedMemtraceOperation({
    command: 'C:\\Users\\operator\\AppData\\Roaming\\npm\\memtrace.cmd',
    installationSource: 'global',
    cwd: 'C:\\Sivants Projects\\Orbit',
    workspaceName: 'core',
    verifyOwner: async () => ({ state: 'correct', ownerPid: 4242 }),
    clientFactory: async () => {
      spawned = true;
      return fakeOwnerClient();
    },
  }), error => error?.code === 'MEMTRACE_INDEXING_BLOCKED');
  assert.equal(spawned, false);
});

test('a live derived-store lease conflict is bounded at persist and after structural persistence', async () => {
  for (const stage of ['persist', 'replay']) {
    let statusPolls = 0;
    const client = {
      async listTools() {
        return { tools: ['list_watched_paths', 'watch_directory', 'index_directory', 'check_job_status'].map(name => ({ name })) };
      },
      async callTool(request) {
        if (request.name === 'list_watched_paths') return { structuredContent: { paths: [{ repo_id: 'Orbit', branch: 'orbit/workspace' }] } };
        if (request.name === 'index_directory') return { structuredContent: { job_id: 'lease-job' } };
        if (request.name === 'check_job_status') {
          statusPolls += 1;
          return { structuredContent: { job_id: 'lease-job', status: 'running', stage, message: 'derived-store lease conflict' } };
        }
        throw new Error(`unexpected tool ${request.name}`);
      },
      async close() {},
    };
    await assert.rejects(runOwnerRoutedMemtraceOperation({
      command: 'C:\\OrbitData\\memtrace.exe',
      installationSource: 'orbit-local',
      cwd: 'C:\\Sivants Projects\\Orbit',
      workspaceName: 'core',
      repositories: [repo()],
      indexRequest: { path: repo().path, repoId: 'Orbit', branch: 'orbit/workspace' },
      verifyOwner: async () => ({ state: 'correct', ownerPid: 4242 }),
      clientFactory: async () => ({ client, transport: { async close() {} } }),
      sleepFn: immediateSleep,
      derivedLeaseRetryLimit: 3,
    }), error => error?.code === 'MEMTRACE_INDEXING_BLOCKED');
    assert.equal(statusPolls, 3, `${stage} conflicts should stop at the retry limit`);
  }
});

test('a repository changing HEAD during indexing receives one bounded follow-up pass', async () => {
  let gitHead = HEAD_B;
  let liveRepo = repo();
  const targets = [];
  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => gitHead,
    isAncestor: async () => true,
    maxPasses: 2,
    requestIncrementalIndex: async request => {
      targets.push(request.targetHead);
      liveRepo = { ...liveRepo, graph_head_sha: request.targetHead };
      if (targets.length === 1) gitHead = HEAD_C;
      return { structuralComplete: true, jobs: [] };
    },
    refreshRepository: async () => ({ repo: liveRepo, jobs: [], episodes: [] }),
    sleepFn: immediateSleep,
  });
  const snapshot = await reconciler.reconcile([liveRepo]);
  assert.deepEqual(targets, [HEAD_B, HEAD_C]);
  assert.equal(snapshot.repositories[0].state, MEMTRACE_FRESHNESS_STATES.CURRENT);
});

test('derived-store lease conflicts stop after the retry limit with actionable blocked state', async () => {
  let attempts = 0;
  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => HEAD_B,
    isAncestor: async () => true,
    retryLimit: 3,
    requestIncrementalIndex: async () => {
      attempts += 1;
      throw new Error('derived-store lease conflict while replay is busy');
    },
    refreshRepository: async () => ({ repo: repo(), jobs: [], episodes: [] }),
    sleepFn: immediateSleep,
  });
  const snapshot = await reconciler.reconcile([repo()]);
  assert.equal(attempts, 3);
  assert.equal(snapshot.repositories[0].state, MEMTRACE_FRESHNESS_STATES.BLOCKED_INDEXING);
  assert.equal(snapshot.repositories[0].explanation, 'Indexing is blocked by a storage conflict.');
});

test('structural completion reports secondary indexes warming while replay continues', async () => {
  const status = await evaluateMemtraceFreshness({
    repo: repo({ graph_head_sha: null }),
    gitHead: HEAD_B,
    jobs: [{ repo_id: 'Orbit', branch: 'orbit/workspace', target_head_sha: HEAD_B, status: 'running', stage: 'replay' }],
  });
  assert.equal(status.state, MEMTRACE_FRESHNESS_STATES.SECONDARY_WARMING);
  assert.equal(status.explanation, 'The graph is current; search and history details are still loading.');
});

test('missing graph-head SHA consults completed job and working-tree episode evidence, never last_indexed_at alone', () => {
  const staleRepo = repo({ graph_head_sha: null, last_indexed_at: '2099-01-01T00:00:00Z' });
  assert.equal(extractProvenGraphHead({ repo: staleRepo }).sha, null);
  assert.equal(extractProvenGraphHead({
    repo: staleRepo,
    jobs: [{ repo_id: 'Orbit', branch: 'orbit/workspace', status: 'done', target_head_sha: HEAD_B }],
  }).sha, HEAD_B);
  const episode = extractProvenGraphHead({
    repo: staleRepo,
    episodes: [{ repo_id: 'Orbit', branch: 'orbit/workspace', source_type: 'working_tree', base_commit_sha: HEAD_C }],
  });
  assert.equal(episode.sha, HEAD_C);
  assert.equal(episode.workingTree, true);
});

test('a genuinely stale repository can never summarize as green/current', async () => {
  const status = await evaluateMemtraceFreshness({ repo: repo(), gitHead: HEAD_B, isAncestor: async () => true });
  const summary = summarizeMemtraceFreshness({ repositories: [status] });
  assert.equal(status.state, MEMTRACE_FRESHNESS_STATES.STALE);
  assert.equal(summary.state, MEMTRACE_FRESHNESS_STATES.STALE);
  assert.equal(summary.tone, 'red');
});

const STORE_MEMBERSHIP_MESSAGE = (path, repoStore, activeStore) =>
  `MCP error -32603: watch_directory: '${path}' belongs to store '${repoStore}', not the active store '${activeStore}'; start Memtrace in that repository or add it to the active workspace.`;

test('the -32603 store-membership shape is classified as exclusion; other errors are not', () => {
  assert.equal(isMemtraceStoreMembershipError(STORE_MEMBERSHIP_MESSAGE(
    'C:\\Sivants Projects\\tools\\3DGS-to-PC',
    'C:\\Sivants Projects\\tools\\3DGS-to-PC\\.memdb',
    'C:\\Sivants Projects\\.memdb',
  )), true);
  assert.equal(isMemtraceStoreMembershipError(new Error(STORE_MEMBERSHIP_MESSAGE('a', 'b', 'c'))), true);
  assert.equal(isMemtraceStoreMembershipError('derived-store lease conflict while replay is busy'), false);
  assert.equal(isMemtraceStoreMembershipError('ECONNRESET: memtrace mcp client disconnected'), false);
  assert.equal(isMemtraceStoreMembershipError(''), false);
});

test('a catch-up cycle over [good, out-of-store, good] repos completes both good repos and permanently excludes the middle one without global backoff', async () => {
  const orbitRepo = repo();
  const outOfStoreRepo = repo({
    repo_id: '3DGS-to-PC',
    display_name: '3DGS-to-PC',
    path: 'C:\\Sivants Projects\\tools\\3DGS-to-PC',
    current_branch: 'main',
  });
  const blcRepo = repo({ repo_id: 'BLC', display_name: 'BLC', path: 'C:\\Sivants Projects\\BLC', current_branch: 'master' });
  const members = { Orbit: orbitRepo, '3DGS-to-PC': outOfStoreRepo, BLC: blcRepo };

  const watchDirectoryCallsByRepo = {};
  let indexDirectoryCalls = 0;
  const client = {
    async listTools() {
      return { tools: ['list_watched_paths', 'watch_directory', 'index_directory', 'check_job_status'].map(name => ({ name })) };
    },
    async callTool(request) {
      if (request.name === 'list_watched_paths') return { structuredContent: { paths: [] } };
      if (request.name === 'watch_directory') {
        watchDirectoryCallsByRepo[request.arguments.repo_id] = (watchDirectoryCallsByRepo[request.arguments.repo_id] || 0) + 1;
        if (request.arguments.repo_id === '3DGS-to-PC') {
          throw new Error(STORE_MEMBERSHIP_MESSAGE(
            request.arguments.path,
            'C:\\Sivants Projects\\tools\\3DGS-to-PC\\.memdb',
            'C:\\Sivants Projects\\.memdb',
          ));
        }
        return { structuredContent: { ok: true } };
      }
      if (request.name === 'index_directory') {
        indexDirectoryCalls += 1;
        return { structuredContent: { job_id: `job-${indexDirectoryCalls}` } };
      }
      if (request.name === 'check_job_status') {
        return { structuredContent: { job_id: request.arguments.job_id, status: 'done', target_head_sha: HEAD_B } };
      }
      throw new Error(`unexpected tool ${request.name}`);
    },
    async close() {},
  };

  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => HEAD_B,
    isAncestor: async () => true,
    refreshRepository: async (repoId) => {
      const found = Object.values(members).find(candidate => candidate.repo_id === repoId);
      const updated = { ...found, graph_head_sha: HEAD_B };
      members[found.repo_id] = updated;
      return { repo: updated, jobs: [], episodes: [] };
    },
    openIndexSession: async ({ repositories, excludedRepoIds }) => openOwnerRoutedMemtraceSession({
      command: 'C:\\OrbitData\\memtrace.exe',
      installationSource: 'orbit-local',
      cwd: orbitRepo.path,
      workspaceName: 'core',
      repositories,
      excludedRepoIds,
      verifyOwner: async () => ({ state: 'correct', ownerPid: 4242 }),
      clientFactory: async () => ({ client, transport: { async close() {} } }),
      sleepFn: immediateSleep,
    }),
    sleepFn: immediateSleep,
  });

  const snapshot = await reconciler.reconcile(Object.values(members), { source: 'periodic' });
  const byId = Object.fromEntries(snapshot.repositories.map(entry => [entry.repoId, entry]));
  assert.equal(byId.Orbit.state, MEMTRACE_FRESHNESS_STATES.CURRENT);
  assert.equal(byId.BLC.state, MEMTRACE_FRESHNESS_STATES.CURRENT);
  assert.equal(byId['3DGS-to-PC'].state, MEMTRACE_FRESHNESS_STATES.EXCLUDED_STORE);
  assert.equal(indexDirectoryCalls, 2, 'the excluded repo must never reach index_directory');
  assert.equal(reconciler.isRepoIdExcluded('3DGS-to-PC'), true);

  // A second cycle: the two real members must not have been pushed into a
  // failure cooldown by the first cycle's exclusion, and the excluded repo's
  // watch must not be re-attempted (no per-cycle log spam / wasted work).
  members['3DGS-to-PC'] = { ...outOfStoreRepo };
  members.Orbit = { ...orbitRepo, graph_head_sha: HEAD_C };
  members.BLC = { ...blcRepo, graph_head_sha: HEAD_C };
  const secondSnapshot = await reconciler.reconcile(Object.values(members), { source: 'periodic' });
  const secondById = Object.fromEntries(secondSnapshot.repositories.map(entry => [entry.repoId, entry]));
  assert.equal(secondById.Orbit.state, MEMTRACE_FRESHNESS_STATES.CURRENT);
  assert.equal(secondById.BLC.state, MEMTRACE_FRESHNESS_STATES.CURRENT);
  assert.equal(secondById['3DGS-to-PC'].state, MEMTRACE_FRESHNESS_STATES.EXCLUDED_STORE);
  assert.equal(watchDirectoryCallsByRepo['3DGS-to-PC'], 1, 'an already-excluded repo must not be re-probed on later cycles');
  assert.equal(indexDirectoryCalls, 4, 'both real members catch up again in the second cycle');
});

test('an openIndexSession failure that is not the store-membership shape still fails the whole cycle (global backoff)', async () => {
  const reconciler = new MemtraceFreshnessReconciler({
    readGitHead: async () => HEAD_B,
    isAncestor: async () => true,
    openIndexSession: async () => {
      throw new Error('memtrace mcp client disconnected unexpectedly');
    },
    failureCooldownMs: 1_000,
  });
  const snapshot = await reconciler.reconcile([repo(), repo({ repo_id: 'BLC', path: 'C:\\Sivants Projects\\BLC' })]);
  for (const entry of snapshot.repositories) {
    assert.equal(entry.state, MEMTRACE_FRESHNESS_STATES.BLOCKED_INDEXING);
  }
});

test('source contract contains no standalone index writer or foreign-write bypass', () => {
  const source = readFileSync(new URL('../src/memtrace-freshness.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /memtrace\s+index|\['index'|"index"\s*,\s*'--workspace'/);
  assert.doesNotMatch(source, /MEMTRACE_ALLOW_FOREIGN_INSTALL_WRITES\s*=\s*['"]1/);
  assert.match(source, /'mcp', '--workspace', workspaceName/);
  assert.match(source, /incremental: true/);
  assert.match(source, /clear_existing: false/);
});

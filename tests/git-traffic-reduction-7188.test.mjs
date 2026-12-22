// #7188 — read-only Git observation coalescing, service-class fairness and
// tiered background sampling.
//
// Everything that can be proven against a real repository is proven against a
// real temporary repository with a real Git binary. The scheduling policy is
// pure and is proven directly, because a fairness property that only holds
// under one particular machine's timing is not a property.

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import {
  GIT_EVIDENCE_CLASSES,
  createGitObservationCache,
  describeObservation,
  environmentPartitionIdentity,
  opaqueIdentity,
} from '../src/git-observation-cache.js';
import {
  BACKGROUND_STARVATION_CEILING_MS,
  GIT_SERVICE_CLASSES,
  maxConcurrentBackground,
  normalizeGitServiceClass,
  planGitAdmission,
} from '../src/git-service-class.js';
import {
  DEFAULT_SAMPLING_POLICY,
  GIT_SAMPLING_TIERS,
  classifyProjectSamplingTier,
  describeSampleFreshness,
  planSamplingPass,
} from '../src/git-sampling-policy.js';
import {
  canonicalRepositoryIdentity,
  gitExecutorDiagnostics,
  invalidateGitObservations,
  observeGitRead,
  resetGitExecutorForTests,
} from '../src/git-executor.js';
import {
  resolveAuthoritativePublication,
  resolveAuthoritativePublications,
} from '../src/authoritative-publication-resolver.js';
import { createBackgroundRepositoryMaintenanceGovernor } from '../src/background-repository-maintenance.js';

const native = promisify(execFile);
const IDENTITY = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];

// Orbit injects `core.hooksPath` through GIT_CONFIG_PARAMETERS for the run that
// executes this suite, and command-line config outranks repository config. A
// throwaway fixture is not the repository those hooks judge, so the fixture
// environment drops that injection entirely.
function fixtureEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG(?:_|$)/i.test(key)) delete env[key];
  }
  return env;
}

// `child_process.execFile` has no `input` option: passing one is silently
// ignored and the child inherits an stdin that never closes, so
// `git cat-file --batch-check` waits forever. Fixtures therefore drive stdin
// explicitly, exactly as the Git executor worker does in production.
function rawGit(cwd, args, options = {}) {
  return new Promise((resolveResult) => {
    const child = spawn('git', args, {
      cwd,
      env: fixtureEnv(),
      windowsHide: true,
      shell: false,
      stdio: [options.input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => resolveResult({ status: -1, stdout: '', stderr: error.message }));
    child.on('close', status => resolveResult({ status, stdout, stderr }));
    if (child.stdin) child.stdin.end(options.input);
  });
}

async function makeRepository(prefix = 'orbit-7188-') {
  const cwd = await mkdtemp(join(tmpdir(), prefix));
  const git = args => native('git', args, { cwd, windowsHide: true, env: fixtureEnv() });
  await git(['init', '--initial-branch=master']);
  // The host machine configures a global hooks path pointing at Orbit's own
  // guards. A throwaway fixture is not the repository those guards judge, so
  // point this repository at an empty hooks directory of its own.
  await git(['config', 'core.hooksPath', join(cwd, '.git', 'fixture-hooks')]);
  await git([...IDENTITY, 'commit', '--allow-empty', '-m', 'fixture base']);
  return { cwd, git };
}

async function headOf(git) {
  return String((await git(['rev-parse', 'HEAD'])).stdout).trim();
}

function baseDescriptor(overrides = {}) {
  return {
    subsystem: 'settlement-reconciliation',
    evidenceClass: GIT_EVIDENCE_CLASSES.REMOTE_REF,
    repositoryIdentity: 'c:/repo/.git',
    operation: 'ls-remote',
    args: ['ls-remote', '--exit-code', '--refs', 'origin', 'refs/heads/master'],
    remote: 'origin',
    ref: 'refs/heads/master',
    ...overrides,
  };
}

test('equivalent concurrent observations perform one underlying read', async () => {
  const cache = createGitObservationCache();
  let reads = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const execute = async () => { reads += 1; await gate; return { status: 0, stdout: 'oid refs/heads/master' }; };

  const requests = Array.from({ length: 25 }, (_, index) => cache.observe(
    baseDescriptor({ attempt: `attempt-${index}`, operationLabel: `row-${index}` }),
    execute,
  ));
  release();
  const results = await Promise.all(requests);

  assert.equal(reads, 1, '25 semantically identical concurrent requests share one read');
  const metrics = cache.metrics();
  assert.equal(metrics.queued, 25);
  assert.equal(metrics.executed, 1);
  assert.equal(metrics.coalesced, 24);
  assert.equal(metrics.cached, 0);
  assert.equal(results.filter(result => result.coalesced).length, 24);
  assert.ok(results.every(result => result.value.stdout === 'oid refs/heads/master'));
});

test('a differing remote, ref, commit, freshness or auth context is a distinct read', async () => {
  const cache = createGitObservationCache();
  let reads = 0;
  const execute = async () => { reads += 1; return { status: 0, stdout: `read-${reads}` }; };

  await cache.observe(baseDescriptor(), execute);
  await cache.observe(baseDescriptor({ remote: 'upstream' }), execute);
  await cache.observe(baseDescriptor({ ref: 'refs/heads/release' }), execute);
  await cache.observe(baseDescriptor({ candidateCommit: 'a'.repeat(40) }), execute);
  await cache.observe(baseDescriptor({ authIdentity: opaqueIdentity('token-a') }), execute);
  await cache.observe(baseDescriptor({ authIdentity: opaqueIdentity('token-b') }), execute);
  await cache.observe(baseDescriptor({ environmentIdentity: environmentPartitionIdentity({ GIT_SSH_COMMAND: 'ssh -i keyA' }) }), execute);
  assert.equal(reads, 7, 'each differing correctness-affecting input reads on its own');

  // Repeating the first request inside its TTL is served from cache...
  const cached = await cache.observe(baseDescriptor(), execute);
  assert.equal(reads, 7);
  assert.equal(cached.source, 'cached');
  // ...but a caller that declares it needs an immediate observation reads again.
  const immediate = await cache.observe(baseDescriptor({ freshness: 'immediate' }), execute);
  assert.equal(reads, 8, 'an immediate freshness requirement is a distinct read');
  assert.equal(immediate.source, 'executed');
});

test('an immediate request never joins an older in-flight read', async () => {
  const cache = createGitObservationCache();
  let reads = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const execute = async () => { reads += 1; await gate; return { status: 0, stdout: 'x' }; };
  const lax = cache.observe(baseDescriptor(), execute);
  const strict = cache.observe(baseDescriptor({ freshness: 'immediate' }), execute);
  release();
  const [laxResult, strictResult] = await Promise.all([lax, strict]);
  assert.equal(reads, 2);
  assert.equal(laxResult.coalesced, false);
  assert.equal(strictResult.coalesced, false);
});

test('mutations are never coalesced and sensitive context never enters a key', () => {
  for (const args of [['reset', '--hard'], ['checkout', 'master'], ['push', 'origin', 'HEAD'], ['fetch', '--all'], ['merge', 'origin/master']]) {
    const described = describeObservation(baseDescriptor({ args, operation: args[0], evidenceClass: GIT_EVIDENCE_CLASSES.LOCAL_REF }));
    assert.equal(described.key, null, `${args[0]} must never be coalesced`);
    assert.equal(described.refusal, 'mutation-never-coalesced');
  }
  // `remote get-url` is the read-only sibling of a mutating verb and is allowed
  // by exact pair, while `remote add` stays refused.
  assert.ok(describeObservation(baseDescriptor({
    args: ['remote', 'get-url', '--all', 'origin'], operation: 'remote', evidenceClass: GIT_EVIDENCE_CLASSES.REPOSITORY_CONFIG,
  })).key);
  assert.equal(describeObservation(baseDescriptor({
    args: ['remote', 'add', 'origin', 'https://example.invalid/x.git'], operation: 'remote', evidenceClass: GIT_EVIDENCE_CLASSES.REPOSITORY_CONFIG,
  })).key, null);

  // Equivalence that cannot be established is refused rather than guessed.
  assert.equal(describeObservation(baseDescriptor({ subsystem: '' })).key, null);
  assert.equal(describeObservation(baseDescriptor({ repositoryIdentity: '' })).key, null);
  assert.equal(describeObservation(baseDescriptor({ evidenceClass: 'invented' })).key, null);

  const secret = 'ghp_012345678901234567890123456789012345';
  const identity = environmentPartitionIdentity({ GIT_ASKPASS: '/bin/askpass', GIT_AUTH_TOKEN: secret });
  const key = describeObservation(baseDescriptor({ environmentIdentity: identity, authIdentity: opaqueIdentity(secret) })).key;
  assert.ok(key);
  assert.ok(!key.includes(secret), 'a credential must never reach a diagnostic or cache key');
  assert.ok(!identity.includes(secret));
});

test('expired, failed and invalidated observations never read as fresh positive evidence', async () => {
  let clock = 1_000_000;
  const cache = createGitObservationCache({ now: () => clock });
  let reads = 0;
  let failNext = false;
  const execute = async () => {
    reads += 1;
    return failNext ? { status: 128, stdout: '', stderr: 'fatal: unable to access remote' } : { status: 0, stdout: 'ok' };
  };

  await cache.observe(baseDescriptor(), execute);
  clock += 1_000;
  assert.equal((await cache.observe(baseDescriptor(), execute)).source, 'cached');
  assert.equal(reads, 1);

  // Past the class TTL the observation is re-read, not served.
  clock += 60_000;
  assert.equal((await cache.observe(baseDescriptor(), execute)).source, 'executed');
  assert.equal(reads, 2);

  // A failed observation is never retained, so the next caller reads again
  // instead of inheriting an unavailable answer as evidence. The clock is moved
  // past the TTL first, so the assertion is about the FAILED read and not about
  // the healthy observation that preceded it.
  clock += 60_000;
  failNext = true;
  const failed = await cache.observe(baseDescriptor(), execute);
  assert.equal(failed.retained, false, 'an unavailable answer is not retained');
  assert.equal(reads, 3);
  failNext = false;
  clock += 1;
  assert.equal((await cache.observe(baseDescriptor(), execute)).source, 'executed');
  assert.equal(reads, 4);

  // Even a caller asking for a very lax freshness cannot exceed the class
  // reconciliation ceiling: external change is detected within a bounded time.
  clock += 299_000;
  assert.equal((await cache.observe(baseDescriptor({ maxAgeMs: 86_400_000 }), execute)).source, 'cached');
  clock += 2_000;
  assert.equal((await cache.observe(baseDescriptor({ maxAgeMs: 86_400_000 }), execute)).source, 'executed');
});

test('an Orbit-known change invalidates that repository immediately, including a read in flight', async () => {
  const cache = createGitObservationCache();
  let reads = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const slow = async () => { reads += 1; await gate; return { status: 0, stdout: 'pre-mutation' }; };

  const inFlight = cache.observe(baseDescriptor(), slow);
  cache.invalidateRepository('c:/repo/.git', 'push-succeeded');
  release();
  const result = await inFlight;
  assert.equal(result.retained, false, 'an observation taken across a known change is not retained');

  const after = await cache.observe(baseDescriptor(), async () => ({ status: 0, stdout: 'post-mutation' }));
  assert.equal(after.source, 'executed');
  assert.equal(after.value.stdout, 'post-mutation');

  // Another repository's observations survive.
  await cache.observe(baseDescriptor({ repositoryIdentity: 'c:/other/.git' }), async () => ({ status: 0, stdout: 'other' }));
  const dropped = cache.invalidateRepository('c:/repo/.git', 'commit');
  assert.equal(dropped, 1);
  assert.equal((await cache.observe(baseDescriptor({ repositoryIdentity: 'c:/other/.git' }), async () => ({ status: 0, stdout: 'other-2' }))).source, 'cached');
});

test('real repository: identical reads share, an Orbit commit invalidates, an external commit is bounded', async () => {
  const { cwd, git } = await makeRepository('orbit-7188-real-');
  try {
    await resetGitExecutorForTests();
    const read = (extra = {}) => observeGitRead({
      cwd,
      args: ['rev-parse', 'HEAD'],
      subsystem: 'test-harness',
      operationLabel: 'head',
      evidenceClass: GIT_EVIDENCE_CLASSES.LOCAL_REF,
      timeout: 15_000,
      ...extra,
    });

    const concurrent = await Promise.all(Array.from({ length: 12 }, (_, index) => read({ attempt: `a${index}` })));
    const executed = concurrent.filter(result => result.source === 'executed').length;
    assert.equal(executed, 1, 'twelve identical concurrent HEAD reads take one Git process');
    const head = String(concurrent[0].value.stdout).trim();
    assert.equal(head, await headOf(git));

    // An external commit (an agent committing through its own process) is not
    // announced to Orbit. Inside the reuse window the cached answer stands...
    await git([...IDENTITY, 'commit', '--allow-empty', '-m', 'external commit']);
    assert.equal(String((await read()).value.stdout).trim(), head);
    // ...and an explicit freshness requirement, or the invalidation Orbit emits
    // for its own mutations, sees the new state at once.
    assert.equal(String((await read({ freshness: 'immediate' })).value.stdout).trim(), await headOf(git));

    invalidateGitObservations(cwd, 'test-known-change');
    const afterInvalidation = await read();
    assert.equal(afterInvalidation.source, 'executed');
    assert.equal(String(afterInvalidation.value.stdout).trim(), await headOf(git));
    assert.ok(canonicalRepositoryIdentity(cwd).length > 0);
  } finally {
    await resetGitExecutorForTests();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('batched publication resolution: the per-row shape is the redundant-demand regression', async (t) => {
  const { cwd, git } = await makeRepository('orbit-7188-publication-');
  const remote = await mkdtemp(join(tmpdir(), 'orbit-7188-remote-'));
  try {
    await native('git', ['init', '--bare', '--initial-branch=master'], { cwd: remote, windowsHide: true, env: fixtureEnv() });
    await git(['remote', 'add', 'origin', remote]);
    const commits = [];
    for (let index = 0; index < 5; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- fixture history is ordered
      await git([...IDENTITY, 'commit', '--allow-empty', '-m', `fixture prompt ${7000 + index}`]);
      // eslint-disable-next-line no-await-in-loop
      commits.push(await headOf(git));
    }
    await git(['push', 'origin', 'master']);

    const policy = { remote: 'origin', branch: 'master', mode: 'push-upstream', fetchTimeoutMs: 20_000 };
    let commands = 0;
    const runGit = async (_root, args, options = {}) => {
      commands += 1;
      return rawGit(cwd, args, { input: options.input });
    };

    // Baseline: the pre-#7188 shape asked the resolver once per row.
    commands = 0;
    for (const commit of commits) {
      // eslint-disable-next-line no-await-in-loop -- reproduces the serial per-row shape
      const verdict = await resolveAuthoritativePublication({
        projectRoot: cwd,
        candidateCommit: commit,
        canonicalRef: 'refs/heads/master',
        policy,
        publicationRequired: true,
        runGit,
      });
      assert.equal(verdict.confirmed, true, 'a pushed commit is published');
    }
    const perRowCommands = commands;

    // Modified: one resolution covers every candidate of the project.
    commands = 0;
    const batch = await resolveAuthoritativePublications({
      projectRoot: cwd,
      candidateCommits: commits,
      canonicalRef: 'refs/heads/master',
      policy,
      publicationRequired: true,
      runGit,
    });
    const batchedCommands = commands;

    assert.equal(batch.results.length, commits.length);
    assert.ok(batch.results.every(result => result.confirmed === true), 'the batch agrees with the per-row verdicts');
    assert.ok(
      batchedCommands * 2 < perRowCommands,
      `batched resolution must more than halve command volume (per-row ${perRowCommands}, batched ${batchedCommands})`,
    );
    t.diagnostic(`5 rows: per-row ${perRowCommands} Git commands, batched ${batchedCommands}`);
  } finally {
    await rm(remote, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a temporary remote failure is reported as unavailable, never as published', async () => {
  const { cwd, git } = await makeRepository('orbit-7188-remote-fail-');
  try {
    await git(['remote', 'add', 'origin', join(cwd, 'does-not-exist.git')]);
    const commit = await headOf(git);
    const verdict = await resolveAuthoritativePublication({
      projectRoot: cwd,
      candidateCommit: commit,
      canonicalRef: 'refs/heads/master',
      policy: { remote: 'origin', branch: 'master', mode: 'push-upstream', fetchTimeoutMs: 10_000 },
      publicationRequired: true,
      runGit: async (_root, args, options = {}) => rawGit(cwd, args, { input: options.input }),
    });
    assert.equal(verdict.confirmed, false);
    assert.equal(verdict.verdict, 'indeterminate');
    assert.equal(verdict.retryable, true);
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('background Git work yields admission to foreground and completion work', () => {
  const nowMs = 10_000_000;
  const queued = [
    { index: 0, serviceClass: GIT_SERVICE_CLASSES.BACKGROUND, lane: 'default', queuedAtMs: nowMs - 5_000 },
    { index: 1, serviceClass: GIT_SERVICE_CLASSES.COMPLETION, lane: 'default', queuedAtMs: nowMs - 1_000 },
    { index: 2, serviceClass: GIT_SERVICE_CLASSES.FOREGROUND, lane: 'interactive', queuedAtMs: nowMs - 100 },
  ];
  assert.equal(planGitAdmission({ candidates: queued, running: [], poolSize: 2, nowMs }).index, 2);
  assert.equal(planGitAdmission({ candidates: queued.slice(0, 2), running: [], poolSize: 2, nowMs }).index, 1);

  // Background alone is admitted...
  const backgroundOnly = [{ index: 0, serviceClass: GIT_SERVICE_CLASSES.BACKGROUND, lane: 'default', queuedAtMs: nowMs }];
  assert.equal(planGitAdmission({ candidates: backgroundOnly, running: [], poolSize: 2, nowMs }).index, 0);
  // ...but never past its occupancy bound, so a worker stays free for launches.
  const saturated = planGitAdmission({
    candidates: backgroundOnly,
    running: [{ serviceClass: GIT_SERVICE_CLASSES.BACKGROUND }],
    poolSize: 2,
    nowMs,
  });
  assert.equal(saturated.index, -1);
  assert.equal(saturated.reason, 'background-occupancy-bound');
  assert.equal(maxConcurrentBackground(2), 1);
  assert.equal(maxConcurrentBackground(4), 3);

  // Starvation protection: continuous foreground traffic must not silence
  // background sampling forever.
  const starved = planGitAdmission({
    candidates: [
      { index: 0, serviceClass: GIT_SERVICE_CLASSES.BACKGROUND, lane: 'default', queuedAtMs: nowMs - BACKGROUND_STARVATION_CEILING_MS - 1 },
      { index: 1, serviceClass: GIT_SERVICE_CLASSES.FOREGROUND, lane: 'interactive', queuedAtMs: nowMs - 10 },
    ],
    running: [],
    poolSize: 2,
    nowMs,
  });
  assert.equal(starved.index, 0);
  assert.equal(starved.reason, 'starvation-ceiling');

  assert.equal(normalizeGitServiceClass(undefined, { lane: 'interactive' }), GIT_SERVICE_CLASSES.FOREGROUND);
  assert.equal(normalizeGitServiceClass(undefined, { lane: 'default' }), GIT_SERVICE_CLASSES.COMPLETION);
  assert.equal(normalizeGitServiceClass('background'), GIT_SERVICE_CLASSES.BACKGROUND);
});

test('sampling is tiered: no minute-by-minute sweep of idle projects, bounded reconciliation', () => {
  const nowMs = 20_000_000;
  const policy = DEFAULT_SAMPLING_POLICY;
  assert.equal(classifyProjectSamplingTier({ hasRunningSession: true, nowMs, policy }), GIT_SAMPLING_TIERS.ACTIVE);
  assert.equal(classifyProjectSamplingTier({ lastActivityAtMs: nowMs - 60_000, nowMs, policy }), GIT_SAMPLING_TIERS.ACTIVE);
  assert.equal(classifyProjectSamplingTier({ lastActivityAtMs: nowMs - 10 * 60_000, nowMs, policy }), GIT_SAMPLING_TIERS.RECENT);
  assert.equal(classifyProjectSamplingTier({ lastActivityAtMs: 0, nowMs, policy }), GIT_SAMPLING_TIERS.IDLE);

  // 30 projects: two active, four recent, the rest idle. One minute after the
  // last pass, only the active ones are due.
  const projects = Array.from({ length: 30 }, (_, index) => ({
    slug: `project-${index}`,
    hasRunningSession: index < 2,
    lastActivityAtMs: index < 2 ? nowMs : index < 6 ? nowMs - 10 * 60_000 : 0,
    lastSampledAtMs: nowMs - 61_000,
  }));
  const pass = planSamplingPass({ projects, nowMs, policy });
  assert.equal(pass.counts.read, 2, 'a one-minute tick reads only the active projects');
  assert.equal(pass.counts.reuse, 28);
  assert.ok(pass.reuse.every(entry => entry.decision === 'reuse'));

  // Fifteen minutes later every project, however idle, is re-read once. That is
  // the bounded external-change detection.
  const later = planSamplingPass({
    projects: projects.map(project => ({ ...project, lastSampledAtMs: nowMs - policy.reconciliationIntervalMs - 1 })),
    nowMs,
    policy,
  });
  assert.equal(later.counts.read + later.counts.deferred, 30);
  assert.ok(later.counts.read <= policy.maxProjectsPerPass, 'one pass is bounded and hands the loop back');
  assert.ok(later.read.some(entry => entry.tier === GIT_SAMPLING_TIERS.IDLE));

  // The rotation keeps the deferred tail from starving.
  const secondPass = planSamplingPass({
    projects: projects.map(project => ({ ...project, lastSampledAtMs: nowMs - policy.reconciliationIntervalMs - 1 })),
    nowMs,
    policy,
    rotationOffset: later.nextRotationOffset,
  });
  assert.notDeepEqual(secondPass.read.map(entry => entry.slug), later.read.map(entry => entry.slug));

  // A reused sample says how old it is and never claims to be fresh.
  const stale = describeSampleFreshness({ observedAtMs: nowMs - 9 * 60_000, nowMs, tier: GIT_SAMPLING_TIERS.IDLE, windowMs: 60_000 });
  assert.equal(stale.stale, true);
  assert.equal(stale.ageMs, 9 * 60_000);
  assert.equal(stale.source, 'cached-observation');
  const unavailable = describeSampleFreshness({ available: false, nowMs, tier: GIT_SAMPLING_TIERS.ACTIVE });
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.stale, true);
});

test('the settlement sweep resolves publication once per project, not once per row', async () => {
  const source = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function reconcileCommittedLocalUnpushedRows');
  assert.ok(start > 0, 'the settlement sweep is still named reconcileCommittedLocalUnpushedRows');
  const body = source.slice(start, source.indexOf('function scheduleCommittedLocalUnpushedReconciliation', start));
  assert.ok(body.length > 0, 'the sweep body is bounded by the scheduler that calls it');

  // The batch helper is called once per project, inside the per-project loop.
  assert.match(body, /for \(const \[slug, commits\] of candidatesBySlug\)/);
  assert.match(body, /_confirmRemoteContainmentForCommits\(slug, project\.path, \[\.\.\.commits\]/);
  // ...and the per-row single-commit call is gone from the row loop.
  assert.ok(
    !/_confirmRemoteContainmentForCommit\(/.test(body),
    'no row may buy its own publication resolution',
  );
  // Eligibility is still #7187's: only rows whose evidence is genuinely pending
  // remote verification are asked about, so a settled row is never re-checked.
  assert.match(body, /REMOTE_VERIFICATION_PENDING_STATES\.includes\(terminalReason\?\.state\)/);
});

test('duplicate reconciliation wakeups for one project collapse into a single run', async () => {
  const governor = createBackgroundRepositoryMaintenanceGovernor({ name: 'test-7188', minIntervalMs: 0, log: () => {} });
  let runs = 0;
  let release;
  const gate = new Promise(resolveGate => { release = resolveGate; });
  const accepted = [];
  for (let index = 0; index < 8; index += 1) {
    accepted.push(governor.enqueue('unpushed-row-reconciliation:project-a', async () => {
      runs += 1;
      await gate;
    }, { taskType: 'unpushed-row-reconciliation' }));
  }
  assert.deepEqual(accepted, [true, false, false, false, false, false, false, false], 'seven duplicate wakeups are refused');
  release();
  await governor.waitForIdle();
  assert.equal(runs, 1, 'eight wakeups produced one sweep');
});

test('executor diagnostics count observations and service classes separately', async () => {
  await resetGitExecutorForTests();
  const diagnostics = gitExecutorDiagnostics();
  assert.ok(diagnostics.observations, 'observation accounting is reported');
  for (const field of ['queued', 'executed', 'cached', 'coalesced', 'refused', 'invalidated', 'expired']) {
    assert.equal(typeof diagnostics.observations[field], 'number', `${field} is measured separately`);
  }
  assert.ok(diagnostics.serviceClasses.queued[GIT_SERVICE_CLASSES.BACKGROUND]);
  assert.equal(typeof diagnostics.queueWaitP95Ms, 'number');
  assert.equal(typeof diagnostics.peakQueueBacklog, 'number');
  assert.equal(typeof diagnostics.oldestPendingAgeMs, 'number');
});

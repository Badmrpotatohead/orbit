#!/usr/bin/env node
// #7188 — measure Git demand before and after read-only observation coalescing.
//
// Everything here runs against real temporary Git repositories with the real
// Git binary. "Deterministic slowness" is a fixed per-command delay injected in
// the measurement seam, so a comparison is about the NUMBER of commands and the
// admission order rather than the host's disk mood.
//
// Usage:
//   node scripts/git-traffic-reduction-7188.mjs [--fixtures=30] [--prompts=25]
//                                               [--slow-ms=8] [--out=<path>]
//
// The run writes a JSON measurement file and prints a summary. It performs no
// network access, touches no registered project, and never contacts a running
// Orbit instance.

import { execFile, spawn } from '../src/managed-child-process.js';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  resolveAuthoritativePublication,
  resolveAuthoritativePublications,
} from '../src/authoritative-publication-resolver.js';
import {
  GIT_EVIDENCE_CLASSES,
  createGitObservationCache,
} from '../src/git-observation-cache.js';
import {
  GIT_SERVICE_CLASSES,
  planGitAdmission,
} from '../src/git-service-class.js';
import {
  DEFAULT_SAMPLING_POLICY,
  planSamplingPass,
} from '../src/git-sampling-policy.js';

const native = promisify(execFile);
const IDENTITY = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
const HERE = dirname(fileURLToPath(import.meta.url));

function argValue(name, fallback) {
  const match = process.argv.find(arg => arg.startsWith(`--${name}=`));
  if (!match) return fallback;
  const value = Number(match.split('=')[1]);
  return Number.isFinite(value) ? value : fallback;
}

function argText(name, fallback) {
  const match = process.argv.find(arg => arg.startsWith(`--${name}=`));
  return match ? match.split('=').slice(1).join('=') : fallback;
}

const FIXTURES = Math.max(1, argValue('fixtures', 30));
const PROMPTS = Math.max(1, argValue('prompts', 25));
const SLOW_MS = Math.max(0, argValue('slow-ms', 8));
const OUT_PATH = resolve(HERE, '..', argText('out', 'context/performance/7188-git-traffic-reduction.json'));

const sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms));

function percentile(samples, fraction) {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))];
}

// Orbit injects `core.hooksPath` through GIT_CONFIG_PARAMETERS for the run that
// executes this suite, and command-line config outranks repository config. A
// throwaway fixture is not the repository those hooks judge, so the fixture
// environment drops that injection entirely.
function fixtureEnv() {
  const env = { ...process.env };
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

async function buildFixture(index, root) {
  const remote = join(root, `remote-${index}.git`);
  const work = join(root, `project-${index}`);
  await mkdir(work, { recursive: true });
  await native('git', ['init', '--bare', '--initial-branch=master', remote], { windowsHide: true, env: fixtureEnv() });
  const git = args => native('git', args, { cwd: work, windowsHide: true, env: fixtureEnv() });
  await git(['init', '--initial-branch=master']);
  // Fixtures must not run the host's globally configured Orbit Git hooks.
  await git(['config', 'core.hooksPath', join(work, '.git', 'fixture-hooks')]);
  await git(['remote', 'add', 'origin', remote]);
  const commits = [];
  for (let promptIndex = 0; promptIndex < 4; promptIndex += 1) {
    // eslint-disable-next-line no-await-in-loop -- fixture history must be ordered
    await git([...IDENTITY, 'commit', '--allow-empty', '-m', `fixture prompt ${8000 + index * 10 + promptIndex}`]);
    // eslint-disable-next-line no-await-in-loop
    commits.push(String((await git(['rev-parse', 'HEAD'])).stdout).trim());
  }
  await git(['push', '--quiet', 'origin', 'master']);
  return { slug: `project-${index}`, path: work, remote, git, commits };
}

/**
 * The measurement seam. Every Git command a scenario issues passes through
 * here, is counted by initiator, and pays a fixed delay.
 */
function createRunner(counters) {
  return function runner(cwd, initiator) {
    return async (_root, args, options = {}) => {
      counters.total += 1;
      counters.byInitiator[initiator] = (counters.byInitiator[initiator] || 0) + 1;
      const operation = String(args[0] || 'git');
      counters.byOperation[operation] = (counters.byOperation[operation] || 0) + 1;
      if (SLOW_MS > 0) await sleep(SLOW_MS);
      return rawGit(cwd, args, { input: options.input });
    };
  };
}

function emptyCounters() {
  return { total: 0, byInitiator: {}, byOperation: {} };
}

const POLICY = { remote: 'origin', branch: 'master', mode: 'push-upstream', fetchTimeoutMs: 20_000 };

/**
 * BASELINE — the pre-#7188 demand shape.
 *
 * Settlement reconciliation resolves publication once per row; the metrics
 * sampler reads every registered project every minute regardless of activity;
 * a duplicate reconciliation wakeup repeats the whole sweep.
 */
async function measureBaseline(fixtures, { wakeups, samplerTicks }) {
  const counters = emptyCounters();
  const runner = createRunner(counters);
  const startedAt = Date.now();
  for (let wakeup = 0; wakeup < wakeups; wakeup += 1) {
    for (const fixture of fixtures) {
      for (const commit of fixture.commits) {
        // eslint-disable-next-line no-await-in-loop -- reproduces the serial per-row shape
        await resolveAuthoritativePublication({
          projectRoot: fixture.path,
          candidateCommit: commit,
          canonicalRef: 'refs/heads/master',
          policy: POLICY,
          publicationRequired: true,
          runGit: runner(fixture.path, 'settlement-reconciliation'),
        });
      }
    }
  }
  for (let tick = 0; tick < samplerTicks; tick += 1) {
    for (const fixture of fixtures) {
      // eslint-disable-next-line no-await-in-loop -- reproduces the per-tick full sweep
      await runner(fixture.path, 'system-metrics')(fixture.path, ['log', '--since=60 seconds ago', '--oneline']);
    }
  }
  return { counters, durationMs: Date.now() - startedAt };
}

/**
 * MODIFIED — one publication resolution per project per wakeup, shared
 * read-only observations, and tier-driven sampling.
 */
async function measureModified(fixtures, { wakeups, samplerTicks, nowMs = Date.now() }) {
  const counters = emptyCounters();
  const runner = createRunner(counters);
  const cache = createGitObservationCache();
  const startedAt = Date.now();

  for (let wakeup = 0; wakeup < wakeups; wakeup += 1) {
    for (const fixture of fixtures) {
      const run = runner(fixture.path, 'settlement-reconciliation');
      // eslint-disable-next-line no-await-in-loop -- one bounded resolution per project
      await resolveAuthoritativePublications({
        projectRoot: fixture.path,
        candidateCommits: fixture.commits,
        canonicalRef: 'refs/heads/master',
        policy: POLICY,
        publicationRequired: true,
        runGit: (root, args, options = {}) => cache.observe({
          subsystem: 'settlement-reconciliation',
          attempt: `wakeup-${wakeup}`,
          operationLabel: `publication:${args[0]}`,
          evidenceClass: evidenceClassFor(args),
          args,
          repositoryIdentity: fixture.path.toLowerCase(),
          worktreeScope: 'repository',
          remote: POLICY.remote,
          ref: POLICY.branch,
          input: options.input,
        }, () => run(root, args, options)).then(observation => observation.value),
      });
    }
  }

  // Tiered sampling: two active projects, four recent, the rest idle.
  const sampleState = new Map();
  let rotationOffset = 0;
  for (let tick = 0; tick < samplerTicks; tick += 1) {
    const tickNow = nowMs + tick * 60_000;
    const plan = planSamplingPass({
      projects: fixtures.map((fixture, index) => ({
        slug: fixture.slug,
        hasRunningSession: index < 2,
        lastActivityAtMs: index < 2 ? tickNow : index < 6 ? tickNow - 10 * 60_000 : 0,
        lastSampledAtMs: sampleState.get(fixture.slug) || 0,
      })),
      nowMs: tickNow,
      policy: DEFAULT_SAMPLING_POLICY,
      rotationOffset,
    });
    rotationOffset = plan.nextRotationOffset;
    for (const entry of plan.read) {
      const fixture = fixtures.find(candidate => candidate.slug === entry.slug);
      sampleState.set(entry.slug, tickNow);
      // eslint-disable-next-line no-await-in-loop -- pressure is re-tested between projects
      await runner(fixture.path, 'system-metrics')(fixture.path, ['log', '--since=60 seconds ago', '--oneline']);
    }
  }
  return { counters, durationMs: Date.now() - startedAt, observations: cache.metrics() };
}

function evidenceClassFor(args) {
  const operation = String(args[0] || '').toLowerCase();
  if (operation === 'ls-remote') return GIT_EVIDENCE_CLASSES.REMOTE_REF;
  if (operation === 'remote') return GIT_EVIDENCE_CLASSES.REPOSITORY_CONFIG;
  if (operation === 'status') return GIT_EVIDENCE_CLASSES.WORKTREE_STATE;
  if (['cat-file', 'rev-list', 'merge-base'].includes(operation)) return GIT_EVIDENCE_CLASSES.LOCAL_OBJECT;
  if (['symbolic-ref', 'rev-parse', 'show-ref', 'for-each-ref'].includes(operation)) return GIT_EVIDENCE_CLASSES.LOCAL_REF;
  return null;
}

/**
 * Concurrency: PROMPTS synthetic prompts settle at once against one project
 * while the background sampler asks the same project the same questions.
 */
async function measureConcurrentPrompts(fixture) {
  const counters = emptyCounters();
  const runner = createRunner(counters);
  const cache = createGitObservationCache();
  const commit = fixture.commits.at(-1);
  const run = runner(fixture.path, 'settlement-reconciliation');
  const startedAt = Date.now();
  const results = await Promise.all(Array.from({ length: PROMPTS }, (_, index) => resolveAuthoritativePublication({
    projectRoot: fixture.path,
    candidateCommit: commit,
    canonicalRef: 'refs/heads/master',
    policy: POLICY,
    publicationRequired: true,
    runGit: (root, args, options = {}) => cache.observe({
      subsystem: 'settlement-reconciliation',
      attempt: `prompt-${index}`,
      operationLabel: `publication:${args[0]}`,
      evidenceClass: evidenceClassFor(args),
      args,
      repositoryIdentity: fixture.path.toLowerCase(),
      worktreeScope: 'repository',
      remote: POLICY.remote,
      ref: POLICY.branch,
      input: options.input,
    }, () => run(root, args, options)).then(observation => observation.value),
  })));
  return {
    counters,
    durationMs: Date.now() - startedAt,
    observations: cache.metrics(),
    converged: results.every(result => result.confirmed === true),
    distinctVerdicts: new Set(results.map(result => result.verdict)).size,
  };
}

/** Admission fairness under background demand, measured as queue wait. */
function measureAdmissionFairness({ backgroundJobs = 40, foregroundJobs = 6, poolSize = 2 } = {}) {
  const simulate = (serviceClassAware) => {
    let nowMs = 0;
    let nextId = 1;
    const queue = [];
    const running = [];
    const waits = { foreground: [], completion: [], background: [] };
    let peakBacklog = 0;
    // The property the occupancy bound buys: how many Git workers background
    // sampling was ever allowed to hold at once.
    let backgroundConcurrencyPeak = 0;
    for (let index = 0; index < backgroundJobs; index += 1) {
      queue.push({ id: nextId++, serviceClass: GIT_SERVICE_CLASSES.BACKGROUND, lane: 'default', queuedAtMs: 0, durationMs: 40 });
    }
    // Foreground work arrives after the background burst is already queued.
    for (let index = 0; index < foregroundJobs; index += 1) {
      queue.push({ id: nextId++, serviceClass: GIT_SERVICE_CLASSES.FOREGROUND, lane: 'interactive', queuedAtMs: 5, durationMs: 20 });
    }
    let guard = 0;
    while ((queue.length || running.length) && guard++ < 10_000) {
      peakBacklog = Math.max(peakBacklog, queue.filter(job => job.queuedAtMs <= nowMs).length);
      let admittedThisTurn = false;
      while (running.length < poolSize) {
        const candidates = queue
          .map((job, index) => ({ index, job }))
          .filter(({ job }) => job.queuedAtMs <= nowMs);
        if (!candidates.length) break;
        const chosenIndex = serviceClassAware
          ? planGitAdmission({
            candidates: candidates.map(({ index, job }) => ({ index, serviceClass: job.serviceClass, lane: job.lane, queuedAtMs: job.queuedAtMs })),
            running: running.map(job => ({ serviceClass: job.serviceClass, lane: job.lane })),
            poolSize,
            nowMs,
          }).index
          // The pre-#7188 ordering: interactive lane first, otherwise FIFO.
          : (candidates.find(({ job }) => job.lane === 'interactive')?.index ?? candidates[0].index);
        if (chosenIndex < 0) break;
        const [job] = queue.splice(chosenIndex, 1);
        waits[job.serviceClass].push(nowMs - job.queuedAtMs);
        running.push({ ...job, finishAtMs: nowMs + job.durationMs });
        admittedThisTurn = true;
        backgroundConcurrencyPeak = Math.max(
          backgroundConcurrencyPeak,
          running.filter(candidate => candidate.serviceClass === GIT_SERVICE_CLASSES.BACKGROUND).length,
        );
      }
      // Advance to the next event, which is either a running job finishing or
      // a queued job ARRIVING. Skipping arrivals would hide the whole point of
      // the occupancy bound: a worker left free for a launch that has not been
      // submitted yet.
      const nextFinish = running.length ? Math.min(...running.map(job => job.finishAtMs)) : Infinity;
      const nextArrival = queue.reduce(
        (soonest, job) => (job.queuedAtMs > nowMs ? Math.min(soonest, job.queuedAtMs) : soonest),
        Infinity,
      );
      const next = Math.min(nextFinish, nextArrival);
      if (!Number.isFinite(next)) {
        if (!admittedThisTurn && !running.length) break;
        nowMs += 1;
        continue;
      }
      nowMs = next;
      for (let index = running.length - 1; index >= 0; index -= 1) {
        if (running[index].finishAtMs <= nowMs) running.splice(index, 1);
      }
    }
    return {
      foregroundP95WaitMs: percentile(waits.foreground, 0.95),
      foregroundMaxWaitMs: waits.foreground.length ? Math.max(...waits.foreground) : 0,
      backgroundP95WaitMs: percentile(waits.background, 0.95),
      backgroundMaxWaitMs: waits.background.length ? Math.max(...waits.background) : 0,
      backgroundCompleted: waits.background.length,
      backgroundConcurrencyPeak,
      peakBacklog,
      totalMs: nowMs,
    };
  };
  return { baseline: simulate(false), modified: simulate(true) };
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'orbit-7188-harness-'));
  const startedAt = new Date().toISOString();
  try {
    process.stdout.write(`[7188] building ${FIXTURES} project fixtures in ${root}\n`);
    const fixtures = [];
    for (let index = 0; index < FIXTURES; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- fixture creation is deliberately serial
      fixtures.push(await buildFixture(index, root));
    }

    process.stdout.write('[7188] baseline: per-row publication + per-tick full sweep\n');
    const baseline = await measureBaseline(fixtures, { wakeups: 2, samplerTicks: 3 });

    process.stdout.write('[7188] modified: batched publication + tiered sampling\n');
    const modified = await measureModified(fixtures, { wakeups: 2, samplerTicks: 3 });

    process.stdout.write(`[7188] ${PROMPTS} concurrent synthetic prompts\n`);
    const concurrent = await measureConcurrentPrompts(fixtures[0]);

    process.stdout.write('[7188] external commit and changing ref\n');
    await fixtures[0].git([...IDENTITY, 'commit', '--allow-empty', '-m', 'external commit']);
    const afterExternal = await measureModified([fixtures[0]], { wakeups: 1, samplerTicks: 1 });
    await fixtures[1].git(['update-ref', 'refs/heads/release', 'HEAD']);
    const afterRefChange = await measureModified([fixtures[1]], { wakeups: 1, samplerTicks: 1 });

    process.stdout.write('[7188] temporary remote failure\n');
    const brokenFixture = fixtures[2];
    await brokenFixture.git(['remote', 'set-url', 'origin', join(root, 'missing-remote.git')]);
    const failureCounters = emptyCounters();
    const failureVerdict = await resolveAuthoritativePublication({
      projectRoot: brokenFixture.path,
      candidateCommit: brokenFixture.commits.at(-1),
      canonicalRef: 'refs/heads/master',
      policy: POLICY,
      publicationRequired: true,
      runGit: createRunner(failureCounters)(brokenFixture.path, 'settlement-reconciliation'),
    });
    await brokenFixture.git(['remote', 'set-url', 'origin', brokenFixture.remote]);
    const recoveredVerdict = await resolveAuthoritativePublication({
      projectRoot: brokenFixture.path,
      candidateCommit: brokenFixture.commits.at(-1),
      canonicalRef: 'refs/heads/master',
      policy: POLICY,
      publicationRequired: true,
      runGit: createRunner(failureCounters)(brokenFixture.path, 'settlement-reconciliation'),
    });

    const admission = measureAdmissionFairness();

    const measurement = {
      prompt: 7188,
      startedAt,
      finishedAt: new Date().toISOString(),
      host: { platform: process.platform, nodeVersion: process.version },
      parameters: { fixtures: FIXTURES, prompts: PROMPTS, deterministicSlownessMs: SLOW_MS, wakeups: 2, samplerTicks: 3 },
      demand: {
        baseline: { commands: baseline.counters.total, byInitiator: baseline.counters.byInitiator, byOperation: baseline.counters.byOperation, durationMs: baseline.durationMs },
        modified: { commands: modified.counters.total, byInitiator: modified.counters.byInitiator, byOperation: modified.counters.byOperation, durationMs: modified.durationMs, observations: modified.observations },
        reductionPercent: baseline.counters.total
          ? Math.round((1 - modified.counters.total / baseline.counters.total) * 1000) / 10
          : 0,
      },
      concurrentPrompts: {
        prompts: PROMPTS,
        commands: concurrent.counters.total,
        commandsPerPrompt: Math.round((concurrent.counters.total / PROMPTS) * 100) / 100,
        observations: concurrent.observations,
        converged: concurrent.converged,
        distinctVerdicts: concurrent.distinctVerdicts,
        durationMs: concurrent.durationMs,
      },
      externalChange: {
        afterExternalCommitCommands: afterExternal.counters.total,
        afterRefChangeCommands: afterRefChange.counters.total,
      },
      remoteFailure: {
        commands: failureCounters.total,
        failedVerdict: { verdict: failureVerdict.verdict, confirmed: failureVerdict.confirmed, retryable: failureVerdict.retryable, reason: failureVerdict.reason },
        recoveredVerdict: { verdict: recoveredVerdict.verdict, confirmed: recoveredVerdict.confirmed, reason: recoveredVerdict.reason },
      },
      admissionFairness: admission,
    };

    await mkdir(dirname(OUT_PATH), { recursive: true });
    await writeFile(OUT_PATH, `${JSON.stringify(measurement, null, 2)}\n`, 'utf8');
    process.stdout.write(`\n[7188] baseline commands   : ${measurement.demand.baseline.commands}\n`);
    process.stdout.write(`[7188] modified commands   : ${measurement.demand.modified.commands}\n`);
    process.stdout.write(`[7188] reduction           : ${measurement.demand.reductionPercent}%\n`);
    process.stdout.write(`[7188] ${PROMPTS} concurrent prompts : ${measurement.concurrentPrompts.commands} commands (${measurement.concurrentPrompts.commandsPerPrompt}/prompt), converged=${measurement.concurrentPrompts.converged}\n`);
    process.stdout.write(`[7188] foreground p95 wait  : baseline ${admission.baseline.foregroundP95WaitMs}ms -> modified ${admission.modified.foregroundP95WaitMs}ms\n`);
    process.stdout.write(`[7188] measurement written  : ${OUT_PATH}\n`);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch((error) => {
  process.stderr.write(`[7188] harness failed: ${error?.stack || error}\n`);
  process.exitCode = 1;
});

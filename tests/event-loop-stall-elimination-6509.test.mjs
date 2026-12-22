// Prompt #6509 — event-loop stalls during agent spawns and git inspections.
//
// Covers the four guarantees the fix has to keep:
//   1. no pre-pull git operation holds the main event loop past 250ms;
//   2. the stash inspection cache is invalidated by branch/stash mutations;
//   3. background git status scans are strictly sequential, spaced, and paused
//      across other projects while a runner launch is in flight;
//   4. /queue/all's worker does less database and payload work for the lean
//      active poll, and the renderer coalesces bursty server events.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm as rmAsync } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PRE_PULL_MAX_LOOP_HOLD_MS,
  decodePrePullGitOutput,
  prePullLoopHoldStats,
  resetPrePullLoopHoldStats,
  runPrePullGitWithAttribution,
} from '../src/pre-pull-instrumentation.js';
import {
  BRANCH_OR_STASH_MUTATING_OPS,
  onGitMutation,
  resetGitExecutorForTests,
  runGitInWorker,
} from '../src/git-executor.js';
import {
  BACKGROUND_GIT_SCAN_MIN_GAP_MS,
  activeLaunchSlugs,
  isAgentLaunchInProgress,
  planNextBackgroundGitScan,
  selectNextBackgroundGitScan,
} from '../src/background-git-scan-gate.js';
import {
  QUEUE_ALL_ACTIVE_POLL_METADATA_DROP_KEYS,
  isLeanActiveQueueRequest,
  stripActivePollItemDetail,
} from '../src/queue-all-builder.js';
import {
  QUEUE_ALL_SNAPSHOT_DISCARDED_COLUMNS,
  queueAllSnapshotProjectionSql,
  sqliteDateTimeDaysBefore,
} from '../src/queue-all-worker-db.js';
import { QUEUE_ALL_CONTENT_PARSE_CHARS } from '../src/queue-all-row-schema.js';

const repoRoot = process.cwd();
const readSource = name => readFileSync(join(repoRoot, name), 'utf8');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function busyWaitMs(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* deliberate synchronous hold */ }
}

// ── 1. Pre-pull git never holds the event loop past the ceiling ─────────────

test('#6509 the pre-pull ceiling is below the 250ms failure threshold', () => {
  assert.ok(PRE_PULL_MAX_LOOP_HOLD_MS <= 250, 'ceiling must not exceed the declared failure threshold');
});

test('#6509 worker-backed pre-pull git stays far below the loop-hold ceiling', async () => {
  resetPrePullLoopHoldStats();
  const logs = [];
  const result = await runPrePullGitWithAttribution({
    args: ['stash', 'list', '--format=%gs'],
    projectRoot: repoRoot,
    timeoutMs: 5_000,
    label: 'git-stash-list-age:test',
    logFn: message => logs.push(message),
    // Stands in for runGitInWorker: the command's cost is spent off-thread, so
    // the loop only pays for admission and result handling.
    spawnGit: async (options) => {
      options.onSpawn?.();
      await sleep(120);
      return { code: 0, stdout: '', stderr: '' };
    },
  });

  assert.equal(result.status, 0);
  assert.ok(
    result.telemetry.maxLoopHoldMs < PRE_PULL_MAX_LOOP_HOLD_MS,
    `expected maxLoopHoldMs < ${PRE_PULL_MAX_LOOP_HOLD_MS}, got ${result.telemetry.maxLoopHoldMs}`,
  );
  assert.equal(result.telemetry.loopHoldBreached, false);
  assert.equal(prePullLoopHoldStats().breaches, 0);
  assert.equal(logs.filter(line => line.includes('LOOP-HOLD-BREACH')).length, 0);
});

test('#6866a slow pre-pull git with large output does not block result handling', async () => {
  resetPrePullLoopHoldStats();
  const scratch = mkdtempSync(join(tmpdir(), 'orbit-6866a-slow-git-'));
  const slowGit = join(scratch, 'slow-git.mjs');
  const largeOutputBytes = 4 * 1024 * 1024;
  writeFileSync(slowGit, [
    `process.stdout.write(Buffer.alloc(${largeOutputBytes}, 0x78), () => setTimeout(() => process.exit(0), 350));`,
    '',
  ].join('\n'), 'utf8');

  try {
    await runGitInWorker(scratch, ['init'], { timeout: 5_000, label: 'git-init:6866a' });
    const nodePath = process.execPath.replaceAll('\\', '/');
    const slowGitPath = slowGit.replaceAll('\\', '/');
    await runGitInWorker(
      scratch,
      ['config', 'alias.slow', `!"${nodePath}" "${slowGitPath}"`],
      { timeout: 5_000, label: 'git-config-alias:6866a' },
    );

    const env = {
      ...process.env,
    };
    const result = await runPrePullGitWithAttribution({
      args: ['slow'],
      projectRoot: scratch,
      timeoutMs: 30_000,
      label: 'git-slow-large-output:6866a',
      spawnGit: async (options) => {
        options.onSpawn?.();
        const workerResult = await runGitInWorker(options.cwd, options.args, {
          timeout: options.timeoutMs,
          label: options.label,
          encoding: 'buffer',
          maxBuffer: largeOutputBytes + 1024,
          env,
        });
        return {
          code: workerResult.status,
          stdout: await decodePrePullGitOutput(workerResult.stdout),
          stderr: await decodePrePullGitOutput(workerResult.stderr),
        };
      },
    });

    assert.equal(result.status, 0);
    assert.equal(result.stdout.length, largeOutputBytes);
    assert.ok(
      result.telemetry.maxLoopHoldMs < PRE_PULL_MAX_LOOP_HOLD_MS,
      `expected maxLoopHoldMs < ${PRE_PULL_MAX_LOOP_HOLD_MS}, got ${result.telemetry.maxLoopHoldMs}`,
    );
    assert.equal(result.telemetry.loopHoldBreached, false);
    assert.equal(prePullLoopHoldStats().breaches, 0);
  } finally {
    await resetGitExecutorForTests();
    await rmAsync(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    resetPrePullLoopHoldStats();
  }
});

test('#6509 a pre-pull git call that holds the loop is recorded as a ceiling breach', async () => {
  resetPrePullLoopHoldStats();
  const logs = [];
  const result = await runPrePullGitWithAttribution({
    args: ['stash', 'show', '--stat', 'stash@{0}'],
    projectRoot: repoRoot,
    timeoutMs: 5_000,
    label: 'git-stash-stat:regression',
    logFn: message => logs.push(message),
    // A regression that put synchronous git back on the main thread.
    spawnGit: async (options) => {
      options.onSpawn?.();
      busyWaitMs(400);
      await sleep(5);
      return { code: 0, stdout: '', stderr: '' };
    },
  });

  assert.equal(result.telemetry.loopHoldBreached, true);
  assert.ok(result.telemetry.maxLoopHoldMs >= PRE_PULL_MAX_LOOP_HOLD_MS);
  const stats = prePullLoopHoldStats();
  assert.equal(stats.breaches, 1);
  assert.equal(stats.lastBreach.label, 'git-stash-stat:regression');
  assert.equal(logs.filter(line => line.includes('LOOP-HOLD-BREACH')).length, 1);
  resetPrePullLoopHoldStats();
});

test('#6509 pre-pull and stash inspection run every git call through the worker pool', () => {
  const server = readSource('src/server.js');

  const runner = server.slice(
    server.indexOf('async function _runPrePullGit('),
    server.indexOf('const PRE_PULL_AUTOSTASH_RE'),
  );
  assert.ok(runner.length > 0, '_runPrePullGit must exist');
  assert.match(runner, /runGitInWorker\(/);
  assert.doesNotMatch(runner, /spawnSync|execSync|execFileSync/);

  const inspect = server.slice(
    server.indexOf('async function _inspectStashAge('),
    server.indexOf('const REDUNDANT_STASH_SCAN_CACHE_MS'),
  );
  assert.ok(inspect.length > 0, '_inspectStashAge must exist');
  assert.doesNotMatch(inspect, /spawnSync|execSync|execFileSync|readFileSync/);
  // Every git read in the inspection goes through the attributed worker runner.
  for (const call of inspect.match(/await _runPrePullGit\(/g) || []) {
    assert.equal(call, 'await _runPrePullGit(');
  }
  assert.ok((inspect.match(/_runPrePullGit\(/g) || []).length >= 4);
});

// ── 2. Stash inspection cache invalidates on branch/stash mutations ─────────

test('#6509 branch and stash mutations are the invalidation trigger set', () => {
  for (const op of ['stash', 'checkout', 'switch', 'commit', 'merge', 'rebase', 'reset', 'pull']) {
    assert.ok(BRANCH_OR_STASH_MUTATING_OPS.has(op), `${op} must invalidate stash inspection`);
  }
  for (const op of ['status', 'log', 'rev-parse', 'diff', 'show']) {
    assert.equal(BRANCH_OR_STASH_MUTATING_OPS.has(op), false, `${op} is a read and must not invalidate`);
  }
});

test('#6509 the git executor announces stash mutations and stays quiet for reads', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'orbit-6509-git-'));
  const seen = [];
  const unsubscribe = onGitMutation((cwd, args) => seen.push({ cwd, op: args[0] }));
  try {
    await runGitInWorker(scratch, ['status', '--porcelain'], { timeout: 10_000, label: 'test-read' });
    assert.deepEqual(seen, [], 'a read must not announce a mutation');

    await runGitInWorker(scratch, ['stash', 'list'], { timeout: 10_000, label: 'test-stash' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].op, 'stash');
  } finally {
    unsubscribe();
    await resetGitExecutorForTests();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('#6509 the server invalidates cached stash inspection from the mutation feed', () => {
  const server = readSource('src/server.js');
  assert.match(server, /function _invalidatePrePullStashAgeForRoot\(projectRoot\)/);
  assert.match(server, /onGitMutation\(\(cwd, args\) => \{/);
  assert.match(server, /BRANCH_OR_STASH_MUTATING_OPS\.has\(String\(args\?\.\[0\] \|\| ''\)\.toLowerCase\(\)\)/);
});

// ── 3. Background git status scans: sequential, spaced, launch-paused ───────

test('#6509 an agent launch pauses background scans across other projects', () => {
  const labels = ['agent-spawn:orbit:queue:918'];
  assert.equal(isAgentLaunchInProgress(labels), true);
  assert.deepEqual([...activeLaunchSlugs(labels)], ['orbit']);

  const other = planNextBackgroundGitScan({ slug: 'memtrace', launchLabels: labels, lastScanStartedAtMs: 0, nowMs: 10_000_000 });
  assert.equal(other.action, 'defer');
  assert.equal(other.reason, 'agent-launch-in-progress');
  assert.ok(other.delayMs > 0);

  // The launching project may still refresh its own status.
  const own = planNextBackgroundGitScan({ slug: 'orbit', launchLabels: labels, lastScanStartedAtMs: 0, nowMs: 10_000_000 });
  assert.equal(own.action, 'run');
});

test('#6509 queue launch and startup recovery pause every project', () => {
  for (const label of ['queue-launch:orbit', 'startup:queue-recovery']) {
    const plan = planNextBackgroundGitScan({ slug: 'orbit', launchLabels: [label], lastScanStartedAtMs: 0, nowMs: 10_000_000 });
    assert.equal(plan.action, 'defer', `${label} must pause unattributable scans`);
  }
});

test('#6509 repository scans are spaced by at least the minimum gap', () => {
  assert.ok(BACKGROUND_GIT_SCAN_MIN_GAP_MS >= 500);
  const now = 10_000_000;
  const tooSoon = planNextBackgroundGitScan({ slug: 'orbit', lastScanStartedAtMs: now - 100, nowMs: now });
  assert.equal(tooSoon.action, 'defer');
  assert.equal(tooSoon.reason, 'min-gap');
  assert.equal(tooSoon.delayMs, BACKGROUND_GIT_SCAN_MIN_GAP_MS - 100);

  const spaced = planNextBackgroundGitScan({ slug: 'orbit', lastScanStartedAtMs: now - BACKGROUND_GIT_SCAN_MIN_GAP_MS, nowMs: now });
  assert.equal(spaced.action, 'run');
});

test('#6509 selection skips paused projects instead of blocking behind them', () => {
  const queue = [{ slug: 'memtrace' }, { slug: 'apollo' }, { slug: 'orbit' }];
  const now = 10_000_000;
  const during = selectNextBackgroundGitScan(queue, {
    launchLabels: ['agent-spawn:orbit:queue'],
    lastScanStartedAtMs: 0,
    nowMs: now,
  });
  assert.equal(during.plan.action, 'run');
  assert.equal(queue[during.index].slug, 'orbit');

  const allPaused = selectNextBackgroundGitScan([{ slug: 'memtrace' }, { slug: 'apollo' }], {
    launchLabels: ['agent-spawn:orbit:queue'],
    lastScanStartedAtMs: 0,
    nowMs: now,
  });
  assert.equal(allPaused.plan.action, 'defer');
});

test('#6509 the background refresh queue admits exactly one repository at a time', () => {
  const routes = readSource('src/routes/git.js');
  assert.match(routes, /selectNextBackgroundGitScan\(refreshQueue, \{/);
  assert.match(routes, /launchLabels: getOpenHeavyOpLabels\(\)/);
  assert.match(routes, /lastScanStartedAtMs: lastBackgroundScanStartedAt/);
  // One in-flight scan, and the next start stamp is taken before the work runs.
  assert.match(routes, /if \(isProcessingQueue \|\| refreshQueue\.length === 0\) \{/);
  assert.match(routes, /isProcessingQueue = true;\s*\n\s*lastBackgroundScanStartedAt = Date\.now\(\);/);
  assert.doesNotMatch(routes, /setTimeout\(processNextInQueue, 500\)/);
});

// ── 4a. /queue/all lean active poll ────────────────────────────────────────

test('#6509 the snapshot projection nulls unused heavy columns and caps content', () => {
  const sql = queueAllSnapshotProjectionSql(['id', 'status', 'content', 'stderr', 'push_result', 'verdict_evidence']);
  for (const column of QUEUE_ALL_SNAPSHOT_DISCARDED_COLUMNS) {
    assert.match(sql, new RegExp(`NULL AS "${column}"`), `${column} must not be read`);
  }
  assert.match(sql, new RegExp(`substr\\(COALESCE\\(prompts\\."content", ''\\), 1, ${QUEUE_ALL_CONTENT_PARSE_CHARS}\\) AS "content"`));
  assert.match(sql, /prompts\."id"/);
  assert.match(sql, /prompts\."status"/);
});

test('#6509 none of the discarded columns is read by the canonical build path', () => {
  const builder = readSource('src/queue-all-builder.js');
  for (const column of QUEUE_ALL_SNAPSHOT_DISCARDED_COLUMNS) {
    assert.doesNotMatch(builder, new RegExp(`row\\.${column}\\b`), `${column} is still read by the builder`);
  }
});

test('#6509 the lean active poll drops run bookkeeping the dashboard never reads', () => {
  assert.equal(isLeanActiveQueueRequest({ activeOnly: true, showAll: false }), true);
  assert.equal(isLeanActiveQueueRequest({ activeOnly: true, showAll: true }), false);
  assert.equal(isLeanActiveQueueRequest({ activeOnly: false, showAll: false }), false);

  const items = [{
    queueRowId: 1,
    metadata: {
      title: 'Prompt #1',
      preLaunchHold: { reason: 'x' },
      worktreeRunIsolation: { huge: 'x'.repeat(2000) },
      agentPromptComposition: { huge: 'y'.repeat(2000) },
    },
  }, {
    queueRowId: 2,
    metadata: { title: 'Prompt #2' },
  }, {
    queueRowId: 3,
    metadata: null,
  }];
  const before = JSON.stringify(items[1]);

  const dropped = stripActivePollItemDetail(items);
  assert.equal(dropped, 2);
  assert.deepEqual(Object.keys(items[0].metadata).sort(), ['preLaunchHold', 'title']);
  assert.equal(items[0].metadataTrimmed, true);
  // Items with nothing droppable are untouched, including their key order.
  assert.equal(JSON.stringify(items[1]), before);
  assert.equal(items[2].metadata, null);
});

test('#6509 dropped metadata keys are absent from every dashboard surface', () => {
  const surfaces = ['src/dashboard.html', 'src/modules/pipeline.js', 'src/modules/pipeline-store.js', 'src/modules/mobile-pipeline.js']
    .map(readSource)
    .join('\n');
  for (const key of QUEUE_ALL_ACTIVE_POLL_METADATA_DROP_KEYS) {
    assert.equal(surfaces.includes(key), false, `${key} is read by a dashboard surface and must not be dropped`);
  }
});

test('#6509 the recency boundary is computed once instead of per scanned row', () => {
  const workerDb = readSource('src/queue-all-worker-db.js');
  assert.doesNotMatch(workerDb, /datetime\(\?, 'unixepoch', \?\)/);
  assert.match(workerDb, /sqliteDateTimeDaysBefore\(frozenNowSeconds, cutoff\)/);
  assert.equal(sqliteDateTimeDaysBefore(1_700_000_000, 1), '2023-11-13 22:13:20');
  assert.equal(sqliteDateTimeDaysBefore(1_700_000_000, 0), '2023-11-14 22:13:20');
});

test('#6509 the response builders skip the unused pre-selection row count', () => {
  const builder = readSource('src/queue-all-builder.js');
  assert.equal((builder.match(/includeTotal: false/g) || []).length, 2);
  assert.doesNotMatch(builder, /snapshot\.total/);
});

test('#6509 the queue schema carries the covering recency index for /queue/all', () => {
  const queue = readSource('src/queue.js');
  assert.match(queue, /CREATE INDEX IF NOT EXISTS idx_prompts_queue_all_recency/);
  assert.match(
    queue,
    /ON prompts\(COALESCE\(completed_at, updated_at, started_at, created_at\) DESC, id DESC, status\)/,
  );
});

test('#6509 an active-only build skips item work for hidden terminal rows', () => {
  const builder = readSource('src/queue-all-builder.js');
  assert.match(builder, /const hidesTerminalRows = params\.activeOnly \|\| params\.tab === 'active';/);
  assert.match(builder, /const itemSourceRows = hidesTerminalRows/);
  assert.match(builder, /ACTIVE_ONLY_HIDDEN_STATUSES\.has\(String\(row\?\.status \?\? ''\)\.toLowerCase\(\)\)/);
  // Lineage and row lookups must still see every snapshot row.
  assert.match(builder, /const rowsById = new Map\(snapshot\.rows\.map/);
  assert.match(builder, /const lineageRows = buildLineageRows\(snapshot\.rows\);/);
});

test('#6509 the worker reuses parsed completion projections until the file changes', () => {
  const snapshots = readSource('src/queue-all-worker-snapshots.js');
  assert.match(snapshots, /const _projectionParseCache = new Map\(\);/);
  assert.match(snapshots, /identity = `\$\{stats\.mtimeMs\}:\$\{stats\.size\}`/);
  assert.match(snapshots, /if \(cached && cached\.identity === identity\)/);
});

// ── 4b. Renderer burst handling ────────────────────────────────────────────

function loadSseRouter({ now = () => 1_000_000 } = {}) {
  const source = `${readSource('src/modules/sse-router.js')}\nglobalThis.__sseRouter = _sseRouter;`;
  const frames = [];
  const timers = [];
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {}, debug() {} },
    requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    Date: { now },
  });
  vm.runInContext(source, context);
  return { context, frames, timers, router: context.__sseRouter };
}

test('#6509 repeated project-change pings collapse to the newest per project', () => {
  const { context } = loadSseRouter();
  const batch = [
    { type: 'queue-updated', project: 'orbit', seq: 1 },
    { type: 'prompt-started', project: 'orbit', seq: 2 },
    { type: 'queue-updated', project: 'orbit', seq: 3 },
    { type: 'queue-updated', project: 'memtrace', seq: 4 },
    { type: 'queue-updated', project: 'orbit', seq: 5 },
  ];
  const coalesced = Array.from(context._sseCoalesceBatch(batch));

  assert.deepEqual(coalesced.map(e => e.seq), [2, 4, 5]);
  // The surviving ping still arrives after the event that caused it.
  assert.ok(coalesced.findIndex(e => e.type === 'prompt-started') < coalesced.findIndex(e => e.seq === 5));
});

test('#6509 events carrying irreplaceable content are never collapsed', () => {
  const { context } = loadSseRouter();
  const batch = [
    { type: 'codex-event', project: 'orbit', seq: 1 },
    { type: 'codex-event', project: 'orbit', seq: 2 },
    { type: 'needs-input', project: 'orbit', seq: 3 },
    { type: 'needs-input', project: 'orbit', seq: 4 },
  ];
  assert.deepEqual(Array.from(context._sseCoalesceBatch(batch), e => e.seq), [1, 2, 3, 4]);
});

test('#6509 a distinct queue row is its own coalescing identity', () => {
  const { context } = loadSseRouter();
  const batch = [
    { type: 'preflight-updated', project: 'orbit', queueRowId: 11, seq: 1 },
    { type: 'preflight-updated', project: 'orbit', queueRowId: 12, seq: 2 },
    { type: 'preflight-updated', project: 'orbit', queueRowId: 11, seq: 3 },
  ];
  assert.deepEqual(Array.from(context._sseCoalesceBatch(batch), e => e.seq), [2, 3]);
});

test('#6509 bursts debounce, quiet traffic keeps its per-frame latency', () => {
  const { context } = loadSseRouter();
  assert.equal(context._sseDispatchDelayMs(3, 0), 0, 'idle traffic flushes on the next frame');
  assert.ok(context._sseDispatchDelayMs(60, 0) > 0, 'a burst must debounce');
  assert.equal(context._sseDispatchDelayMs(60, 5_000), 0, 'nothing waits past the latency ceiling');
});

test('#6509 a launch burst dispatches one collapsed event, not one per ping', () => {
  let clock = 1_000_000;
  const { router, frames, timers } = loadSseRouter({ now: () => clock });
  const delivered = [];
  router.on('queue-updated', evt => delivered.push(evt.seq));

  for (let seq = 1; seq <= 100; seq += 1) {
    router._dispatch({ type: 'queue-updated', project: 'orbit', seq });
    clock += 2;
  }

  // One scheduled flush for the whole burst — nothing has run yet.
  assert.equal(frames.length + timers.length, 1);
  assert.deepEqual(delivered, []);

  frames[0]();

  assert.deepEqual(delivered, [100], 'only the newest project ping needs to reach handlers');
  assert.equal(frames.length + timers.length, 1, 'a drained batch schedules nothing further');
});

test('#6509 an oversized flush yields instead of running one long task', () => {
  let clock = 1_000_000;
  const { router, frames, timers } = loadSseRouter({ now: () => clock });
  const delivered = [];
  router.on('codex-event', evt => delivered.push(evt.seq));

  for (let seq = 1; seq <= 90; seq += 1) {
    router._dispatch({ type: 'codex-event', project: 'orbit', seq });
    clock += 2;
  }
  frames[0]();

  assert.equal(delivered.length, 40, 'a single flush is capped');
  assert.equal(timers.length, 1, 'the remainder is rescheduled under a burst debounce, not dropped');

  timers[0].fn();
  assert.equal(delivered.length, 80);
});

// ============================================================
// Orbit — Server-side System Load metrics sampler
// ============================================================
// v1 sampler runs unconditionally by default. Set
// ORBIT_METRICS_FAST_INTERVAL_MS=0 to disable it entirely. v3 may add a
// settings toggle as part of a broader Health subsystem.

import { projectRepositoryBoundary } from './project-repository-boundary.js';
import { createReadStream } from 'node:fs';
import { BACKGROUND_MAINTENANCE_IO_LANE } from './io-governor.js';
import { appendFile, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, statSync, watchFile, unwatchFile } from 'node:fs';
import { basename, join } from 'node:path';
import { isAsarPathSegment } from './no-asar-fs.js';

import { getAllProjects } from './config.js';
import { observeGitRead } from './git-executor.js';
import { GIT_EVIDENCE_CLASSES } from './git-observation-cache.js';
import { GIT_SERVICE_CLASSES } from './git-service-class.js';
import {
  DEFAULT_SAMPLING_POLICY,
  describeSampleFreshness,
  planSamplingPass,
} from './git-sampling-policy.js';
import { getLogPath, log } from './logger.js';
import { orbitDir } from './paths.js';

const DEFAULT_FAST_INTERVAL_MS = 60_000;
const DEFAULT_SLOW_INTERVAL_MS = 300_000;
const FAST_RING_LIMIT = 1440;
const SLOW_RING_LIMIT = 288;
const RETENTION_DAYS = 30;
const BASELINE_REFRESH_MS = 24 * 60 * 60 * 1000;
const METRICS_DIR = join(orbitDir, 'metrics');
const SNAPSHOTS_PATH = join(METRICS_DIR, 'snapshots.jsonl');
// snapshots.jsonl samples may include not_a_repo: true when a registered
// project path is not a git repository. Non-git projects are recorded with
// zero git-derived counts instead of storing spawn errors in the snapshot.
const ORBIT_SUBDIRS = ['logs', 'captures', 'memdb', 'memtrace', 'backups', 'metrics', 'vault-backups'];
const PROJECT_EXCLUDES = new Set(['node_modules', '.orbit-sandbox', 'dist', 'build', '.memdb', '.memtrace']);
const _projectGitRepoCache = new Map(); // slug -> { isRepo: boolean, checkedAt: timestamp }
const GIT_REPO_CACHE_TTL_MS = 5 * 60 * 1000;
const NEWLINE_SPLIT = /\r?\n/;
const RATE_METRICS = [
  'file_writes_per_min',
  'file_write_bytes_per_min',
  'commits_per_min',
  'orbit_auto_commits_per_min',
  'work_commits_per_min',
  'other_commits_per_min',
  'active_agents',
  'rss_bytes',
];

let fastTimer = null;
let slowTimer = null;
let retentionTimer = null;
let baselineTimer = null;
let samplerStarted = false;
let samplerOpts = {};
let logTailOffset = null;
let logTailMissing = false;
let lastFastSampleAt = 0;
let lastSlowSampleAt = 0;
let lastActiveProcessBreakdownLogAt = 0;
let fastRunning = false;
let slowRunning = false;
let slowStartupTimer = null;

const fastRing = [];
const slowRing = [];
const counters = {
  file_writes: 0,
  file_write_bytes: 0,
};
let baselines = {
  status: 'calibrating',
  sourceWindowHours: 0,
  metrics: {},
  project_growth_24h: {},
  refreshedAt: null,
};

function envInterval(name, fallback) {
  const raw = Number.parseInt(process.env[name] || '', 10);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return fallback;
}

function pushRing(ring, item, limit) {
  ring.push(item);
  if (ring.length > limit) ring.splice(0, ring.length - limit);
}

function median(values) {
  const nums = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function safeRatio(value, baseline) {
  if (!Number.isFinite(value) || !Number.isFinite(baseline) || baseline <= 0) return null;
  return Math.round((value / baseline) * 100) / 100;
}

function parseBytes(line) {
  const match = String(line).match(/\bbytes=(\d+)\b/);
  return match ? Number.parseInt(match[1], 10) || 0 : 0;
}

function makeEmptyCommitCounts(not_a_repo = false) {
  return not_a_repo ? { total: 0, orbit_auto: 0, work: 0, other: 0, not_a_repo: true } : { total: 0, orbit_auto: 0, work: 0, other: 0 };
}

export function _ingestLogLine(line) {
  if (!/\[write:(?:staged-file|mcp:write_file|tools:write_file)\]/.test(line)) return;
  counters.file_writes += 1;
  counters.file_write_bytes += parseBytes(line);
}

async function readNewLogBytes() {
  const logPath = getLogPath();
  let fileStat;
  try {
    fileStat = await stat(logPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      logTailOffset = null;
      logTailMissing = true;
      return;
    }
    throw err;
  }

  if (logTailOffset === null || logTailMissing || fileStat.size < logTailOffset) {
    logTailOffset = fileStat.size;
    logTailMissing = false;
    return;
  }
  if (fileStat.size === logTailOffset) return;

  const start = logTailOffset;
  const chunks = [];
  await new Promise((resolvePromise, rejectPromise) => {
    const stream = createReadStream(logPath, { encoding: 'utf8', start, end: fileStat.size - 1 });
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('error', rejectPromise);
    stream.on('end', resolvePromise);
  });
  logTailOffset = fileStat.size;
  for (const line of chunks.join('').split(/\r?\n/)) {
    if (line) _ingestLogLine(line);
  }
}

function startLogTail() {
  const logPath = getLogPath();
  try {
    logTailOffset = existsSync(logPath) ? statSync(logPath).size : null;
  } catch {
    logTailOffset = null;
  }
  watchFile(logPath, { interval: 1000 }, () => {
    readNewLogBytes().catch(err => log(`[metrics] log tail failed: ${err.message}`));
  });
}

function stopLogTail() {
  try { unwatchFile(getLogPath()); } catch { /* ignore */ }
}

// Every git call here used to be a child_process spawn on the SERVER'S MAIN
// THREAD. A CPU profile of a stalled boot put `spawn` at 9.7% of all main-thread
// time — the largest non-idle cost in the process — because process creation on
// Windows is expensive and this sampler fires one git per registered project per
// tick. git-executor already owns worker threads for exactly this; use them, so
// the spawn cost lands off the loop that also has to serve the dashboard.
// #7188 - every read here is a BACKGROUND observation, declared as such, so it
// yields a Git worker whenever launch or completion work is queued and never
// occupies the whole pool. The observation is also shared: two samplers asking
// the same project the same question within the tier's window take one read.
async function gitObservation(projectPath, args, {
  evidenceClass = GIT_EVIDENCE_CLASSES.COMMIT_RATE_SAMPLE,
  operationLabel = 'metrics-read',
  maxAgeMs = null,
  timeout = 10_000,
} = {}) {
  return observeGitRead({
    cwd: projectPath,
    args,
    subsystem: 'system-metrics',
    operationLabel,
    evidenceClass,
    maxAgeMs,
    serviceClass: GIT_SERVICE_CLASSES.BACKGROUND,
    encoding: 'utf8',
    timeout,
    windowsHide: process.platform === 'win32',
  });
}

async function gitLines(projectPath, args, timeout = 10_000, options = {}) {
  const observation = await gitObservation(projectPath, args, { ...options, timeout });
  const result = observation.value;
  if (result?.status !== 0) {
    const detail = String(result?.stderr || result?.error?.message || `git exited with status ${result?.status}`).trim();
    const error = new Error(detail || 'git observation unavailable');
    error.status = result?.status;
    throw error;
  }
  return String(result.stdout || '').split(NEWLINE_SPLIT).filter(Boolean);
}

export async function isProjectGitRepo(slug, projectPath) {
  if (!projectPath) return false;
  const cached = _projectGitRepoCache.get(slug);
  const now = Date.now();
  if (cached?.projectPath === projectPath && (now - cached.checkedAt) < GIT_REPO_CACHE_TTL_MS) return cached.isRepo;

  let authority = null;
  try { authority = projectRepositoryBoundary(projectPath); } catch { /* unreadable metadata */ }
  const inside = authority ? await gitObservation(projectPath, ['rev-parse', '--is-inside-work-tree']) : null;
  const isRepo = inside?.value?.status === 0 && String(inside.value.stdout || '').trim() === 'true';
  const observation = isRepo ? await gitObservation(projectPath, ['rev-parse', '--verify', 'HEAD']) : null;
  const head = observation?.value?.status === 0 ? String(observation.value.stdout || '').trim() : null;
  _projectGitRepoCache.set(slug, { isRepo, projectPath, checkedAt: now, authority, head });
  return isRepo;
}

// #7188 — commit-rate sampling is tiered instead of uniform.
//
// This used to run one `git log` per registered project every 60 seconds,
// forever, whether or not the project had done anything. A 30-project studio
// paid 43,200 Git processes a day for an answer that was almost always "no
// commits". Sampling now follows the project: an active one is read every tick,
// a recently-touched one every few ticks, an idle one only at the reconciliation
// interval — which is still what detects a commit Orbit did not make.
//
// A project that is not read this tick reports its LAST observation, with the
// age of that observation and the window it covers. It is never presented as a
// fresh zero.
const _projectSampleState = new Map();
let _samplingRotationOffset = 0;

export function resetCommitSamplingStateForTests() {
  _projectSampleState.clear();
  _samplingRotationOffset = 0;
}

export function commitSamplingDiagnostics(nowMs = Date.now()) {
  const projects = {};
  for (const [slug, state] of _projectSampleState) {
    projects[slug] = {
      repositoryRoot: state.repositoryRoot || null,
      projectRelativePath: state.projectRelativePath || null,
      head: state.head || null,
      tier: state.tier,
      lastSampledAtMs: state.lastSampledAtMs,
      ageMs: Math.max(0, nowMs - (state.observedAtMs || state.lastSampledAtMs || nowMs)),
      windowMs: state.windowMs,
      available: state.available !== false,
      source: state.source || null,
    };
  }
  return { projects, rotationOffset: _samplingRotationOffset };
}

function commitCountsFromLines(lines) {
  const counts = makeEmptyCommitCounts();
  for (const line of lines) {
    counts.total += 1;
    if (line.includes('[orbit-auto]')) counts.orbit_auto += 1;
    else if (line.includes('[Orbit] Prompt #')) counts.work += 1;
    else counts.other += 1;
  }
  return counts;
}

function reusedProjectSample(slug, entry, nowMs) {
  const state = _projectSampleState.get(slug);
  if (!state) {
    // Never sampled. Say so rather than reporting zero commits.
    return {
      ...makeEmptyCommitCounts(),
      ...describeSampleFreshness({ available: false, nowMs, tier: entry.tier }),
      decision: entry.decision,
    };
  }
  return {
    ...state.counts,
    ...describeSampleFreshness({
      observedAtMs: state.observedAtMs,
      nowMs,
      tier: entry.tier,
      available: state.available !== false,
      windowMs: state.windowMs,
    }),
    decision: entry.decision,
    ...(state.repositoryRoot ? { repositoryRoot: state.repositoryRoot,
      gitRelationship: state.projectRelativePath ? 'nested_parent_repo' : 'repo_at_root',
      projectRelativePath: state.projectRelativePath || '', head: state.head || null } : {}),
  };
}

/**
 * Sample commit counts for every registered project.
 *
 * `fallbackWindowSeconds` is the sampler's own elapsed window and is used only
 * for a project that has never been sampled. Every other project is read over
 * ITS OWN elapsed window, so a per-minute rate derived from the result is
 * arithmetically true even when projects were last read at different times.
 */
async function sampleCommits(projects, fallbackWindowSeconds, {
  nowMs = Date.now(),
  policy = DEFAULT_SAMPLING_POLICY,
} = {}) {
  const activity = (typeof samplerOpts.getProjectActivity === 'function'
    ? samplerOpts.getProjectActivity()
    : null) || {};
  const slugs = Object.keys(projects || {});
  const plan = planSamplingPass({
    projects: slugs.map(slug => ({
      slug,
      lastActivityAtMs: Number(activity[slug]?.lastActivityAtMs) || 0,
      hasRunningSession: activity[slug]?.hasRunningSession === true,
      lastSampledAtMs: _projectSampleState.get(slug)?.lastSampledAtMs || 0,
    })),
    nowMs,
    policy,
    rotationOffset: _samplingRotationOffset,
  });
  _samplingRotationOffset = plan.nextRotationOffset;

  const out = {};
  for (const entry of [...plan.reuse, ...plan.deferred]) {
    out[entry.slug] = reusedProjectSample(entry.slug, entry, nowMs);
  }

  for (const entry of plan.read) {
    const slug = entry.slug;
    const projectPath = projects[slug]?.path;
    // Pressure is re-tested between projects, not only once per pass: a sweep
    // that started while the loop was healthy must not finish through a stall.
    if (typeof samplerOpts.shouldDeferHeavySample === 'function'
      && samplerOpts.shouldDeferHeavySample(`commit sample (${slug})`)) {
      out[slug] = reusedProjectSample(slug, { ...entry, decision: 'deferred-pressure' }, nowMs);
      continue;
    }
    const isRepo = await isProjectGitRepo(slug, projectPath);
    if (!isRepo) {
      const counts = makeEmptyCommitCounts(true);
      _projectSampleState.set(slug, {
        counts,
        tier: entry.tier,
        lastSampledAtMs: nowMs,
        observedAtMs: nowMs,
        windowMs: null,
        available: true,
        source: 'not-a-repository',
      });
      out[slug] = { ...counts, ...describeSampleFreshness({ observedAtMs: nowMs, nowMs, tier: entry.tier, windowMs: null }) };
      continue;
    }
    const previous = _projectSampleState.get(slug);
    const windowMs = previous?.lastSampledAtMs
      ? Math.max(1000, nowMs - previous.lastSampledAtMs)
      : Math.max(1000, (Number(fallbackWindowSeconds) || 60) * 1000);
    const windowSeconds = Math.max(1, Math.round(windowMs / 1000));
    try {
      const lines = await gitLines(
        projectPath,
        ['log', `--since=${windowSeconds} seconds ago`, '--oneline'],
        8_000,
        {
          operationLabel: 'commit-rate-sample',
          // The tier decides how old a shared observation may be. An active
          // project effectively always reads; an idle one may legitimately reuse
          // a read taken minutes ago, and reports that age.
          maxAgeMs: entry.observationTtlMs,
        },
      );
      const counts = commitCountsFromLines(lines);
      _projectSampleState.set(slug, {
        counts,
        tier: entry.tier,
        lastSampledAtMs: nowMs,
        observedAtMs: nowMs,
        windowMs,
        available: true,
        source: entry.decision,
        repositoryRoot: _projectGitRepoCache.get(slug)?.authority?.repositoryRoot,
        projectRelativePath: _projectGitRepoCache.get(slug)?.authority?.projectRelativePath,
        head: _projectGitRepoCache.get(slug)?.head,
      });
      out[slug] = { ...counts, ...describeSampleFreshness({ observedAtMs: nowMs, nowMs, tier: entry.tier, windowMs }),
        gitRelationship: _projectGitRepoCache.get(slug)?.authority?.projectRelativePath ? 'nested_parent_repo' : 'repo_at_root',
        head: _projectGitRepoCache.get(slug)?.head };
    } catch (err) {
      // A failed observation is recorded as unavailable, never as zero commits.
      const state = _projectSampleState.get(slug);
      _projectSampleState.set(slug, {
        counts: state?.counts || makeEmptyCommitCounts(),
        tier: entry.tier,
        lastSampledAtMs: nowMs,
        observedAtMs: state?.observedAtMs ?? null,
        windowMs: state?.windowMs ?? null,
        available: false,
        source: 'read-failed',
      });
      out[slug] = {
        ...(state?.counts || makeEmptyCommitCounts()),
        ...describeSampleFreshness({ available: false, nowMs, tier: entry.tier }),
        error: err.message,
      };
    }
  }
  out._plan = {
    read: plan.counts.read,
    reuse: plan.counts.reuse,
    deferred: plan.counts.deferred,
    byTier: plan.counts.byTier,
  };
  return out;
}

/**
 * Aggregate per-project counts into per-minute rates using each project's OWN
 * window. Summing raw counts and multiplying by one global factor would inflate
 * or deflate the rate whenever projects were last read at different times.
 */
function aggregateCommitRates(commits, fallbackWindowMs) {
  const rates = { total: 0, orbit_auto: 0, work: 0, other: 0 };
  let freshProjects = 0;
  let staleProjects = 0;
  let unavailableProjects = 0;
  for (const [slug, item] of Object.entries(commits || {})) {
    if (slug === '_plan' || !item || typeof item !== 'object') continue;
    if (item.available === false) { unavailableProjects += 1; continue; }
    if (item.stale) staleProjects += 1; else freshProjects += 1;
    const windowMs = Number(item.windowMs) > 0 ? Number(item.windowMs) : fallbackWindowMs;
    const perMin = 60_000 / Math.max(1000, windowMs);
    rates.total += (item.total || 0) * perMin;
    rates.orbit_auto += (item.orbit_auto || 0) * perMin;
    rates.work += (item.work || 0) * perMin;
    rates.other += (item.other || 0) * perMin;
  }
  return { rates, freshProjects, staleProjects, unavailableProjects };
}

// A full recursive stat walk of a project tree is not cheap: on this machine the
// Orbit tree alone is ~245k files, and the slow sample used to walk EVERY
// registered project on every tick. One measured run took 187.8s
// ([io-governor] run finish label=systemMetrics.slowSample duration=187810ms)
// against a 300s interval — i.e. the sampler was walking the disk roughly 60% of
// all wall-clock time, on the server's main thread, forever. That is the
// background load behind the multi-second event-loop blocks that starve the
// dashboard's module fetches at boot. The walk is now budgeted: it yields to the
// event loop between directories and gives up (reporting truncated:true) once it
// exceeds its time budget. A disk-growth metric does not need to be exact.
const DIR_SIZE_BUDGET_MS = 8_000;
const DIR_SIZE_YIELD_EVERY = 500;

async function dirSize(root, options = {}) {
  const exclude = options.exclude || (() => false);
  const budgetMs = Number.isFinite(options.budgetMs) ? options.budgetMs : DIR_SIZE_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  let bytes = 0;
  let files = 0;
  let truncated = false;
  let sinceYield = 0;
  async function walk(dir) {
    if (truncated) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      if (exclude(entry.name, dir, entry)) continue;
      const full = join(dir, entry.name);
      try {
        if (entry.isDirectory() && !isAsarPathSegment(full)) {
          await walk(full);
        } else if (entry.isFile()) {
          const s = await stat(full);
          bytes += s.size;
          files += 1;
        }
      } catch {
        /* best effort */
      }
      // Hand the loop back regularly so a big tree cannot hold a request queue
      // hostage, and stop outright once the budget is spent.
      if (++sinceYield >= DIR_SIZE_YIELD_EVERY) {
        sinceYield = 0;
        if (Date.now() > deadline) { truncated = true; return; }
        await new Promise(resolve => setImmediate(resolve));
      }
    }
  }
  await walk(root);
  return truncated ? { bytes, files, truncated: true } : { bytes, files };
}

async function countLooseGitObjects(projectPath) {
  const objectsDir = join(projectPath, '.git', 'objects');
  let count = 0;
  for (let i = 0; i < 256; i++) {
    const sub = i.toString(16).padStart(2, '0');
    const dir = join(objectsDir, sub);
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      count += entries.filter(e => e.isFile()).length;
    } catch {
      /* object fanout dir may not exist */
    }
  }
  return count;
}

async function gitPackSize(projectPath) {
  return (await dirSize(join(projectPath, '.git', 'objects', 'pack'))).bytes;
}

async function worktreeCount(projectPath) {
  try {
    const lines = await gitLines(projectPath, ['worktree', 'list', '--porcelain'], 8_000, {
      evidenceClass: GIT_EVIDENCE_CLASSES.REPOSITORY_CONFIG,
      operationLabel: 'worktree-count',
    });
    return lines.filter(line => line.startsWith('worktree ')).length;
  } catch {
    return null;
  }
}

function nearestSlowSampleBefore(ts, maxDistanceMs = 90 * 60 * 1000) {
  let best = null;
  let bestDelta = Infinity;
  for (const sample of slowRing) {
    const sampleTs = Date.parse(sample.t);
    const delta = Math.abs(sampleTs - ts);
    if (delta < bestDelta && delta <= maxDistanceMs) {
      best = sample;
      bestDelta = delta;
    }
  }
  return best;
}

// Round-robin the expensive per-project disk walk instead of stampeding every
// registered project on every slow tick. Each tick refreshes a bounded slice and
// replays the last known values for the rest, so a 20-project studio still gets
// a full refresh (20 projects / 4 per tick * 5min) about every 25 minutes —
// plenty for a growth metric — at a fraction of the main-thread cost.
const PROJECT_DISK_SLICE_SIZE = 4;
let _projectDiskCursor = 0;
const _projectDiskCache = new Map(); // slug -> last computed entry

async function sampleProjectDisk(projects) {
  const out = {};
  const now = Date.now();
  const prior24h = nearestSlowSampleBefore(now - 24 * 60 * 60 * 1000);
  const entries = Object.entries(projects);
  const sliceSlugs = new Set();
  if (entries.length) {
    for (let i = 0; i < Math.min(PROJECT_DISK_SLICE_SIZE, entries.length); i++) {
      sliceSlugs.add(entries[(_projectDiskCursor + i) % entries.length][0]);
    }
    _projectDiskCursor = (_projectDiskCursor + sliceSlugs.size) % entries.length;
  }
  for (const [slug, project] of entries) {
    if (!sliceSlugs.has(slug) && _projectDiskCache.has(slug)) {
      out[slug] = { ..._projectDiskCache.get(slug), stale: true };
      continue;
    }
    const projectPath = project?.path;
    const isRepo = await isProjectGitRepo(slug, projectPath);
    if (!projectPath) {
      out[slug] = {
        size_bytes: 0,
        git_loose_objects: 0,
        git_pack_bytes: 0,
        worktree_count: 0,
        growth_24h_bytes: null,
        not_a_repo: true,
      };
      continue;
    }
    const size = await dirSize(project.path, {
      exclude(name, dir) {
        if (PROJECT_EXCLUDES.has(name)) return true;
        return basename(dir) === 'objects' && name === 'pack';
      },
    });
    const previousSize = prior24h?.slow?.projects?.[slug]?.size_bytes;
    const growth24h = Number.isFinite(previousSize) ? size.bytes - previousSize : null;
    out[slug] = {
      size_bytes: size.bytes,
      git_loose_objects: isRepo ? await countLooseGitObjects(project.path) : 0,
      git_pack_bytes: isRepo ? await gitPackSize(project.path) : 0,
      worktree_count: isRepo ? await worktreeCount(project.path) : 0,
      growth_24h_bytes: growth24h,
      ...(size.truncated ? { size_truncated: true } : {}),
      ...(isRepo ? {} : { not_a_repo: true }),
    };
    _projectDiskCache.set(slug, out[slug]);
  }
  return out;
}

async function sampleOrbitSubdirs() {
  const out = {};
  for (const name of ORBIT_SUBDIRS) {
    const dir = join(orbitDir, name);
    out[name] = existsSync(dir) ? await dirSize(dir) : { bytes: 0, files: 0 };
  }
  return out;
}

function findMetricBaseline(metric) {
  const value = baselines.metrics?.[metric];
  return Number.isFinite(value) ? value : null;
}

function detectAnomalies(sample) {
  const anomalies = [];
  const fast = sample.fast || {};
  for (const metric of RATE_METRICS) {
    const baseline = findMetricBaseline(metric);
    const ratio = safeRatio(fast[metric], baseline);
    if (ratio !== null && ratio > 3) {
      anomalies.push({ metric, value: fast[metric], baseline, ratio });
    }
  }

  for (const [slug, project] of Object.entries(sample.slow?.projects || {})) {
    if (Number.isFinite(project.worktree_count) && project.worktree_count > 2) {
      anomalies.push({ metric: 'worktree_count', project: slug, value: project.worktree_count, threshold: 2 });
    }
    const baseline = baselines.project_growth_24h?.[slug];
    const ratio = safeRatio(project.growth_24h_bytes, baseline);
    if (ratio !== null && ratio > 3) {
      anomalies.push({ metric: 'project_growth_24h_bytes', project: slug, value: project.growth_24h_bytes, baseline, ratio });
    }
  }
  return anomalies;
}

async function persistSample(sample) {
  await mkdir(METRICS_DIR, { recursive: true });
  await appendFile(SNAPSHOTS_PATH, `${JSON.stringify(sample)}\n`, 'utf8');
}

async function runFastSample() {
  if (!samplerStarted) return;
  if (fastRunning) return;
  // sampleCommits spawns one `git log` per registered project. A CPU profile of
  // the server during a stalled boot put child_process.spawn at 9.7% of ALL
  // main-thread time — the single largest non-idle cost — with sampleCommits as
  // its only caller. Process creation on Windows is main-thread work, so a
  // 20-project studio pays a spawn storm every tick. Honour the same
  // degraded-loop guard the slow sample already has: commit-rate telemetry is
  // never worth making the dashboard unresponsive.
  if (typeof samplerOpts.shouldDeferHeavySample === 'function' && samplerOpts.shouldDeferHeavySample('fast sample')) return;
  fastRunning = true;
  try {
    await readNewLogBytes().catch(err => log(`[metrics] log tail poll failed: ${err.message}`));
    const now = Date.now();
    const elapsedMs = lastFastSampleAt ? Math.max(1000, now - lastFastSampleAt) : envInterval('ORBIT_METRICS_FAST_INTERVAL_MS', DEFAULT_FAST_INTERVAL_MS);
    const perMin = 60_000 / elapsedMs;
    const sinceSeconds = Math.max(1, Math.round(elapsedMs / 1000));
    const projects = getAllProjects();
    const commits = await sampleCommits(projects, sinceSeconds, { nowMs: now });
    // #7188 - each project contributes a rate over the window IT was read over.
    // Reused observations therefore stay arithmetically honest instead of being
    // multiplied by an unrelated tick interval.
    const commitAggregate = aggregateCommitRates(commits, elapsedMs);
    const commitRates = commitAggregate.rates;
    const commitPlan = commits._plan || null;
    delete commits._plan;

    const activeProcessBreakdown = samplerOpts.getActiveProcessBreakdown?.() || null;
    if (activeProcessBreakdown && now - lastActiveProcessBreakdownLogAt >= 60_000) {
      lastActiveProcessBreakdownLogAt = now;
      log(`[active-processes] live=${Number(activeProcessBreakdown.live || 0)} tombstones=${Number(activeProcessBreakdown.tombstones || 0)}`);
    }

    const sample = {
      t: new Date(now).toISOString(),
      fast: {
        file_writes: counters.file_writes,
        file_write_bytes: counters.file_write_bytes,
        file_writes_per_min: Math.round(counters.file_writes * perMin * 100) / 100,
        file_write_bytes_per_min: Math.round(counters.file_write_bytes * perMin),
        commits_per_min: Math.round(commitRates.total * 100) / 100,
        orbit_auto_commits_per_min: Math.round(commitRates.orbit_auto * 100) / 100,
        work_commits_per_min: Math.round(commitRates.work * 100) / 100,
        other_commits_per_min: Math.round(commitRates.other * 100) / 100,
        // Displayed alongside the rate so a number built partly from cached
        // observations is visibly that, rather than implying 30 fresh reads.
        commit_sample_coverage: {
          fresh: commitAggregate.freshProjects,
          stale: commitAggregate.staleProjects,
          unavailable: commitAggregate.unavailableProjects,
          plan: commitPlan,
        },
        rss_bytes: process.memoryUsage().rss,
        active_agents: Number(samplerOpts.getActiveAgentCount?.() || 0),
        active_processes: activeProcessBreakdown,
        commits,
      },
    };
    counters.file_writes = 0;
    counters.file_write_bytes = 0;
    lastFastSampleAt = now;
    sample.anomalies = detectAnomalies(sample);
    pushRing(fastRing, sample, FAST_RING_LIMIT);
    await persistSample(sample).catch(err => log(`[metrics] failed to persist fast sample: ${err.message}`));
  } finally {
    fastRunning = false;
  }
}

async function runSlowSample() {
  if (!samplerStarted) return;
  if (slowRunning) return;
  if (typeof samplerOpts.shouldDeferHeavySample === 'function' && samplerOpts.shouldDeferHeavySample('slow sample')) return;
  slowRunning = true;
  try {
    const now = Date.now();
    const projects = getAllProjects();
    const sample = {
      t: new Date(now).toISOString(),
      slow: {
        projects: await sampleProjectDisk(projects),
        orbit_subdirs: await sampleOrbitSubdirs(),
      },
    };
    lastSlowSampleAt = now;
    sample.anomalies = detectAnomalies(sample);
    pushRing(slowRing, sample, SLOW_RING_LIMIT);
    await persistSample(sample).catch(err => log(`[metrics] failed to persist slow sample: ${err.message}`));
  } finally {
    slowRunning = false;
  }
}

function runGovernedSlowSample(_triggerLabel) {
  if (samplerOpts?.ioGovernor && typeof samplerOpts.ioGovernor.run === 'function') {
    return samplerOpts.ioGovernor.run('systemMetrics.slowSample', () => runSlowSample(), {
      coalesce: true,
      priority: 6,
      lane: BACKGROUND_MAINTENANCE_IO_LANE,
    });
  }
  return runSlowSample();
}

async function readSnapshots() {
  try {
    const raw = await readFile(SNAPSHOTS_PATH, 'utf8');
    return raw.split(/\r?\n/).filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function rebuildRingsFromHistory(samples) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  fastRing.length = 0;
  slowRing.length = 0;
  for (const sample of samples) {
    const ts = Date.parse(sample.t);
    if (!Number.isFinite(ts) || ts < cutoff) continue;
    if (sample.fast) pushRing(fastRing, sample, FAST_RING_LIMIT);
    if (sample.slow) pushRing(slowRing, sample, SLOW_RING_LIMIT);
  }
}

function computeGrowthBaselines(samples) {
  const bySlug = new Map();
  const slowSamples = samples
    .filter(s => s.slow?.projects && Number.isFinite(Date.parse(s.t)))
    .sort((a, b) => Date.parse(a.t) - Date.parse(b.t));

  for (const sample of slowSamples) {
    const ts = Date.parse(sample.t);
    const prior = slowSamples.find(other => {
      const delta = ts - Date.parse(other.t);
      return delta >= 23 * 60 * 60 * 1000 && delta <= 25 * 60 * 60 * 1000;
    });
    if (!prior) continue;
    for (const [slug, project] of Object.entries(sample.slow.projects)) {
      const before = prior.slow.projects?.[slug]?.size_bytes;
      if (!Number.isFinite(project.size_bytes) || !Number.isFinite(before)) continue;
      if (!bySlug.has(slug)) bySlug.set(slug, []);
      bySlug.get(slug).push(project.size_bytes - before);
    }
  }

  const out = {};
  for (const [slug, values] of bySlug) {
    const m = median(values);
    if (Number.isFinite(m)) out[slug] = m;
  }
  return out;
}

async function refreshBaselines() {
  const samples = await readSnapshots();
  rebuildRingsFromHistory(samples);
  const now = Date.now();
  const sevenDayCutoff = now - 7 * 24 * 60 * 60 * 1000;
  const dayCutoff = now - 24 * 60 * 60 * 1000;
  let source = samples.filter(s => Number.isFinite(Date.parse(s.t)) && Date.parse(s.t) >= sevenDayCutoff);
  let sourceWindowHours = 168;
  if (source.length < 60) {
    source = samples.filter(s => Number.isFinite(Date.parse(s.t)) && Date.parse(s.t) >= dayCutoff);
    sourceWindowHours = 24;
  }

  const metrics = {};
  for (const metric of RATE_METRICS) {
    const m = median(source.map(s => s.fast?.[metric]));
    if (Number.isFinite(m)) metrics[metric] = m;
  }

  baselines = {
    status: source.length >= 60 ? 'ready' : 'calibrating',
    sourceWindowHours,
    metrics,
    project_growth_24h: computeGrowthBaselines(samples.filter(s => Date.parse(s.t) >= sevenDayCutoff)),
    refreshedAt: new Date().toISOString(),
  };
}

export async function cleanupOldMetricSnapshots(maxAgeDays = RETENTION_DAYS, { dryRun = false } = {}) {
  if (!existsSync(SNAPSHOTS_PATH)) return { deleted: 0, kept: 0, freedBytes: 0 };
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  const samples = await readSnapshots();
  const kept = samples.filter(s => {
    const ts = Date.parse(s.t);
    return Number.isFinite(ts) && ts >= cutoff;
  });
  const beforeSize = (await stat(SNAPSHOTS_PATH).catch(() => ({ size: 0 }))).size;
  if (dryRun) return { deleted: Math.max(0, samples.length - kept.length), kept: kept.length, freedBytes: 0 };

  const tmp = `${SNAPSHOTS_PATH}.tmp`;
  await mkdir(METRICS_DIR, { recursive: true });
  await writeFile(tmp, kept.map(s => JSON.stringify(s)).join('\n') + (kept.length ? '\n' : ''), 'utf8');
  await rename(tmp, SNAPSHOTS_PATH);
  const afterSize = (await stat(SNAPSHOTS_PATH).catch(() => ({ size: 0 }))).size;
  return { deleted: Math.max(0, samples.length - kept.length), kept: kept.length, freedBytes: Math.max(0, beforeSize - afterSize) };
}

function decorateSample(sample) {
  const cloned = JSON.parse(JSON.stringify(sample));
  cloned.baseline = {};
  cloned.ratio = {};
  if (cloned.fast) {
    for (const metric of RATE_METRICS) {
      if (!(metric in cloned.fast)) continue;
      const baseline = findMetricBaseline(metric);
      cloned.baseline[metric] = baseline ?? baselines.status;
      cloned.ratio[metric] = safeRatio(cloned.fast[metric], baseline);
    }
  }
  if (cloned.slow?.projects) {
    cloned.baseline.project_growth_24h = {};
    cloned.ratio.project_growth_24h = {};
    for (const [slug, project] of Object.entries(cloned.slow.projects)) {
      const baseline = baselines.project_growth_24h?.[slug];
      cloned.baseline.project_growth_24h[slug] = baseline ?? baselines.status;
      cloned.ratio.project_growth_24h[slug] = safeRatio(project.growth_24h_bytes, baseline);
    }
  }
  return cloned;
}

export function getRecentMetrics(windowMinutes = 5) {
  const windowMs = Math.max(1, Math.min(24 * 60, Number.parseInt(windowMinutes, 10) || 5)) * 60 * 1000;
  const cutoff = Date.now() - windowMs;
  const samples = [...fastRing, ...slowRing]
    .filter(sample => Date.parse(sample.t) >= cutoff)
    .sort((a, b) => Date.parse(a.t) - Date.parse(b.t))
    .map(decorateSample);
  const last = samples[samples.length - 1] || null;
  return {
    windowMinutes: Math.round(windowMs / 60_000),
    lastSampleAt: last?.t || null,
    baselines,
    samples,
  };
}

export function startSampler(opts = {}) {
  if (samplerStarted) return;
  const fastIntervalMs = envInterval('ORBIT_METRICS_FAST_INTERVAL_MS', DEFAULT_FAST_INTERVAL_MS);
  if (fastIntervalMs === 0) {
    log('[metrics] sampler disabled by ORBIT_METRICS_FAST_INTERVAL_MS=0');
    return;
  }
  samplerStarted = true;
  samplerOpts = opts || {};
  const slowIntervalMs = envInterval('ORBIT_METRICS_SLOW_INTERVAL_MS', DEFAULT_SLOW_INTERVAL_MS);
  mkdirSync(METRICS_DIR, { recursive: true });
  startLogTail();

  if (typeof samplerOpts.runAfterDashboardIdle === 'function') {
    samplerOpts.runAfterDashboardIdle(
      'metrics baseline startup refresh',
      () => refreshBaselines(),
      { initialDelayMs: 15 * 60 * 1000, retryDelayMs: 5 * 60 * 1000, maxAttempts: 6 },
    );
    samplerOpts.runAfterDashboardIdle(
      'metrics startup retention',
      () => cleanupOldMetricSnapshots(),
      { initialDelayMs: 20 * 60 * 1000, retryDelayMs: 5 * 60 * 1000, maxAttempts: 6 },
    );
  } else {
    refreshBaselines().catch(err => log(`[metrics] baseline startup refresh failed: ${err.message}`));
    cleanupOldMetricSnapshots().catch(err => log(`[metrics] startup retention failed: ${err.message}`));
  }

  fastTimer = setInterval(() => {
    runFastSample().catch(err => log(`[metrics] fast sample failed: ${err.message}`));
  }, fastIntervalMs);
  slowTimer = setInterval(() => {
    runGovernedSlowSample('scheduled').catch(err => log(`[metrics] slow sample failed: ${err.message}`));
  }, slowIntervalMs);
  retentionTimer = setInterval(() => {
    if (typeof samplerOpts.shouldDeferHeavySample === 'function' && samplerOpts.shouldDeferHeavySample('scheduled retention')) return;
    cleanupOldMetricSnapshots().catch(err => log(`[metrics] scheduled retention failed: ${err.message}`));
  }, 24 * 60 * 60 * 1000);
  baselineTimer = setInterval(() => {
    if (typeof samplerOpts.shouldDeferHeavySample === 'function' && samplerOpts.shouldDeferHeavySample('scheduled baseline refresh')) return;
    refreshBaselines().catch(err => log(`[metrics] scheduled baseline refresh failed: ${err.message}`));
  }, BASELINE_REFRESH_MS);

  // The initial fast sample used to fire 100ms after the server started — i.e.
  // squarely inside the window where the renderer is fetching its module graph
  // off this same main thread. Its spawn storm is a startup tax paid before the
  // user can see anything. Wait for the dashboard to be up (falling back to a
  // plain delay when no dashboard-idle hook is wired, e.g. in tests).
  if (typeof samplerOpts.runAfterDashboardIdle === 'function') {
    samplerOpts.runAfterDashboardIdle(
      'metrics initial fast sample',
      () => runFastSample(),
      { initialDelayMs: 5_000, retryDelayMs: 30_000, maxAttempts: 6 },
    );
  } else {
    setTimeout(() => runFastSample().catch(err => log(`[metrics] initial fast sample failed: ${err.message}`)), 30_000);
  }
  if (typeof samplerOpts.runAfterDashboardIdle === 'function') {
    samplerOpts.runAfterDashboardIdle(
      'metrics initial slow sample',
      () => runGovernedSlowSample('startup'),
      { initialDelayMs: 15 * 60 * 1000, retryDelayMs: 5 * 60 * 1000, maxAttempts: 6 },
    );
  } else {
    slowStartupTimer = setTimeout(() => runGovernedSlowSample('startup').catch(err => log(`[metrics] initial slow sample failed: ${err.message}`)), Math.min(slowIntervalMs, 10_000));
    slowStartupTimer.unref?.();
  }
  log(`[metrics] sampler started fast=${fastIntervalMs}ms slow=${slowIntervalMs}ms path=${SNAPSHOTS_PATH}`);
}

export function stopSampler() {
  samplerStarted = false;
  for (const timer of [fastTimer, slowTimer, retentionTimer, baselineTimer, slowStartupTimer]) {
    if (timer) clearInterval(timer);
  }
  fastTimer = null;
  slowTimer = null;
  retentionTimer = null;
  baselineTimer = null;
  slowStartupTimer = null;
  stopLogTail();
}

export const _paths = { METRICS_DIR, SNAPSHOTS_PATH };
// Exported for tests: the disk walk's time budget is the guard that keeps the
// slow sample off the main thread for minutes at a time.
export const _dirSizeForTest = dirSize;

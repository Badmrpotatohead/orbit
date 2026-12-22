// Sweep visual-fidelity quality layer for Benchmark — the post-run analyzer
// (context/specs/sweep-benchmark-ux-addendum.md §2).
//
// Mirrors the #4447 Memtrace layer: enqueued from the runner's onFinish,
// serialized per job, never fatal, and persisted onto benchmark_runs.det as
// det.sweep. For each finished code run whose job opted in (config.sweepFidelity):
//   1. resolve the project's Sweep target (.sweep/surfaces TARGET, web adapter),
//   2. boot the project's first configured server FROM THE RUN'S WORKTREE on a
//      free port,
//   3. run Sweep's visual lane against that build with --base-url, writing to
//      an isolated SWEEP_OUT_DIR under the job's artifact root (the project's
//      real Sweep results are never touched; design references still resolve
//      from the registered project, since they are gitignored in worktrees),
//   4. score it (benchmark-sweep-fidelity.js) and persist.
// Every failure records { fidelity: null, reason } — a run is never scored as
// zero because Orbit could not boot or capture it.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';

import { BENCHMARK_ARTIFACT_BASE_DIR } from './benchmark-artifacts.js';
import { setRunDetSweep } from './benchmark-run-store.js';
import { computeSweepFidelity, previewBaseUrl, SWEEP_FIDELITY_BASIS } from './benchmark-sweep-fidelity.js';
import { loadSweepSurfaces, parseCheckStdout, resolveReviewerTarget, resolveSweepRepoPath, spawnSweepCheck } from './sweep-reviewer.js';
import { cleanupBenchmarkWorktree } from './queue.js';

export const SWEEP_FIDELITY_CHECK_TIMEOUT_MS = 15 * 60_000;
const PREVIEW_CHARS = 600;

function preview(text) {
  const value = String(text ?? '').trim();
  return value.length > PREVIEW_CHARS ? `…${value.slice(-PREVIEW_CHARS)}` : value;
}

function unmeasured(reason, detail = null) {
  return { fidelity: null, reason, ...(detail ? { detail: preview(detail) } : {}), measuredSurfaces: 0, totalSurfaces: 0, surfaces: [], basis: SWEEP_FIDELITY_BASIS };
}

// The provisioned sweep-tools copy can lag the Sweep repo. Isolated runs need
// --base-url + SWEEP_OUT_DIR (Sweep #7) and project-local mockups surviving the
// base-url override (Sweep #8), so pick the first install that has both
// capabilities and its dependencies.
export function supportsIsolatedRuns(sweepRepoPath, { existsFn = existsSync, readFn = (file) => readFileSync(file, 'utf8') } = {}) {
  if (!sweepRepoPath || !existsFn(join(sweepRepoPath, 'node_modules'))) return false;
  try {
    const check = readFn(join(sweepRepoPath, 'harness', 'check.js'));
    return check.includes('SWEEP_BASE_URL') && check.includes("meta.source === 'project-local'");
  } catch {
    return false;
  }
}

export function resolveFidelitySweepRepo({ getProject, candidates = null, supports = supportsIsolatedRuns } = {}) {
  const list = candidates || [
    resolveSweepRepoPath({ getProject }),
    (() => { try { return getProject?.('sweep')?.path || null; } catch { return null; } })(),
    process.resourcesPath ? null : 'C:\\Sivants Projects\\Sweep',
  ];
  return [...new Set(list.filter(Boolean))].find((path) => supports(path)) || null;
}

/**
 * Resolve everything needed to check a project with Sweep, or why not.
 * @returns {{ok:true, sweepSlug, sweepRepoPath, baseURL, projectPath, mapPath} | {ok:false, reason, detail?}}
 */
export function resolveFidelityTarget(projectSlug, { getProject, loadSurfaces = loadSweepSurfaces, resolveRepo = resolveFidelitySweepRepo, existsFn = existsSync } = {}) {
  const resolved = resolveReviewerTarget({ projectSlug, getProject, loadSurfaces });
  if (!resolved.configured) return { ok: false, reason: resolved.reason || 'not-configured' };
  let target = null;
  try { target = loadSurfaces(resolved.projectPath); } catch { target = null; }
  if (!target || target.adapter !== 'web' || !target.baseURL) {
    return { ok: false, reason: 'not-web-target', detail: `Sweep target "${resolved.sweepSlug}" is ${target?.adapter || 'unknown'}; fidelity needs a web target with a baseURL.` };
  }
  const sweepRepoPath = resolveRepo({ getProject });
  if (!sweepRepoPath) {
    return { ok: false, reason: 'sweep-too-old', detail: 'No installed Sweep supports isolated runs (--base-url / SWEEP_OUT_DIR). Update Sweep tools.' };
  }
  // Same precedence as loadSweepSurfaces: .cjs first.
  const mapPath = existsFn(join(resolved.projectPath, '.sweep', 'surfaces.cjs')) ? '.sweep/surfaces.cjs' : '.sweep/surfaces.js';
  return { ok: true, sweepSlug: resolved.sweepSlug, sweepRepoPath, baseURL: target.baseURL, projectPath: resolved.projectPath, mapPath };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url, { timeoutMs, fetchImpl = fetch }) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() <= deadline) {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(2_000) });
      // Any HTTP answer means the server is up; auth walls and 404s are Sweep's to judge.
      if (response.status < 500) return { ok: true };
      last = `HTTP ${response.status}`;
    } catch (err) {
      last = err?.message || String(err);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return { ok: false, error: `no HTTP answer within ${Math.round(timeoutMs / 1000)}s (${last || 'no response'})` };
}

/**
 * Boot a project's first configured server from a benchmark run's worktree on
 * a free loopback port — the same path sandbox previews use
 * (startServerFromWorktree), under a per-run server name so concurrent jobs and
 * the project's own dev server never collide.
 * @returns {Promise<{ok:true, port:number, stop:()=>void} | {ok:false, error:string}>}
 */
export async function startBenchmarkPreview({ projectSlug, worktreePath, runId }, {
  getProjectInfo,
  startFromWorktree,
  stopServer,
  killTree,
  pickPort = freePort,
  waitForReady = waitForHttp,
  readyTimeoutMs = 120_000,
} = {}) {
  const projectInfo = getProjectInfo(projectSlug);
  if (!projectInfo?.path) return { ok: false, error: `project '${projectSlug}' has no registered path` };
  const serverConfig = Array.isArray(projectInfo.servers) ? projectInfo.servers[0] : null;
  if (!serverConfig) return { ok: false, error: `project '${projectSlug}' has no configured servers to boot the build with` };
  const port = await pickPort();
  const name = `${String(serverConfig.name || 'app').replace(/[^A-Za-z0-9._-]/g, '-')}-bench-run-${runId}`;
  const started = await startFromWorktree(projectSlug, name, { ...serverConfig, port, _projectPath: projectInfo.path }, worktreePath);
  const stop = () => {
    try { stopServer(projectSlug, name); } catch { /* best effort */ }
    if (started?.pid) { try { killTree(started.pid); } catch { /* best effort */ } }
  };
  if (!started?.ok) {
    stop();
    return { ok: false, error: started?.error || 'server failed to start' };
  }
  const ready = await waitForReady(`http://127.0.0.1:${port}/`, { timeoutMs: readyTimeoutMs });
  if (!ready.ok) {
    stop();
    return { ok: false, error: ready.error };
  }
  return { ok: true, port, stop };
}

/**
 * @param {object} deps
 * @param {(projectSlug:string)=>object} deps.resolveTarget   resolveFidelityTarget bound to config
 * @param {(p:{projectSlug, worktreePath, runId})=>Promise<{ok:boolean, port?:number, stop?:Function, error?:string}>} deps.startPreview
 * @param {Function} [deps.runCheck]      spawnSweepCheck-compatible
 * @param {Function} [deps.removeWorktree] (projectRoot, worktreePath) => Promise — for worktrees kept only for this layer
 * @param {string}   deps.artifactBaseDir  ~/.orbit/benchmark-jobs
 */
export function createBenchmarkSweepAnalyzer({
  resolveTarget,
  startPreview,
  runCheck = spawnSweepCheck,
  removeWorktree = null,
  artifactBaseDir,
  log = () => {},
  timeoutMs = SWEEP_FIDELITY_CHECK_TIMEOUT_MS,
} = {}) {
  const chains = new Map();

  async function measure({ jobId, runId, projectSlug, worktreePath, config }) {
    if (!worktreePath || !existsSync(worktreePath)) return unmeasured('no-worktree');
    let target;
    try { target = await resolveTarget(projectSlug); } catch (err) { return unmeasured('target-error', err?.message || err); }
    if (!target?.ok) return unmeasured(target?.reason || 'not-configured', target?.detail);

    let server;
    try { server = await startPreview({ projectSlug, worktreePath, runId }); } catch (err) { return unmeasured('preview-failed', err?.message || err); }
    if (!server?.ok) return unmeasured('preview-failed', server?.error);
    try {
      const outDir = join(artifactBaseDir, String(jobId), `sweep-${runId}`);
      mkdirSync(outDir, { recursive: true });
      // Point Sweep at the project's own map for this run only — the project
      // need not be registered in Sweep, and the user's registry is untouched.
      const env = { SWEEP_OUT_DIR: outDir, SWEEP_VLM_PROVIDER: config?.provider || 'auto' };
      if (target.projectPath) {
        const registry = join(outDir, 'targets.generated.json');
        writeFileSync(registry, `${JSON.stringify({ [target.sweepSlug]: { repoPath: target.projectPath, mapPath: target.mapPath || '.sweep/surfaces.js' } }, null, 2)}
`);
        env.SWEEP_TARGETS_GENERATED_FILE = registry;
      }
      const args = [
        '--target', target.sweepSlug,
        '--check', 'visual',
        '--base-url', previewBaseUrl(target.baseURL, server.port),
        ...(config?.surfaces?.length ? ['--surface', config.surfaces.join(',')] : []),
      ];
      const result = await runCheck({
        sweepRepoPath: target.sweepRepoPath,
        args,
        env,
        timeoutMs,
        log,
      });
      if (!result || result.ok === false) return unmeasured(result?.notProvisioned ? 'sweep-not-provisioned' : 'spawn-failed', result?.spawnError);
      if (result.timedOut) return unmeasured('timeout', result.stderr);
      if (result.overflow) return unmeasured('output-overflow');
      const envelope = parseCheckStdout(result.stdout);
      if (result.code !== 0 || !envelope) return unmeasured(envelope ? 'check-failed' : 'unparseable', result.stderr || result.stdout);
      try { writeFileSync(join(outDir, 'envelope.json'), `${JSON.stringify(envelope, null, 2)}\n`); } catch { /* evidence only */ }
      return { ...computeSweepFidelity(envelope, { surfaceIds: config?.surfaces || null }), sweepTarget: target.sweepSlug, outDir };
    } finally {
      try { await server.stop?.(); } catch (err) { log(`[benchmark-sweep] run ${runId}: preview stop failed — ${err?.message || err}`); }
    }
  }

  async function analyze(input) {
    let sweep;
    try {
      sweep = await measure(input);
    } catch (err) {
      sweep = unmeasured('exception', err?.message || err);
    } finally {
      if (input.removeWorktreeAfter && removeWorktree && input.worktreePath) {
        try { await removeWorktree(input.projectRoot, input.worktreePath); } catch (err) { log(`[benchmark-sweep] run ${input.runId}: worktree cleanup failed — ${err?.message || err}`); }
      }
    }
    if (sweep.fidelity == null) log(`[benchmark-sweep] run ${input.runId}: det.sweep.fidelity = null — ${sweep.reason}${sweep.detail ? ` (${sweep.detail.slice(0, 200)})` : ''}`);
    try { setRunDetSweep(input.db, input.runId, sweep); } catch (err) { log(`[benchmark-sweep] run ${input.runId}: persist failed — ${err?.message || err}`); }
    return sweep;
  }

  function enqueueRunAnalysis(input) {
    const previous = chains.get(input.jobId) || Promise.resolve();
    const next = previous.then(() => analyze(input), () => analyze(input));
    const tail = next.catch(() => {});
    chains.set(input.jobId, tail);
    tail.then(() => { if (chains.get(input.jobId) === tail) chains.delete(input.jobId); });
    return next;
  }

  return {
    enqueueRunAnalysis,
    whenJobIdle(jobId) { return chains.get(jobId) || Promise.resolve(); },
  };
}

/**
 * Production wiring: Orbit's project config, the managed-server worktree boot,
 * the owned-worktree cleanup, and the job artifact root. server.js supplies
 * only the pieces that live there (config, server lifecycle, tree kill).
 */
export function createDefaultBenchmarkSweepAnalyzer({ getProjectInfo, startFromWorktree, stopServer, killTree, log = () => {} } = {}) {
  const getProject = (slug) => getProjectInfo(slug) || null;
  return createBenchmarkSweepAnalyzer({
    resolveTarget: (projectSlug) => resolveFidelityTarget(projectSlug, { getProject }),
    startPreview: (input) => startBenchmarkPreview(input, { getProjectInfo, startFromWorktree, stopServer, killTree }),
    removeWorktree: (projectRoot, worktreePath) => cleanupBenchmarkWorktree(projectRoot, worktreePath),
    artifactBaseDir: BENCHMARK_ARTIFACT_BASE_DIR,
    log,
  });
}

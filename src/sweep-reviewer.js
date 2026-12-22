// ============================================================================
// Sweep reviewer role — headless check → grounded verdict (Orbit #4516, P3-inner)
// ----------------------------------------------------------------------------
// Reviewer-in-the-loop, Orbit side. Sweep already emitted the machine verdict
// (Sweep #77: `node harness/check.js --target <slug> --out <path>` prints ONE
// JSON envelope on stdout and mirrors it to GET /api/verdict). This module is
// the READ/JUDGE half only:
//
//   • Spawns Sweep's check.js in a SEPARATE headless process/context from the
//     builder — never an LLM re-review of the UI. It classifies the canonical
//     verdict Sweep produced; it never re-scores screenshots.
//   • Captures stdout and stderr SEPARATELY. Parses stdout as exactly one JSON
//     object; wrapper/progress logs live on stderr and never contaminate the
//     parsed envelope.
//   • ACTIONABLE == ONLY findings whose canonical `dispatchEligible` field is
//     strictly true. Eligibility is Sweep's to decide — we never infer it from
//     severity, and we never reimplement it. A finding missing dispatchEligible
//     is context + a schema-mismatch warning, never actionable.
//   • quarantined / accepted / info-aggregate / reachability / needs-references
//     are context buckets, never fix triggers.
//   • Bounded timeout; on timeout the child process TREE is killed and an
//     operational error (kind:'timeout') is returned — never a fabricated pass.
//   • The --out envelope is written to an ORBIT-OWNED artifact path, never
//     inside the target repo.
//
// This is the on-demand READ/JUDGE flow. The Mode-B convergence loop (queueing
// fixes / merges on the grounded verdict) is a SEPARATE follow-on prompt — this
// module never queues a fix or a merge.
// ============================================================================

import { spawn } from './managed-child-process.js';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { orbitDir } from './paths.js';
import { getProject as getConfigProject, loadConfig } from './config.js';
import { buildSweepChildEnv, killSweepTree } from './sweep-process.js';

// #4707: The Electron main process provisions Sweep's deps + chromium into a
// writable userData dir on first run and persists the resolved paths to config
// (cfg.sweep.toolsDir / cfg.sweep.browsersPath). This module runs in the server
// child, which cannot call app.getPath('userData'), so it reads those paths from
// config to point the headless check at the provisioned copy and to pass the same
// PLAYWRIGHT_BROWSERS_PATH to the capture child.
function _sweepConfigBlock(loadConfigFn = loadConfig) {
  try {
    const cfg = loadConfigFn();
    if (cfg?.sweep && typeof cfg.sweep === 'object') return cfg.sweep;
  } catch { /* config unavailable */ }
  return null;
}

function _bundledSweepDir() {
  try {
    if (process.resourcesPath) return join(process.resourcesPath, 'sweep');
  } catch { /* not packaged */ }
  return '';
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const PREVIEW_CHARS = 2000;

// The five canonical context buckets. A non-actionable finding lands in exactly
// one of these; none is ever a fix trigger.
const CONTEXT_BUCKETS = Object.freeze(['quarantined', 'accepted', 'info', 'reachability', 'needsReferences']);

function _noop() {}

function _emptyContext() {
  return { quarantined: [], accepted: [], info: [], reachability: [], needsReferences: [] };
}

function _preview(text) {
  const s = String(text ?? '');
  return s.length > PREVIEW_CHARS ? `${s.slice(0, PREVIEW_CHARS)}…[truncated]` : s;
}

// ── Sweep repo + target resolution ──────────────────────────────────────────

// Where the Sweep repo (its harness/check.js) lives. Mirrors electron/main.js's
// _resolveSweepPath precedence (#4707): provisioned userData/sweep-tools (has
// node_modules — the only copy that can actually run the Playwright-backed check)
// → registered 'sweep' project path → bundled resources/sweep (read-only, no deps;
// last resort). The old hardcoded install path is kept ONLY behind a dev guard
// (unpackaged: process.resourcesPath is absent). This is the CWD for the headless
// check spawn — it is NOT the target repo.
export function resolveSweepRepoPath({ getProject, loadConfigFn = loadConfig, existsFn = existsSync } = {}) {
  // 1. Provisioned userData install (deps present) — persisted by the main process.
  const sweepCfg = _sweepConfigBlock(loadConfigFn);
  if (sweepCfg?.toolsDir && existsFn(join(sweepCfg.toolsDir, 'node_modules'))) {
    return sweepCfg.toolsDir;
  }

  // 2. Explicit config override (registered 'sweep' project path).
  try {
    if (typeof getProject === 'function') {
      const project = getProject('sweep');
      if (project?.path) return project.path;
    }
  } catch { /* fall through */ }

  // 3. Bundled read-only source (last resort).
  const bundled = _bundledSweepDir();
  if (bundled && existsSync(bundled)) return bundled;

  // 4. Dev-only convenience: the conventional local checkout (unpackaged builds).
  const devPath = 'C:\\Sivants Projects\\Sweep';
  if (!process.resourcesPath && existsSync(devPath)) return devPath;

  return bundled || devPath;
}

// Sweep's viewer onboarding records a target, with its mapPath, in
// `<sweep>/config/targets.generated.json` (#8021). The candidates are the Sweep copy
// resolveSweepRepoPath picks and the registered 'sweep' project, where the operator's
// viewer usually runs. Visual-evidence detection reads these; nothing writes them.
export function resolveSweepTargetRegistryFiles({ getProject = getConfigProject, loadConfigFn = loadConfig } = {}) {
  const roots = [];
  try { roots.push(resolveSweepRepoPath({ getProject, loadConfigFn })); } catch { /* no Sweep */ }
  try { roots.push(getProject?.('sweep')?.path); } catch { /* not registered */ }
  return [...new Set(roots.filter(Boolean).map((root) => join(root, 'config', 'targets.generated.json')))];
}

// Per-user Playwright browser cache persisted by first-run provisioning, threaded
// into the capture child so it resolves the SAME chromium the provisioner downloaded.
export function resolveSweepBrowsersPath({ loadConfigFn = loadConfig } = {}) {
  const sweepCfg = _sweepConfigBlock(loadConfigFn);
  return (sweepCfg?.browsersPath && String(sweepCfg.browsersPath)) || '';
}

// Default surfaces loader: prefer .cjs (explicit CommonJS — an Orbit-type ESM
// project cannot `require` a bare .js with module.exports), then .js. Loading
// executes module-scope code (surfaces files only DEFINE drivers/constants), so
// we require a fresh copy each call. Returns the TARGET object or null.
export function loadSweepSurfaces(projectPath) {
  const require = createRequire(import.meta.url);
  for (const name of ['surfaces.cjs', 'surfaces.js']) {
    const surfacesPath = join(projectPath, '.sweep', name);
    if (!existsSync(surfacesPath)) continue;
    try {
      delete require.cache[require.resolve(surfacesPath)];
    } catch { /* not cached yet — fine */ }
    try {
      const mod = require(surfacesPath);
      return mod?.TARGET ?? mod?.default?.TARGET ?? null;
    } catch {
      // A .js surfaces file inside an ESM project throws "module is not
      // defined". Graceful degradation → treat as unloadable, not a crash.
      return null;
    }
  }
  return null;
}

/**
 * Decide whether an Orbit project is REVIEWER-ENABLED and, if so, resolve its
 * concrete Sweep target slug. Reviewer-enabled requires ALL of:
 *   1. a registered project,
 *   2. a loadable .sweep/surfaces.js|.cjs with TARGET.sweepEnabled === true,
 *   3. a concrete Sweep slug (TARGET.slug || TARGET.id) — NEVER guessed from
 *      the project name.
 * sweepEnabled alone does not imply reviewer-enabled: without a slug this
 * returns not-configured rather than fabricating one.
 *
 * @returns {{ configured:boolean, reason?:string, sweepSlug?:string,
 *             projectPath?:string, sweepRepoPath?:string }}
 */
export function resolveReviewerTarget({ projectSlug, getProject, loadSurfaces = loadSweepSurfaces } = {}) {
  if (!projectSlug || typeof projectSlug !== 'string') {
    return { configured: false, reason: 'no-project-slug' };
  }
  let project = null;
  try {
    project = typeof getProject === 'function' ? getProject(projectSlug) : null;
  } catch {
    project = null;
  }
  if (!project?.path) {
    return { configured: false, reason: 'project-not-registered' };
  }

  let target = null;
  try {
    target = loadSurfaces(project.path);
  } catch {
    target = null;
  }
  if (!target || typeof target !== 'object') {
    return { configured: false, reason: 'no-surfaces', projectPath: project.path };
  }
  if (target.sweepEnabled !== true) {
    return { configured: false, reason: 'sweep-not-enabled', projectPath: project.path };
  }

  const sweepSlug = typeof target.slug === 'string' && target.slug.trim()
    ? target.slug.trim()
    : (typeof target.id === 'string' && target.id.trim() ? target.id.trim() : null);
  if (!sweepSlug) {
    // sweepEnabled but no resolvable target slug → NOT-CONFIGURED. Do NOT guess
    // a slug from the project name.
    return { configured: false, reason: 'no-target-slug', projectPath: project.path };
  }

  return {
    configured: true,
    sweepSlug,
    projectPath: project.path,
    sweepRepoPath: resolveSweepRepoPath({ getProject }),
  };
}

// ── Orbit-owned artifact path ───────────────────────────────────────────────

function _sanitizeSlug(slug) {
  return String(slug || 'target').replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '') || 'target';
}

/**
 * Build the Orbit-owned envelope path for a reviewer run. Lives under
 * ~/.orbit/sweep-reviews/, NEVER inside the target repo. Parent dirs are NOT
 * created here (pure) — runReviewerCheck creates them safely before spawning.
 */
export function reviewerEnvelopePath({ sweepSlug, artifactDir = join(orbitDir, 'sweep-reviews'), now = Date.now } = {}) {
  const stamp = typeof now === 'function' ? now() : now;
  return join(artifactDir, `${_sanitizeSlug(sweepSlug)}-${stamp}.json`);
}

// ── stdout envelope parsing (exactly one JSON object) ───────────────────────

/**
 * Parse EXACTLY one JSON object out of the check's stdout. stderr is captured
 * separately and never passed here, so wrapper/progress logs cannot contaminate
 * the envelope. Tolerates leading/trailing wrapper lines ON stdout by falling
 * back to the outermost {...} span, then to the first JSON-object line.
 * @returns {object|null}
 */
export function parseCheckStdout(stdout) {
  const raw = String(stdout ?? '').trim();
  if (!raw) return null;

  const tryParse = (candidate) => {
    try {
      const parsed = JSON.parse(candidate);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  // 1. Clean case — the whole stdout IS the JSON object.
  const whole = tryParse(raw);
  if (whole) return whole;

  // 2. Dirty case — outermost brace span (wrapper lines around one object).
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first !== -1 && last > first) {
    const span = tryParse(raw.slice(first, last + 1));
    if (span) return span;
  }

  // 3. Line-scan fallback — a single line that is itself a JSON object.
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      const obj = tryParse(trimmed);
      if (obj) return obj;
    }
  }
  return null;
}

// ── Envelope classification (pure) ──────────────────────────────────────────

function _normalizeBucketKey(finding) {
  const raw = String(finding?.bucket ?? finding?.category ?? finding?.status ?? '')
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
  switch (raw) {
    case 'quarantined':
    case 'quarantine':
      return 'quarantined';
    case 'accepted':
    case 'accept':
      return 'accepted';
    case 'info':
    case 'info-aggregate':
    case 'informational':
      return 'info';
    case 'reachability':
    case 'unreachable':
      return 'reachability';
    case 'needs-references':
    case 'needsreferences':
    case 'needs-refs':
      return 'needsReferences';
    default:
      return null;
  }
}

/**
 * Classify a parsed Sweep envelope into a GROUNDED VERDICT. Pure — no I/O.
 *
 * ACTIONABLE is derived SOLELY from the canonical `dispatchEligible === true`
 * flag. Severity is never consulted. A finding missing `dispatchEligible` is
 * context + a schema-mismatch warning (we do not reimplement eligibility). All
 * non-actionable findings route into one of the five context buckets.
 *
 * @param {object} envelope   parsed stdout envelope
 * @param {object} [ctx]      { target?, envelopePath? } overrides/fallbacks
 * @returns {{ ok:true, target, overallVerdict, actionable:Array, context:object,
 *             warnings:string[], envelopePath:string|null }}
 */
export function classifyEnvelope(envelope, { target = null, envelopePath = null } = {}) {
  const env = envelope && typeof envelope === 'object' ? envelope : {};
  const verdict = env.verdict && typeof env.verdict === 'object' ? env.verdict : env;
  const resolvedTarget = env.target ?? verdict.target ?? target ?? null;
  const overallVerdict = verdict.overall ?? verdict.overallVerdict ?? verdict.verdict ?? env.overallVerdict ?? null;
  const findings = Array.isArray(verdict.findings)
    ? verdict.findings
    : (Array.isArray(env.findings) ? env.findings : []);

  const actionable = [];
  const context = _emptyContext();
  const warnings = [];

  for (const finding of findings) {
    if (!finding || typeof finding !== 'object') continue;
    const hasFlag = Object.prototype.hasOwnProperty.call(finding, 'dispatchEligible');

    if (hasFlag && finding.dispatchEligible === true) {
      actionable.push(finding);
      continue;
    }

    // Everything else is context, never a fix trigger.
    if (!hasFlag) {
      const id = finding.id ?? finding.title ?? '(unlabeled finding)';
      warnings.push(`finding ${id} is missing dispatchEligible — treated as context (schema mismatch)`);
    }
    const key = _normalizeBucketKey(finding) ?? 'info';
    context[key].push(finding);
  }

  return {
    ok: true,
    target: resolvedTarget,
    overallVerdict,
    actionable,
    context,
    warnings,
    envelopePath,
  };
}

// ── Default headless spawn (separate stdout/stderr, bounded, tree-kill) ──────

// Spawns `node harness/check.js <args>` in the Sweep repo and returns its raw
// stdout/stderr. The envelope comes from stdout: check.js's own `--out` only
// accepts paths inside the Sweep repo, so Orbit never passes it (doing so made
// every reviewer run exit 1) and persists the parsed envelope itself. Reuses
// buildSweepChildEnv for env parity with the viewer sidecar, plus `env` extras
// (e.g. SWEEP_OUT_DIR for isolated benchmark runs). Injectable so tests never
// need a real Sweep repo, Playwright, or real lanes.
export function spawnSweepCheck({ sweepRepoPath, args = [], env = null, timeoutMs = DEFAULT_TIMEOUT_MS, log = _noop } = {}) {
  return new Promise((resolve) => {
    const checkPath = join(sweepRepoPath, 'harness', 'check.js');
    if (!existsSync(checkPath)) {
      resolve({ ok: false, missing: true, checkPath });
      return;
    }

    // #4707 readiness gate: the check imports Playwright (harness/), so a copy
    // without node_modules (e.g. resolved to the bundled read-only source before
    // first-run provisioning finishes) would crash mid-import. Surface a clear
    // "setup in progress" operational error instead of spawning a broken check.
    if (!existsSync(join(sweepRepoPath, 'node_modules'))) {
      resolve({ ok: false, notProvisioned: true, sweepRepoPath });
      return;
    }

    const nodeBin = process.execPath || 'node';
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let timedOut = false;
    let overflow = false;
    let total = 0;
    let timer = null;

    const collect = () => ({
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
    });
    const done = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    let child;
    try {
      child = spawn(nodeBin, [checkPath, ...args], {
        cwd: sweepRepoPath,
        env: { ...buildSweepChildEnv(sweepRepoPath, undefined, { browsersPath: resolveSweepBrowsersPath() }), ...(env || {}) },
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(process.platform === 'win32' ? { windowsHide: true } : {}),
      });
    } catch (err) {
      done({ ok: false, spawnError: err?.message || String(err) });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      // Kill the whole child TREE — check.js can spawn Playwright/browser
      // subprocesses that outlive a bare child.kill().
      killSweepTree(child.pid, { log });
      const { stdout, stderr } = collect();
      done({ ok: true, stdout, stderr, code: null, signal: 'SIGKILL', timedOut: true });
    }, timeoutMs);
    timer.unref?.();

    const onChunk = (chunks) => (chunk) => {
      if (settled) return;
      chunks.push(chunk);
      total += chunk.length;
      if (total > MAX_OUTPUT_BYTES && !overflow) {
        overflow = true;
        killSweepTree(child.pid, { log });
        const { stdout, stderr } = collect();
        done({ ok: true, overflow: true, stdout, stderr, code: null, signal: 'SIGKILL', timedOut: false });
      }
    };
    child.stdout?.on('data', onChunk(stdoutChunks));
    child.stderr?.on('data', onChunk(stderrChunks));

    child.on('error', (err) => done({ ok: false, spawnError: err?.message || String(err) }));
    child.on('close', (code, signal) => {
      const { stdout, stderr } = collect();
      done({ ok: true, stdout, stderr, code, signal, timedOut });
    });
  });
}

function _defaultSpawnCheck({ sweepRepoPath, sweepSlug, timeoutMs, log } = {}) {
  return spawnSweepCheck({ sweepRepoPath, args: ['--target', sweepSlug], timeoutMs, log });
}

// ── Public reviewer flow ────────────────────────────────────────────────────

function _operationalError(target, kind, message, extra = {}) {
  return {
    ok: false,
    target: target ?? null,
    error: { kind, message, ...extra },
    envelopePath: null,
  };
}

/**
 * ON-DEMAND reviewer flow: resolve the reviewer-enabled target, run Sweep's
 * check.js headlessly in a SEPARATE process/context from the builder, and
 * classify the canonical verdict it returns. Never re-scores the UI, never
 * queues a fix or merge, never fabricates a verdict on failure.
 *
 * @param {object} p
 * @param {string} p.projectSlug           Orbit project slug to review
 * @param {(slug:string)=>object|null} [p.getProject]  config.getProject
 * @param {number} [p.timeoutMs]           bounded check timeout
 * @param {string} [p.artifactDir]         Orbit-owned artifact dir override
 * @param {Function} [p.now]               timestamp source (tests)
 * @param {Function} [p.loadSurfaces]      injectable surfaces loader (tests)
 * @param {Function} [p.spawnImpl]         injectable spawn layer (tests STUB this)
 * @param {Function} [p.log]
 * @returns {Promise<object>} grounded verdict | not-configured | operational error
 */
export async function runReviewerCheck({
  projectSlug,
  getProject,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  artifactDir = join(orbitDir, 'sweep-reviews'),
  now = Date.now,
  loadSurfaces = loadSweepSurfaces,
  spawnImpl = _defaultSpawnCheck,
  log = _noop,
} = {}) {
  const resolved = resolveReviewerTarget({ projectSlug, getProject, loadSurfaces });
  if (!resolved.configured) {
    return {
      ok: false,
      notConfigured: true,
      target: null,
      reason: resolved.reason,
      envelopePath: null,
    };
  }

  const { sweepSlug, sweepRepoPath } = resolved;
  const envelopePath = reviewerEnvelopePath({ sweepSlug, artifactDir, now });

  // Create the Orbit-owned parent dir safely (never inside the target repo).
  try {
    mkdirSync(dirname(envelopePath), { recursive: true });
  } catch (err) {
    return _operationalError(sweepSlug, 'artifact_dir_failed', `could not create artifact dir: ${err?.message || err}`);
  }

  let spawnResult;
  try {
    spawnResult = await spawnImpl({ sweepRepoPath, sweepSlug, envelopePath, timeoutMs, log });
  } catch (err) {
    return _operationalError(sweepSlug, 'spawn_error', `check spawn threw: ${err?.message || err}`);
  }

  if (!spawnResult || spawnResult.ok === false) {
    if (spawnResult?.notProvisioned) {
      return _operationalError(sweepSlug, 'sweep_not_provisioned', `Sweep tools are still being set up (no node_modules at ${spawnResult.sweepRepoPath}); retry once first-run provisioning completes.`);
    }
    if (spawnResult?.missing) {
      return _operationalError(sweepSlug, 'sweep_repo_missing', `harness/check.js not found at ${spawnResult.checkPath}`);
    }
    return _operationalError(sweepSlug, 'spawn_error', spawnResult?.spawnError || 'check spawn failed');
  }

  if (spawnResult.timedOut) {
    return _operationalError(sweepSlug, 'timeout', `check timed out after ${timeoutMs}ms; child tree killed`, {
      stderrPreview: _preview(spawnResult.stderr),
    });
  }
  if (spawnResult.overflow) {
    return _operationalError(sweepSlug, 'output_overflow', `check output exceeded ${MAX_OUTPUT_BYTES} bytes; child tree killed`, {
      stderrPreview: _preview(spawnResult.stderr),
    });
  }

  if (spawnResult.code !== 0) {
    return _operationalError(sweepSlug, 'check_failed', `check.js exited non-zero`, {
      exitCode: spawnResult.code,
      stderrPreview: _preview(spawnResult.stderr),
      stdoutPreview: _preview(spawnResult.stdout),
    });
  }

  const envelope = parseCheckStdout(spawnResult.stdout);
  if (!envelope) {
    return _operationalError(sweepSlug, 'unparseable_stdout', 'check stdout was not exactly one JSON object', {
      exitCode: spawnResult.code,
      stderrPreview: _preview(spawnResult.stderr),
      stdoutPreview: _preview(spawnResult.stdout),
    });
  }

  try {
    writeFileSync(envelopePath, `${JSON.stringify(envelope, null, 2)}\n`);
  } catch (err) {
    log(`[sweep-reviewer] could not persist envelope ${envelopePath}: ${err?.message || err}`);
  }
  return classifyEnvelope(envelope, { target: sweepSlug, envelopePath });
}

export { CONTEXT_BUCKETS, DEFAULT_TIMEOUT_MS };

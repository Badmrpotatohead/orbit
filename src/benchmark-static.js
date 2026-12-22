// ============================================================================
// Benchmark Mode Phase 1 — Layer 2 Static Health (#3862, S5)
// ----------------------------------------------------------------------------
// Mechanical, language-agnostic static analysis on the applied worktree diff.
// PURELY MECHANICAL — absolutely no LLM calls in this layer (a FAILURE
// CONDITION). Metrics map to STATIC_HEALTH_KEYS in benchmark-schema.js.
//
// We stage the applied changes inside the (disposable) worktree with
// `git add -A` so brand-new files are counted too, then read line/file stats
// from `git diff --cached --numstat`. The worktree is discarded after the run,
// so staging there has zero effect on the main tree.
// ============================================================================

import { spawnSync } from './instrumented-child-process.js';
import { emptyStaticHealth, STATIC_HEALTH_KEYS } from './benchmark-schema.js';

const DEP_MANIFESTS = new Set([
  'package.json', 'requirements.txt', 'pyproject.toml', 'Cargo.toml',
  'go.mod', 'Gemfile', 'pom.xml', 'build.gradle', 'composer.json',
]);

function git(cwd, args, timeout = 30_000) {
  return spawnSync('git', args, {
    cwd, encoding: 'utf8', timeout, windowsHide: process.platform === 'win32',
  });
}

/**
 * Compute Layer-2 static health for an applied worktree.
 * @param {string} worktreePath  absolute worktree path
 * @param {object} [opts]
 * @param {string[]} [opts.promptFiles]  files explicitly mentioned in the prompt
 *        (used for in/out-of-scope analysis). Repo-relative, forward slashes.
 * @param {boolean} [opts.runLint]  attempt a best-effort lint pass (default false)
 * @returns {object} keyed by STATIC_HEALTH_KEYS
 */
export function computeStaticHealth(worktreePath, opts = {}) {
  const steps = staticHealthSteps(worktreePath, opts);
  let step = steps.next();
  while (!step.done) step = steps.next(git(worktreePath, step.value));
  return step.value;
}

/**
 * #8680 — the same measurement through an async Git runner. The synchronous
 * version ran three or more spawnSync git calls on the server thread per
 * agentic run; a freeze capture during job 152 (03:27:14Z) caught the event
 * loop inside computeStaticHealth. Agentic runs use this one.
 * @param {Function} opts.runGit  (cwd, args, { timeout }) => { ok, stdout, status? }
 */
export async function computeStaticHealthAsync(worktreePath, { runGit, ...opts } = {}) {
  if (typeof runGit !== 'function') throw new TypeError('computeStaticHealthAsync requires runGit');
  const steps = staticHealthSteps(worktreePath, opts);
  let step = steps.next();
  while (!step.done) {
    const r = await runGit(worktreePath, step.value, { timeout: 30_000 });
    step = steps.next({ status: r?.ok ? 0 : (r?.status ?? 1), stdout: r?.stdout || '' });
  }
  return step.value;
}

// Yields each git argv and receives { status, stdout }; returns the health.
function* staticHealthSteps(worktreePath, opts = {}) {
  const health = emptyStaticHealth();
  if (!worktreePath) return health;

  // Stage everything (incl. new files) so numstat sees the full diff.
  yield ['add', '-A'];

  const baseArgs = opts.baseCommit ? [opts.baseCommit] : [];
  const numstat = yield ['diff', '--cached', '--numstat', ...baseArgs];
  const changedFiles = [];
  if (numstat.status === 0 && numstat.stdout) {
    for (const line of numstat.stdout.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      const parts = t.split('\t');
      if (parts.length < 3) continue;
      const added = parts[0] === '-' ? 0 : parseInt(parts[0], 10) || 0;
      const removed = parts[1] === '-' ? 0 : parseInt(parts[1], 10) || 0;
      const file = parts.slice(2).join('\t').replace(/\\/g, '/');
      health.lines_added += added;
      health.lines_removed += removed;
      changedFiles.push(file);
    }
  }
  health.files_modified = changedFiles.length;
  health.lines_changed = health.lines_added + health.lines_removed;

  // New dependencies: count added lines inside dependency manifests.
  let deps = 0;
  for (const manifest of changedFiles.filter((f) => DEP_MANIFESTS.has(f.split('/').pop()))) {
    const diff = yield ['diff', '--cached', '--unified=0', ...baseArgs, '--', manifest];
    if (diff.status === 0 && diff.stdout) deps += countDependencyLines(diff.stdout);
  }
  health.new_dependencies = deps;

  // Scope analysis: files mentioned in the prompt vs files actually touched.
  const promptFiles = (opts.promptFiles || []).map((f) => String(f).replace(/\\/g, '/').replace(/^[./]+/, ''));
  if (promptFiles.length) {
    const mentioned = new Set(promptFiles);
    let inScope = 0, outScope = 0;
    for (const f of changedFiles) {
      const norm = f.replace(/^[./]+/, '');
      const isMentioned = mentioned.has(norm) || promptFiles.some((p) => norm.endsWith(p) || p.endsWith(norm));
      if (isMentioned) inScope++; else outScope++;
    }
    health.in_scope_files = inScope;
    health.out_of_scope_files = outScope;
  } else {
    // No scope hints — treat all as in-scope, none flagged out-of-scope.
    health.in_scope_files = changedFiles.length;
    health.out_of_scope_files = 0;
  }

  // Best-effort lint (opt-in, mechanical). Never blocks; never an LLM.
  if (opts.runLint) {
    const lint = tryLint(worktreePath, changedFiles);
    health.lint_ran = lint.ran;
    health.lint_passed = lint.passed;
    health.lint_violations = lint.violations;
  }

  return health;
}

function countDependencyLines(diffText) {
  let count = 0;
  for (const line of diffText.split('\n')) {
    // Added lines that look like a dependency entry (a quoted "name": "ver"
    // pair, or a requirements-style "pkg==ver"/"pkg>=ver" entry).
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const body = line.slice(1).trim();
    if (/^["']?[\w@.\-/]+["']?\s*[:=]/.test(body) || /^[\w.\-]+\s*([<>=~!]=|@)/.test(body)) {
      count++;
    }
  }
  return count;
}

// Best-effort lint: only runs if the worktree has an eslint config + binary.
// Returns mechanical pass/fail + violation count. Wrapped so any failure is
// recorded as "lint did not run" rather than throwing.
function tryLint(worktreePath, changedFiles) {
  const jsFiles = changedFiles.filter((f) => /\.(js|jsx|ts|tsx|mjs|cjs)$/.test(f));
  if (!jsFiles.length) return { ran: false, passed: null, violations: null };
  try {
    const r = spawnSync('npx', ['--no-install', 'eslint', '--format', 'json', ...jsFiles], {
      cwd: worktreePath, encoding: 'utf8', timeout: 60_000,
      windowsHide: process.platform === 'win32',
    });
    // npx exits non-zero both when eslint is missing and when lint fails.
    if (r.error || (r.status !== 0 && !r.stdout)) {
      return { ran: false, passed: null, violations: null };
    }
    let violations = 0;
    try {
      const report = JSON.parse(r.stdout || '[]');
      violations = report.reduce((acc, f) => acc + (f.errorCount || 0) + (f.warningCount || 0), 0);
    } catch {
      return { ran: false, passed: null, violations: null };
    }
    return { ran: true, passed: violations === 0, violations };
  } catch {
    return { ran: false, passed: null, violations: null };
  }
}

/** Aggregate per-run static health into per-model means/sums. */
export function aggregateStaticHealth(runs) {
  const out = emptyStaticHealth();
  const valid = runs.filter((r) => r && r.staticHealth);
  if (!valid.length) return out;
  for (const key of STATIC_HEALTH_KEYS) {
    if (key === 'lint_ran') { out.lint_ran = valid.some((r) => r.staticHealth.lint_ran); continue; }
    if (key === 'lint_passed') {
      const ran = valid.filter((r) => r.staticHealth.lint_ran);
      out.lint_passed = ran.length ? ran.every((r) => r.staticHealth.lint_passed) : null;
      continue;
    }
    if (key === 'lint_violations') {
      const ran = valid.filter((r) => r.staticHealth.lint_ran && typeof r.staticHealth.lint_violations === 'number');
      out.lint_violations = ran.length ? Math.round(ran.reduce((a, r) => a + r.staticHealth.lint_violations, 0) / ran.length) : null;
      continue;
    }
    // numeric means, rounded
    const nums = valid.map((r) => Number(r.staticHealth[key]) || 0);
    out[key] = Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2));
  }
  return out;
}

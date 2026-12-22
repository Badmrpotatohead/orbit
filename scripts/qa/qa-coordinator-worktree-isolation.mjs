// qa-coordinator-worktree-isolation.mjs — Orbit coordinator worktree isolation QA (#3853)
// ============================================================================
// Proves the coordinator's per-subtask git worktree isolation is REAL — not the
// phantom it was before #3853 (path written to subtasks.worktree, `git worktree add`
// never run, subtask agents running in the project MAIN tree).
//
// CRITICAL: this MUST exercise the GUARDED agent path (Codex), not only claude-code.
// A claude-code-only test passes green while Codex subtasks still run in the main tree,
// because applyCodexCwdGuard used to override any cwd diverging from the registered root.
// We assert the guard now HONORS a sanctioned worktree cwd for Codex.
//
// Self-contained: spins up a throwaway git repo + an isolated ORBIT_CONFIG_DIR so the
// real queue.js helpers (createCoordinatorWorktree / finalizeCoordinatorSubtaskWorktree /
// cleanupCoordinatorWorktree / cleanupCoordinatorWorktrees) run against a real SQLite DB.

import { execFileSync } from '../../src/managed-child-process.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const checks = [];
const failed = [];
const t0 = Date.now();

function check(name, pass, message) {
  checks.push({ name, pass: !!pass, message: pass ? 'OK' : (message || 'failed') });
  if (!pass) failed.push({ name, message: message || 'failed' });
  return !!pass;
}

function done(pass, environment_error = null) {
  // Single-line JSON (matches the other qa-*.mjs scripts) so harnesses can grab the last
  // stdout line even when queue.js init logs noise above it.
  console.log(JSON.stringify({
    script: 'qa-coordinator-worktree-isolation',
    pass: !!pass && failed.length === 0,
    checks,
    failed,
    skipped: false,
    environment_error,
    duration_ms: Date.now() - t0,
  }));
  process.exit(pass && failed.length === 0 ? 0 : 1);
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}
function gitCode(args, cwd) {
  try { execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }); return 0; }
  catch (e) { return typeof e.status === 'number' ? e.status : 1; }
}
const norm = (p) => {
  let s = resolve(p).replace(/[\\/]+$/, '');
  if (process.platform === 'win32') s = s.toLowerCase();
  return s.replace(/\\/g, '/');
};
const samePath = (a, b) => norm(a) === norm(b);

// ── Isolated config dir + temp repo ────────────────────────────────────────
const tmpRoot = mkdtempSync(join(tmpdir(), 'orbit-wt-qa-'));
const orbitDir = join(tmpRoot, '.orbit');
const repo = join(tmpRoot, 'repo');
mkdirSync(orbitDir, { recursive: true });
mkdirSync(join(orbitDir, 'logs'), { recursive: true });
mkdirSync(repo, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir; // MUST be set before importing queue.js/paths.js

let base;
try {
  git(['init', '-b', 'master'], repo);
  git(['config', 'user.email', 'qa@orbit.test'], repo);
  git(['config', 'user.name', 'Orbit QA'], repo);
  git(['config', 'commit.gpgsign', 'false'], repo);
  writeFileSync(join(repo, 'README.md'), '# base\n', 'utf8');
  // .worktrees/ MUST be gitignored or the per-subtask worktree dirs show up as untracked
  // in the main tree (this mirrors the real repo's .gitignore entry added in #3853).
  writeFileSync(join(repo, '.gitignore'), '.worktrees/\n', 'utf8');
  git(['add', '-A'], repo);
  git(['commit', '-m', 'base'], repo);
  base = git(['rev-parse', 'HEAD'], repo);
} catch (e) {
  done(false, `git setup failed: ${e.message}`);
}

// config.json so _resolveProjectRootFromConfig('qatest') resolves to our temp repo.
writeFileSync(join(orbitDir, 'config.json'), JSON.stringify({ projects: { qatest: { path: repo } } }, null, 2), 'utf8');

let queue, guard;
try {
  queue = await import('../../src/queue.js');
  guard = await import('../../src/coordinator-cwd.js');
  await queue.initQueue();
} catch (e) {
  done(false, `module import / initQueue failed: ${e.message}`);
}

const {
  getDb,
  createCoordinatorWorktree,
  cleanupCoordinatorWorktree,
  cleanupCoordinatorWorktrees,
  finalizeCoordinatorSubtaskWorktree,
} = queue;
const { applyCodexCwdGuard, isSanctionedProjectCwd } = guard;

function cleanupAll() {
  try { rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best-effort */ }
}

try {
  // ── Seed a coordinator + 2 subtasks ───────────────────────────────────────
  const d = getDb();
  const coordId = Number(d.prepare(
    `INSERT INTO coordinators (project, title, status, base_commit) VALUES ('qatest', 'QA worktree isolation', 'executing', ?)`,
  ).run(base).lastInsertRowid);
  // Subtask A is treated as the GUARDED (Codex) subtask; B as the unguarded (claude/agy).
  const subA = Number(d.prepare(`INSERT INTO subtasks (coordinator_id, title, prompt, phase) VALUES (?, 'Sub A (codex)', 'write a.txt', 1)`).run(coordId).lastInsertRowid);
  const subB = Number(d.prepare(`INSERT INTO subtasks (coordinator_id, title, prompt, phase) VALUES (?, 'Sub B (claude)', 'write b.txt', 1)`).run(coordId).lastInsertRowid);

  const plan = [
    { id: subA, file: 'a.txt', agent: 'codex' },
    { id: subB, file: 'b.txt', agent: 'claude' },
  ];
  const created = [];

  for (const st of plan) {
    // 1. Real worktree creation (was never run before #3853).
    const wt = createCoordinatorWorktree(repo, coordId, st.id, base);
    check(`createCoordinatorWorktree ok (sub ${st.id})`, wt.ok, wt.error);
    check(`branch is coord/${coordId}/sub/${st.id}`, wt.branch === `coord/${coordId}/sub/${st.id}`, `got ${wt.branch}`);
    check(`worktree dir exists (sub ${st.id})`, wt.path && existsSync(wt.path), `missing ${wt.path}`);
    // .git/worktrees has an entry for the running subtask
    const wtList = git(['worktree', 'list', '--porcelain'], repo);
    check(`.git/worktrees registered (sub ${st.id})`, wtList.includes(`coord-${coordId}-sub-${st.id}`), 'worktree not registered');

    // 2. cwd survives the per-agent gate — the heart of the fix.
    if (st.agent === 'codex') {
      // GUARDED path: applyCodexCwdGuard must NOT override the worktree back to root.
      const codexCwd = applyCodexCwdGuard({ rowId: st.id, slug: 'qatest', registeredProjectRoot: repo, intendedCwd: wt.path, log: () => {} });
      check(`GUARDED (codex) cwd honored = worktree (sub ${st.id})`, samePath(codexCwd, wt.path), `guard returned ${codexCwd}, expected ${wt.path}`);
      check(`GUARDED (codex) cwd is NOT the main tree (sub ${st.id})`, !samePath(codexCwd, repo), 'guard collapsed to registered root — isolation dead');
    } else {
      // UNGUARDED path (claude/agy) is gated by isSanctionedProjectCwd in _executionRoot.
      check(`UNGUARDED worktree is sanctioned cwd (sub ${st.id})`, isSanctionedProjectCwd(repo, wt.path) === true, 'worktree not recognized as sanctioned');
    }

    // 3. Simulate the agent: commit ON the subtask branch INSIDE the worktree.
    writeFileSync(join(wt.path, st.file), `content ${st.file}\n`, 'utf8');
    git(['add', '-A'], wt.path);
    git(['commit', '-m', `subtask ${st.id}: ${st.file}`], wt.path);
    const subHead = git(['rev-parse', 'HEAD'], wt.path);
    check(`subtask commit is NOT base (sub ${st.id})`, subHead !== base, 'no new commit');
    const ahead = Number(git(['rev-list', '--count', `${base}..coord/${coordId}/sub/${st.id}`], repo));
    check(`commit landed on coord/${coordId}/sub/${st.id} branch`, ahead >= 1, `ahead=${ahead}`);

    // 4. Main working tree stayed clean and pinned to base (work is isolated).
    check(`main tree HEAD unchanged before merge (sub ${st.id})`, git(['rev-parse', 'HEAD'], repo) === base, 'main HEAD moved');
    check(`main tree clean before merge (sub ${st.id})`, git(['status', '--porcelain'], repo) === '', 'main tree dirty');

    created.push({ ...st, wtPath: wt.path, subHead });
  }

  // ── Finalize: merge each subtask branch into the integration branch + tear down ──
  for (const st of created) {
    const fin = finalizeCoordinatorSubtaskWorktree({
      projectRoot: repo,
      coordinatorId: coordId,
      subtaskId: st.id,
      worktreePath: st.wtPath,
      title: `Sub ${st.id}`,
      terminalStatus: 'completed',
    });
    check(`commit attributed to subtask's own commit (sub ${st.id})`, fin.commitHash === st.subHead, `got ${fin.commitHash}, expected ${st.subHead}`);
    check(`merge into integration succeeded (sub ${st.id})`, fin.merged === true, fin.mergeError || fin.warning || 'not merged');
    // integration branch actually contains the subtask commit
    const inInt = gitCode(['merge-base', '--is-ancestor', st.subHead, `feature/coordinator-${coordId}`], repo) === 0;
    check(`integration branch contains subtask commit (sub ${st.id})`, inInt, 'commit not reachable from integration branch');
    // subtask worktree directory reclaimed
    check(`subtask worktree removed after merge (sub ${st.id})`, !existsSync(st.wtPath), 'worktree dir lingers');
    // main tree STILL untouched (merge happened in an ephemeral integration worktree)
    check(`main tree HEAD unchanged after merge (sub ${st.id})`, git(['rev-parse', 'HEAD'], repo) === base, 'main HEAD moved during merge');
    check(`main tree clean after merge (sub ${st.id})`, git(['status', '--porcelain'], repo) === '', 'main tree dirty after merge');
  }

  // ── No orphaned worktrees after the run ────────────────────────────────────
  const wtDir = join(repo, '.worktrees');
  const leftovers = existsSync(wtDir) ? readdirSync(wtDir).filter(n => n.startsWith('coord-')) : [];
  check('no .worktrees/coord-* dirs remain', leftovers.length === 0, `leftover: ${leftovers.join(', ')}`);
  const finalList = git(['worktree', 'list', '--porcelain'], repo);
  check('no orphaned worktree refs remain', !finalList.includes('coord-'), 'orphan worktree ref present');

  // ── Guard negative: a path OUTSIDE the project is still overridden ──────────
  // tmpdir() is a parent of the temp repo, so it is definitely outside repo/.worktrees.
  const evil = tmpdir();
  check('stray cwd is NOT sanctioned', isSanctionedProjectCwd(repo, evil) === false, 'stray path wrongly sanctioned');
  const guardedEvil = applyCodexCwdGuard({ rowId: 1, slug: 'qatest', registeredProjectRoot: repo, intendedCwd: evil, log: () => {} });
  check('stray cwd overridden back to registered root', samePath(guardedEvil, repo), `guard returned ${guardedEvil}`);

  // ── Retry uses -B (must NOT abort on "branch already exists") ───────────────
  // Use a REAL subtask row so the terminal sweep (which iterates DB subtasks) can later
  // delete the branch this leaves behind.
  const subRetry = Number(d.prepare(`INSERT INTO subtasks (coordinator_id, title, prompt, phase) VALUES (?, 'Sub retry', 'retry', 2)`).run(coordId).lastInsertRowid);
  const r1 = createCoordinatorWorktree(repo, coordId, subRetry, base);
  check('retry worktree create #1 ok', r1.ok, r1.error);
  cleanupCoordinatorWorktree(repo, r1.path); // remove worktree, branch ref remains
  const r2 = createCoordinatorWorktree(repo, coordId, subRetry, base); // -B resets existing branch
  check('retry worktree create #2 ok (branch reused via -B, no abort)', r2.ok, r2.error);
  cleanupCoordinatorWorktree(repo, r2.path);

  // ── Null base_commit must never reach git ──────────────────────────────────
  const rNull = createCoordinatorWorktree(repo, coordId, 9002, null);
  check('null base_commit rejected (never passed to git)', rNull.ok === false, 'null base accepted');

  // ── cleanupCoordinatorWorktree is idempotent on a missing path ─────────────
  const ghost = join(repo, '.worktrees', 'coord-x-sub-ghost');
  const c1 = cleanupCoordinatorWorktree(repo, ghost);
  const c2 = cleanupCoordinatorWorktree(repo, ghost);
  check('cleanup of missing worktree returns ok (1st call)', c1.ok === true, JSON.stringify(c1));
  check('cleanup of missing worktree returns ok (2nd, double-fire)', c2.ok === true, JSON.stringify(c2));

  // ── Terminal sweep deletes branches ────────────────────────────────────────
  cleanupCoordinatorWorktrees(repo, coordId, { deleteBranches: true });
  const branches = git(['branch', '--list'], repo);
  check('subtask branches deleted on terminal sweep', !branches.includes(`coord/${coordId}/sub/`), `branches: ${branches}`);
  check('integration branch deleted on terminal sweep', !branches.includes(`feature/coordinator-${coordId}`), `branches: ${branches}`);
} catch (e) {
  check('harness ran without throwing', false, `${e.message}\n${e.stack}`);
  cleanupAll();
  done(false, e.message);
}

cleanupAll();
done(failed.length === 0);

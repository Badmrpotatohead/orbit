// qa-coordinator-completion.mjs — Orbit coordinator completion linkage + restart resume QA (#3911)
// ============================================================================
// Guards the recurring-bug class behind #3837 / #3911:
//   (a) EVERY subtask spawn path links subtasks.queue_entry_id at enqueue, so the live
//       completion handler (handleSubtaskQueueCompletion, keyed on queue_entry_id) can never
//       silently no-op and leave a coordinator stuck at 0/N "Waiting".
//   (b) An orphaned subtask (committed on its coord/<id>/sub/<id> branch but never credited)
//       is RECONCILED from git — marked completed with its real commit — not re-run.
//   (c) A stalled coordinator with no live process and no active queue entries is RE-DRIVEN
//       (auto-resume) or finalized, never left inert; a null base_commit falls back to HEAD.
//
// Self-contained: throwaway git repo + isolated ORBIT_CONFIG_DIR so the real queue.js helpers
// run against a real SQLite DB. Mirrors qa-coordinator-worktree-isolation.mjs conventions.

import { execFileSync } from '../../src/managed-child-process.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  console.log(JSON.stringify({
    script: 'qa-coordinator-completion',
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

// ── Isolated config dir + temp repo ────────────────────────────────────────
const tmpRoot = mkdtempSync(join(tmpdir(), 'orbit-coord-completion-qa-'));
const orbitDir = join(tmpRoot, '.orbit');
const repo = join(tmpRoot, 'repo');
mkdirSync(orbitDir, { recursive: true });
mkdirSync(join(orbitDir, 'logs'), { recursive: true });
mkdirSync(repo, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir; // MUST precede queue.js/paths.js import

let base;
try {
  git(['init', '-b', 'master'], repo);
  git(['config', 'user.email', 'qa@orbit.test'], repo);
  git(['config', 'user.name', 'Orbit QA'], repo);
  git(['config', 'commit.gpgsign', 'false'], repo);
  writeFileSync(join(repo, 'README.md'), '# base\n', 'utf8');
  writeFileSync(join(repo, '.gitignore'), '.worktrees/\n', 'utf8');
  git(['add', '-A'], repo);
  git(['commit', '-m', 'base'], repo);
  base = git(['rev-parse', 'HEAD'], repo);
} catch (e) {
  done(false, `git setup failed: ${e.message}`);
}

writeFileSync(join(orbitDir, 'config.json'), JSON.stringify({
  projectsRoot: tmpRoot,
  projects: { qatest: { path: repo } },
}, null, 2), 'utf8');

let queue;
try {
  queue = await import('../../src/queue.js');
  await queue.initQueue();
  queue.configurePromptNumberAssignments({
    localNodeId: 'local-only',
    authorityNodeId: 'local-only',
    authorityReady: true,
    inspectAuthorityEvidence: async () => ({
      ok: true,
      refresh: { ok: true, refreshed: false, reason: 'coordinator-qa-test-double', projectRoot: repo },
      repo: { logNums: [], gitNums: [] },
    }),
  });
} catch (e) {
  done(false, `module import / initQueue failed: ${e.message}`);
}

const {
  getDb,
  approveCoordinatorGate1,
  handleSubtaskQueueCompletion,
  createSubtaskQueueEntry,
  createFollowUpSubtask,
  getSubtaskByQueueEntryId,
  getSubtaskById,
  getCoordinator,
  getSubtasksByCoordinator,
  createCoordinatorWorktree,
  reconcileCoordinatorSubtasksFromGit,
  getSubtaskBranchCommit,
  resumeStalledCoordinator,
} = queue;

function cleanupAll() {
  try { rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best-effort */ }
}

// Seed a coordinator + subtasks. baseCommit defaults to `base`; pass null to exercise the
// HEAD-fallback path.
function seedCoordinator({ status = 'executing', baseCommit = base } = {}) {
  const d = getDb();
  const id = Number(d.prepare(
    `INSERT INTO coordinators (project, title, status, base_commit) VALUES ('qatest', 'QA completion', ?, ?)`,
  ).run(status, baseCommit).lastInsertRowid);
  return id;
}
function seedSubtask(coordId, { phase = 1, status = 'pending', title = 'sub' } = {}) {
  const d = getDb();
  return Number(d.prepare(
    `INSERT INTO subtasks (coordinator_id, title, prompt, phase, status) VALUES (?, ?, 'do work', ?, ?)`,
  ).run(coordId, title, phase, status).lastInsertRowid);
}
// Simulate a subtask agent committing on its own coord branch (work that landed).
function commitOnSubtaskBranch(coordId, subId, file) {
  const wt = createCoordinatorWorktree(repo, coordId, subId, base);
  if (!wt.ok) throw new Error(`createCoordinatorWorktree failed: ${wt.error}`);
  writeFileSync(join(wt.path, file), `content ${file}\n`, 'utf8');
  git(['add', '-A'], wt.path);
  git(['commit', '-m', `subtask ${subId}: ${file}`], wt.path);
  return git(['rev-parse', 'HEAD'], wt.path);
}

try {
  const d = getDb();

  // ── (a1) Linkage: approveCoordinatorGate1 links every Phase-1 subtask ──────
  {
    const coordId = seedCoordinator({ status: 'pending_gate1' });
    const p1a = seedSubtask(coordId, { phase: 1, title: 'p1a' });
    const p1b = seedSubtask(coordId, { phase: 1, title: 'p1b' });
    const p2 = seedSubtask(coordId, { phase: 2, title: 'p2' });

    await approveCoordinatorGate1(coordId, 'qatest', 'QA completion');

    const sa = getSubtaskById(p1a);
    const sb = getSubtaskById(p1b);
    const s2 = getSubtaskById(p2);
    check('approveGate1: P1 subtask A linked (queue_entry_id non-null)', !!sa.queue_entry_id, `queue_entry_id=${sa.queue_entry_id}`);
    check('approveGate1: P1 subtask B linked (queue_entry_id non-null)', !!sb.queue_entry_id, `queue_entry_id=${sb.queue_entry_id}`);
    check('approveGate1: P1 subtasks set pending', sa.status === 'pending' && sb.status === 'pending', `${sa.status}/${sb.status}`);
    check('approveGate1: Phase-2 NOT yet queued (queue_entry_id null)', !s2.queue_entry_id, `queue_entry_id=${s2.queue_entry_id}`);
    // The handler's lookup must resolve the subtask from the queue entry (proves no no-op).
    check('approveGate1: getSubtaskByQueueEntryId resolves A', getSubtaskByQueueEntryId(sa.queue_entry_id)?.id === p1a, 'handler lookup failed');

    // ── (a2) Linkage: handleSubtaskQueueCompletion queues + links Phase 2 ────
    const r1 = await handleSubtaskQueueCompletion(sa.queue_entry_id, 'completed', { commitHash: 'deadbee' });
    check('completion: first P1 finish does NOT advance phase', r1 && r1.phaseComplete === false, JSON.stringify(r1));
    const r2 = await handleSubtaskQueueCompletion(sb.queue_entry_id, 'completed', { commitHash: 'deadbef' });
    check('completion: last P1 finish advances to Phase 2', r2 && r2.phaseComplete === true && r2.nextPhaseQueued === 2, JSON.stringify(r2));
    const s2after = getSubtaskById(p2);
    check('nextPhase: Phase-2 subtask now linked (queue_entry_id non-null)', !!s2after.queue_entry_id, `queue_entry_id=${s2after.queue_entry_id}`);
    check('nextPhase: Phase-2 subtask set pending', s2after.status === 'pending', s2after.status);
    check('nextPhase: getSubtaskByQueueEntryId resolves Phase-2', getSubtaskByQueueEntryId(s2after.queue_entry_id)?.id === p2, 'handler lookup failed');

    // Last phase completes → coordinator finalizes to Ready to Merge.
    const r3 = await handleSubtaskQueueCompletion(s2after.queue_entry_id, 'completed', { commitHash: 'deadc0d' });
    check('completion: last phase finalizes to pending_gate2', r3 && r3.allComplete === true && r3.finalStatus === 'pending_gate2', JSON.stringify(r3));
    check('completion: coordinator row reads pending_gate2', getCoordinator(coordId).status === 'pending_gate2', getCoordinator(coordId).status);
  }

  // ── (a3) Linkage: createSubtaskQueueEntry (retry path) ─────────────────────
  {
    const coordId = seedCoordinator({ status: 'executing' });
    const sub = seedSubtask(coordId, { phase: 1, status: 'failed', title: 'retry-me' });
    const qid = await createSubtaskQueueEntry(sub, 'qatest', 'redo work', coordId);
    const after = getSubtaskById(sub);
    check('createSubtaskQueueEntry: linked to returned qid', Number(after.queue_entry_id) === Number(qid), `queue_entry_id=${after.queue_entry_id}, qid=${qid}`);
    check('createSubtaskQueueEntry: subtask reset to pending', after.status === 'pending', after.status);
    check('createSubtaskQueueEntry: coordinator → running', getCoordinator(coordId).status === 'running', getCoordinator(coordId).status);
  }

  // ── (a4) Linkage: createFollowUpSubtask ────────────────────────────────────
  {
    const coordId = seedCoordinator({ status: 'executing' });
    const { subtaskId, queueId } = await createFollowUpSubtask(coordId, 'qatest', 'Follow-up', 'address divergence');
    const after = getSubtaskById(subtaskId);
    check('createFollowUpSubtask: subtask linked to its queue entry', Number(after.queue_entry_id) === Number(queueId), `queue_entry_id=${after.queue_entry_id}, queueId=${queueId}`);
    check('createFollowUpSubtask: getSubtaskByQueueEntryId resolves it', getSubtaskByQueueEntryId(queueId)?.id === subtaskId, 'handler lookup failed');
  }

  // ── (b) Orphan reconciliation: branch ahead of base → credited, not re-run ──
  {
    const coordId = seedCoordinator({ status: 'executing' });
    const sub = seedSubtask(coordId, { phase: 1, status: 'running', title: 'orphan' });
    const realCommit = commitOnSubtaskBranch(coordId, sub, 'orphan.txt');

    const branchInfo = getSubtaskBranchCommit(repo, coordId, sub);
    check('branch authority: committed=true when branch ahead of base', branchInfo.ok && branchInfo.committed === true && branchInfo.ahead >= 1, JSON.stringify(branchInfo));
    check('branch authority: reports the real branch HEAD commit', branchInfo.commitHash === realCommit, `got ${branchInfo.commitHash}, expected ${realCommit}`);

    const rec = await reconcileCoordinatorSubtasksFromGit(coordId, repo);
    check('reconcile: credited exactly the orphan subtask', rec.reconciled.length === 1 && rec.reconciled[0].subtaskId === sub, JSON.stringify(rec));
    const after = getSubtaskById(sub);
    check('reconcile: orphan marked completed (not re-run)', after.status === 'completed', after.status);
    check('reconcile: orphan credited with its real commit', after.commit_hash === realCommit, `got ${after.commit_hash}, expected ${realCommit}`);
  }

  // ── (b2) A subtask with NO branch commit is NOT falsely credited ───────────
  {
    const coordId = seedCoordinator({ status: 'executing' });
    const sub = seedSubtask(coordId, { phase: 1, status: 'pending', title: 'never-committed' });
    const branchInfo = getSubtaskBranchCommit(repo, coordId, sub);
    check('branch authority: committed=false when branch missing', branchInfo.ok && branchInfo.committed === false, JSON.stringify(branchInfo));
    const rec = await reconcileCoordinatorSubtasksFromGit(coordId, repo);
    check('reconcile: uncommitted subtask left uncredited', rec.reconciled.length === 0, JSON.stringify(rec));
    check('reconcile: uncommitted subtask still pending', getSubtaskById(sub).status === 'pending', getSubtaskById(sub).status);
  }

  // ── (c1) Resume: orphan committed → reconcile + finalize (no manual nudge) ──
  {
    const coordId = seedCoordinator({ status: 'executing' });
    const sub = seedSubtask(coordId, { phase: 1, status: 'running', title: 'resume-finalize' });
    commitOnSubtaskBranch(coordId, sub, 'resume.txt');
    const r = await resumeStalledCoordinator(coordId, { projectRoot: repo, minIdleMs: 0 });
    check('resume: single committed subtask → finalized to pending_gate2', r.action === 'finalized' && r.finalStatus === 'pending_gate2', JSON.stringify(r));
    check('resume: coordinator row reads pending_gate2', getCoordinator(coordId).status === 'pending_gate2', getCoordinator(coordId).status);
    check('resume: orphan was credited during finalize', getSubtaskById(sub).status === 'completed', getSubtaskById(sub).status);
  }

  // ── (c2) Resume: genuinely pending subtask, idle, no live queue → re-driven ─
  {
    const coordId = seedCoordinator({ status: 'executing' });
    const sub = seedSubtask(coordId, { phase: 1, status: 'pending', title: 'resume-redrive' });
    const r = await resumeStalledCoordinator(coordId, { projectRoot: repo, minIdleMs: 0 });
    check('resume: stalled pending subtask re-driven', r.action === 'redriven' && r.queuedIds.length === 1, JSON.stringify(r));
    const after = getSubtaskById(sub);
    check('resume: re-driven subtask got a fresh queue_entry_id', !!after.queue_entry_id, `queue_entry_id=${after.queue_entry_id}`);
    check('resume: coordinator flipped to running on re-drive', getCoordinator(coordId).status === 'running', getCoordinator(coordId).status);
  }

  // ── (c3) Resume: idle gate prevents premature re-drive ─────────────────────
  {
    const coordId = seedCoordinator({ status: 'executing' });
    seedSubtask(coordId, { phase: 1, status: 'pending', title: 'fresh' });
    // updated_at was just stamped (seconds ago); a 10-min idle gate must hold it.
    const r = await resumeStalledCoordinator(coordId, { projectRoot: repo, minIdleMs: 10 * 60_000 });
    check('resume: idle gate defers re-drive of a fresh coordinator', r.action === 'waiting-idle', JSON.stringify(r));
  }

  // ── (c4) Null base_commit must fall back to HEAD, never crash ──────────────
  {
    const coordId = seedCoordinator({ status: 'executing', baseCommit: null });
    const sub = seedSubtask(coordId, { phase: 1, status: 'running', title: 'null-base' });
    commitOnSubtaskBranch(coordId, sub, 'nullbase.txt'); // branch built from `base` (== current HEAD)
    let info, threw = false;
    try { info = getSubtaskBranchCommit(repo, coordId, sub); } catch (e) { threw = true; info = { error: e.message }; }
    check('null base_commit: getSubtaskBranchCommit did not throw', !threw, info.error || '');
    check('null base_commit: resolved via HEAD fallback (committed=true)', info.ok && info.committed === true, JSON.stringify(info));
  }
} catch (e) {
  check('harness ran without throwing', false, `${e.message}\n${e.stack}`);
  cleanupAll();
  done(false, e.message);
}

cleanupAll();
done(failed.length === 0);

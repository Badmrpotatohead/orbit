// #6022 — persistent chain worktree: provisioning, reuse verification,
// carried-state boundaries, and removal.
//
// ── POOL EXCLUSION (structural, the single largest risk) ─────────────────────
// Chain workspaces are NEVER pool slots. Exclusion is by construction, not by
// a flag consulted at recycle time:
//   1. Path namespace: chain workspaces live at .worktrees/chain-<chainId>.
//      Pool slots live at .worktrees/dependency-pool/slot-<n>
//      (dependencyPoolSlotPath) and per-run trees at .worktrees/run-q<rowId>
//      (runWorktreePathForRow). No pool/run path constructor can produce a
//      chain path, and CHAIN_WORKTREE_PREFIX is disjoint from RUN_WORKTREE_PREFIX.
//   2. Registry namespace: pool recycling (resetPoolSlotSource,
//      returnDependencyPoolSlot, provisionOnePoolSlot) operates ONLY on rows of
//      worktree_dependency_pool, keyed (slug, slot_id) with paths derived from
//      dependencyPoolSlotPath. Chain workspaces are recorded ONLY in
//      chain_workspaces and are never inserted into worktree_dependency_pool.
//   3. Run-lifecycle namespace: per-run cleanup/finalization
//      (cleanupRunWorktree at worktree-run-isolation.js:1650 region,
//      preserveDirtyRunWorktree, discardStaleRunOwnership, transitionRunLifecycle)
//      is keyed by worktree_run_lifecycle.queue_row_id with paths from
//      runWorktreePathForRow. Chain workspaces have no worktree_run_lifecycle
//      row, so none of those paths can reach them.
//
// Per-run cleanup / finalization inventory (does it apply to chain workspaces?):
//   resetPoolSlotSource            — NO: pool table + slot paths only
//   provisionOnePoolSlot           — NO: pool table + slot paths only
//   returnDependencyPoolSlot       — NO: pool table + slot paths only
//   cleanupRunWorktree (remove --force + prune)
//                                  — NO: worktree_run_lifecycle + run-q paths
//   preserveDirtyRunWorktree       — NO: run-q paths only
//   discardStaleRunOwnership       — NO: run lifecycle rows only
//   sandbox-lifecycle worktree sweeps — NO: sandbox session worktrees only
//   server startup legacy sweep (server.js ~11316)
//                                  — ADVISORY log only; it names run-q leftovers,
//                                    does not delete, and must stay that way for
//                                    chain-* paths (test-asserted here)
//   integration worktree (.worktrees/integration)
//                                  — NO: fixed name, disjoint from chain-*
//
// ── Removal contract ─────────────────────────────────────────────────────────
// Branch and commits are PRESERVED after worktree removal. Automatic removal
// uses `git worktree remove` WITHOUT --force, preceded by a clean-state check.
// `git worktree prune` is NOT run globally here: pruning affects unrelated
// worktrees and is the run-isolation module's business, not ours.

import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { defaultRunGit, RUN_WORKTREE_DIRNAME } from './worktree-run-isolation.js';
import { removeOwnedWorktree } from './worktree-removal-authority.js';
import { chainBranchName, assertValidChainId } from './chain-lifecycle.js';
import { ensureChainWorkspaceSchema, getChainWorkspace } from './chain-eligibility.js';

export const CHAIN_WORKTREE_PREFIX = 'chain-';

function nowIso() {
  return new Date().toISOString();
}

function gitError(label, result) {
  return new Error(`${label}: ${result.stderr || result.stdout || result.error?.message || `exit ${result.status}`}`);
}

export function chainWorktreePath(projectRoot, chainId) {
  return join(resolve(projectRoot), RUN_WORKTREE_DIRNAME, `${CHAIN_WORKTREE_PREFIX}${assertValidChainId(chainId)}`);
}

/**
 * Path containment AFTER realpath resolution — never by string prefix on the
 * raw path. The candidate must not exist as a symlink/junction, and its
 * resolved parent must be the resolved .worktrees dir of the canonical root.
 */
export function verifyChainPathContainment(projectRoot, candidatePath) {
  const worktreesRoot = join(resolve(projectRoot), RUN_WORKTREE_DIRNAME);
  if (existsSync(candidatePath)) {
    const stat = lstatSync(candidatePath);
    if (stat.isSymbolicLink()) return { ok: false, reason: 'symlink-or-junction' };
    const resolvedParent = realpathSync(dirname(candidatePath));
    const resolvedRoot = existsSync(worktreesRoot) ? realpathSync(worktreesRoot) : null;
    if (!resolvedRoot || (resolvedParent !== resolvedRoot && !resolvedParent.startsWith(resolvedRoot + sep))) {
      return { ok: false, reason: 'outside-worktrees-root' };
    }
  }
  return { ok: true };
}

function worktreeIsRegistered(projectRoot, worktreePath, runGit) {
  const list = runGit(projectRoot, ['worktree', 'list', '--porcelain'], {
    timeout: 30_000,
    retainFullOutput: true,
  });
  if (!list.ok) return { known: false, registered: false };
  const normalized = resolve(worktreePath).replace(/\\/g, '/').toLowerCase();
  const registered = String(list.stdout).split(/\r?\n/)
    .filter(line => line.startsWith('worktree '))
    .map(line => resolve(line.slice('worktree '.length).trim()).replace(/\\/g, '/').toLowerCase())
    .includes(normalized);
  return { known: true, registered };
}

// ── provisioning ─────────────────────────────────────────────────────────────

/**
 * Create the chain branch from the canonical branch tip and attach the chain
 * worktree to it. Recorded state:
 *   branch:   orbit/chain-<chainId>      (chainId alone identifies both — it
 *   worktree: .worktrees/chain-<chainId>  is globally collision-resistant)
 *
 * Defined edge behaviours:
 *   - branch exists, worktree missing, registry has no entry for the path:
 *     re-attach the worktree to the existing branch (crash-resume shape),
 *   - worktree path exists on disk but chain_workspaces has no record of a
 *     provisioned workspace: HARD FAIL — never silently adopt or reset,
 *   - the canonical branch advancing later does NOT rebase the chain branch.
 */
export function provisionChainWorkspace({
  db, projectRoot, chainId, projectId, canonicalRef, provisionedModel = null, runGit = defaultRunGit,
}) {
  ensureChainWorkspaceSchema(db);
  const branch = chainBranchName(chainId);
  const worktreePath = chainWorktreePath(projectRoot, chainId);
  const containment = verifyChainPathContainment(projectRoot, worktreePath);
  if (!containment.ok) throw new Error(`chain workspace path rejected: ${containment.reason}`);

  const existing = getChainWorkspace(db, chainId);
  if (existsSync(worktreePath) && (!existing || !existing.worktreePath)) {
    throw new Error(`chain worktree ${worktreePath} exists on disk but has no chain_workspaces record — refusing to adopt or reset it`);
  }

  const branchProbe = runGit(projectRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { timeout: 10_000 });
  let initialBaseCommit = existing?.initialBaseCommit || null;
  if (!branchProbe.ok) {
    const tip = runGit(projectRoot, ['rev-parse', `${canonicalRef}^{commit}`], { timeout: 10_000 });
    if (!tip.ok) throw gitError(`could not resolve ${canonicalRef}`, tip);
    initialBaseCommit = tip.stdout.trim().toLowerCase();
    const create = runGit(projectRoot, ['branch', branch, initialBaseCommit], { timeout: 15_000 });
    if (!create.ok) throw gitError(`could not create ${branch}`, create);
  }

  if (!existsSync(worktreePath)) {
    mkdirSync(dirname(worktreePath), { recursive: true });
    const add = runGit(projectRoot, ['worktree', 'add', worktreePath, branch], { timeout: 120_000 });
    if (!add.ok) throw gitError(`could not attach chain worktree for ${branch}`, add);
  }

  const head = runGit(worktreePath, ['rev-parse', 'HEAD'], { timeout: 10_000 });
  if (!head.ok) throw gitError('chain worktree HEAD unreadable after provisioning', head);
  const now = nowIso();
  db.prepare(`UPDATE chain_workspaces SET worktree_path = ?, initial_base_commit = COALESCE(initial_base_commit, ?),
      current_head = COALESCE(current_head, ?), provisioned_model = COALESCE(provisioned_model, ?),
      state = CASE WHEN state = 'declared' THEN 'provisioned' ELSE state END, updated_at = ?
    WHERE chain_id = ?`)
    .run(worktreePath, initialBaseCommit, head.stdout.trim().toLowerCase(), provisionedModel, now, String(chainId));
  if (db.prepare('SELECT changes() AS c').get().c === 0 && !existing) {
    db.prepare(`INSERT INTO chain_workspaces (chain_id, project, branch_name, worktree_path, initial_base_commit, current_head, provisioned_model, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'provisioned', ?, ?)`)
      .run(String(chainId), String(projectId).toLowerCase(), branch, worktreePath, initialBaseCommit, head.stdout.trim().toLowerCase(), provisionedModel, now, now);
  }
  return getChainWorkspace(db, chainId);
}

// ── reuse verification ───────────────────────────────────────────────────────

/**
 * Verify ALL of: common git directory identity, canonical repository root,
 * worktree registry entry, exact expected branch ref, recorded chain metadata,
 * HEAD equal to currentHead. Symlinks/junctions and mismatched .git pointers
 * are rejected. ANY mismatch is a hard failure — the caller must never
 * silently re-provision or reset; recovery (prompt 3 of the series) owns what
 * happens next.
 */
export function verifyChainWorkspaceForReuse({ db, projectRoot, chainId, runGit = defaultRunGit }) {
  const failures = [];
  const workspace = getChainWorkspace(db, chainId);
  if (!workspace || !workspace.worktreePath) return { ok: false, failures: ['no recorded chain workspace'] };
  const worktreePath = workspace.worktreePath;
  const expectedPath = chainWorktreePath(projectRoot, chainId);
  if (resolve(worktreePath) !== resolve(expectedPath)) failures.push(`recorded path ${worktreePath} is not the contract path ${expectedPath}`);

  const containment = verifyChainPathContainment(projectRoot, worktreePath);
  if (!containment.ok) failures.push(`path containment: ${containment.reason}`);
  if (!existsSync(worktreePath)) failures.push('worktree directory missing');

  if (failures.length === 0) {
    // Common git dir identity: the worktree must share the canonical repo's
    // object database (this is also what keeps commit verification working —
    // see "commit verification consumers" note below).
    const canonicalGitDir = runGit(projectRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 10_000 });
    const worktreeGitDir = runGit(worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 10_000 });
    if (!canonicalGitDir.ok || !worktreeGitDir.ok) {
      failures.push('git-common-dir unreadable');
    } else if (realpathSync(canonicalGitDir.stdout.trim()) !== realpathSync(worktreeGitDir.stdout.trim())) {
      failures.push(`git common dir mismatch: ${worktreeGitDir.stdout.trim()} != ${canonicalGitDir.stdout.trim()}`);
    }

    const registry = worktreeIsRegistered(projectRoot, worktreePath, runGit);
    if (!registry.known || !registry.registered) failures.push('worktree not registered with git worktree authority');

    const expectedBranch = workspace.branchName;
    const headRef = runGit(worktreePath, ['symbolic-ref', '-q', 'HEAD'], { timeout: 10_000 });
    if (!headRef.ok || headRef.stdout.trim() !== `refs/heads/${expectedBranch}`) {
      failures.push(`HEAD is ${headRef.ok ? headRef.stdout.trim() : 'detached/unreadable'}, expected refs/heads/${expectedBranch}`);
    }

    const head = runGit(worktreePath, ['rev-parse', 'HEAD'], { timeout: 10_000 });
    if (!head.ok) {
      failures.push('HEAD commit unreadable');
    } else if (workspace.currentHead && head.stdout.trim().toLowerCase() !== String(workspace.currentHead).toLowerCase()) {
      failures.push(`HEAD ${head.stdout.trim()} does not equal recorded currentHead ${workspace.currentHead}`);
    }
  }
  return failures.length ? { ok: false, failures } : { ok: true, workspace };
}

// ── carried-state boundary records ───────────────────────────────────────────
//
// currentHead is NOT sufficient identity for a deliberately dirty workspace:
// two states can share a HEAD and differ entirely. At each member boundary we
// persist content-addressed hashes (git object hashes + sha256 manifests) —
// NEVER mtimes. A snapshot failure pauses the chain and preserves the previous
// valid boundary: records are INSERT-only, so failure simply adds nothing.

export function ensureChainBoundarySchema(db) {
  ensureChainWorkspaceSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS chain_member_boundaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id TEXT NOT NULL,
      member_row_id INTEGER NOT NULL,
      head_commit TEXT NOT NULL,
      index_state_hash TEXT NOT NULL,
      worktree_state_hash TEXT NOT NULL,
      untracked_manifest_hash TEXT NOT NULL,
      paths_json TEXT NOT NULL,
      captured_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chain_boundaries_chain
      ON chain_member_boundaries(chain_id, member_row_id, captured_at);
  `);
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * NUL-safe dirty-state census. Uses `git status --porcelain=v1 -z` and
 * content-hashes every modified/untracked file via `git hash-object`.
 */
export function captureChainBoundary({ db, chainId, memberRowId, worktreePath, runGit = defaultRunGit }) {
  ensureChainBoundarySchema(db);
  try {
    const head = runGit(worktreePath, ['rev-parse', 'HEAD'], { timeout: 10_000 });
    if (!head.ok) throw gitError('boundary: HEAD unreadable', head);
    const indexTree = runGit(worktreePath, ['write-tree'], { timeout: 30_000 });
    if (!indexTree.ok) throw gitError('boundary: index write-tree failed', indexTree);

    const status = runGit(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      timeout: 60_000,
      trimOutput: false,
      retainFullOutput: true,
    });
    if (!status.ok) throw gitError('boundary: status failed', status);
    const entries = String(status.stdout).split('\0').filter(Boolean);
    const tracked = [];
    const untracked = [];
    for (const entry of entries) {
      const xy = entry.slice(0, 2);
      const path = entry.slice(3);
      if (!path) continue;
      (xy === '??' ? untracked : tracked).push(path);
    }
    const hashPaths = (paths) => paths.sort().map(p => {
      const full = join(worktreePath, ...p.split('/'));
      if (!existsSync(full)) return `${p}\0deleted`;
      const h = runGit(worktreePath, ['hash-object', '--', p], { timeout: 30_000 });
      if (!h.ok) throw gitError(`boundary: hash-object ${p} failed`, h);
      return `${p}\0${h.stdout.trim()}`;
    }).join('\n');

    const record = {
      chainId: String(chainId),
      memberRowId: Number(memberRowId),
      headCommit: head.stdout.trim().toLowerCase(),
      indexStateHash: indexTree.stdout.trim().toLowerCase(),
      worktreeStateHash: sha256(hashPaths(tracked)),
      untrackedManifestHash: sha256(hashPaths(untracked)),
      paths: { tracked: tracked.sort(), untracked: untracked.sort() },
      capturedAt: nowIso(),
    };
    db.prepare(`INSERT INTO chain_member_boundaries
        (chain_id, member_row_id, head_commit, index_state_hash, worktree_state_hash, untracked_manifest_hash, paths_json, captured_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(record.chainId, record.memberRowId, record.headCommit, record.indexStateHash,
        record.worktreeStateHash, record.untrackedManifestHash, JSON.stringify(record.paths), record.capturedAt);
    return { ok: true, record };
  } catch (err) {
    // INSERT-only: the previous valid boundary is untouched. The caller pauses
    // the chain on this result; it must not proceed on a missing snapshot.
    return { ok: false, error: err.message || String(err), pauseChain: true };
  }
}

export function latestChainBoundary(db, chainId, memberRowId = null) {
  ensureChainBoundarySchema(db);
  const row = memberRowId == null
    ? db.prepare('SELECT * FROM chain_member_boundaries WHERE chain_id = ? ORDER BY id DESC LIMIT 1').get(String(chainId))
    : db.prepare('SELECT * FROM chain_member_boundaries WHERE chain_id = ? AND member_row_id = ? ORDER BY id DESC LIMIT 1').get(String(chainId), Number(memberRowId));
  if (!row) return null;
  return {
    chainId: row.chain_id,
    memberRowId: Number(row.member_row_id),
    headCommit: row.head_commit,
    indexStateHash: row.index_state_hash,
    worktreeStateHash: row.worktree_state_hash,
    untrackedManifestHash: row.untracked_manifest_hash,
    paths: JSON.parse(row.paths_json),
    capturedAt: row.captured_at,
  };
}

// ── commit verification consumers ────────────────────────────────────────────
//
// Consumers that must accept commits on the chain branch while preserving
// same-repository checks (the live failure motivating this: verification
// resolving against the project repo only):
//   - worktree-run-integration.resolveAttributedRunCommit / cat-file probes,
//   - completion-evidence.recordCompletionEvidence,
//   - shipped-work-check (ground-truth commit presence),
//   - terminal-reason git-truth reconciliation,
//   - queue.js commit-verified finalization (run_commit_hash checks).
// All of them resolve commits against the CANONICAL repository. Because the
// chain worktree shares the canonical object database (verified by the
// git-common-dir identity check above), a commit made in the chain worktree is
// immediately visible to every one of them — no consumer changes are needed,
// and the same-repository property is exactly what the common-dir check pins.
// This helper is the explicit probe later phases use:

export function chainCommitIsInProjectRepo({ projectRoot, commitHash, runGit = defaultRunGit }) {
  const sha = String(commitHash || '').trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(sha)) return { ok: false, reason: 'not-a-commit-hash' };
  const probe = runGit(projectRoot, ['cat-file', '-e', `${sha}^{commit}`], { timeout: 10_000 });
  return probe.ok ? { ok: true } : { ok: false, reason: 'commit-not-in-repository' };
}

// ── head advancement ─────────────────────────────────────────────────────────

/**
 * currentHead advances ONLY after the member's commit verification succeeds
 * and before its lease is released — one UPDATE guarded by the lease token, so
 * it is atomic with terminalization from the workspace's perspective. A crash
 * before this ran leaves currentHead at the previous boundary; the next
 * claim's reuse verification then fails loudly (HEAD != currentHead) and
 * recovery — not silent resync — decides. recoverChainHeadAfterCrash is that
 * decision's safe half: it advances currentHead iff the worktree HEAD is a
 * VERIFIED commit that descends from the recorded currentHead.
 */
export function advanceChainHead(db, { chainId, leaseToken, verifiedHead }) {
  ensureChainWorkspaceSchema(db);
  const sha = String(verifiedHead || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) return { ok: false, reason: 'verifiedHead must be a full commit hash' };
  const result = db.prepare('UPDATE chain_workspaces SET current_head = ?, updated_at = ? WHERE chain_id = ? AND lease_token = ?')
    .run(sha, nowIso(), String(chainId), String(leaseToken));
  return Number(result.changes) === 1 ? { ok: true } : { ok: false, reason: 'lease-mismatch' };
}

export function recoverChainHeadAfterCrash({ db, chainId, projectRoot, verifiedCommit, runGit = defaultRunGit }) {
  const workspace = getChainWorkspace(db, chainId);
  if (!workspace?.worktreePath) return { ok: false, reason: 'no-workspace' };
  const head = runGit(workspace.worktreePath, ['rev-parse', 'HEAD'], { timeout: 10_000 });
  if (!head.ok) return { ok: false, reason: 'head-unreadable' };
  const actual = head.stdout.trim().toLowerCase();
  if (String(verifiedCommit).toLowerCase() !== actual) return { ok: false, reason: 'verified-commit-is-not-worktree-head' };
  if (workspace.currentHead) {
    const ancestor = runGit(workspace.worktreePath, ['merge-base', '--is-ancestor', workspace.currentHead, actual], { timeout: 15_000 });
    if (!ancestor.ok) return { ok: false, reason: 'head-does-not-descend-from-recorded-boundary' };
  }
  db.prepare('UPDATE chain_workspaces SET current_head = ?, updated_at = ? WHERE chain_id = ?')
    .run(actual, nowIso(), String(chainId));
  return { ok: true, currentHead: actual };
}

// ── removal ──────────────────────────────────────────────────────────────────

export function removeChainWorktree({ db, projectRoot, chainId, runGit = defaultRunGit }) {
  const workspace = getChainWorkspace(db, chainId);
  if (!workspace?.worktreePath) return { ok: false, reason: 'no-workspace' };
  const status = runGit(workspace.worktreePath, ['status', '--porcelain=v1', '-z'], {
    timeout: 60_000,
    trimOutput: false,
    retainFullOutput: true,
  });
  if (!status.ok) return { ok: false, reason: 'clean-state-unverifiable' };
  if (String(status.stdout).split('\0').filter(Boolean).length > 0) {
    return { ok: false, reason: 'worktree-dirty', detail: 'automatic removal refuses a dirty chain workspace' };
  }
  // WITHOUT --force: a clean, registered worktree removes cleanly; anything
  // surprising fails loudly instead of being bulldozed. No global prune.
  const remove = removeOwnedWorktree({
    projectRoot,
    worktreePath: workspace.worktreePath,
    force: false,
    prune: false,
    ownership: { rowActive: false, rowState: workspace.state, ownerPid: null, ownerProcessStartedAt: null },
    runGit,
    timeout: 60_000,
  });
  if (!remove.ok) return { ok: false, reason: remove.reason || 'worktree-remove-failed', detail: remove.error || remove.reason };
  db.prepare(`UPDATE chain_workspaces SET state = 'removed', worktree_path = NULL, updated_at = ? WHERE chain_id = ?`)
    .run(nowIso(), String(chainId));
  // Branch + commits preserved by contract; record what was preserved.
  return { ok: true, preservedBranch: workspace.branchName, preservedHead: workspace.currentHead };
}

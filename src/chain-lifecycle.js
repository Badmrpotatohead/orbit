// Chain lifecycle contract — #6020 (design prompt 0 of the persistent
// linear-chain workspace feature).
//
// A "chain" is a DECLARED, ordered list of queue rows that will execute in one
// persistent workspace. Declared membership is authoritative: a row is a chain
// member only because it was appended to the chain. The depends_on dependency
// graph is a VALIDATION INPUT, never a membership source — the live graph
// branches and joins (depends_on is comma-separated TEXT), so membership can
// never be derived from it.
//
// This module defines and persists the contract ONLY. It performs no
// provisioning, no worktree operations, and changes no execution behaviour.
//
// Mutation contract (enforced here):
//   chainId, projectId, execution mode : immutable
//   existing member order              : immutable
//   member set                         : append-only while open
//   open -> closed                     : one-way
//
// Integration state is DETECTED, never user-asserted: a chain's work is
// integrated exactly when `git merge-base --is-ancestor orbit/chain-<id>
// <canonicalRef>` holds, regardless of how the merge happened. There is no
// "mark as integrated" API in this module, deliberately.

import { randomUUID } from 'node:crypto';
import { defaultRunGit } from './worktree-run-isolation.js';

// `eligible` is the initial state: declared and structurally valid for
// persistent execution. `invalidated` means an undeclared in-project edge (or
// other structural break) was detected — the workspace, if any, is preserved
// untouched and no later member launches; there is NO silent fallback to
// ephemeral worktrees. `completed_unintegrated` means every member succeeded
// and the chain is closed, but its commits are not yet reachable from the
// canonical branch — it must never be presented as "landed".
export const CHAIN_STATES = Object.freeze([
  'eligible', 'invalidated', 'cancelled', 'completed_unintegrated', 'integrated',
]);
export const CHAIN_MODES = Object.freeze(['persistent_worktree']);

export const CHAIN_BRANCH_PREFIX = 'orbit/chain-';
// git ref components have length limits in practice (path components on
// Windows, ref storage); a UUID chainId is 36 chars, prefix is 12 — cap the
// id portion defensively so a hand-supplied id can never build an invalid ref.
export const CHAIN_ID_MAX_LENGTH = 64;
const CHAIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function nowIso() {
  return new Date().toISOString();
}

export function assertValidChainId(chainId) {
  const id = String(chainId || '').trim();
  if (!id) throw new Error('chainId is required');
  if (id.length > CHAIN_ID_MAX_LENGTH) throw new Error(`chainId exceeds ${CHAIN_ID_MAX_LENGTH} characters`);
  if (!CHAIN_ID_RE.test(id)) {
    throw new Error(`chainId "${id}" contains characters that cannot form a git branch name (allowed: alphanumerics, dot, underscore, hyphen)`);
  }
  if (id.includes('..') || id.endsWith('.lock') || id.endsWith('.')) {
    throw new Error(`chainId "${id}" would form an invalid git ref`);
  }
  return id;
}

export function chainBranchName(chainId) {
  return `${CHAIN_BRANCH_PREFIX}${assertValidChainId(chainId)}`;
}

// ── schema (additive only) ───────────────────────────────────────────────────

export function ensureChainLifecycleSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chain_lifecycle (
      chain_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('persistent_worktree')),
      state TEXT NOT NULL DEFAULT 'eligible'
        CHECK (state IN ('eligible','invalidated','cancelled','completed_unintegrated','integrated')),
      chain_version INTEGER NOT NULL DEFAULT 1,
      open INTEGER NOT NULL DEFAULT 1,
      declared_by TEXT,
      invalidation_reason TEXT,
      created_at TEXT NOT NULL,
      closed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS chain_members (
      chain_id TEXT NOT NULL REFERENCES chain_lifecycle(chain_id),
      position INTEGER NOT NULL,
      member_row_id INTEGER NOT NULL,
      added_at TEXT NOT NULL,
      PRIMARY KEY (chain_id, position)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chain_members_row
      ON chain_members(member_row_id);
    CREATE INDEX IF NOT EXISTS idx_chain_lifecycle_project
      ON chain_lifecycle(project, state);
  `);
}

// ── record access ────────────────────────────────────────────────────────────

export function getChain(db, chainId) {
  ensureChainLifecycleSchema(db);
  const row = db.prepare('SELECT * FROM chain_lifecycle WHERE chain_id = ?').get(String(chainId));
  if (!row) return null;
  const members = db.prepare(
    'SELECT position, member_row_id, added_at FROM chain_members WHERE chain_id = ? ORDER BY position ASC',
  ).all(String(chainId));
  return {
    chainId: row.chain_id,
    projectId: row.project,
    mode: row.mode,
    state: row.state,
    chainVersion: Number(row.chain_version),
    open: row.open === 1,
    declaredBy: row.declared_by || null,
    invalidationReason: row.invalidation_reason || null,
    createdAt: row.created_at,
    closedAt: row.closed_at || null,
    orderedMemberIds: members.map(m => Number(m.member_row_id)),
  };
}

export function chainForMemberRow(db, memberRowId) {
  ensureChainLifecycleSchema(db);
  const hit = db.prepare('SELECT chain_id FROM chain_members WHERE member_row_id = ?').get(Number(memberRowId));
  return hit ? getChain(db, hit.chain_id) : null;
}

function withImmediateTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

// ── creation API ─────────────────────────────────────────────────────────────
//
// A chain is a durable record created by an explicit operation — never
// implicitly by a queue parameter and never by a project setting. The project
// setting (see chainWorkspacePermitted) governs AVAILABILITY only.

export function createChain(db, {
  projectId,
  mode = 'persistent_worktree',
  open = true,
  declaredBy = null,
  chainId = null,
  initialMemberRowIds = [],
} = {}) {
  ensureChainLifecycleSchema(db);
  const project = String(projectId || '').trim().toLowerCase();
  if (!project) throw new Error('createChain: projectId is required');
  if (!CHAIN_MODES.includes(mode)) throw new Error(`createChain: mode must be one of ${CHAIN_MODES.join('|')}`);
  const id = assertValidChainId(chainId || randomUUID());
  const members = (Array.isArray(initialMemberRowIds) ? initialMemberRowIds : []).map(Number);
  if (members.some(m => !Number.isInteger(m) || m <= 0)) throw new Error('createChain: member row ids must be positive integers');
  if (new Set(members).size !== members.length) throw new Error('createChain: duplicate member row ids');
  const now = nowIso();
  withImmediateTransaction(db, () => {
    db.prepare(`INSERT INTO chain_lifecycle (chain_id, project, mode, state, chain_version, open, declared_by, created_at)
      VALUES (?, ?, ?, 'eligible', 1, ?, ?, ?)`)
      .run(id, project, mode, open ? 1 : 0, declaredBy == null ? null : String(declaredBy), now);
    members.forEach((rowId, index) => {
      db.prepare('INSERT INTO chain_members (chain_id, position, member_row_id, added_at) VALUES (?, ?, ?, ?)')
        .run(id, index + 1, rowId, now);
    });
  });
  return id;
}

// ── mutation API ─────────────────────────────────────────────────────────────

/**
 * Append exactly one tail member (or, via appendChainMembers, a declared
 * ordered suffix) in one atomic operation. Fails if the chain is closed, if
 * the row already belongs to a chain, or — when the caller supplies the row's
 * declared in-project dependencies — if the new member points anywhere except
 * the current tail. Every successful append increments chainVersion, which
 * later phases re-verify against at each member's provisioning.
 *
 * `memberDeps`, when provided, is the list of member row ids the new row's
 * declared in-project dependencies resolve to. Passing it lets the append
 * enforce tail-only linkage without this module owning dependency parsing.
 */
export function appendChainMember(db, chainId, memberRowId, { dependsOnPrevious = true, memberDeps = null } = {}) {
  ensureChainLifecycleSchema(db);
  const id = String(chainId || '').trim();
  const rowId = Number(memberRowId);
  if (!Number.isInteger(rowId) || rowId <= 0) throw new Error('appendChainMember: memberRowId must be a positive integer');
  return withImmediateTransaction(db, () => {
    const chain = db.prepare('SELECT * FROM chain_lifecycle WHERE chain_id = ?').get(id);
    if (!chain) throw new Error(`appendChainMember: unknown chain ${id}`);
    if (chain.open !== 1) throw new Error(`appendChainMember: chain ${id} is closed; the member set is append-only while open and closed is final`);
    if (!['eligible'].includes(chain.state)) {
      throw new Error(`appendChainMember: chain ${id} is ${chain.state}; only an eligible chain accepts members`);
    }
    const existing = db.prepare('SELECT chain_id FROM chain_members WHERE member_row_id = ?').get(rowId);
    if (existing) throw new Error(`appendChainMember: row ${rowId} already belongs to chain ${existing.chain_id}`);
    const tail = db.prepare('SELECT position, member_row_id FROM chain_members WHERE chain_id = ? ORDER BY position DESC LIMIT 1').get(id);
    if (Array.isArray(memberDeps)) {
      const deps = memberDeps.map(Number);
      if (tail && dependsOnPrevious) {
        const pointsOnlyAtTail = deps.length === 1 && deps[0] === Number(tail.member_row_id);
        if (!pointsOnlyAtTail) {
          throw new Error(`appendChainMember: row ${rowId} must depend on exactly the current tail (row ${tail.member_row_id}); declared in-project deps: [${deps.join(', ')}]`);
        }
      } else if (!tail && deps.length > 0) {
        throw new Error(`appendChainMember: first member of chain ${id} must have no in-project dependencies; declared: [${deps.join(', ')}]`);
      }
    }
    const position = tail ? Number(tail.position) + 1 : 1;
    db.prepare('INSERT INTO chain_members (chain_id, position, member_row_id, added_at) VALUES (?, ?, ?, ?)')
      .run(id, position, rowId, nowIso());
    db.prepare('UPDATE chain_lifecycle SET chain_version = chain_version + 1 WHERE chain_id = ?').run(id);
    return { position, chainVersion: Number(chain.chain_version) + 1 };
  });
}

/** Atomic ordered-suffix append: all members land, in order, or none do. */
export function appendChainMembers(db, chainId, memberRowIds, opts = {}) {
  const rows = Array.isArray(memberRowIds) ? memberRowIds : [];
  if (!rows.length) throw new Error('appendChainMembers: at least one member row id is required');
  return withImmediateTransaction(db, () => {
    let last = null;
    // Nested BEGIN would throw; appendChainMember detects the open transaction.
    for (const rowId of rows) last = _appendInOpenTransaction(db, chainId, rowId, opts);
    return last;
  });
}

function _appendInOpenTransaction(db, chainId, memberRowId, opts) {
  // Same body as appendChainMember minus transaction management.
  const id = String(chainId || '').trim();
  const rowId = Number(memberRowId);
  if (!Number.isInteger(rowId) || rowId <= 0) throw new Error('appendChainMember: memberRowId must be a positive integer');
  const chain = db.prepare('SELECT * FROM chain_lifecycle WHERE chain_id = ?').get(id);
  if (!chain) throw new Error(`appendChainMember: unknown chain ${id}`);
  if (chain.open !== 1) throw new Error(`appendChainMember: chain ${id} is closed; the member set is append-only while open and closed is final`);
  if (chain.state !== 'eligible') throw new Error(`appendChainMember: chain ${id} is ${chain.state}; only an eligible chain accepts members`);
  const existing = db.prepare('SELECT chain_id FROM chain_members WHERE member_row_id = ?').get(rowId);
  if (existing) throw new Error(`appendChainMember: row ${rowId} already belongs to chain ${existing.chain_id}`);
  const tail = db.prepare('SELECT position, member_row_id FROM chain_members WHERE chain_id = ? ORDER BY position DESC LIMIT 1').get(id);
  const position = tail ? Number(tail.position) + 1 : 1;
  db.prepare('INSERT INTO chain_members (chain_id, position, member_row_id, added_at) VALUES (?, ?, ?, ?)')
    .run(id, position, rowId, nowIso());
  db.prepare('UPDATE chain_lifecycle SET chain_version = chain_version + 1 WHERE chain_id = ?').run(id);
  return { position, chainVersion: Number(chain.chain_version) + 1 };
}

export function closeChain(db, chainId) {
  ensureChainLifecycleSchema(db);
  const id = String(chainId || '').trim();
  return withImmediateTransaction(db, () => {
    const chain = db.prepare('SELECT open, chain_version FROM chain_lifecycle WHERE chain_id = ?').get(id);
    if (!chain) throw new Error(`closeChain: unknown chain ${id}`);
    if (chain.open !== 1) return { alreadyClosed: true, chainVersion: Number(chain.chain_version) };
    db.prepare('UPDATE chain_lifecycle SET open = 0, closed_at = ?, chain_version = chain_version + 1 WHERE chain_id = ?')
      .run(nowIso(), id);
    return { alreadyClosed: false, chainVersion: Number(chain.chain_version) + 1 };
  });
}

/**
 * eligible -> invalidated, one-way. Records the exact offending edge so
 * recovery can surface it. Everything else — the workspace, the members, the
 * carried state — is deliberately left untouched by this transition; later
 * phases must refuse to launch further members and must NOT fall back to
 * ephemeral worktrees (that would strand carried state in a tree nothing will
 * read again).
 */
export function invalidateChain(db, chainId, { reason, offendingEdge = null } = {}) {
  ensureChainLifecycleSchema(db);
  const id = String(chainId || '').trim();
  const detail = [String(reason || 'dependency structure changed'), offendingEdge ? `offending edge: ${offendingEdge}` : null]
    .filter(Boolean).join(' — ');
  return withImmediateTransaction(db, () => {
    const chain = db.prepare('SELECT state FROM chain_lifecycle WHERE chain_id = ?').get(id);
    if (!chain) throw new Error(`invalidateChain: unknown chain ${id}`);
    if (chain.state !== 'eligible') return { state: chain.state, changed: false };
    db.prepare(`UPDATE chain_lifecycle SET state = 'invalidated', invalidation_reason = ?, chain_version = chain_version + 1 WHERE chain_id = ?`)
      .run(detail, id);
    return { state: 'invalidated', changed: true, reason: detail };
  });
}

export function cancelChain(db, chainId) {
  ensureChainLifecycleSchema(db);
  const id = String(chainId || '').trim();
  return withImmediateTransaction(db, () => {
    const chain = db.prepare('SELECT state FROM chain_lifecycle WHERE chain_id = ?').get(id);
    if (!chain) throw new Error(`cancelChain: unknown chain ${id}`);
    if (['integrated', 'completed_unintegrated'].includes(chain.state)) {
      throw new Error(`cancelChain: chain ${id} already completed (${chain.state})`);
    }
    if (chain.state === 'cancelled') return { state: 'cancelled', changed: false };
    db.prepare(`UPDATE chain_lifecycle SET state = 'cancelled', open = 0, closed_at = COALESCE(closed_at, ?), chain_version = chain_version + 1 WHERE chain_id = ?`)
      .run(nowIso(), id);
    return { state: 'cancelled', changed: true };
  });
}

// ── validation: declared membership vs the live graph ────────────────────────
//
// Persistent execution is valid only when ALL hold:
//   1. every declared member forms one linear in-project path,
//   2. every dependency edge among declared members matches declared order
//      (each member's in-project declared deps = exactly its predecessor),
//   3. no undeclared row creates an in-project edge into or out of any
//      declared member.
//
// The edge resolver is injected so this module never owns depends_on parsing.
// It receives the db and must return, for the whole project, an array of
// directed edges { fromRowId, toRowId } meaning "fromRowId depends on
// toRowId", restricted to in-project edges.

export function validateChainGraph(db, chainId, { resolveInProjectEdges }) {
  if (typeof resolveInProjectEdges !== 'function') throw new Error('validateChainGraph: resolveInProjectEdges is required');
  const chain = getChain(db, chainId);
  if (!chain) throw new Error(`validateChainGraph: unknown chain ${chainId}`);
  const members = chain.orderedMemberIds;
  const memberSet = new Set(members);
  const edges = resolveInProjectEdges(db, chain.projectId) || [];

  // Rule 3 first: an undeclared edge must not vanish merely because it falls
  // outside the declared set — it is precisely the case we must catch.
  for (const edge of edges) {
    const from = Number(edge.fromRowId);
    const to = Number(edge.toRowId);
    const fromDeclared = memberSet.has(from);
    const toDeclared = memberSet.has(to);
    if (fromDeclared !== toDeclared) {
      return {
        ok: false,
        reason: 'undeclared-attachment',
        offendingEdge: `row ${from} -> row ${to} (${fromDeclared ? 'declared member depends on undeclared row' : 'undeclared row depends on declared member'})`,
      };
    }
  }

  // Rules 1+2: among declared members the edge set must be exactly the
  // declared successive pairs.
  const declaredPairs = new Set();
  for (let i = 1; i < members.length; i += 1) declaredPairs.add(`${members[i]}->${members[i - 1]}`);
  const internal = edges.filter(e => memberSet.has(Number(e.fromRowId)) && memberSet.has(Number(e.toRowId)));
  for (const edge of internal) {
    const key = `${Number(edge.fromRowId)}->${Number(edge.toRowId)}`;
    if (!declaredPairs.has(key)) {
      return { ok: false, reason: 'order-mismatch', offendingEdge: `row ${edge.fromRowId} -> row ${edge.toRowId} does not match the declared member order` };
    }
    declaredPairs.delete(key);
  }
  if (declaredPairs.size > 0) {
    const [missing] = declaredPairs;
    return { ok: false, reason: 'missing-declared-edge', offendingEdge: `declared successive pair ${missing.replace('->', ' -> ')} has no dependency edge` };
  }
  return { ok: true };
}

/**
 * Default in-project edge resolver against the live prompts table. An edge
 * exists when a prompt row's depends_on names another row of the SAME project
 * by prompt number. Cross-project deps are excluded here by construction —
 * they are handled (rejected for persistent mode) by eligibility in phase 1.
 */
export function resolvePromptTableInProjectEdges(db, projectId) {
  const project = String(projectId || '').trim().toLowerCase();
  const rows = db.prepare(
    `SELECT id, prompt_number, depends_on FROM prompts WHERE lower(project) = ? AND depends_on IS NOT NULL AND TRIM(depends_on) <> ''`,
  ).all(project);
  const byNumber = new Map();
  for (const row of db.prepare(`SELECT id, prompt_number FROM prompts WHERE lower(project) = ?`).all(project)) {
    if (row.prompt_number != null) byNumber.set(String(row.prompt_number).toLowerCase(), Number(row.id));
  }
  const edges = [];
  for (const row of rows) {
    for (const raw of String(row.depends_on).split(',')) {
      const token = raw.trim().toLowerCase();
      if (!token) continue;
      let number = token;
      if (token.includes('#')) {
        const [depProject, depNumber] = token.split('#').map(s => s.trim());
        if (depProject && depProject !== project) continue; // cross-project: not an in-project edge
        number = depNumber;
      }
      const target = byNumber.get(number);
      if (target != null && target !== Number(row.id)) edges.push({ fromRowId: Number(row.id), toRowId: target });
    }
  }
  return edges;
}

// ── completion and integration ───────────────────────────────────────────────

/**
 * Chain completion requires the chain to be CLOSED and every declared member
 * to have finished successfully. An open chain may still gain members, so it
 * never reports complete no matter what its members look like — verification
 * case 6 of the contract.
 *
 * `memberStatuses` maps member row id -> { terminal: boolean, succeeded: boolean }.
 */
export function deriveChainCompletion(chain, memberStatuses) {
  if (!chain) throw new Error('deriveChainCompletion: chain record is required');
  if (chain.open) return { complete: false, reason: 'chain-open' };
  if (['cancelled', 'invalidated'].includes(chain.state)) return { complete: false, reason: chain.state };
  for (const rowId of chain.orderedMemberIds) {
    const status = memberStatuses instanceof Map ? memberStatuses.get(rowId) : memberStatuses?.[rowId];
    if (!status?.terminal) return { complete: false, reason: `member-${rowId}-not-terminal` };
    if (!status?.succeeded) return { complete: false, reason: `member-${rowId}-did-not-succeed` };
  }
  return { complete: true };
}

/**
 * DETECTED integration state. True the moment the chain branch's tip is an
 * ancestor of the canonical branch — via Orbit's merge, a PR, someone else's
 * merge, a rebase — and false again is impossible without history rewrite.
 * There is deliberately no assertion path: a manual "mark as integrated"
 * control would only move the lying from Orbit to the user.
 */
export function detectChainIntegration({ projectRoot, chainId, canonicalRef, runGit = defaultRunGit }) {
  const branch = chainBranchName(chainId);
  const exists = runGit(projectRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { timeout: 10_000 });
  if (!exists.ok) return { integrated: false, branch, branchExists: false };
  const ancestor = runGit(projectRoot, ['merge-base', '--is-ancestor', branch, String(canonicalRef)], { timeout: 15_000 });
  return { integrated: ancestor.ok, branch, branchExists: true };
}

/**
 * Reconcile a closed chain's stored state with detected reality. Only moves
 * eligible -> completed_unintegrated -> integrated (in either order of
 * discovery); never un-integrates, never overrides invalidated/cancelled.
 */
export function reconcileChainCompletionState(db, chainId, { memberStatuses, integrationProbe }) {
  const chain = getChain(db, chainId);
  if (!chain) throw new Error(`reconcileChainCompletionState: unknown chain ${chainId}`);
  if (['invalidated', 'cancelled', 'integrated'].includes(chain.state)) return { state: chain.state, changed: false };
  const completion = deriveChainCompletion(chain, memberStatuses);
  if (!completion.complete) return { state: chain.state, changed: false, reason: completion.reason };
  const probe = integrationProbe();
  const target = probe?.integrated ? 'integrated' : 'completed_unintegrated';
  if (chain.state === target) return { state: target, changed: false, branch: probe?.branch };
  withImmediateTransaction(db, () => {
    db.prepare('UPDATE chain_lifecycle SET state = ?, chain_version = chain_version + 1 WHERE chain_id = ?').run(target, String(chainId));
  });
  return { state: target, changed: true, branch: probe?.branch ?? chainBranchName(chainId) };
}

// ── project setting: availability only ───────────────────────────────────────
//
// IMPORTANT (verified against normalizeWorktreeConfig in
// worktree-isolation-contracts.js): the worktree config normalizer strips
// unknown keys from its frozen return value, so the availability flag MUST be
// read from the RAW project entry, never from the normalized worktree config.
// Enabling this setting creates no chains — a chain exists only via
// createChain.

export function chainWorkspacePermitted(projectEntry) {
  // #6026 live-smoke finding: settings.worktree is a MANAGED scaffold block —
  // the config writer re-normalizes it through normalizeWorktreeConfig, which
  // strips unknown keys, so a chainWorkspace flag inside it never persists.
  // The canonical location is the UNMANAGED top-level settings.chainWorkspace;
  // the worktree-nested form is still honored if it ever survives.
  return projectEntry?.settings?.chainWorkspace === true
    || projectEntry?.settings?.worktree?.chainWorkspace === true;
}

// ── export / import ──────────────────────────────────────────────────────────
//
// Round-trips member ORDER and PROJECT identity, not only the chainId.

export function exportChain(db, chainId) {
  const chain = getChain(db, chainId);
  if (!chain) throw new Error(`exportChain: unknown chain ${chainId}`);
  return {
    version: 1,
    chainId: chain.chainId,
    projectId: chain.projectId,
    mode: chain.mode,
    state: chain.state,
    chainVersion: chain.chainVersion,
    open: chain.open,
    declaredBy: chain.declaredBy,
    invalidationReason: chain.invalidationReason,
    createdAt: chain.createdAt,
    closedAt: chain.closedAt,
    orderedMemberIds: [...chain.orderedMemberIds],
  };
}

export function importChain(db, payload) {
  if (!payload || payload.version !== 1) throw new Error('importChain: unsupported payload');
  const id = assertValidChainId(payload.chainId);
  if (!CHAIN_MODES.includes(payload.mode)) throw new Error(`importChain: invalid mode ${payload.mode}`);
  if (!CHAIN_STATES.includes(payload.state)) throw new Error(`importChain: invalid state ${payload.state}`);
  const project = String(payload.projectId || '').trim().toLowerCase();
  if (!project) throw new Error('importChain: projectId is required');
  ensureChainLifecycleSchema(db);
  withImmediateTransaction(db, () => {
    if (db.prepare('SELECT 1 FROM chain_lifecycle WHERE chain_id = ?').get(id)) {
      throw new Error(`importChain: chain ${id} already exists`);
    }
    db.prepare(`INSERT INTO chain_lifecycle (chain_id, project, mode, state, chain_version, open, declared_by, invalidation_reason, created_at, closed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, project, payload.mode, payload.state, Number(payload.chainVersion) || 1,
        payload.open ? 1 : 0, payload.declaredBy ?? null, payload.invalidationReason ?? null,
        payload.createdAt || nowIso(), payload.closedAt ?? null);
    (payload.orderedMemberIds || []).forEach((rowId, index) => {
      db.prepare('INSERT INTO chain_members (chain_id, position, member_row_id, added_at) VALUES (?, ?, ?, ?)')
        .run(id, index + 1, Number(rowId), nowIso());
    });
  });
  return getChain(db, id);
}

// #6021 — linear-chain eligibility, shared dependency-graph primitive, and the
// atomic member claim/lease for persistent chain workspaces.
//
// The dependency graph (prompts.depends_on) BRANCHES AND JOINS — it is a
// general DAG-with-possible-cycles, never assumed linear. This module owns:
//
//   evaluatePreApprovalClosure   — the shared ITERATIVE traversal that
//                                  queue.js's isPromptChainPreApproved and the
//                                  queue/all worker's inline copy both delegate
//                                  to (identity concerns stay out of it),
//   resolvePromptDependencyComponent — full in-project component of a row with
//                                  both degree measures + attachment
//                                  diagnostics, bounded and non-throwing,
//   evaluateChainLinearEligibility — persistent-mode eligibility over a
//                                  DECLARED chain (rejection is normal and
//                                  always names the failing condition),
//   chain workspace record + lease — and the single-transaction claim that
//                                  couples row claim and lease acquisition so
//                                  two dispatchers can never each win one side.
//
// Stale-lease recovery requires BOTH a non-live holder process AND a settled
// row state. Age alone is never sufficient: a row marked active may still own
// a living process across a server restart, which is what bootId and
// processIdentity distinguish.

import { randomUUID } from 'node:crypto';
import { ensureChainLifecycleSchema, getChain } from './chain-lifecycle.js';

export const DEFAULT_COMPONENT_MAX_NODES = 500;
export const DEFAULT_COMPONENT_MAX_EDGES = 2_000;

export const CHAIN_WORKSPACE_STATES = Object.freeze([
  'declared', 'provisioned', 'active', 'quarantined', 'removed',
]);
export const CHAIN_LEASE_KINDS = Object.freeze(['run', 'manual-inspection']);

const CHAIN_WORKSPACE_COLUMNS = Object.freeze([
  'chain_id', 'project', 'mode', 'worktree_path', 'branch_name', 'initial_base_commit',
  'current_head', 'provisioned_model', 'state', 'lease_holder_row_id', 'lease_token',
  'lease_kind', 'lease_acquired_at', 'lease_heartbeat_at', 'lease_process_identity',
  'lease_boot_id', 'created_at', 'updated_at',
]);

function nowIso() {
  return new Date().toISOString();
}

// ── shared pre-approval traversal (iterative; no recursion depth dependence) ──
//
// Shared authority traversal contract:
//   - ANY revisit of an already-visited key returns false — including a
//     diamond join onto an approved dependency,
//   - failed/rejected/cancelled/superseded (or fuzzy fail/reject) → false,
//   - only the required durable-authority resolver may prune dependencies;
//     status and pre_approved alone fail closed,
//   - otherwise: no deps → false; a missing or project-mismatched dep → false.
// Traversal order cannot change the result (any false is global, gate-true
// only prunes expansion).

export function evaluatePreApprovalClosure(entry, {
  visited = new Set(),
  loadDependency,
  dependencyLabels,
  isApproved = null,
  maxNodes = DEFAULT_COMPONENT_MAX_NODES,
} = {}) {
  if (typeof loadDependency !== 'function' || typeof dependencyLabels !== 'function') {
    throw new Error('evaluatePreApprovalClosure: loadDependency and dependencyLabels are required');
  }
  if (!entry) return false;
  const stack = [entry];
  let processed = 0;
  while (stack.length) {
    if (processed >= maxNodes) return false; // malformed/imported graph: bounded, never an unbounded db walk
    const node = stack.pop();
    processed += 1;
    if (!node) return false;
    const key = `${node.project}:${node.prompt_number || node.id}`;
    if (visited.has(key)) return false;
    visited.add(key);
    const status = String(node.status || '').toLowerCase();
    if (['failed', 'rejected', 'cancelled', 'superseded'].includes(status) || status.includes('fail') || status.includes('reject')) {
      return false;
    }
    if (typeof isApproved !== 'function') return false;
    if (isApproved(node) === true) continue;
    const labels = dependencyLabels(node) || [];
    if (labels.length === 0) return false;
    for (const label of labels) {
      if (label == null || label === '') continue;
      const dependency = loadDependency(node.project, label);
      if (!dependency || dependency.project !== node.project) return false;
      stack.push(dependency);
    }
  }
  return true;
}

// ── dependency-token parsing (matches queue.js storage conventions) ──────────
//
// depends_on is comma-separated TEXT; tokens are "1234" (own project) or
// "slug#1234" (explicit project). This module only needs resolution, not the
// strict validation queue.js applies at write time.

export function parseDependencyTokens(raw) {
  return String(raw || '').split(',')
    .map(token => token.trim().replace(/^#/, '').toLowerCase())
    .filter(Boolean)
    .map(token => {
      const hash = token.indexOf('#');
      if (hash === -1) return { project: null, number: token };
      return {
        project: token.slice(0, hash).trim() || null,
        number: token.slice(hash + 1).trim(),
      };
    })
    .filter(ref => ref.number);
}

// ── full-component resolution ────────────────────────────────────────────────

/**
 * Resolve the full IN-PROJECT dependency component containing `rowId`, plus
 * cross-project attachment diagnostics. Iterative BFS over a reverse/forward
 * adjacency index built from one indexed scan; explicit node/edge bounds; a
 * cycle produces a stable diagnostic, never a throw; the read is wrapped in a
 * transaction when the connection is not already inside one.
 *
 * Returns:
 * {
 *   ok, truncated,
 *   nodes: [{ id, promptNumber, status, project }],
 *   edges: [{ fromRowId, toRowId }],          // from DEPENDS ON to
 *   degrees: Map<rowId, { inProjectPredecessors, inProjectSuccessors }>,
 *   cycle: null | { path: [rowId...] },
 *   crossProjectEdges: [{ rowId, token }],    // any member edge leaving the project
 *   declared: null | {                        // when declaredMemberIds given
 *     degrees: Map<rowId, { declaredPredecessors, declaredSuccessors }>,
 *     externalAttachments: [{ fromRowId, toRowId, direction }],
 *   },
 * }
 */
export function resolvePromptDependencyComponent(db, rowId, {
  maxNodes = DEFAULT_COMPONENT_MAX_NODES,
  maxEdges = DEFAULT_COMPONENT_MAX_EDGES,
  declaredMemberIds = null,
} = {}) {
  const rootId = Number(rowId);
  if (!Number.isInteger(rootId) || rootId <= 0) throw new Error('resolvePromptDependencyComponent: rowId must be a positive integer');

  let beganTransaction = false;
  try { db.exec('BEGIN'); beganTransaction = true; } catch { /* already inside a transaction: reads stay consistent with it */ }
  try {
    const root = db.prepare('SELECT id, project, prompt_number, status, depends_on FROM prompts WHERE id = ?').get(rootId);
    if (!root) return { ok: false, reason: 'row-not-found', nodes: [], edges: [], degrees: new Map(), cycle: null, crossProjectEdges: [], declared: null, truncated: false };
    const project = String(root.project || '').trim();

    // One indexed scan builds the whole project's adjacency; BFS then walks it
    // in memory, so a malformed graph can never become an unbounded db walk.
    const projectRows = db.prepare(
      'SELECT id, project, prompt_number, status, depends_on FROM prompts WHERE project = ?',
    ).all(project);
    const byId = new Map(projectRows.map(r => [Number(r.id), r]));
    const byNumber = new Map();
    for (const r of projectRows) {
      const key = String(r.prompt_number ?? '').toLowerCase();
      if (key && !byNumber.has(key)) byNumber.set(key, Number(r.id));
    }

    const forward = new Map();  // id -> Set of ids it DEPENDS ON
    const reverse = new Map();  // id -> Set of ids that depend on it
    const crossProjectEdges = [];
    const ownProjectLower = project.toLowerCase();
    for (const r of projectRows) {
      const from = Number(r.id);
      for (const ref of parseDependencyTokens(r.depends_on)) {
        if (ref.project && ref.project !== ownProjectLower) {
          crossProjectEdges.push({ rowId: from, token: `${ref.project}#${ref.number}` });
          continue;
        }
        const to = byNumber.get(ref.number);
        if (to == null || to === from) continue;
        if (!forward.has(from)) forward.set(from, new Set());
        if (!reverse.has(to)) reverse.set(to, new Set());
        forward.get(from).add(to);
        reverse.get(to).add(from);
      }
    }
    // Inbound cross-project edges: rows of OTHER projects naming this project.
    const inboundCross = db.prepare(
      `SELECT id, project, depends_on FROM prompts WHERE project <> ? AND depends_on LIKE '%#%'`,
    ).all(project);
    const memberNumbers = new Set(projectRows.map(r => String(r.prompt_number ?? '').toLowerCase()).filter(Boolean));
    for (const r of inboundCross) {
      for (const ref of parseDependencyTokens(r.depends_on)) {
        if (ref.project === ownProjectLower && memberNumbers.has(ref.number)) {
          crossProjectEdges.push({ rowId: byNumber.get(ref.number), token: `${String(r.project).toLowerCase()}#row${r.id}`, inbound: true });
        }
      }
    }

    // Bounded BFS over the undirected component.
    const componentIds = new Set([rootId]);
    const queue = [rootId];
    let truncated = false;
    while (queue.length) {
      const current = queue.shift();
      const neighbors = [...(forward.get(current) || []), ...(reverse.get(current) || [])];
      for (const next of neighbors) {
        if (componentIds.has(next)) continue;
        if (componentIds.size >= maxNodes) { truncated = true; break; }
        componentIds.add(next);
        queue.push(next);
      }
      if (truncated) break;
    }

    const edges = [];
    for (const id of componentIds) {
      for (const to of forward.get(id) || []) {
        if (!componentIds.has(to)) continue;
        edges.push({ fromRowId: id, toRowId: to });
        if (edges.length >= maxEdges) { truncated = true; break; }
      }
      if (truncated && edges.length >= maxEdges) break;
    }

    const degrees = new Map();
    for (const id of componentIds) {
      degrees.set(id, {
        inProjectPredecessors: [...(forward.get(id) || [])].filter(x => componentIds.has(x)).length,
        inProjectSuccessors: [...(reverse.get(id) || [])].filter(x => componentIds.has(x)).length,
      });
    }

    // Cycle detection: iterative three-color DFS over forward edges within the
    // component. Diagnostic path, never a throw.
    let cycle = null;
    const color = new Map(); // 0 unseen, 1 in-stack, 2 done
    for (const start of componentIds) {
      if (cycle || color.get(start)) continue;
      const dfs = [{ id: start, iter: [...(forward.get(start) || [])].filter(x => componentIds.has(x)), index: 0 }];
      color.set(start, 1);
      const pathStack = [start];
      while (dfs.length && !cycle) {
        const frame = dfs[dfs.length - 1];
        if (frame.index >= frame.iter.length) {
          color.set(frame.id, 2);
          dfs.pop(); pathStack.pop();
          continue;
        }
        const next = frame.iter[frame.index++];
        const c = color.get(next) || 0;
        if (c === 1) {
          const at = pathStack.indexOf(next);
          cycle = { path: pathStack.slice(at).concat(next) };
        } else if (c === 0) {
          color.set(next, 1);
          pathStack.push(next);
          dfs.push({ id: next, iter: [...(forward.get(next) || [])].filter(x => componentIds.has(x)), index: 0 });
        }
      }
    }

    // Declared-membership overlay: BOTH degree measures plus attachment
    // diagnostics. An undeclared edge must not vanish merely because it falls
    // outside the declared set.
    let declared = null;
    if (Array.isArray(declaredMemberIds)) {
      const declaredSet = new Set(declaredMemberIds.map(Number));
      const declaredDegrees = new Map();
      for (const id of declaredSet) {
        declaredDegrees.set(id, {
          declaredPredecessors: [...(forward.get(id) || [])].filter(x => declaredSet.has(x)).length,
          declaredSuccessors: [...(reverse.get(id) || [])].filter(x => declaredSet.has(x)).length,
        });
      }
      const externalAttachments = [];
      for (const [from, tos] of forward) {
        for (const to of tos) {
          const fromDeclared = declaredSet.has(from);
          const toDeclared = declaredSet.has(to);
          if (fromDeclared !== toDeclared) {
            externalAttachments.push({ fromRowId: from, toRowId: to, direction: fromDeclared ? 'out-of-declared' : 'into-declared' });
          }
        }
      }
      declared = { degrees: declaredDegrees, externalAttachments };
    }

    const nodes = [...componentIds].map(id => {
      const r = byId.get(id);
      return { id, promptNumber: r?.prompt_number ?? null, status: r?.status ?? null, project };
    });
    return { ok: true, truncated, nodes, edges, degrees, cycle, crossProjectEdges, declared };
  } finally {
    if (beganTransaction) { try { db.exec('COMMIT'); } catch { /* read-only */ } }
  }
}

// ── persistent-mode eligibility ──────────────────────────────────────────────
//
// Rejection is NORMAL, not an error path: the result names the specific
// failing condition so the caller can log it. Re-verified at every member's
// provisioning against chainVersion.

export function evaluateChainLinearEligibility(db, chainId, {
  requestedModel = null,
  maxNodes = DEFAULT_COMPONENT_MAX_NODES,
  maxEdges = DEFAULT_COMPONENT_MAX_EDGES,
} = {}) {
  const chain = getChain(db, chainId);
  if (!chain) return { eligible: false, condition: 'unknown-chain' };
  if (chain.state !== 'eligible') return { eligible: false, condition: `chain-state-${chain.state}`, chainVersion: chain.chainVersion };
  const members = chain.orderedMemberIds;
  if (!members.length) return { eligible: false, condition: 'empty-chain', chainVersion: chain.chainVersion };

  const memberRows = members.map(id => db.prepare('SELECT id, project, prompt_number, status FROM prompts WHERE id = ?').get(Number(id)));
  const missing = members.filter((id, i) => !memberRows[i]);
  if (missing.length) return { eligible: false, condition: 'member-row-missing', detail: `rows: ${missing.join(', ')}`, chainVersion: chain.chainVersion };
  const projects = new Set(memberRows.map(r => String(r.project || '').toLowerCase()));
  if (projects.size > 1) return { eligible: false, condition: 'cross-project-membership', detail: [...projects].join(', '), chainVersion: chain.chainVersion };

  const component = resolvePromptDependencyComponent(db, members[0], { maxNodes, maxEdges, declaredMemberIds: members });
  if (!component.ok) return { eligible: false, condition: component.reason || 'component-unresolvable', chainVersion: chain.chainVersion };
  if (component.truncated) return { eligible: false, condition: 'component-truncated', detail: `bounds: ${maxNodes} nodes / ${maxEdges} edges`, chainVersion: chain.chainVersion };
  if (component.cycle) {
    return { eligible: false, condition: 'cycle', detail: `rows ${component.cycle.path.join(' -> ')}`, chainVersion: chain.chainVersion };
  }
  const crossTouchingMembers = component.crossProjectEdges.filter(e => members.includes(Number(e.rowId)));
  if (crossTouchingMembers.length) {
    return { eligible: false, condition: 'cross-project-edge', detail: crossTouchingMembers.map(e => `row ${e.rowId} <-> ${e.token}`).join('; '), chainVersion: chain.chainVersion };
  }
  const attachments = component.declared?.externalAttachments || [];
  if (attachments.length) {
    const a = attachments[0];
    return { eligible: false, condition: 'undeclared-attachment', detail: `row ${a.fromRowId} -> row ${a.toRowId} (${a.direction})`, chainVersion: chain.chainVersion };
  }
  for (const id of members) {
    const deg = component.declared.degrees.get(Number(id));
    if (deg.declaredPredecessors > 1) return { eligible: false, condition: 'fan-in', detail: `row ${id} has ${deg.declaredPredecessors} in-project predecessors`, chainVersion: chain.chainVersion };
    if (deg.declaredSuccessors > 1) return { eligible: false, condition: 'fan-out', detail: `row ${id} has ${deg.declaredSuccessors} in-project successors`, chainVersion: chain.chainVersion };
  }
  // Declared order must match the edges: member i depends on exactly member i-1.
  const forwardByFrom = new Map();
  for (const e of component.edges) {
    if (!forwardByFrom.has(e.fromRowId)) forwardByFrom.set(e.fromRowId, new Set());
    forwardByFrom.get(e.fromRowId).add(e.toRowId);
  }
  for (let i = 0; i < members.length; i += 1) {
    const preds = [...(forwardByFrom.get(Number(members[i])) || [])].filter(x => members.includes(x));
    const expected = i === 0 ? [] : [Number(members[i - 1])];
    if (preds.length !== expected.length || (expected.length && preds[0] !== expected[0])) {
      return { eligible: false, condition: 'declared-order-mismatch', detail: `row ${members[i]} declared predecessor ${expected[0] ?? 'none'} but edges say [${preds.join(', ')}]`, chainVersion: chain.chainVersion };
    }
  }
  // Model pinning: the workspace, once provisioned under a model, refuses a
  // different one for later members.
  const workspace = getChainWorkspace(db, chainId);
  if (workspace?.provisionedModel && requestedModel && String(workspace.provisionedModel) !== String(requestedModel)) {
    return { eligible: false, condition: 'model-mismatch', detail: `workspace provisioned under ${workspace.provisionedModel}, requested ${requestedModel}`, chainVersion: chain.chainVersion };
  }
  return { eligible: true, chainVersion: chain.chainVersion };
}

// ── workspace record + lease ─────────────────────────────────────────────────

function quoteIdentifier(identifier) {
  return `"${String(identifier).replaceAll('"', '""')}"`;
}

function chainWorkspaceTableSql(tableName = 'chain_workspaces') {
  return `
    CREATE TABLE IF NOT EXISTS ${quoteIdentifier(tableName)} (
      chain_id TEXT PRIMARY KEY REFERENCES chain_lifecycle(chain_id),
      project TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'persistent_worktree',
      worktree_path TEXT,
      branch_name TEXT NOT NULL,
      initial_base_commit TEXT,
      current_head TEXT,
      provisioned_model TEXT,
      state TEXT NOT NULL DEFAULT 'declared'
        CHECK (state IN ('declared','provisioned','active','quarantined','removed')),
      lease_holder_row_id INTEGER,
      lease_token TEXT,
      lease_kind TEXT CHECK (lease_kind IN ('run','manual-inspection') OR lease_kind IS NULL),
      lease_acquired_at TEXT,
      lease_heartbeat_at TEXT,
      lease_process_identity TEXT,
      lease_boot_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `;
}

function migrateLegacyPausedChainWorkspaceSchema(db) {
  const definition = String(db.prepare(`
    SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'chain_workspaces'
  `).get()?.sql || '');
  if (!/CHECK\s*\(\s*state\s+IN\s*\([^)]*'paused'/i.test(definition)) return false;

  const existingIndexes = db.prepare(`
    SELECT name, sql
      FROM sqlite_schema
     WHERE type = 'index' AND tbl_name = 'chain_workspaces' AND sql IS NOT NULL
     ORDER BY name
  `).all();
  const columns = CHAIN_WORKSPACE_COLUMNS.map(quoteIdentifier).join(', ');
  const sourceColumns = CHAIN_WORKSPACE_COLUMNS.map(column => column === 'state'
    ? `CASE WHEN state = 'paused' THEN 'quarantined' ELSE state END AS ${quoteIdentifier(column)}`
    : quoteIdentifier(column)).join(', ');

  try {
    db.exec('BEGIN IMMEDIATE');
    for (const index of existingIndexes) db.exec(`DROP INDEX ${quoteIdentifier(index.name)}`);
    db.exec('ALTER TABLE chain_workspaces RENAME TO chain_workspaces_pre_6078');
    db.exec(chainWorkspaceTableSql('chain_workspaces'));
    db.exec(`
      INSERT INTO chain_workspaces (${columns})
      SELECT ${sourceColumns} FROM chain_workspaces_pre_6078
    `);
    db.exec('DROP TABLE chain_workspaces_pre_6078');
    for (const index of existingIndexes) db.exec(index.sql);
    db.exec('COMMIT');
    return true;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve the migration error */ }
    throw new Error(`chain_workspaces schema migration failed; original table preserved: ${error?.message || error}`);
  }
}

export function ensureChainWorkspaceSchema(db) {
  ensureChainLifecycleSchema(db);
  db.exec(chainWorkspaceTableSql());
  migrateLegacyPausedChainWorkspaceSchema(db);
}

export function getChainWorkspace(db, chainId) {
  ensureChainWorkspaceSchema(db);
  const row = db.prepare('SELECT * FROM chain_workspaces WHERE chain_id = ?').get(String(chainId));
  if (!row) return null;
  return {
    chainId: row.chain_id,
    projectId: row.project,
    mode: row.mode,
    worktreePath: row.worktree_path || null,
    branchName: row.branch_name,
    initialBaseCommit: row.initial_base_commit || null,
    currentHead: row.current_head || null,
    provisionedModel: row.provisioned_model || null,
    state: row.state,
    lease: row.lease_token ? {
      holderRowId: row.lease_holder_row_id == null ? null : Number(row.lease_holder_row_id),
      leaseToken: row.lease_token,
      kind: row.lease_kind || 'run',
      acquiredAt: row.lease_acquired_at,
      heartbeatAt: row.lease_heartbeat_at,
      processIdentity: row.lease_process_identity || null,
      bootId: row.lease_boot_id || null,
    } : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function declareChainWorkspace(db, { chainId, projectId, branchName, worktreePath = null, initialBaseCommit = null, provisionedModel = null }) {
  ensureChainWorkspaceSchema(db);
  const now = nowIso();
  db.prepare(`INSERT INTO chain_workspaces (chain_id, project, branch_name, worktree_path, initial_base_commit, provisioned_model, state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'declared', ?, ?)
    ON CONFLICT(chain_id) DO NOTHING`)
    .run(String(chainId), String(projectId).toLowerCase(), String(branchName), worktreePath, initialBaseCommit, provisionedModel, now, now);
  return getChainWorkspace(db, chainId);
}

/**
 * Decide whether an existing lease may be broken. BOTH conditions required:
 * the holder row must be in a settled (terminal or missing) state, AND the
 * holder process must be provably not-live (different boot, or same boot with
 * a dead/mismatched process identity). Age of the heartbeat alone NEVER
 * qualifies.
 */
export function leaseIsProvablyStale({ lease, holderRow, currentBootId, isProcessLive }) {
  if (!lease) return true;
  const rowSettled = !holderRow || /fail|reject|cancel|supersed|complete|shipped/.test(String(holderRow.status || '').toLowerCase());
  if (!rowSettled) return false;
  if (lease.bootId && currentBootId && lease.bootId === currentBootId) {
    // Same boot: the process table is authoritative.
    return typeof isProcessLive === 'function' ? !isProcessLive(lease.processIdentity) : false;
  }
  // Different (or unknown) boot: a row marked terminal AND a process from a
  // previous boot cannot still own the workspace — but when a liveness probe
  // is available, consult it anyway (pid reuse safety).
  return typeof isProcessLive === 'function' ? !isProcessLive(lease.processIdentity) : true;
}

/**
 * THE atomic claim. Row claim and lease acquisition are one BEGIN IMMEDIATE
 * transaction: verifies the row is runnable, chainVersion and eligibility are
 * unchanged, every earlier declared member succeeded, no manual-inspection
 * lease is held, and the workspace lease is free or provably stale — then
 * assigns the lease token and transitions the row to launching. Any failed
 * check rolls the whole thing back; two dispatchers can never each win one
 * side.
 */
export function claimChainMemberLaunch(db, {
  chainId,
  memberRowId,
  expectedChainVersion,
  bootId,
  processIdentity,
  isProcessLive = null,
  isRowRunnable = row => {
    const s = String(row?.status || '').toLowerCase();
    return s === 'pending' || s.startsWith('approved') || s === 'staged-approved' || s === 'waiting';
  },
  isRowSucceeded = row => {
    const s = String(row?.status || '').toLowerCase();
    return s === 'completed' || s === 'shipped';
  },
  evaluateEligibility = () => evaluateChainLinearEligibility(db, chainId),
} = {}) {
  ensureChainWorkspaceSchema(db);
  const rowId = Number(memberRowId);
  db.exec('BEGIN IMMEDIATE');
  try {
    const chain = getChain(db, chainId);
    if (!chain) throw new ChainClaimRejected('unknown-chain');
    if (Number(chain.chainVersion) !== Number(expectedChainVersion)) {
      throw new ChainClaimRejected('chain-version-changed', `expected v${expectedChainVersion}, found v${chain.chainVersion}`);
    }
    const eligibility = evaluateEligibility();
    if (!eligibility.eligible) throw new ChainClaimRejected('ineligible', eligibility.condition);
    const position = chain.orderedMemberIds.indexOf(rowId);
    if (position === -1) throw new ChainClaimRejected('not-a-member');
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(rowId);
    if (!row || !isRowRunnable(row)) throw new ChainClaimRejected('row-not-runnable', row ? `status=${row.status}` : 'row missing');
    for (const earlierId of chain.orderedMemberIds.slice(0, position)) {
      const earlier = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(earlierId));
      if (!earlier || !isRowSucceeded(earlier)) {
        throw new ChainClaimRejected('predecessor-not-succeeded', `row ${earlierId} status=${earlier?.status ?? 'missing'}`);
      }
    }
    const workspace = db.prepare('SELECT * FROM chain_workspaces WHERE chain_id = ?').get(String(chainId));
    if (!workspace) throw new ChainClaimRejected('workspace-not-declared');
    if (workspace.lease_kind === 'manual-inspection') {
      throw new ChainClaimRejected('manual-inspection-lease', 'workspace reserved for manual review');
    }
    if (workspace.lease_token) {
      const holderRow = workspace.lease_holder_row_id == null
        ? null
        : db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(workspace.lease_holder_row_id));
      // #6032x — a row RECLAIMING ITS OWN lease is resuming a crashed attempt,
      // not racing another dispatcher. The settled-row requirement cannot apply
      // (the holder row is this runnable row by definition); process
      // non-liveness alone decides. Without this, a server restart between a
      // member's claim and its finalize deadlocked the row against itself
      // ("lease-held — row N holds the lease", observed live on q10308).
      const ownLeaseResume = Number(workspace.lease_holder_row_id) === rowId;
      const stale = ownLeaseResume
        ? leaseIsProvablyStale({
          lease: {
            bootId: workspace.lease_boot_id,
            processIdentity: workspace.lease_process_identity,
            heartbeatAt: workspace.lease_heartbeat_at,
          },
          holderRow: null, // own-lease resume: liveness is the only question
          currentBootId: bootId,
          isProcessLive,
        })
        : leaseIsProvablyStale({
          lease: {
            bootId: workspace.lease_boot_id,
            processIdentity: workspace.lease_process_identity,
            heartbeatAt: workspace.lease_heartbeat_at,
          },
          holderRow,
          currentBootId: bootId,
          isProcessLive,
        });
      if (!stale) throw new ChainClaimRejected('lease-held', `row ${workspace.lease_holder_row_id} holds the lease`);
    }
    const leaseToken = randomUUID();
    const now = nowIso();
    db.prepare(`UPDATE chain_workspaces SET
        lease_holder_row_id = ?, lease_token = ?, lease_kind = 'run',
        lease_acquired_at = ?, lease_heartbeat_at = ?,
        lease_process_identity = ?, lease_boot_id = ?, state = 'active', updated_at = ?
      WHERE chain_id = ?`)
      .run(rowId, leaseToken, now, now, processIdentity == null ? null : String(processIdentity), bootId == null ? null : String(bootId), now, String(chainId));
    db.prepare(`UPDATE prompts SET status = 'launching', updated_at = ? WHERE id = ?`).run(now, rowId);
    db.exec('COMMIT');
    return { ok: true, leaseToken, position, chainVersion: chain.chainVersion };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    if (err instanceof ChainClaimRejected) return { ok: false, condition: err.condition, detail: err.detail };
    throw err;
  }
}

export class ChainClaimRejected extends Error {
  constructor(condition, detail = null) {
    super(`chain claim rejected: ${condition}${detail ? ` (${detail})` : ''}`);
    this.condition = condition;
    this.detail = detail;
  }
}

export function heartbeatChainLease(db, { chainId, leaseToken }) {
  ensureChainWorkspaceSchema(db);
  const result = db.prepare('UPDATE chain_workspaces SET lease_heartbeat_at = ?, updated_at = ? WHERE chain_id = ? AND lease_token = ?')
    .run(nowIso(), nowIso(), String(chainId), String(leaseToken));
  return { ok: Number(result.changes) === 1 };
}

export function releaseChainLease(db, { chainId, leaseToken, newHead = null }) {
  ensureChainWorkspaceSchema(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const ws = db.prepare('SELECT lease_token, current_head FROM chain_workspaces WHERE chain_id = ?').get(String(chainId));
    if (!ws || ws.lease_token !== String(leaseToken)) {
      db.exec('ROLLBACK');
      return { ok: false, condition: 'lease-mismatch' };
    }
    db.prepare(`UPDATE chain_workspaces SET
        lease_holder_row_id = NULL, lease_token = NULL, lease_kind = NULL,
        lease_acquired_at = NULL, lease_heartbeat_at = NULL,
        lease_process_identity = NULL, lease_boot_id = NULL,
        current_head = COALESCE(?, current_head), state = 'provisioned', updated_at = ?
      WHERE chain_id = ?`)
      .run(newHead, nowIso(), String(chainId));
    db.exec('COMMIT');
    return { ok: true };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* best effort */ }
    throw err;
  }
}

export function acquireManualInspectionLease(db, { chainId, declaredBy = null }) {
  ensureChainWorkspaceSchema(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const ws = db.prepare('SELECT lease_token FROM chain_workspaces WHERE chain_id = ?').get(String(chainId));
    if (!ws) { db.exec('ROLLBACK'); return { ok: false, condition: 'workspace-not-declared' }; }
    if (ws.lease_token) { db.exec('ROLLBACK'); return { ok: false, condition: 'lease-held' }; }
    const leaseToken = randomUUID();
    const now = nowIso();
    db.prepare(`UPDATE chain_workspaces SET lease_token = ?, lease_kind = 'manual-inspection',
        lease_holder_row_id = NULL, lease_acquired_at = ?, lease_heartbeat_at = ?,
        lease_process_identity = ?, lease_boot_id = NULL, updated_at = ?
      WHERE chain_id = ?`)
      .run(leaseToken, now, now, declaredBy == null ? null : String(declaredBy), now, String(chainId));
    db.exec('COMMIT');
    return { ok: true, leaseToken };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* best effort */ }
    throw err;
  }
}

export function releaseManualInspectionLease(db, { chainId, leaseToken }) {
  ensureChainWorkspaceSchema(db);
  const result = db.prepare(`UPDATE chain_workspaces SET lease_token = NULL, lease_kind = NULL,
      lease_acquired_at = NULL, lease_heartbeat_at = NULL, lease_process_identity = NULL, updated_at = ?
    WHERE chain_id = ? AND lease_token = ? AND lease_kind = 'manual-inspection'`)
    .run(nowIso(), String(chainId), String(leaseToken));
  return { ok: Number(result.changes) === 1 };
}

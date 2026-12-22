import { managedWorktreeKind } from './managed-worktree-locations.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, normalize, resolve, sep } from 'node:path';

import { defaultPublishRunGit } from './git-publish-state.js';
import { PROCESS_IDENTITY_RESULTS, verifyProcessIdentity } from './process-identity-authority.js';
import { integrationLockPathFor, integrationWorktreePathFor } from './worktree-run-integration.js';
import { resolveRepositorySerializationIdentity } from './publication-shadow.js';
import { observePublicationWorkspace } from './publication-shadow-adapters.js';

const FULL_COMMIT_RE = /^[0-9a-f]{40}$/;
const WORKSPACE_TABLES = Object.freeze([
  'publication_workspace_generations',
  'publication_workspace_events',
  'publication_workspace_diagnostics',
]);

export const PUBLICATION_WORKSPACE_SCHEMA_VERSION = 1;
export const PUBLICATION_WORKSPACE_OBSERVATIONS = Object.freeze({
  ALIAS_INVENTORY: 'publication_workspace_alias_inventory',
  ELIGIBILITY: 'publication_workspace_eligibility',
  ADMISSION: 'publication_workspace_admission',
  PREPARATION: 'publication_workspace_simulated_preparation',
});

const stableValue = value => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value ?? null;
};

const stableJson = value => JSON.stringify(stableValue(value));
const digest = value => createHash('sha256').update(String(value)).digest('hex');
const nowIso = () => new Date().toISOString();

function comparablePath(value) {
  const path = normalize(resolve(String(value || ''))).replaceAll(sep, '/').replace(/\/$/, '');
  return process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path;
}

const samePath = (left, right) => Boolean(left && right) && comparablePath(left) === comparablePath(right);

function defaultRunGit(cwd, args, options = {}) {
  const result = defaultPublishRunGit(cwd, args, { timeoutMs: Math.max(1, Number(options.timeout) || 10_000) });
  return { ...result, ok: result?.ok ?? result?.status === 0 };
}

function safeObserve(observe, observation) {
  if (typeof observe !== 'function') return;
  try { observe(observation); } catch { /* Diagnostic evidence cannot change production. */ }
}

export function createPublicationWorkspaceShadowObserver(intentEvidence = {}) {
  return observation => observePublicationWorkspace({
    ...intentEvidence,
    eventType: observation.type,
    observationKey: `publication-workspace:${digest(stableJson({
      attemptId: intentEvidence.attemptId || null,
      type: observation.type,
      payload: observation.payload,
    }))}`,
    factKind: 'observed',
    payload: observation.payload,
    productionResult: intentEvidence.productionResult,
  });
}

function normalizeRef(branch) {
  const value = String(branch || '').trim();
  if (!value) return null;
  return value.startsWith('refs/') ? value : `refs/heads/${value}`;
}

function projectTarget(project = {}) {
  const mode = String(project.gitPublish?.mode || 'commit-only');
  const remote = String(project.gitPublish?.remote || '').trim() || null;
  const canonicalRef = normalizeRef(project.gitPublish?.branch);
  return {
    mode,
    remote,
    canonicalRef,
    upstreamRef: mode === 'push-upstream' && remote && canonicalRef
      ? `refs/remotes/${remote}/${canonicalRef.replace(/^refs\/heads\//, '')}`
      : null,
  };
}

function readOnlyGit(execute, cwd, args) {
  try {
    return execute(cwd, args, { timeout: 15_000, readOnly: true, retainFullOutput: true });
  } catch (error) {
    return { ok: false, status: 1, stdout: '', stderr: error?.message || String(error), error };
  }
}

function physicalPath(value, resolveRealPath = path => realpathSync.native(path)) {
  try { return resolveRealPath(resolve(value)); } catch { return null; }
}

function parseWorktrees(output, resolveRealPath) {
  const worktrees = [];
  let current = null;
  for (const line of String(output || '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current) worktrees.push(current);
      const path = line.slice('worktree '.length);
      current = { path, physicalPath: physicalPath(path, resolveRealPath) || resolve(path), branch: null, detached: false };
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length);
    } else if (current && line === 'detached') {
      current.detached = true;
    }
  }
  if (current) worktrees.push(current);
  return worktrees.sort((left, right) => comparablePath(left.path).localeCompare(comparablePath(right.path)));
}

function laneRootFromCommonDir(commonDir) {
  return normalize(commonDir).replaceAll(sep, '/').toLowerCase().endsWith('/.git') ? dirname(commonDir) : null;
}

/** Complete configured-root inventory with no fallback serialization identity. */
export function collectPublicationWorkspaceInventory({
  projects = {},
  runGit = defaultRunGit,
  resolveIdentity = resolveRepositorySerializationIdentity,
  resolveRealPath = path => realpathSync.native(path),
  observe = null,
} = {}) {
  const entries = Object.entries(projects || {}).sort(([left], [right]) => left.localeCompare(right));
  const inventoryProjects = entries.map(([slug, project]) => {
    const configuredPath = String(project?.path || '').trim() || null;
    const target = projectTarget(project);
    const identity = resolveIdentity({ repositoryPath: configuredPath, runGit, resolveRealPath });
    return {
      slug,
      configuredPath,
      physicalCheckoutPath: configuredPath ? physicalPath(configuredPath, resolveRealPath) : null,
      ...target,
      resolved: Boolean(identity?.ok),
      repositoryIdentity: identity?.repositoryIdentity || null,
      gitCommonDir: identity?.gitCommonDir || null,
      blockingReason: identity?.ok ? null : identity?.status || 'invalid-repository',
      identityDetail: stableValue(identity || {}),
    };
  });

  const grouped = new Map();
  for (const project of inventoryProjects.filter(item => item.resolved)) {
    const rows = grouped.get(project.repositoryIdentity) || [];
    rows.push(project);
    grouped.set(project.repositoryIdentity, rows);
  }
  const repositoryLanes = [...grouped.entries()].map(([repositoryIdentity, aliases]) => {
    const commonDirs = [...new Set(aliases.map(item => comparablePath(item.gitCommonDir)))];
    const collision = commonDirs.length !== 1;
    const gitCommonDir = collision ? null : aliases[0].gitCommonDir;
    const canonicalRoot = gitCommonDir ? laneRootFromCommonDir(gitCommonDir) : null;
    const workspacePath = canonicalRoot ? integrationWorktreePathFor(canonicalRoot) : null;
    const worktreeResult = canonicalRoot
      ? readOnlyGit(runGit, canonicalRoot, ['worktree', 'list', '--porcelain'])
      : { ok: false, stdout: '', stderr: 'canonical checkout root unavailable' };
    const worktrees = worktreeResult.ok ? parseWorktrees(worktreeResult.stdout, resolveRealPath) : [];
    const targetPairs = [...new Set(aliases.map(item => stableJson({
      mode: item.mode, remote: item.remote, canonicalRef: item.canonicalRef, upstreamRef: item.upstreamRef,
    })))];
    return {
      repositoryIdentity,
      gitCommonDir,
      canonicalRoot,
      workspacePath,
      aliases: aliases.map(item => item.slug).sort(),
      checkoutPaths: aliases.map(item => item.physicalCheckoutPath || item.configuredPath).filter(Boolean)
        .sort((a, b) => comparablePath(a).localeCompare(comparablePath(b))),
      targets: targetPairs.map(value => JSON.parse(value)),
      aliasConverged: aliases.length > 1,
      identityCollision: collision,
      contradictoryTargets: targetPairs.length > 1,
      worktreeEnumerationComplete: Boolean(worktreeResult.ok),
      worktreeEnumerationError: worktreeResult.ok ? null : String(worktreeResult.stderr || 'worktree enumeration failed').trim(),
      worktrees,
      blockedReason: collision
        ? 'identity-collision'
        : !worktreeResult.ok
          ? 'worktree-enumeration-failed'
          : targetPairs.length > 1
            ? 'contradictory-target-refs'
            : null,
    };
  }).sort((left, right) => left.repositoryIdentity.localeCompare(right.repositoryIdentity));

  const collisions = repositoryLanes.filter(item => item.identityCollision).map(item => ({
    repositoryIdentity: item.repositoryIdentity,
    commonDirectories: item.checkoutPaths,
  }));
  const result = {
    schemaVersion: PUBLICATION_WORKSPACE_SCHEMA_VERSION,
    configuredProjectCount: entries.length,
    accountedProjectCount: inventoryProjects.length,
    resolvedProjectCount: inventoryProjects.filter(item => item.resolved).length,
    unresolvedProjectCount: inventoryProjects.filter(item => !item.resolved).length,
    projects: inventoryProjects,
    repositoryLanes,
    collisions,
    complete: inventoryProjects.length === entries.length,
  };
  safeObserve(observe, { type: PUBLICATION_WORKSPACE_OBSERVATIONS.ALIAS_INVENTORY, payload: result });
  return result;
}

function classifyCandidate(lane, workspacePath) {
  const comparable = comparablePath(workspacePath);
  if (lane.checkoutPaths?.some(path => samePath(path, workspacePath))) return 'application-source-checkout';
  for (const root of lane.checkoutPaths || []) {
    const kind = managedWorktreeKind(root, workspacePath);
    if (kind === 'pool') return 'dependency-pool-slot';
    if (kind === 'run' || kind === 'session') return 'agent-run-worktree';
  }
  if (/\/(?:\.worktrees\/)?dependency-pool\/slot-[^/]+(?:\/|$)/i.test(comparable)) return 'dependency-pool-slot';
  if (/\/(?:\.worktrees\/run-[^/]+|\.worktrees\/sessions\/|\.claude\/worktrees\/)/i.test(comparable)) return 'agent-run-worktree';
  const registered = lane.worktrees?.find(item => samePath(item.physicalPath || item.path, workspacePath));
  if (registered && !samePath(lane.workspacePath, workspacePath)) return 'human-worktree';
  return null;
}

function statusEvidence(output) {
  const staged = [];
  const tracked = [];
  const untracked = [];
  for (const line of String(output || '').split(/\r?\n/).filter(Boolean)) {
    if (line.startsWith('??')) {
      untracked.push(line.slice(3));
      continue;
    }
    if ((line[0] || ' ') !== ' ') staged.push(line);
    if ((line[1] || ' ') !== ' ') tracked.push(line);
  }
  return { staged, tracked, untracked };
}

const blocker = (code, detail = {}) => ({ code, ...stableValue(detail) });

/**
 * Read-only, fail-closed proof used for admission and every preparation.
 *
 * The eligibility proof is exactly what a terminal operator would check by
 * hand: the workspace path exists and is a valid git worktree of the right
 * repository (identity/gitCommonDir match), the tree is clean, and it is on
 * the expected base commit. Under spec v2's trusted-same-operator-account-v1
 * threat model, the authority's own remote-head CAS push (finalization-publish.js,
 * shared recoverNonFastForwardPush) and git's own locking already cover what
 * a machine-wide process/CWD enumeration would otherwise try to prove.
 */
export async function inspectPublicationWorkspace({
  inventoryLane,
  workspacePath,
  expectedBase,
  owner,
  foreignLock = null,
  now = Date.now(),
  runGit = defaultRunGit,
  identityResolver = resolveRepositorySerializationIdentity,
  resolveRealPath = path => realpathSync.native(path),
  observe = null,
} = {}) {
  const lane = inventoryLane || {};
  const candidate = resolve(String(workspacePath || lane.workspacePath || ''));
  const blockers = [];
  const exclusion = classifyCandidate(lane, candidate);
  if (exclusion) blockers.push(blocker(exclusion, { path: candidate }));
  if (!samePath(candidate, lane.workspacePath)) blockers.push(blocker('not-selected-authority-workspace', { expected: lane.workspacePath, actual: candidate }));
  if (!owner?.pid || !owner?.processStartedAt || !owner?.leaseId || !owner?.leaseExpiresAt) blockers.push(blocker('ownership-identity-incomplete'));
  const ownerDeadline = Date.parse(owner?.leaseExpiresAt || '');
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.parse(String(now));
  if (owner?.leaseExpiresAt && (!Number.isFinite(ownerDeadline) || !Number.isFinite(nowMs) || ownerDeadline <= nowMs)) {
    blockers.push(blocker('owner-lease-expired', { leaseExpiresAt: owner.leaseExpiresAt }));
  }
  if (lane.blockedReason) blockers.push(blocker(lane.blockedReason));
  if (!Array.isArray(lane.targets) || lane.targets.length !== 1
      || !lane.targets[0]?.remote || !String(lane.targets[0]?.canonicalRef || '').startsWith('refs/heads/')) {
    blockers.push(blocker('target-ref-identity-incomplete', { targets: lane.targets || [] }));
  }
  let lockEvidence = foreignLock;
  const knownLockPath = lane.canonicalRoot ? integrationLockPathFor(lane.canonicalRoot) : null;
  if (!lockEvidence && knownLockPath && existsSync(knownLockPath)) {
    let recordedOwner = null;
    try { recordedOwner = JSON.parse(readFileSync(knownLockPath, 'utf8')); } catch { recordedOwner = { unreadable: true }; }
    lockEvidence = { path: knownLockPath, owner: recordedOwner };
  }
  if (lockEvidence) blockers.push(blocker('foreign-lock', lockEvidence));

  let identity = { ok: false, status: 'missing-path', repositoryIdentity: null, gitCommonDir: null };
  let gitDir = null;
  let head = null;
  let branch = null;
  let cleanliness = { staged: [], tracked: [], untracked: [] };
  let registered = false;
  if (!existsSync(candidate)) {
    blockers.push(blocker('missing-path', { path: candidate }));
  } else {
    identity = identityResolver({ repositoryPath: candidate, runGit, resolveRealPath });
    if (!identity?.ok) {
      blockers.push(blocker(identity?.status || 'invalid-repository', { detail: identity }));
    } else if (identity.repositoryIdentity !== lane.repositoryIdentity || !samePath(identity.gitCommonDir, lane.gitCommonDir)) {
      blockers.push(blocker('wrong-common-directory', {
        expectedRepositoryIdentity: lane.repositoryIdentity,
        actualRepositoryIdentity: identity.repositoryIdentity,
        expectedCommonDir: lane.gitCommonDir,
        actualCommonDir: identity.gitCommonDir,
      }));
    }

    const status = readOnlyGit(runGit, candidate, ['status', '--porcelain=v1', '--untracked-files=all']);
    if (!status.ok) blockers.push(blocker('status-unreadable', { error: String(status.stderr || '').trim() }));
    else {
      cleanliness = statusEvidence(status.stdout);
      if (cleanliness.staged.length) blockers.push(blocker('staged-changes', { paths: cleanliness.staged }));
      if (cleanliness.tracked.length) blockers.push(blocker('tracked-worktree-changes', { paths: cleanliness.tracked }));
      if (cleanliness.untracked.length) blockers.push(blocker('untracked-files', { paths: cleanliness.untracked }));
    }

    const headResult = readOnlyGit(runGit, candidate, ['rev-parse', '--verify', 'HEAD']);
    head = headResult.ok ? String(headResult.stdout || '').trim().toLowerCase() : null;
    if (!headResult.ok) blockers.push(blocker('head-unreadable'));
    const normalizedExpected = String(expectedBase || '').trim().toLowerCase();
    if (!FULL_COMMIT_RE.test(normalizedExpected) || head !== normalizedExpected) blockers.push(blocker('wrong-base', { expected: normalizedExpected || null, actual: head }));

    const branchResult = readOnlyGit(runGit, candidate, ['symbolic-ref', '-q', 'HEAD']);
    branch = branchResult.ok ? String(branchResult.stdout || '').trim() : null;
    if (branch) blockers.push(blocker('user-branch-attached', { branch }));

    const gitDirResult = readOnlyGit(runGit, candidate, ['rev-parse', '--git-dir']);
    if (gitDirResult.ok) {
      const named = String(gitDirResult.stdout || '').trim();
      gitDir = physicalPath(isAbsolute(named) ? named : resolve(candidate, named), resolveRealPath);
    }
    if (!gitDir) blockers.push(blocker('git-dir-unreadable'));

    const worktreeResult = readOnlyGit(runGit, candidate, ['worktree', 'list', '--porcelain']);
    if (!worktreeResult.ok) blockers.push(blocker('worktree-enumeration-failed'));
    else {
      const worktrees = parseWorktrees(worktreeResult.stdout, resolveRealPath);
      registered = worktrees.some(item => samePath(item.physicalPath || item.path, candidate));
      if (!registered) blockers.push(blocker('workspace-not-registered'));
    }
  }

  const uniqueBlockers = [...new Map(blockers.map(item => [stableJson(item), item])).values()];
  const result = {
    schemaVersion: PUBLICATION_WORKSPACE_SCHEMA_VERSION,
    repositoryIdentity: lane.repositoryIdentity || null,
    workspacePath: candidate,
    expectedCommonDir: lane.gitCommonDir || null,
    actualCommonDir: identity?.gitCommonDir || null,
    gitDir,
    expectedBase: String(expectedBase || '').trim().toLowerCase() || null,
    currentBase: head,
    branch,
    detached: branch == null && head != null,
    registered,
    ownershipIdentity: owner ? stableValue(owner) : null,
    cleanliness,
    blockers: uniqueBlockers,
    eligible: uniqueBlockers.length === 0,
  };
  safeObserve(observe, { type: PUBLICATION_WORKSPACE_OBSERVATIONS.ELIGIBILITY, payload: result });
  return result;
}

export function ensurePublicationWorkspaceSchema(db) {
  if (!db?.exec || !db?.prepare) throw new TypeError('SQLite database is required');
  db.exec(`
    CREATE TABLE IF NOT EXISTS publication_workspace_generations (
      generation_id TEXT PRIMARY KEY,
      repository_identity TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      git_dir TEXT NOT NULL,
      git_common_dir TEXT NOT NULL,
      generation INTEGER NOT NULL,
      creation_source TEXT NOT NULL,
      expected_base TEXT NOT NULL,
      owner_pid INTEGER NOT NULL,
      owner_process_started_at TEXT NOT NULL,
      lease_id TEXT NOT NULL,
      lease_expires_at TEXT NOT NULL,
      ownership_json TEXT NOT NULL,
      admitted_proof_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (repository_identity, generation)
    );
    CREATE TABLE IF NOT EXISTS publication_workspace_events (
      event_key TEXT PRIMARY KEY,
      generation_id TEXT REFERENCES publication_workspace_generations(generation_id),
      repository_identity TEXT NOT NULL,
      event_type TEXT NOT NULL,
      state TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      observed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS publication_workspace_diagnostics (
      diagnostic_key TEXT PRIMARY KEY,
      repository_identity TEXT,
      kind TEXT NOT NULL,
      detail_json TEXT NOT NULL,
      observed_at TEXT NOT NULL
    );
  `);
  for (const table of WORKSPACE_TABLES) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_${table}_append_only_update
      BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS trg_${table}_append_only_delete
      BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
    `);
  }
}

function storedGeneration(row) {
  if (!row) return null;
  return {
    generationId: row.generation_id,
    repositoryIdentity: row.repository_identity,
    workspacePath: row.workspace_path,
    gitDir: row.git_dir,
    gitCommonDir: row.git_common_dir,
    generation: Number(row.generation),
    creationSource: row.creation_source,
    expectedBase: row.expected_base,
    owner: JSON.parse(row.ownership_json),
    admittedProof: JSON.parse(row.admitted_proof_json),
    createdAt: row.created_at,
  };
}

export class PublicationWorkspaceStore {
  constructor(db, { ensureSchema = true } = {}) {
    if (ensureSchema) ensurePublicationWorkspaceSchema(db);
    this.db = db;
  }

  latestGeneration(repositoryIdentity) {
    return storedGeneration(this.db.prepare(`SELECT * FROM publication_workspace_generations
      WHERE repository_identity = ? ORDER BY generation DESC LIMIT 1`).get(repositoryIdentity));
  }

  createGeneration({ inspection, owner, creationSource = 'phase2-contract', generation }) {
    const model = stableValue({
      repositoryIdentity: inspection.repositoryIdentity,
      workspacePath: inspection.workspacePath,
      gitDir: inspection.gitDir,
      gitCommonDir: inspection.actualCommonDir,
      generation,
      creationSource,
      expectedBase: inspection.expectedBase,
      owner,
    });
    const generationId = `pwg_${digest(stableJson(model))}`;
    const existing = this.db.prepare('SELECT * FROM publication_workspace_generations WHERE generation_id = ?').get(generationId);
    if (existing) return { ...storedGeneration(existing), inserted: false };
    this.db.prepare(`INSERT INTO publication_workspace_generations
      (generation_id, repository_identity, workspace_path, git_dir, git_common_dir, generation,
       creation_source, expected_base, owner_pid, owner_process_started_at, lease_id,
       lease_expires_at, ownership_json, admitted_proof_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(generationId, inspection.repositoryIdentity, inspection.workspacePath, inspection.gitDir,
        inspection.actualCommonDir, generation, creationSource, inspection.expectedBase, Number(owner.pid),
        owner.processStartedAt, owner.leaseId, owner.leaseExpiresAt, stableJson(owner), stableJson(inspection), nowIso());
    return { ...model, generationId, admittedProof: inspection, inserted: true };
  }

  appendEvent({ eventKey, generationId = null, repositoryIdentity, eventType, state, evidence }) {
    const comparable = stableJson(evidence);
    const existing = this.db.prepare('SELECT evidence_json FROM publication_workspace_events WHERE event_key = ?').get(eventKey);
    if (existing) return { inserted: false, duplicate: existing.evidence_json === comparable };
    this.db.prepare(`INSERT INTO publication_workspace_events
      (event_key, generation_id, repository_identity, event_type, state, evidence_json, observed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(eventKey, generationId, repositoryIdentity, eventType, state, comparable, nowIso());
    return { inserted: true, duplicate: false };
  }

  appendDiagnostic({ diagnosticKey, repositoryIdentity = null, kind, detail }) {
    this.db.prepare(`INSERT OR IGNORE INTO publication_workspace_diagnostics
      (diagnostic_key, repository_identity, kind, detail_json, observed_at) VALUES (?, ?, ?, ?, ?)`)
      .run(diagnosticKey, repositoryIdentity, kind, stableJson(detail), nowIso());
  }

  snapshot() {
    return {
      schemaVersion: PUBLICATION_WORKSPACE_SCHEMA_VERSION,
      generations: this.db.prepare('SELECT * FROM publication_workspace_generations ORDER BY repository_identity, generation').all().map(storedGeneration),
      events: this.db.prepare('SELECT * FROM publication_workspace_events ORDER BY repository_identity, event_key').all().map(row => ({
        eventKey: row.event_key, generationId: row.generation_id, repositoryIdentity: row.repository_identity,
        eventType: row.event_type, state: row.state, evidence: JSON.parse(row.evidence_json), observedAt: row.observed_at,
      })),
      diagnostics: this.db.prepare('SELECT * FROM publication_workspace_diagnostics ORDER BY diagnostic_key').all().map(row => ({
        diagnosticKey: row.diagnostic_key, repositoryIdentity: row.repository_identity, kind: row.kind,
        detail: JSON.parse(row.detail_json), observedAt: row.observed_at,
      })),
    };
  }
}

function sameOwner(left = {}, right = {}) {
  return Number(left.pid) === Number(right.pid)
    && String(left.processStartedAt) === String(right.processStartedAt)
    && String(left.leaseId) === String(right.leaseId);
}

export async function admitPublicationWorkspace({
  store,
  owner,
  writerGateStore = null,
  verifyOwner = verifyProcessIdentity,
  creationSource = 'phase2-contract',
  observe = null,
  ...inspectionInput
} = {}) {
  if (!(store instanceof PublicationWorkspaceStore)) throw new TypeError('PublicationWorkspaceStore is required');
  const inspection = await inspectPublicationWorkspace({ ...inspectionInput, owner, observe });
  const repositoryIdentity = inspection.repositoryIdentity || inspectionInput.inventoryLane?.repositoryIdentity || 'unresolved';
  if (!inspection.eligible) {
    const diagnosticKey = `workspace-blocked:${digest(stableJson({ repositoryIdentity, blockers: inspection.blockers }))}`;
    store.appendDiagnostic({ diagnosticKey, repositoryIdentity, kind: 'workspace-admission-blocked', detail: inspection });
    safeObserve(observe, { type: PUBLICATION_WORKSPACE_OBSERVATIONS.ADMISSION, payload: { admitted: false, inspection } });
    return { admitted: false, reclaimed: false, reused: false, inspection };
  }

  if (writerGateStore?.snapshot) {
    const gate = writerGateStore.snapshot();
    const completed = new Set((gate.completions || []).map(item => item.permitId));
    const unfinishedPermits = (gate.permits || []).filter(item => item.repositoryIdentity === repositoryIdentity && !completed.has(item.permitId));
    if (unfinishedPermits.length > 0) {
      const result = { admitted: false, reclaimed: false, reused: false, reason: 'unfinished-publication-permit', unfinishedPermits, inspection };
      store.appendDiagnostic({
        diagnosticKey: `workspace-blocked:${digest(stableJson({ repositoryIdentity, unfinishedPermits }))}`,
        repositoryIdentity,
        kind: 'workspace-admission-blocked',
        detail: result,
      });
      safeObserve(observe, { type: PUBLICATION_WORKSPACE_OBSERVATIONS.ADMISSION, payload: result });
      return result;
    }
  }

  const current = store.latestGeneration(repositoryIdentity);
  if (current && sameOwner(current.owner, owner)
      && samePath(current.workspacePath, inspection.workspacePath)
      && current.expectedBase === inspection.expectedBase) {
    const eventKey = `workspace-reverified:${current.generationId}:${digest(stableJson(inspection))}`;
    store.appendEvent({ eventKey, generationId: current.generationId, repositoryIdentity, eventType: 'restart-reverified', state: 'verified', evidence: inspection });
    const result = { admitted: true, reclaimed: false, reused: true, generationId: current.generationId, generation: current.generation, inspection };
    safeObserve(observe, { type: PUBLICATION_WORKSPACE_OBSERVATIONS.ADMISSION, payload: result });
    return result;
  }

  let reclaimed = false;
  if (current) {
    const currentDeadline = Date.parse(current.owner.leaseExpiresAt || '');
    const nowMs = Number.isFinite(Number(inspectionInput.now)) ? Number(inspectionInput.now) : Date.now();
    if (!Number.isFinite(currentDeadline) || currentDeadline > nowMs) {
      const result = { admitted: false, reclaimed: false, reused: false, reason: 'owner-lease-not-stale', inspection };
      safeObserve(observe, { type: PUBLICATION_WORKSPACE_OBSERVATIONS.ADMISSION, payload: result });
      return result;
    }
    const identity = await verifyOwner({ pid: current.owner.pid, expectedStartedAt: current.owner.processStartedAt });
    if (identity !== PROCESS_IDENTITY_RESULTS.DEAD) {
      const result = { admitted: false, reclaimed: false, reused: false, reason: `prior-owner-${String(identity).toLowerCase()}`, inspection };
      safeObserve(observe, { type: PUBLICATION_WORKSPACE_OBSERVATIONS.ADMISSION, payload: result });
      return result;
    }
    reclaimed = true;
  }

  const generation = (current?.generation || 0) + 1;
  const created = store.createGeneration({ inspection, owner, creationSource, generation });
  store.appendEvent({
    eventKey: `workspace-admitted:${created.generationId}`,
    generationId: created.generationId,
    repositoryIdentity,
    eventType: reclaimed ? 'dead-owner-reclaimed' : 'admitted',
    state: 'verified',
    evidence: inspection,
  });
  const result = { admitted: true, reclaimed, reused: !created.inserted, generationId: created.generationId, generation, inspection };
  safeObserve(observe, { type: PUBLICATION_WORKSPACE_OBSERVATIONS.ADMISSION, payload: result });
  return result;
}

export async function simulatePublicationPreparation({ store, generationId, observe = null, ...inspectionInput } = {}) {
  if (!(store instanceof PublicationWorkspaceStore)) throw new TypeError('PublicationWorkspaceStore is required');
  const inspection = await inspectPublicationWorkspace({ ...inspectionInput, observe });
  const prepared = inspection.eligible;
  const repositoryIdentity = inspection.repositoryIdentity || inspectionInput.inventoryLane?.repositoryIdentity || 'unresolved';
  const evidence = { prepared, generationId, requiresFreshEligibilityProof: !prepared, inspection };
  store.appendEvent({
    eventKey: `workspace-preparation:${generationId}:${digest(stableJson(evidence))}`,
    generationId,
    repositoryIdentity,
    eventType: 'simulated-preparation',
    state: prepared ? 'verified' : 'invalidated',
    evidence,
  });
  safeObserve(observe, { type: PUBLICATION_WORKSPACE_OBSERVATIONS.PREPARATION, payload: evidence });
  return evidence;
}

export const _publicationWorkspaceInternals = Object.freeze({ comparablePath, parseWorktrees, statusEvidence });

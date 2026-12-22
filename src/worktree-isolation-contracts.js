// Worktree isolation — Phase 0 contracts (design: context/design-worktree-isolation.md v2).
//
// Everything in this module is DORMANT in Phase 0: pure schemas, validators, and
// helpers with no callers in the execution path. Later phases consume these
// contracts; nothing here changes runtime behavior. The invariant this
// architecture enforces (spec, verbatim):
//
//   A queued run never executes, stages, commits, merges, rebases, or projects
//   completion data from the live canonical checkout. It owns one isolated
//   execution tree, and only the serialized integration service may advance the
//   canonical ref — through an atomic, verified, compare-and-swap update.
//
// Identity rule: run branches key on the STABLE queue row id (run/q<rowId>),
// never the prompt number — renumbering must never orphan a branch. The #NNNN
// tag appears only in commit messages, stamped at commit time.

import { randomUUID } from 'node:crypto';

export function isValidLocalBranchName(value) {
  const branch = String(value || '').trim().replace(/^refs\/heads\//, '');
  if (!branch || branch === '@' || branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.')) return false;
  if (branch.includes('..') || branch.includes('@{') || branch.includes('//')) return false;
  if (branch.split('/').some(component => component.startsWith('.') || component.endsWith('.lock'))) return false;
  return ![...branch].some(character => {
    const code = character.codePointAt(0);
    return code <= 0x20 || code === 0x7f || '~^:?*[\\'.includes(character);
  });
}

export function isConfiguredWorkspaceBranch(worktreeConfig, branch) {
  const configured = String(worktreeConfig?.workspaceBranch || '').trim().replace(/^refs\/heads\//, '');
  const candidate = String(branch || '').trim().replace(/^refs\/heads\//, '');
  return configured !== '' && configured === candidate;
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

export const RUN_LIFECYCLE_STATES = Object.freeze({
  PROVISIONING: 'provisioning',
  READY: 'ready',
  RUNNING: 'running',
  FINALIZING: 'finalizing',
  INTEGRATED: 'integrated',
  CONFLICT: 'conflict',
  CLEANUP_PENDING: 'cleanup-pending',
  CLEANED: 'cleaned',
  ORPHANED: 'orphaned',
});

// #8482 — a run orphaned by a server crash keeps its worktree and pool slot in
// place for its author. The slot state and the lifecycle cleanup-error prefix
// are the holds every cleanup path honours (pool scratch, terminal slot
// release, cleanupRunWorktree, sweepRunWorktrees' RECOVERY_REQUIRED retention).
export const POOL_SLOT_PRESERVED_AFTER_CRASH = 'preserved-after-crash';
export const PRESERVED_AFTER_CRASH_CLEANUP_PREFIX = 'RECOVERY_REQUIRED: preserved-after-crash';
export function isPreservedAfterCrashCleanupError(value) {
  return String(value || '').startsWith(PRESERVED_AFTER_CRASH_CLEANUP_PREFIX);
}

// Queue states for which isolated-run settlement is no longer ordinary
// forward progress. `finalizing` is intentionally included because the
// recovery spine treats it as terminalish for resource reclamation, while the
// integration-order predicate makes the narrower advancing exception for the
// worker that is actively finalizing.
export const TERMINALISH_SETTLEMENT_STATUSES = new Set([
  'completed', 'complete', 'failed', 'partial', 'evidence_incomplete',
  'evidence_conflict', 'cancelled', 'launch_failed', 'superseded',
  'complete_unknown', 'cleared_error', 'finalizing', 'finalizing_blocked', 'stalled',
]);

// Valid transitions. Anything not listed is a contract violation.
// cleanup-pending is reachable from every post-provisioning state because a
// crash can strand a worktree at any point; orphaned is the startup-sweep
// classification for a worktree whose owning run is gone.
const _T = RUN_LIFECYCLE_STATES;
export const RUN_LIFECYCLE_TRANSITIONS = Object.freeze({
  [_T.PROVISIONING]: Object.freeze([_T.READY, _T.CLEANUP_PENDING, _T.ORPHANED]),
  [_T.READY]: Object.freeze([_T.RUNNING, _T.CLEANUP_PENDING, _T.ORPHANED]),
  [_T.RUNNING]: Object.freeze([_T.FINALIZING, _T.CLEANUP_PENDING, _T.ORPHANED]),
  [_T.FINALIZING]: Object.freeze([_T.INTEGRATED, _T.CONFLICT, _T.CLEANUP_PENDING, _T.ORPHANED]),
  [_T.INTEGRATED]: Object.freeze([_T.CLEANUP_PENDING, _T.CLEANED]),
  [_T.CONFLICT]: Object.freeze([_T.FINALIZING, _T.CLEANUP_PENDING, _T.ORPHANED]),
  [_T.CLEANUP_PENDING]: Object.freeze([_T.CLEANED, _T.ORPHANED]),
  [_T.CLEANED]: Object.freeze([]),
  [_T.ORPHANED]: Object.freeze([_T.CLEANUP_PENDING, _T.CLEANED]),
});

export function isValidLifecycleTransition(from, to) {
  const allowed = RUN_LIFECYCLE_TRANSITIONS[String(from || '')];
  return Array.isArray(allowed) && allowed.includes(String(to || ''));
}

// ── Derived occupancy ────────────────────────────────────────────────────────
//
// CAPACITY IS NEVER READ OUT OF A RESERVATION'S OWN `state` COLUMN.
//
// Every capacity gate in Orbit used to ask a stored reservation row whether it
// still owned a slot: `WHERE state IN (<active states>)` for antigravity launch
// claims, `WHERE state IN (CAP_COUNTED_STATES)` for run worktrees. That makes
// release depend on a cleanup step RUNNING, so any crash between "run ends" and
// "row is tidied" pins the slot forever. Measured 2026-08-17: all three
// antigravity slots for `blc` were held by claims whose queue rows were failed
// or cancelled and whose owning pids (28120, 43304) no longer existed; an Orbit
// restart did not clear them, and nine approved prompts could not dispatch
// while one row ran. Symmetrically, the run-worktree cap read `cleanup-pending`
// rows as free while their queue rows were still `running`, so the cap counted
// zero against four live runs.
//
// Both failures are the same mistake: trusting a stored assertion about the
// past instead of observing the present. Occupancy is therefore DERIVED, and
// the reservation's own state column is not an input:
//
//   (a) the queue row exists and is NOT terminal, and
//   (b) the owning process is not provably dead.
//
// (b) is an eviction test, not an admission test: an absent/unknown pid cannot
// prove death, so a non-terminal row with no bound owner still occupies. That
// keeps the cap real during provisioning, before the owner pid is bound.
export const ACTIVE_QUEUE_STATUSES = Object.freeze([
  'launching', 'running', 'awaiting_input', 'needs_input', 'cancel_requested',
]);

/**
 * Does a stored reservation still occupy capacity RIGHT NOW?
 *
 * @param {{queueStatus?: string|null, ownerPid?: number|null}} reservation
 * @param {{isAlive?: (pid:number)=>boolean}} [probes] `isAlive` is injected
 *        (server passes src/utils/process-alive.js) so this stays a pure
 *        contract. Omitting it means "cannot probe", which never evicts.
 */
export function reservationOccupiesCapacity({ queueStatus = null, ownerPid = null } = {}, { isAlive = null } = {}) {
  if (!ACTIVE_QUEUE_STATUSES.includes(String(queueStatus || ''))) return false;
  const pid = Number(ownerPid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  if (typeof isAlive !== 'function') return true;
  try { return Boolean(isAlive(pid)); } catch { return true; }
}

// States the reclamation sweep examines. This is a CLEANUP question ("should
// this row be tidied up?"), not a capacity question ("is this run using a
// slot?"). The two were answered by one shared list until 2026-08-15 and it
// could only ever be right for one of them; capacity no longer has a list at
// all, so this one is now stated in full on its own.
export const SWEEP_CANDIDATE_STATES = Object.freeze([
  _T.PROVISIONING, _T.READY, _T.RUNNING, _T.FINALIZING, _T.CLEANUP_PENDING,
]);

// ── Run-ownership record ─────────────────────────────────────────────────────

export function runBranchNameForRow(queueRowId) {
  const id = Number(queueRowId);
  if (!Number.isInteger(id) || id <= 0) throw new Error(`runBranchNameForRow: invalid queue row id ${queueRowId}`);
  return `run/q${id}`;
}

export function newRunToken() {
  return `run-${randomUUID()}`;
}

const _COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const _REF_RE = /^refs\/heads\/[^\s~^:?*\[\\]+$/;

/**
 * Build + validate the run-ownership record persisted atomically with the
 * queue claim. Throws on any invalid field — a partially-valid ownership
 * record is worse than none (it is exactly the ambiguous evidence the old
 * architecture drowned in).
 */
export function buildRunOwnershipRecord({
  queueRowId, canonicalRef, baselineCommit, worktreePath, runToken = null, claimedAt = null,
  slotId = null, launchAttemptId = null, promptNumber = null, slug = null,
  repositoryRoot = null, commonDir = null, projectRelativePath = '',
  allowedRepositoryPaths = null, externalReadPaths = [], externalWritePaths = [],
} = {}) {
  const id = Number(queueRowId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('runOwnership: queueRowId must be a positive integer');
  if (!_REF_RE.test(String(canonicalRef || ''))) throw new Error(`runOwnership: canonicalRef must be a fully-qualified refs/heads/* ref (got ${canonicalRef})`);
  if (!_COMMIT_RE.test(String(baselineCommit || ''))) throw new Error('runOwnership: baselineCommit must be a commit hash');
  const path = String(worktreePath || '').trim();
  if (!path) throw new Error('runOwnership: worktreePath required');
  const token = String(runToken || newRunToken());
  const at = claimedAt ? new Date(claimedAt).toISOString() : new Date().toISOString();
  const slot = slotId == null ? null : Number(slotId);
  if (slot != null && (!Number.isInteger(slot) || slot <= 0)) throw new Error('runOwnership: slotId must be a positive integer');
  return Object.freeze({
    ...(String(slug || '').trim() ? { slug: String(slug).trim() } : {}),
    queueRowId: id,
    runToken: token,
    launchAttemptId: String(launchAttemptId || '').trim() || null,
    promptNumber: String(promptNumber || '').trim() || null,
    canonicalRef: String(canonicalRef),
    baselineCommit: String(baselineCommit).toLowerCase(),
    runBranch: runBranchNameForRow(id),
    worktreePath: path,
    ...(repositoryRoot ? { repositoryRoot, commonDir, projectRelativePath,
      allowedRepositoryPaths: allowedRepositoryPaths || [projectRelativePath], externalReadPaths, externalWritePaths } : {}),
    ...(slot == null ? {} : { slotId: slot }),
    claimedAt: at,
  });
}

export function validateRunOwnershipRecord(record) {
  try {
    const rebuilt = buildRunOwnershipRecord(record);
    return rebuilt.runBranch === record.runBranch
      && rebuilt.runToken === record.runToken
      ? { ok: true }
      : { ok: false, error: 'runBranch/runToken mismatch' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ── Integration result / conflict artifact ───────────────────────────────────

/**
 * The dual identity every integrated run persists (spec):
 *   implementationCommit — what the agent authored (carries the #NNNN tag)
 *   integrationCommit    — the machine-owned merge that entered the canonical ref
 * A prompt is Shipped only when implementationCommit is reachable through the
 * recorded integrationCommit from canonicalRef AND publish policy is satisfied.
 */
export function buildIntegrationResult({ implementationCommit, integrationCommit, canonicalRef, integratedAt = null } = {}) {
  if (!_COMMIT_RE.test(String(implementationCommit || ''))) throw new Error('integration: implementationCommit must be a commit hash');
  if (!_COMMIT_RE.test(String(integrationCommit || ''))) throw new Error('integration: integrationCommit must be a commit hash');
  if (!_REF_RE.test(String(canonicalRef || ''))) throw new Error('integration: canonicalRef must be refs/heads/*');
  return Object.freeze({
    implementationCommit: String(implementationCommit).toLowerCase(),
    integrationCommit: String(integrationCommit).toLowerCase(),
    canonicalRef: String(canonicalRef),
    integratedAt: integratedAt ? new Date(integratedAt).toISOString() : new Date().toISOString(),
  });
}

export function buildConflictArtifact({
  queueRowId, baselineCommit, currentCanonicalTip, runBranch, implementationCommit = null,
  conflictingPaths = [], oursPatchPath = null, theirsPatchPath = null, attemptedAt = null,
} = {}) {
  const id = Number(queueRowId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('conflict: queueRowId must be a positive integer');
  if (!_COMMIT_RE.test(String(baselineCommit || ''))) throw new Error('conflict: baselineCommit must be a commit hash');
  if (!_COMMIT_RE.test(String(currentCanonicalTip || ''))) throw new Error('conflict: currentCanonicalTip must be a commit hash');
  if (String(runBranch || '') !== runBranchNameForRow(id)) throw new Error('conflict: runBranch must match the row id (stable identity rule)');
  if (!Array.isArray(conflictingPaths) || conflictingPaths.length === 0) throw new Error('conflict: conflictingPaths must be a non-empty array');
  return Object.freeze({
    queueRowId: id,
    baselineCommit: String(baselineCommit).toLowerCase(),
    currentCanonicalTip: String(currentCanonicalTip).toLowerCase(),
    runBranch: String(runBranch),
    implementationCommit: implementationCommit ? String(implementationCommit).toLowerCase() : null,
    conflictingPaths: Object.freeze(conflictingPaths.map(String)),
    oursPatchPath: oursPatchPath ? String(oursPatchPath) : null,
    theirsPatchPath: theirsPatchPath ? String(theirsPatchPath) : null,
    attemptedAt: attemptedAt ? new Date(attemptedAt).toISOString() : new Date().toISOString(),
  });
}

// ── Config schema ────────────────────────────────────────────────────────────

export const ISOLATION_MODES = Object.freeze(['required', 'preferred', 'disabled']);
export const DEPENDENCY_MODES = Object.freeze(['pool', 'copy-on-write', 'install', 'none', 'link']);
export const NATIVE_RUNTIME_TYPES = Object.freeze(['electron', 'node']);
export const NATIVE_MODULE_VERIFIERS = Object.freeze(['better-sqlite3', 'node-pty', 'keytar', 'require']);
export const NATIVE_VERIFIER_SPEC_VERSION = 1;
export const NATIVE_MODULE_DISCOVERY_POLICY = 'declared-only';

// Durable lifecycle contract shared by provisioning, assignment, integration,
// restart recovery, and completion projection. Availability (and thus
// isolation-hold release) may only follow successful native verification.
export const NATIVE_VERIFICATION_POOL_STATES = Object.freeze([
  'provisioning', 'preparing', 'native_verifying', 'native_verified',
  'available', 'owned', 'cleanup-pending', 'rebuilding', 'unavailable',
]);
export const NATIVE_VERIFIED_AVAILABLE_TRANSITION = Object.freeze({
  from: 'native_verified',
  to: 'available',
  releasesIsolationHold: true,
});

function _canarySlots(raw) {
  if (raw == null) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 3) {
    throw new Error('worktree.canarySlots must be an integer from 1 through 3');
  }
  return value;
}

function _maxWorktrees(raw) {
  if (raw == null) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error('worktree.maxWorktrees must be a positive integer');
  }
  return value;
}

function _typedCommand(raw, label) {
  if (raw == null) return null;
  if (typeof raw === 'string') throw new Error(`worktree.${label}: free-form shell strings are forbidden; use { command, args }`);
  const command = String(raw.command || '').trim();
  if (!command) throw new Error(`worktree.${label}: command required`);
  const args = Array.isArray(raw.args) ? raw.args.map(String) : [];
  const timeoutMs = Math.max(1000, Number(raw.timeoutMs) || 300_000);
  return Object.freeze({ command, args: Object.freeze(args), timeoutMs });
}

function _nativeRuntimeType(raw) {
  if (raw == null || String(raw).trim() === '') {
    throw new Error('worktree.nativeRuntime is required and must be explicit (electron|node); inference is forbidden');
  }
  const value = String(raw);
  if (!NATIVE_RUNTIME_TYPES.includes(value)) {
    throw new Error(`worktree.nativeRuntime must be one of ${NATIVE_RUNTIME_TYPES.join('|')} (got ${value})`);
  }
  return value;
}

function _nativeModules(raw) {
  if (!Array.isArray(raw)) {
    throw new Error('worktree.nativeModules is required and must be an explicit array; node_modules/postinstall inference is forbidden');
  }
  const seen = new Set();
  return Object.freeze(raw.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`worktree.nativeModules[${index}] must be { name, verifier }`);
    }
    const name = String(item.name || '').trim();
    const verifier = String(item.verifier || '').trim();
    if (!name || /\s/.test(name)) throw new Error(`worktree.nativeModules[${index}].name must be a package name`);
    if (seen.has(name)) throw new Error(`worktree.nativeModules contains duplicate '${name}'`);
    if (!NATIVE_MODULE_VERIFIERS.includes(verifier)) {
      throw new Error(`worktree.nativeModules[${index}].verifier must be one of ${NATIVE_MODULE_VERIFIERS.join('|')}`);
    }
    if (verifier !== 'require' && verifier !== name) {
      throw new Error(`worktree.nativeModules[${index}] mis-declares '${name}' with verifier '${verifier}'`);
    }
    seen.add(name);
    return Object.freeze({ name, verifier });
  }));
}

function _installedDependencyVersions(graph) {
  if (graph instanceof Map) return new Map([...graph].map(([name, version]) => [String(name), String(version || '')]));
  if (Array.isArray(graph)) {
    return new Map(graph.map((entry, index) => {
      if (!entry || typeof entry !== 'object') throw new Error(`installedDependencyGraph[${index}] must be { name, version }`);
      return [String(entry.name || ''), String(entry.version || '')];
    }));
  }
  if (graph && typeof graph === 'object') {
    return new Map(Object.entries(graph).map(([name, value]) => [name, String(value?.version ?? value ?? '')]));
  }
  throw new Error('installedDependencyGraph must be a Map, object, or [{ name, version }] resolved from the slot');
}

/**
 * Validate declarations against a dependency graph already resolved from the
 * target slot. This function never scans node_modules and never reads package
 * lifecycle scripts; the caller must supply the slot-local resolved graph.
 */
export function validateDeclaredNativeModulesInstalled(nativeModules, installedDependencyGraph) {
  const versions = _installedDependencyVersions(installedDependencyGraph);
  for (const declaration of nativeModules) {
    const version = versions.get(declaration.name);
    if (!version) throw new Error(`worktree.nativeModules declares '${declaration.name}', but it is absent from the installed dependency graph`);
  }
  return Object.freeze(nativeModules.map(declaration => Object.freeze({
    ...declaration,
    lockedVersion: versions.get(declaration.name),
  })));
}

/**
 * @typedef {object} NativeModuleDeclaration
 * @property {string} name
 * @property {'better-sqlite3'|'node-pty'|'keytar'|'require'} verifier
 */

/**
 * @typedef {object} WorktreeConfig
 * @property {'required'|'preferred'|'disabled'} isolation
 * @property {'pool'|'copy-on-write'|'install'|'none'|'link'} dependencyMode
 * @property {{command:string,args:readonly string[],timeoutMs:number}|null} provision
 * @property {{command:string,args:readonly string[],timeoutMs:number}|null} prepare
 * @property {{command:string,args:readonly string[],timeoutMs:number}|null} verify
 * @property {'electron'|'node'} nativeRuntime
 * @property {readonly NativeModuleDeclaration[]} nativeModules
 * @property {1|2|3} [canarySlots]
 * @property {number} [maxWorktrees] Link-mode retained run-worktree/disk cap.
 */

/**
 * Parse a project's worktree config. Isolation is ALWAYS ON: every run executes
 * in its own worktree, for every project, with zero configuration. A configured
 * `isolation` value is still validated (garbage throws) but no longer changes
 * behavior — the required/preferred/disabled tri-state is retired. Dependency
 * provisioning stays declaration-driven: with no config it is 'none' (plain
 * `git worktree add`, nothing else), and a native runtime declaration is only
 * demanded when native modules are actually declared or a dependency mode
 * needs it.
 */
export function normalizeWorktreeConfig(raw = null, { installedDependencyGraph = null } = {}) {
  if (raw == null) {
    return Object.freeze({
      isolation: 'required', dependencyMode: 'none', provision: null, prepare: null, verify: null,
      nativeRuntime: null, nativeModules: Object.freeze([]),
    });
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('worktree config must be an object');
  for (const forbidden of ['inferNativeModules', 'scanNativeModules', 'nativeModulesFromPostinstall']) {
    if (raw[forbidden] != null) throw new Error(`worktree.${forbidden} is forbidden; native modules are declaration-only`);
  }
  if (raw.isolation != null && !ISOLATION_MODES.includes(String(raw.isolation))) {
    throw new Error(`worktree.isolation must be one of ${ISOLATION_MODES.join('|')} (got ${raw.isolation})`);
  }
  const dependencyMode = raw.dependencyMode == null ? 'none' : String(raw.dependencyMode);
  if (!DEPENDENCY_MODES.includes(dependencyMode)) throw new Error(`worktree.dependencyMode must be one of ${DEPENDENCY_MODES.join('|')} (got ${dependencyMode})`);
  const nativeModules = raw.nativeModules == null ? Object.freeze([]) : _nativeModules(raw.nativeModules);
  const needsNativeRuntime = nativeModules.length > 0;
  const nativeRuntime = raw.nativeRuntime == null
    ? (needsNativeRuntime
      ? _nativeRuntimeType(raw.nativeRuntime) // throws with the canonical message
      : null)
    : _nativeRuntimeType(raw.nativeRuntime);
  const maxWorktrees = _maxWorktrees(raw.maxWorktrees);
  if (raw.canarySlots != null && dependencyMode !== 'pool') {
    throw new Error("worktree.canarySlots is only valid for dependencyMode 'pool'; use worktree.maxWorktrees for link mode");
  }
  if (maxWorktrees != null && dependencyMode !== 'link') {
    throw new Error("worktree.maxWorktrees is only valid for dependencyMode 'link'; use worktree.canarySlots for pool mode");
  }
  const canarySlots = _canarySlots(raw.canarySlots);
  const canonicalBranch = raw.canonicalBranch == null ? null : String(raw.canonicalBranch).trim().replace(/^refs\/heads\//, '');
  const workspaceBranch = raw.workspaceBranch == null ? null : String(raw.workspaceBranch).trim().replace(/^refs\/heads\//, '');
  if (canonicalBranch && !isValidLocalBranchName(canonicalBranch)) throw new Error('worktree.canonicalBranch must be a valid local branch');
  if (workspaceBranch && !isValidLocalBranchName(workspaceBranch)) throw new Error('worktree.workspaceBranch must be a valid local branch');
  if (workspaceBranch && canonicalBranch && workspaceBranch === canonicalBranch) {
    throw new Error('worktree.workspaceBranch must be distinct from worktree.canonicalBranch');
  }
  if (installedDependencyGraph != null) validateDeclaredNativeModulesInstalled(nativeModules, installedDependencyGraph);
  return Object.freeze({
    isolation: 'required',
    dependencyMode,
    provision: _typedCommand(raw.provision, 'provision'),
    prepare: _typedCommand(raw.prepare, 'prepare'),
    verify: _typedCommand(raw.verify, 'verify'),
    nativeRuntime,
    nativeModules,
    ...(canarySlots == null ? {} : { canarySlots }),
    ...(maxWorktrees == null ? {} : { maxWorktrees }),
    ...(canonicalBranch == null ? {} : { canonicalBranch }),
    ...(workspaceBranch == null ? {} : { workspaceBranch }),
  });
}

/**
 * @typedef {object} ResolvedNativeRuntimeIdentity
 * @property {'electron'|'node'} type
 * @property {string} executable Slot-local process.execPath.
 * @property {string} version Slot-local process.versions.electron or .node.
 * @property {string} abi Slot-local process.versions.modules.
 * @property {NodeJS.Platform|string} platform
 * @property {string} arch
 */

export function normalizeResolvedNativeRuntimeIdentity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('native runtime identity must be an object');
  const type = _nativeRuntimeType(raw.type);
  const identity = {
    type,
    executable: String(raw.executable || '').trim(),
    version: String(raw.version || '').trim(),
    abi: String(raw.abi || '').trim(),
    platform: String(raw.platform || '').trim(),
    arch: String(raw.arch || '').trim(),
  };
  for (const [field, value] of Object.entries(identity)) {
    if (!value) throw new Error(`native runtime identity.${field} is required`);
  }
  if (!/^\d+$/.test(identity.abi)) throw new Error('native runtime identity.abi must be process.versions.modules');
  return Object.freeze(identity);
}

function _sha256(value, label) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) throw new Error(`${label} must be a SHA-256 hex digest`);
  return normalized;
}

/**
 * Freeze the complete dependency/native identity tuple. A verifier result is
 * intentionally absent: pass/fail is a gate attached to this identity, never
 * part of the fingerprint itself.
 */
export function normalizeNativeDependencyFingerprint(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('native dependency fingerprint must be an object');
  if (Object.hasOwn(raw, 'result') || Object.hasOwn(raw, 'passed') || Object.hasOwn(raw, 'verified')) {
    throw new Error('native dependency fingerprint is identity only; verification result must be attached as a gate');
  }
  const runtime = normalizeResolvedNativeRuntimeIdentity(raw.runtime);
  const observedAbi = String(raw.observedAbi || '').trim();
  if (!/^\d+$/.test(observedAbi)) throw new Error('native dependency fingerprint.observedAbi is required');
  if (observedAbi !== runtime.abi) throw new Error('native dependency fingerprint.observedAbi must match the resolved runtime ABI');
  const nativeModules = _nativeModules(raw.nativeModules).map((declaration, index) => {
    const lockedVersion = String(raw.nativeModules[index]?.lockedVersion || '').trim();
    if (!lockedVersion) throw new Error(`native dependency fingerprint.nativeModules[${index}].lockedVersion is required`);
    return Object.freeze({ ...declaration, lockedVersion });
  });
  if (raw.prepare != null && (typeof raw.prepare !== 'object' || Array.isArray(raw.prepare) || !Array.isArray(raw.prepare.args))) {
    throw new Error('native dependency fingerprint.prepare must be { command, args }');
  }
  const prepare = raw.prepare
    ? Object.freeze({ command: String(raw.prepare.command || '').trim(), args: Object.freeze(raw.prepare.args.map(String)) })
    : Object.freeze({ command: '', args: Object.freeze([]) });
  if (!Array.isArray(raw.verifiedNativeBinaryChecksums)
      || (nativeModules.length > 0 && raw.verifiedNativeBinaryChecksums.length === 0)) {
    throw new Error('native dependency fingerprint.verifiedNativeBinaryChecksums must cover every declared native module');
  }
  const checksums = Object.freeze(raw.verifiedNativeBinaryChecksums.map((entry, index) => {
    const name = String(entry?.name || '').trim();
    const path = String(entry?.path || '').trim();
    if (!nativeModules.some(module => module.name === name)) throw new Error(`verified checksum[${index}] names undeclared module '${name}'`);
    if (!path) throw new Error(`verified checksum[${index}].path is required`);
    return Object.freeze({ name, path, sha256: _sha256(entry.sha256, `verified checksum[${index}].sha256`) });
  }));
  for (const module of nativeModules) {
    if (!checksums.some(checksum => checksum.name === module.name)) {
      throw new Error(`native dependency fingerprint has no verified binary checksum for '${module.name}'`);
    }
  }
  const platform = String(raw.platform || runtime.platform).trim();
  const arch = String(raw.arch || runtime.arch).trim();
  if (platform !== runtime.platform || arch !== runtime.arch) {
    throw new Error('native dependency fingerprint platform/arch must match the resolved runtime identity');
  }
  const verifierSpecVersion = Number(raw.verifierSpecVersion);
  if (!Number.isInteger(verifierSpecVersion) || verifierSpecVersion <= 0) {
    throw new Error('native dependency fingerprint.verifierSpecVersion must be a positive integer');
  }
  return Object.freeze({
    lockfileHash: _sha256(raw.lockfileHash, 'native dependency fingerprint.lockfileHash'),
    runtime,
    observedAbi,
    platform,
    arch,
    nativeModules: Object.freeze(nativeModules),
    prepare,
    verifierSpecVersion,
    verifiedNativeBinaryChecksums: checksums,
  });
}

/**
 * @typedef {object} NativeDependencyFingerprint
 * @property {string} lockfileHash
 * @property {ResolvedNativeRuntimeIdentity} runtime
 * @property {string} observedAbi
 * @property {string} platform
 * @property {string} arch
 * @property {readonly (NativeModuleDeclaration & {lockedVersion:string})[]} nativeModules
 * @property {{command:string,args:readonly string[]}} prepare
 * @property {number} verifierSpecVersion
 * @property {readonly {name:string,path:string,sha256:string}[]} verifiedNativeBinaryChecksums
 */

export function attachNativeVerificationResult(fingerprint, result) {
  const identity = normalizeNativeDependencyFingerprint(fingerprint);
  if (!result || typeof result !== 'object' || typeof result.passed !== 'boolean') {
    throw new Error('native verification result gate requires { passed: boolean }');
  }
  return Object.freeze({ fingerprint: identity, result: Object.freeze({ ...result }) });
}

// ── Canonical-ref + baseline helpers ─────────────────────────────────────────

export function canonicalRefForBranch(branch) {
  const b = String(branch || '').trim();
  if (!b) throw new Error('canonicalRefForBranch: branch required');
  if (b.startsWith('refs/heads/')) return b;
  return `refs/heads/${b}`;
}

/**
 * Resolve the pinned baseline for a run — ONCE, at claim time. `runGit` is
 * injected ({args, cwd}) => {status, stdout} so this stays a pure contract in
 * Phase 0 and testable without a repo.
 */
export async function resolveBaselineCommit({ canonicalRef, cwd, runGit }) {
  const ref = canonicalRefForBranch(canonicalRef);
  const res = await runGit({ args: ['rev-parse', `${ref}^{commit}`], cwd });
  const hash = String(res?.stdout || '').trim().toLowerCase();
  if (res?.status !== 0 || !_COMMIT_RE.test(hash)) {
    throw new Error(`resolveBaselineCommit: could not resolve ${ref} (status=${res?.status})`);
  }
  return hash;
}

/**
 * Legacy detached-ref compare-and-swap command builder. Checked-out canonical
 * refs must publish through canonical-ref-publisher so their index and files
 * advance with the ref. The expected-old-value arm remains mandatory.
 */
export function buildCasRefUpdateArgs({ canonicalRef, newCommit, expectedOldCommit }) {
  const ref = canonicalRefForBranch(canonicalRef);
  if (!_COMMIT_RE.test(String(newCommit || ''))) throw new Error('casRefUpdate: newCommit must be a commit hash');
  if (!_COMMIT_RE.test(String(expectedOldCommit || ''))) throw new Error('casRefUpdate: expectedOldCommit is MANDATORY (the CAS arm) and must be a commit hash');
  return Object.freeze(['update-ref', ref, String(newCommit).toLowerCase(), String(expectedOldCommit).toLowerCase()]);
}

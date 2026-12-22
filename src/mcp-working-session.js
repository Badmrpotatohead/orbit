// MCP working-session identity (#7179a, #7683).
//
// Why this exists: external MCP clients reconnect. Every reconnect produces a
// fresh transport session id, and Orbit used to key worktree provisioning by
// that id. One long-lived agent task therefore provisioned a new worktree per
// reconnect, and each provisioning response replaced the caller's actual tool
// result with a "retry here" instruction — so the requested handler was never
// reached and the loop never terminated.
//
// Diagnostic and recovery sessions retain an explicit Orbit-issued handle:
//   • unguessable (32 random bytes, base64url, prefixed `ows_`),
//   • opaque (the caller learns nothing from its shape),
//   • bound to the authenticated caller, an explicit task scope, and a project,
//   • persisted (as a SHA-256 digest) so a valid handle resumes after restart.
//
// Apollo conversation workspaces also use this registry's binding helpers.
// External MCP dispatch never resolves those bindings; it requires a handle.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { physicalRelativePath } from './physical-path-identity.js';

export const WORKING_SESSION_HANDLE_PREFIX = 'ows_';
export const WORKING_SESSION_KIND = 'external-agent';
export const WORKING_SESSION_STORE_VERSION = 1;
export const WORKING_SESSION_OWNER_MARKER = '.orbit-session-owner.json';

// How long an ended registration is retained so a client still holding its
// handle is told the session ended rather than that the handle is unknown.
const ENDED_RECORD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export const WORKING_SESSION_REFUSALS = Object.freeze({
  MALFORMED: 'working_session_handle_malformed',
  UNKNOWN: 'working_session_handle_unknown',
  ENDED: 'working_session_ended',
  FOREIGN: 'working_session_caller_mismatch',
  PROJECT_MISMATCH: 'working_session_project_mismatch',
  NODE_MISMATCH: 'working_session_node_mismatch',
  WORKTREE_MISSING: 'working_session_worktree_missing',
  STALE_REGISTRATION: 'working_session_registration_stale',
  SETUP_REQUIRED: 'working_session_required',
  PUBLIC_CONTRACT_INVALID: 'working_session_contract_invalid',
  PATH_OUTSIDE_WORKSPACE: 'working_session_path_outside_workspace',
});

const HANDLE_PATTERN = /^ows_[A-Za-z0-9_-]{43}$/;

export function isWellFormedWorkingSessionHandle(value) {
  return HANDLE_PATTERN.test(String(value ?? '').trim());
}

export function hashWorkingSessionHandle(handle) {
  return createHash('sha256').update(String(handle ?? ''), 'utf8').digest('hex');
}

function defaultGenerateHandle() {
  return `${WORKING_SESSION_HANDLE_PREFIX}${randomBytes(32).toString('base64url')}`;
}

function defaultGenerateWorkspaceId() {
  return `ws-${randomBytes(8).toString('hex')}`;
}

function constantTimeDigestMatch(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * True when `candidate` is the workspace root or lives beneath it. Used to keep
 * a handle-carrying repository write inside its own worktree instead of letting
 * a canonical path through under a valid handle.
 */
export function isPathInsideWorkspace(candidate, workspaceRoot) {
  return physicalRelativePath(workspaceRoot, candidate) !== null;
}

export function workspacePathFor(candidate, workspaceRoot, projectRoot) {
  const relativePath = physicalRelativePath(projectRoot, candidate);
  if (relativePath === null) return null;
  return relativePath
    ? join(resolve(String(workspaceRoot)), ...relativePath.split(/[\\/]/))
    : resolve(String(workspaceRoot));
}

/**
 * Caller identity for a working session.
 *
 * This consumes the resolver outcome. Transport and relay-supplied account
 * hints are not identities and cannot claim another caller's working session.
 */
export function mcpWorkingSessionCallerKey(options = {}, originContext = {}) {
  const authorization = options?.authorization || {};
  const tokenId = options?.authenticatedTokenId || options?.mcpTokenId || originContext?.mcpTokenId;
  if (tokenId && ['operator', 'project-agent'].includes(authorization.authority)) return `token:${String(tokenId)}`;
  if (authorization.authority === 'operator' && authorization.accountId) return `account:${String(authorization.accountId)}`;
  if (authorization.authority === 'project-agent') return `project-agent:${authorization.requestedProject || 'unknown'}`;
  if (authorization.authority === 'self-referential-read-only') return 'cooperative:self-referential';
  if (authorization.authority === 'loopback-anonymous') return 'loopback:anonymous';
  return 'unauthenticated:unknown';
}

export function mcpWorkingSessionBindingKey({
  callerKey,
  projectSlug,
  nodeId,
  taskKey,
  authenticated = false,
} = {}) {
  const caller = String(callerKey ?? '').trim();
  const project = String(projectSlug ?? '').trim();
  const node = String(nodeId ?? '').trim();
  const task = String(taskKey ?? '').trim();
  if (!authenticated || !caller || !project || !node || !task) return null;
  return JSON.stringify([caller, project, node, task]);
}

function hashAutomaticBindingKey(bindingKey) {
  return bindingKey ? createHash('sha256').update(String(bindingKey), 'utf8').digest('hex') : null;
}

function sanitizeScope(value) {
  const cleaned = String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, 200);
  return cleaned;
}

function readOwnerMarker(worktreePath) {
  try {
    return JSON.parse(readFileSync(join(worktreePath, WORKING_SESSION_OWNER_MARKER), 'utf8'));
  } catch {
    return null;
  }
}

function defaultVerifyWorkspace(record) {
  if (!record?.worktreePath) {
    return { ok: false, code: WORKING_SESSION_REFUSALS.STALE_REGISTRATION, detail: 'registration has no workspace path' };
  }
  if (!existsSync(record.worktreePath)) {
    return { ok: false, code: WORKING_SESSION_REFUSALS.WORKTREE_MISSING, detail: 'the registered workspace directory no longer exists' };
  }
  const owner = readOwnerMarker(record.worktreePath);
  if (!owner) {
    return { ok: false, code: WORKING_SESSION_REFUSALS.STALE_REGISTRATION, detail: 'the workspace has no Orbit session owner marker' };
  }
  if (String(owner.kind) !== String(record.kind)
    || String(owner.sessionId) !== String(record.workspaceId)
    || String(owner.branch) !== String(record.branch)) {
    return { ok: false, code: WORKING_SESSION_REFUSALS.STALE_REGISTRATION, detail: 'the workspace on disk belongs to a different session record' };
  }
  return { ok: true };
}

/**
 * Public view of a record. Never includes a handle, and is only ever returned
 * to the caller the record belongs to.
 */
export function describeWorkingSession(record) {
  return {
    project: record.projectSlug,
    project_identity: { slug: record.projectSlug },
    node: {
      node_id: record.nodeId,
      node_label: record.nodeLabel ?? null,
      platform: record.nodePlatform ?? null,
    },
    task: record.taskScope,
    state: record.state,
    working_directory: record.worktreePath,
    branch: record.branch,
    canonical_ref: record.canonicalRef ?? null,
    baseline_commit: record.baselineCommit ?? null,
    created_at: record.createdAt,
    last_seen_at: record.lastSeenAt,
  };
}

/**
 * Create the working-session registry.
 *
 * `storePath` is a JSON file under Orbit's own state directory. It holds handle
 * digests, never handles, so a leaked store cannot be replayed as a credential.
 */
export function createMcpWorkingSessionRegistry({
  storePath,
  now = () => new Date().toISOString(),
  generateHandle = defaultGenerateHandle,
  generateWorkspaceId = defaultGenerateWorkspaceId,
  verifyWorkspace = defaultVerifyWorkspace,
  log = () => {},
} = {}) {
  if (!storePath) throw new Error('storePath is required for the MCP working-session registry');

  /** @type {Map<string, object>} registrationId -> record */
  let records = new Map();
  /** @type {Map<string, { recordId: string }>} */
  const automaticBindings = new Map();
  /** @type {Map<string, Promise<object>>} */
  const automaticStarts = new Map();
  let loaded = false;

  function load() {
    records = new Map();
    let raw;
    try {
      raw = readFileSync(storePath, 'utf8');
    } catch {
      loaded = true;
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      const cutoffMs = Date.parse(now()) - ENDED_RECORD_RETENTION_MS;
      for (const record of parsed?.sessions || []) {
        if (!record?.id || !record?.workspaceId) continue;
        // Ended records are kept only long enough to answer a stale client
        // truthfully ("that session ended"), then dropped so the store cannot
        // grow without bound. An active record is never pruned: it may hold
        // unintegrated work.
        if (record.state === 'ended') {
          const endedAtMs = Date.parse(String(record.endedAt || ''));
          if (Number.isFinite(endedAtMs) && Number.isFinite(cutoffMs) && endedAtMs < cutoffMs) continue;
        }
        records.set(String(record.id), {
          ...record,
          handleHashes: Array.isArray(record.handleHashes) ? record.handleHashes.map(String) : [],
        });
      }
    } catch (error) {
      // A corrupt store must never silently discard live worktrees, and must
      // never be treated as "no sessions exist" in a way that hands another
      // caller an existing workspace. Report the truth and keep the file.
      log(`[mcp-working-session] store unreadable, refusing to infer sessions: ${error?.message || error}`);
    }
    loaded = true;
  }

  function ensureLoaded() {
    if (!loaded) load();
  }

  function persist() {
    const payload = {
      version: WORKING_SESSION_STORE_VERSION,
      updatedAt: now(),
      sessions: [...records.values()],
    };
    mkdirSync(dirname(storePath), { recursive: true });
    const temporary = `${storePath}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(temporary, storePath);
  }

  function findByHandle(handle) {
    ensureLoaded();
    const digest = hashWorkingSessionHandle(handle);
    for (const record of records.values()) {
      for (const stored of record.handleHashes) {
        if (constantTimeDigestMatch(stored, digest)) return record;
      }
    }
    return null;
  }

  /**
   * Every direct start creates an independent diagnostic working session. A
   * direct task label is descriptive, not an attachment credential; automatic
   * task reuse is owned by ensureBound and its hashed binding identity.
   */
  async function start({ callerKey, taskScope, projectSlug, projectRoot, node = {}, provision, automaticBindingKey = null }) {
    ensureLoaded();
    if (!callerKey) throw new Error('callerKey is required to start a working session');
    if (!projectSlug) throw new Error('projectSlug is required to start a working session');
    const explicitScope = sanitizeScope(taskScope);
    const scope = explicitScope || `task:${generateWorkspaceId()}`;

    const workspaceId = generateWorkspaceId();
    const provisioned = await provision({ workspaceId, projectSlug, taskScope: scope });
    const handle = generateHandle();
    const record = {
      id: workspaceId,
      workspaceId,
      kind: WORKING_SESSION_KIND,
      callerKey,
      taskScope: scope,
      projectSlug,
      nodeId: String(node.nodeId || node.node_id || ''),
      nodeLabel: String(node.nodeLabel || node.node_label || '') || null,
      nodePlatform: String(node.platform || '') || null,
      projectRoot: projectRoot ? resolve(String(projectRoot)) : null,
      worktreePath: provisioned.worktreePath,
      branch: provisioned.branch,
      canonicalRef: provisioned.canonicalRef ?? null,
      baselineCommit: provisioned.baselineCommit ?? null,
      dependenciesLinked: provisioned.dependenciesLinked ?? null,
      state: 'active',
      handleHashes: [hashWorkingSessionHandle(handle)],
      createdAt: now(),
      lastSeenAt: now(),
      endedAt: null,
      automaticBindingKeyHash: hashAutomaticBindingKey(automaticBindingKey),
    };
    records.set(record.id, record);
    persist();
    return { ok: true, handle, record, reused: false, provisioned };
  }

  /**
   * Resolve a presented handle to its record and validate ownership plus
   * workspace identity. Diagnostics never disclose another caller's project,
   * task, or workspace path.
   */
  function attach({ handle, callerKey, projectSlug = null, nodeId = null, verify = true }) {
    ensureLoaded();
    const presented = String(handle ?? '').trim();
    if (!presented) {
      return {
        ok: false,
        code: WORKING_SESSION_REFUSALS.MALFORMED,
        message: 'No working session handle was supplied. Call orbit_start_worktree_session to get one, then pass it as working_session.',
      };
    }
    if (!isWellFormedWorkingSessionHandle(presented)) {
      return {
        ok: false,
        code: WORKING_SESSION_REFUSALS.MALFORMED,
        message: 'That working session handle is not a handle Orbit issues. Call orbit_start_worktree_session to get one.',
      };
    }
    const record = findByHandle(presented);
    if (!record) {
      return {
        ok: false,
        code: WORKING_SESSION_REFUSALS.UNKNOWN,
        message: 'Orbit does not recognise that working session handle. Call orbit_start_worktree_session to start a session; Orbit will not start one for you.',
      };
    }
    if (record.callerKey !== callerKey) {
      // Deliberately identical in shape to the unknown-handle refusal: a caller
      // must not be able to probe another caller's sessions.
      return {
        ok: false,
        code: WORKING_SESSION_REFUSALS.FOREIGN,
        message: 'That working session belongs to a different caller. Call orbit_start_worktree_session to start your own session.',
      };
    }
    if (record.state !== 'active') {
      return {
        ok: false,
        code: WORKING_SESSION_REFUSALS.ENDED,
        message: 'That working session is expired or closed. Call orbit_start_worktree_session to start a new one.',
      };
    }
    if (projectSlug && record.projectSlug !== projectSlug) {
      return {
        ok: false,
        code: WORKING_SESSION_REFUSALS.PROJECT_MISMATCH,
        message: `That working session is scoped to project "${record.projectSlug}", not "${projectSlug}". Start a separate session for "${projectSlug}".`,
        record,
      };
    }
    if (nodeId && record.nodeId && record.nodeId !== nodeId) {
      return {
        ok: false,
        code: WORKING_SESSION_REFUSALS.NODE_MISMATCH,
        message: 'That working session belongs to another Orbit node. Route the call to the node returned by orbit_start_worktree_session or start a session on this node.',
        record,
      };
    }
    if (verify) {
      const verified = verifyWorkspace(record);
      if (!verified.ok) {
        return {
          ok: false,
          code: verified.code,
          message: verified.code === WORKING_SESSION_REFUSALS.WORKTREE_MISSING
            ? `The workspace for this working session is gone (${verified.detail}). Orbit will not silently replace it: end the session with orbit_end_worktree_session, then start a new one.`
            : `This working session's registration no longer matches the workspace on disk (${verified.detail}). Orbit will not reassign ownership: end the session with orbit_end_worktree_session, then start a new one.`,
          record,
        };
      }
    }
    return { ok: true, record };
  }

  // Used only after the MCP dispatcher has authenticated an operator. The
  // operator reviews a worker-provided opaque handle; no caller ownership is
  // inferred from possession of that handle.
  function inspectForOperator(handle, { workspaceId = null, projectSlug = null, includeEnded = false } = {}) {
    ensureLoaded();
    const selected = workspaceId && projectSlug
      ? [...records.values()].filter(row => row.workspaceId === workspaceId && row.projectSlug === projectSlug) : [];
    const record = workspaceId && projectSlug
      ? selected.length === 1 ? selected[0] : null
      : isWellFormedWorkingSessionHandle(String(handle || '')) ? findByHandle(handle) : null;
    if (handle && record !== findByHandle(handle)) return null;
    if (!record || (projectSlug && record.projectSlug !== projectSlug)) return null;
    if (includeEnded && record.state === 'ended') return record;
    if (record.state !== 'active' || !verifyWorkspace(record).ok) return null;
    return record;
  }

  async function previewEndForOperator({ handle, workspaceId, projectSlug, nodeId, inspect }) {
    const record = inspectForOperator(handle, { workspaceId, projectSlug });
    if (!record || !nodeId || record.nodeId !== nodeId) {
      return { ok: false, retained: true, reason: 'session-recovery-selection-mismatch', message: 'Retained. Check the exact project/workspace ID, node and owner marker/path before requesting another preview.' };
    }
    const inspected = await inspect({ record });
    if (!inspected.ok) return inspected;
    const preview = { registry_record: structuredClone(record), workspace: inspected.snapshot };
    return { ok: true, preview, expected_preview: createHash('sha256').update(JSON.stringify(preview)).digest('hex') };
  }

  async function endForOperator({ handle, workspaceId, projectSlug, nodeId, expectedPreview, inspect, end: endWorkspace, operatorKey }) {
    if (!/^[a-f0-9]{64}$/.test(String(expectedPreview || ''))) return { ok: false, retained: true, reason: 'session-recovery-preview-required' };
    const record = inspectForOperator(handle, { workspaceId, projectSlug, includeEnded: true });
    if (!record || !nodeId || record.nodeId !== nodeId) return { ok: false, retained: true, reason: 'session-recovery-selection-mismatch' };
    if (record.state === 'ended') return { ok: true, removed: false, reason: 'already-ended', working_session_state: 'ended' };
    const validateBeforeCleanup = async () => {
      const current = await previewEndForOperator({ handle, workspaceId, projectSlug, nodeId, inspect });
      return current.ok && current.expected_preview === expectedPreview
        ? { ok: true } : { ok: false, removed: false, retained: true, reason: 'session-recovery-preview-stale', message: 'Session identity or state changed. Take a fresh recovery preview before applying.' };
    };
    let result;
    try {
      result = await endWorkspace({ record, validateBeforeCleanup, onCleanupSuccess: result => finishEnd(record, async () => result) });
      return { ...result, working_session_state: record.state };
    } finally {
      log(`[mcp-working-session] operator-recovery operator=${operatorKey} workspace=${record.workspaceId} project=${record.projectSlug} node=${record.nodeId} result=${result?.ok ? 'ended' : 'retained'} reason=${result?.reason || (result?.ok ? 'cleaned' : 'cleanup-error')}`);
    }
  }

  function touch(record) {
    if (!record || !records.has(record.id)) return;
    record.lastSeenAt = now();
    persist();
  }

  function bind({ bindingKey, record }) {
    if (!bindingKey || !record || record.state !== 'active' || !records.has(record.id)) return false;
    automaticBindings.set(bindingKey, { recordId: record.id });
    return true;
  }

  function resolveBound({ bindingKey, callerKey, projectSlug, nodeId, verify = true }) {
    if (!bindingKey) return null;
    ensureLoaded();
    let binding = automaticBindings.get(bindingKey);
    if (!binding) {
      const digest = hashAutomaticBindingKey(bindingKey);
      const persisted = [...records.values()].find(candidate => (
        candidate.state === 'active' && candidate.automaticBindingKeyHash === digest
      ));
      if (!persisted) return null;
      binding = { recordId: persisted.id };
      automaticBindings.set(bindingKey, binding);
    }
    const record = records.get(binding.recordId);
    if (!record || record.state !== 'active') {
      automaticBindings.delete(bindingKey);
      return null;
    }
    if (record.callerKey !== callerKey) return { ok: false, code: WORKING_SESSION_REFUSALS.FOREIGN, message: 'The automatic working-session binding belongs to another authenticated caller.' };
    if (record.projectSlug !== projectSlug) return { ok: false, code: WORKING_SESSION_REFUSALS.PROJECT_MISMATCH, message: 'The automatic working-session binding belongs to another project.' };
    if (nodeId && record.nodeId && record.nodeId !== nodeId) return { ok: false, code: WORKING_SESSION_REFUSALS.NODE_MISMATCH, message: 'The automatic working-session binding belongs to another Orbit node.' };
    if (verify) {
      const verified = verifyWorkspace(record);
      if (!verified.ok) return { ok: false, code: verified.code, message: verified.detail, record };
    }
    return { ok: true, record };
  }

  /**
   * Atomically resolve or create the workspace for one authenticated logical
   * task. The in-flight promise is the concurrency boundary: 100 simultaneous
   * calls for one task still invoke the existing provisioner exactly once.
   */
  async function ensureBound({
    bindingKey,
    callerKey,
    taskScope,
    projectSlug,
    projectRoot,
    node = {},
    provision,
  }) {
    if (!bindingKey) return null;
    const existing = resolveBound({
      bindingKey,
      callerKey,
      projectSlug,
      nodeId: node.nodeId || node.node_id || null,
    });
    if (existing) return { ...existing, reused: true };

    const digest = hashAutomaticBindingKey(bindingKey);
    const inFlight = automaticStarts.get(digest);
    if (inFlight) return { ...(await inFlight), reused: true };

    const pending = (async () => {
      const started = await start({
        callerKey,
        taskScope,
        projectSlug,
        projectRoot,
        node,
        provision,
        automaticBindingKey: bindingKey,
      });
      bind({ bindingKey, record: started.record });
      return { ok: true, record: started.record, provisioned: started.provisioned, reused: false };
    })();
    automaticStarts.set(digest, pending);
    try {
      return await pending;
    } finally {
      if (automaticStarts.get(digest) === pending) automaticStarts.delete(digest);
    }
  }

  function clearBindingsForRecord(recordId) {
    for (const [key, binding] of automaticBindings) {
      if (binding.recordId === recordId) automaticBindings.delete(key);
    }
  }

  /**
   * End exactly one working session. `end` performs the existing preservation
   * and salvage policy; the registration is only marked ended when it reports
   * success, so a retained worktree keeps a usable handle.
   */
  async function finishEnd(record, endWorkspace) {
    const result = await endWorkspace({ record });
    if (result?.ok === true) {
      record.state = 'ended';
      record.endedAt = now();
      clearBindingsForRecord(record.id);
      // The digests are kept so a client still holding the handle is told the
      // session ended rather than that its handle is unknown — a materially
      // more actionable answer. Ended records are pruned on load.
      persist();
    }
    return { ok: true, record, result };
  }

  async function end({ handle, callerKey, nodeId = null, end: endWorkspace }) {
    const attached = attach({ handle, callerKey, nodeId, verify: false });
    if (!attached.ok) return attached;
    return finishEnd(attached.record, endWorkspace);
  }

  function isWorkspaceClaimed(kind, workspaceId) {
    ensureLoaded();
    const id = String(workspaceId ?? '').trim();
    if (!id || String(kind ?? '') !== WORKING_SESSION_KIND) return false;
    for (const record of records.values()) {
      if (record.state === 'active' && record.workspaceId === id) return true;
    }
    return false;
  }

  function listForCaller(callerKey) {
    ensureLoaded();
    return [...records.values()]
      .filter(record => record.callerKey === callerKey && record.state === 'active')
      .map(describeWorkingSession);
  }

  function activeCount() {
    ensureLoaded();
    return [...records.values()].filter(record => record.state === 'active').length;
  }

  return {
    start,
    attach,
    inspectForOperator,
    previewEndForOperator,
    endForOperator,
    end,
    touch,
    bind,
    resolveBound,
    ensureBound,
    clearBindingsForRecord,
    isWorkspaceClaimed,
    listForCaller,
    activeCount,
    reload: load,
    storePath,
    // Exposed for diagnostics and tests only; never returned to a caller.
    _records: () => records,
  };
}

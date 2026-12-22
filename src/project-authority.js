import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, statfsSync } from 'node:fs';
import path from 'node:path';

import { getSivantsNodeId } from './multi-node.js';
import { getReadyProjectOperationCapabilities } from './project-operation-readiness.js';
import { getReadyProjectRoutingCapabilities } from './project-routing-readiness.js';
import { getOrbitRuntimeMode, WSL_NODE_MODE } from './runtime-mode.js';

export const PROJECT_AUTHORITY_SCHEMA_VERSION = 1;
export const PROJECT_AUTHORITY_LEASE_SCHEMA_VERSION = 1;
export const DEFAULT_PROJECT_AUTHORITY_LEASE_MS = 5 * 60 * 1000;
export const PROJECT_SNAPSHOT_CAPABILITY = 'project-snapshot-v1';
export const PROJECT_AUTHORITY_LEASE_CAPABILITY = 'project-authority-lease-v1';
export const PROJECT_AUTHORITY_CAPABILITIES = Object.freeze([
  PROJECT_SNAPSHOT_CAPABILITY,
  PROJECT_AUTHORITY_LEASE_CAPABILITY,
  'editor-authorize-v1',
  'wsl-browser-forward-v1',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OPAQUE_PROJECT_ID_RE = /^project_[0-9a-f-]{36}$/i;
const OPAQUE_REGISTRATION_ID_RE = /^registration_[0-9a-f-]{36}$/i;
const FORBIDDEN_WSL_FS_TYPES = new Set([
  0x01021997, // 9p / WSL drvfs
  0x517b, // SMB
  0xff534d42, // CIFS
]);

export class ProjectAuthorityError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProjectAuthorityError';
    this.code = code;
  }
}

export function isStableNodeId(value) {
  return UUID_RE.test(String(value || '').trim());
}

export function currentProjectAuthorityContext({
  platform = process.platform,
  runtimeMode,
  nodeId,
} = {}) {
  let mode = runtimeMode;
  if (!mode) {
    try {
      mode = getOrbitRuntimeMode();
    } catch (error) {
      throw new ProjectAuthorityError(
        'project_unavailable',
        'The project authority runtime is not available.',
      );
    }
  }
  const isWsl = mode?.kind === WSL_NODE_MODE;
  const authorityNodeId = String(
    nodeId || (isWsl ? mode.nodeId : getSivantsNodeId()) || '',
  ).trim().toLowerCase();
  if (isWsl && !isStableNodeId(authorityNodeId)) {
    throw new ProjectAuthorityError(
      'cloned_node_state',
      'The Linux authority does not have a valid stable node identity.',
    );
  }
  return Object.freeze({
    authorityNodeId: authorityNodeId || null,
    platform,
    environment: isWsl ? 'wsl2' : 'desktop',
    nodeKind: isWsl ? 'wsl-node' : 'desktop',
  });
}

function rejectUnsafeWslPath(value) {
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    throw new ProjectAuthorityError('unsafe_native_path', 'The Linux project path is not native.');
  }
  if (
    /^\/mnt(?:\/|$)/i.test(value)
    || /^\/run\/desktop\/mnt(?:\/|$)/i.test(value)
    || /^\/media\/(?:sf_|[a-z](?:\/|$))/i.test(value)
    || /^[a-z]:/i.test(value)
  ) {
    throw new ProjectAuthorityError('unsafe_native_path', 'Windows-mounted project paths are not allowed.');
  }
  if (value.split('/').includes('..')) {
    throw new ProjectAuthorityError('unsafe_native_path', 'Project path traversal is not allowed.');
  }
}

export function canonicalizeAuthorityProjectPath(value, {
  platform = process.platform,
  environment = 'desktop',
  realpath = realpathSync.native,
  lstat = lstatSync,
  statfs = statfsSync,
} = {}) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new ProjectAuthorityError('unsafe_native_path', 'The project path is invalid.');
  }
  const raw = value.trim();
  const wsl = platform === 'linux' && environment === 'wsl2';
  if (wsl) rejectUnsafeWslPath(raw);

  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(raw)) {
    throw new ProjectAuthorityError('unsafe_native_path', 'The project path must be absolute.');
  }
  const normalized = pathApi.normalize(raw);
  if (wsl && normalized !== raw.replace(/\/+$/, '') && !(raw === '/' && normalized === '/')) {
    throw new ProjectAuthorityError('unsafe_native_path', 'The Linux project path must already be canonical.');
  }

  let canonical;
  try {
    canonical = realpath(normalized);
    const file = lstat(normalized);
    if (!file.isDirectory() || file.isSymbolicLink()) {
      throw new ProjectAuthorityError('unsafe_native_path', 'The project root must be a real directory.');
    }
  } catch (error) {
    if (error instanceof ProjectAuthorityError) throw error;
    throw new ProjectAuthorityError('unsafe_native_path', 'The project root cannot be validated.');
  }
  if (wsl) {
    rejectUnsafeWslPath(canonical);
    if (canonical !== normalized) {
      throw new ProjectAuthorityError('unsafe_native_path', 'The project root escapes through a symlink.');
    }
    try {
      const type = Number(statfs(canonical)?.type);
      if (FORBIDDEN_WSL_FS_TYPES.has(type)) {
        throw new ProjectAuthorityError('unsafe_native_path', 'The project root is not on native Linux storage.');
      }
    } catch (error) {
      if (error instanceof ProjectAuthorityError) throw error;
      throw new ProjectAuthorityError('unsafe_native_path', 'The project filesystem cannot be validated.');
    }
  }
  return canonical;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sourceDigest({ slug, displayName, canonicalPath, availability }) {
  return createHash('sha256')
    .update(stableJson({ slug, displayName, canonicalPath, availability }), 'utf8')
    .digest('hex');
}

function opaqueProjectId(project) {
  return OPAQUE_PROJECT_ID_RE.test(String(project?.authority?.projectId || ''))
    ? project.authority.projectId
    : (OPAQUE_PROJECT_ID_RE.test(String(project?.id || '')) ? project.id : `project_${randomUUID()}`);
}

function opaqueRegistrationId(project, preferred) {
  if (OPAQUE_REGISTRATION_ID_RE.test(String(preferred || ''))) return preferred;
  if (OPAQUE_REGISTRATION_ID_RE.test(String(project?.authority?.registrationId || ''))) {
    return project.authority.registrationId;
  }
  return `registration_${randomUUID()}`;
}

function gitIdentityEvidence(project) {
  const sha = project?.git?.initialCommitSha || project?.git?.head || null;
  const tree = project?.git?.initialCommitTreeHash || null;
  if (!sha && !tree) return null;
  return Object.freeze({ worktreeId: tree, head: sha });
}

function leaseTimestamp(value, fallback = null) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

function leaseNow(value = null) {
  return leaseTimestamp(value, new Date().toISOString());
}

function leaseExpiry(now, ttlMs) {
  const duration = Math.max(1_000, Number(ttlMs) || DEFAULT_PROJECT_AUTHORITY_LEASE_MS);
  return new Date(Date.parse(now) + duration).toISOString();
}

function normalizeLeaseEvidence(evidence, nodeId, recordedAt) {
  const source = evidence && typeof evidence === 'object' && !Array.isArray(evidence)
    ? evidence
    : {};
  return {
    nodeId,
    recordedAt: leaseTimestamp(source.recordedAt || source.observedAt, recordedAt),
    head: typeof source.head === 'string' && source.head.trim() ? source.head.trim() : null,
    worktreeId: typeof source.worktreeId === 'string' && source.worktreeId.trim()
      ? source.worktreeId.trim()
      : null,
    artifactRef: typeof source.artifactRef === 'string' && source.artifactRef.trim()
      ? source.artifactRef.trim()
      : null,
    writeId: typeof source.writeId === 'string' && source.writeId.trim()
      ? source.writeId.trim()
      : null,
    provenance: typeof source.provenance === 'string' && source.provenance.trim()
      ? source.provenance.trim()
      : null,
  };
}

function currentLease(record) {
  const lease = record?.projectLease;
  return lease?.schemaVersion === PROJECT_AUTHORITY_LEASE_SCHEMA_VERSION ? lease : null;
}

function nextConfirmedLease(record, {
  nodeId,
  authorityNodeId,
  now,
  ttlMs,
  provisionalLease = null,
}) {
  const previous = currentLease(record);
  const continuing = previous?.state === 'confirmed' && previous.holderNodeId === nodeId;
  const issuedAt = continuing ? previous.issuedAt : now;
  return {
    schemaVersion: PROJECT_AUTHORITY_LEASE_SCHEMA_VERSION,
    leaseId: continuing ? previous.leaseId : `project-lease_${randomUUID()}`,
    projectId: record.projectId,
    authorityNodeId,
    holderNodeId: nodeId,
    state: 'confirmed',
    generation: Math.max(0, Number(previous?.generation) || 0) + (continuing ? 0 : 1),
    issuedAt,
    renewedAt: now,
    expiresAt: leaseExpiry(now, ttlMs),
    provisionalSince: null,
    confirmedFromLeaseId: provisionalLease?.leaseId || null,
    warning: null,
    evidence: Array.isArray(provisionalLease?.evidence)
      ? structuredClone(provisionalLease.evidence).slice(-32)
      : (continuing && Array.isArray(previous.evidence) ? structuredClone(previous.evidence).slice(-32) : []),
  };
}

function nextProvisionalLease(record, { nodeId, authorityNodeId, now, ttlMs, evidence }) {
  const previous = currentLease(record);
  const continuing = previous?.state === 'provisional' && previous.holderNodeId === nodeId;
  const event = evidence ? normalizeLeaseEvidence(evidence, nodeId, now) : null;
  const events = continuing && Array.isArray(previous.evidence) ? structuredClone(previous.evidence) : [];
  if (event) events.push(event);
  return {
    schemaVersion: PROJECT_AUTHORITY_LEASE_SCHEMA_VERSION,
    leaseId: continuing ? previous.leaseId : `project-lease_${randomUUID()}`,
    projectId: record.projectId,
    authorityNodeId,
    holderNodeId: nodeId,
    state: 'provisional',
    generation: Math.max(0, Number(previous?.generation) || 0) + (continuing ? 0 : 1),
    issuedAt: continuing ? previous.issuedAt : now,
    renewedAt: now,
    expiresAt: leaseExpiry(now, ttlMs),
    provisionalSince: continuing ? previous.provisionalSince : now,
    confirmedFromLeaseId: null,
    warning: 'Primary node is offline. Continuing locally; work will need reconciliation.',
    observedConfirmedLease: !continuing && previous?.state === 'confirmed'
      ? structuredClone(previous)
      : (previous?.observedConfirmedLease ? structuredClone(previous.observedConfirmedLease) : null),
    evidence: events.slice(-32),
  };
}

/**
 * The single project-lease claim/renew path for local-primary and remote work.
 * A reachable arbiter serializes confirmed leases. An unreachable arbiter is
 * fail-open and records a provisional lease so work is never stranded.
 */
export function claimProjectAuthorityLease(record, {
  nodeId,
  authorityNodeId = record?.authorityNodeId,
  authorityReachable,
  now = null,
  ttlMs = DEFAULT_PROJECT_AUTHORITY_LEASE_MS,
  evidence = null,
} = {}) {
  if (!record || typeof record !== 'object') {
    throw new ProjectAuthorityError('project_unregistered', 'The project authority record is unavailable.');
  }
  const claimant = String(nodeId || '').trim().toLowerCase();
  const arbiter = String(authorityNodeId || '').trim().toLowerCase();
  if (!isStableNodeId(claimant) || !isStableNodeId(arbiter)) {
    throw new ProjectAuthorityError('cloned_node_state', 'A stable node identity is required for a project lease.');
  }
  const timestamp = leaseNow(now);
  if (authorityReachable !== true) {
    const lease = nextProvisionalLease(record, {
      nodeId: claimant,
      authorityNodeId: arbiter,
      now: timestamp,
      ttlMs,
      evidence,
    });
    record.projectLease = lease;
    return { allowed: true, status: 'provisional', warning: lease.warning, lease };
  }

  const existing = currentLease(record);
  const activeConfirmed = existing?.state === 'confirmed'
    && Date.parse(existing.expiresAt) > Date.parse(timestamp);
  if (activeConfirmed && existing.holderNodeId !== claimant) {
    return {
      allowed: false,
      status: 'held',
      code: 'project_lease_held',
      holderNodeId: existing.holderNodeId,
      lease: structuredClone(existing),
    };
  }
  const lease = nextConfirmedLease(record, {
    nodeId: claimant,
    authorityNodeId: arbiter,
    now: timestamp,
    ttlMs,
  });
  record.projectLease = lease;
  record.authorityNodeId = claimant;
  return {
    allowed: true,
    status: activeConfirmed ? 'renewed' : 'confirmed',
    lease,
  };
}

/**
 * Record a project write only after traversing the lease claim path. This is
 * intentionally the entry point for the authority node's own local writes too.
 */
export function recordProjectAuthorityWrite(record, options = {}) {
  const decision = claimProjectAuthorityLease(record, { ...options, evidence: null });
  if (!decision.allowed) return decision;
  const timestamp = leaseNow(options.now);
  const event = normalizeLeaseEvidence(options.evidence, decision.lease.holderNodeId, timestamp);
  const evidence = Array.isArray(decision.lease.evidence) ? decision.lease.evidence : [];
  const duplicate = event.writeId && evidence.some((entry) => entry.writeId === event.writeId);
  if (!duplicate) evidence.push(event);
  decision.lease.evidence = evidence.slice(-32);
  decision.lease.lastWriteAt = event.recordedAt;
  return { ...decision, evidence: event };
}

function leaseEvidenceEnvelope(lease) {
  if (!lease) return null;
  return {
    leaseId: lease.leaseId,
    nodeId: lease.holderNodeId,
    state: lease.state,
    issuedAt: lease.issuedAt,
    renewedAt: lease.renewedAt,
    expiresAt: lease.expiresAt,
    evidence: Array.isArray(lease.evidence) ? structuredClone(lease.evidence) : [],
  };
}

function authorityWorkedSince(lease, since) {
  const boundary = Date.parse(since || 0);
  return Array.isArray(lease?.evidence) && lease.evidence.some((entry) => (
    Date.parse(entry.recordedAt || 0) >= boundary
  ));
}

/**
 * Reconcile offline leases at the authority. Safe confirmation is automatic;
 * any competing work is persisted as operator evidence and never merged.
 */
export function reconcileProjectAuthorityLeases(record, {
  provisionalLeases = [],
  now = null,
  ttlMs = DEFAULT_PROJECT_AUTHORITY_LEASE_MS,
  parkEvidence = null,
  notify = null,
} = {}) {
  const candidates = (Array.isArray(provisionalLeases) ? provisionalLeases : [provisionalLeases])
    .filter((lease) => lease?.state === 'provisional'
      && lease.projectId === record?.projectId
      && isStableNodeId(lease.holderNodeId));
  if (candidates.length === 0) return { status: 'noop', confirmed: [], conflicts: [] };

  const confirmed = currentLease(record);
  const candidateNodes = new Set(candidates.map((lease) => lease.holderNodeId));
  const competingProvisional = candidateNodes.size > 1;
  const conflictsWithAuthority = candidates.some((lease) => (
    confirmed?.state === 'confirmed'
    && confirmed.holderNodeId !== lease.holderNodeId
    && authorityWorkedSince(confirmed, lease.provisionalSince || lease.issuedAt)
  ));

  if (competingProvisional || conflictsWithAuthority) {
    const conflictId = `project-authority-conflict_${randomUUID()}`;
    const refName = `refs/orbit/project-authority-conflicts/${record.projectId}/${conflictId}`;
    const evidence = {
      schemaVersion: 1,
      conflictId,
      projectId: record.projectId,
      detectedAt: leaseNow(now),
      authority: leaseEvidenceEnvelope(confirmed),
      provisional: candidates.map(leaseEvidenceEnvelope),
      resolution: 'operator_required',
      automaticMerge: false,
    };
    let parked = { refName };
    let parkingError = null;
    if (typeof parkEvidence === 'function') {
      try {
        const result = parkEvidence({ refName, evidence: structuredClone(evidence) });
        if (typeof result === 'string') parked = { refName: result };
        else if (result && typeof result === 'object') parked = { refName, ...result };
      } catch (error) {
        parkingError = error?.message || String(error);
      }
    }
    const conflict = { ...evidence, evidenceRef: parked.refName, parkingError };
    if (!Array.isArray(record.reconciliationConflicts)) record.reconciliationConflicts = [];
    record.reconciliationConflicts.push(conflict);
    const notification = {
      type: 'project-authority-conflict',
      severity: 'warning',
      projectId: record.projectId,
      message: 'Two nodes worked this project. Review both sides before choosing an authority; Orbit did not merge them.',
      evidenceRef: parked.refName,
      nodeIds: [...new Set([
        confirmed?.holderNodeId,
        ...candidates.map((lease) => lease.holderNodeId),
      ].filter(Boolean))],
    };
    if (typeof notify === 'function') {
      try { notify(notification); } catch { /* durable conflict evidence remains authoritative */ }
    }
    return { status: 'conflict', confirmed: [], conflicts: [conflict], notification };
  }

  const provisional = candidates[0];
  const timestamp = leaseNow(now);
  const lease = nextConfirmedLease(record, {
    nodeId: provisional.holderNodeId,
    authorityNodeId: record.authorityNodeId,
    now: timestamp,
    ttlMs,
    provisionalLease: provisional,
  });
  record.projectLease = lease;
  record.authorityNodeId = provisional.holderNodeId;
  return { status: 'confirmed', confirmed: [lease], conflicts: [] };
}

export function ensureProjectAuthorityRecord(project, {
  slug,
  authority,
  preferredRegistrationId = null,
  pathValidation = {},
} = {}) {
  if (!project || typeof project !== 'object' || Array.isArray(project)) {
    throw new ProjectAuthorityError('project_unregistered', 'The project is not registered.');
  }
  const context = authority || currentProjectAuthorityContext();
  if (!context.authorityNodeId) {
    return { changed: false, compatibleLocalOnly: true, record: null };
  }
  if (!isStableNodeId(context.authorityNodeId)) {
    if (context.environment === 'wsl2') {
      throw new ProjectAuthorityError('cloned_node_state', 'The Linux authority identity is invalid.');
    }
    return { changed: false, compatibleLocalOnly: true, record: null };
  }
  const projectSlug = String(slug || project.slug || '').trim();
  const displayName = String(project.display_name || project.displayName || projectSlug).trim() || projectSlug;
  const canonicalPath = canonicalizeAuthorityProjectPath(project.path, {
    platform: context.platform,
    environment: context.environment,
    ...pathValidation,
  });
  const availability = project.status === 'disabled' ? 'unavailable' : 'available';
  const digest = sourceDigest({ slug: projectSlug, displayName, canonicalPath, availability });
  const previous = project.authority?.schemaVersion === PROJECT_AUTHORITY_SCHEMA_VERSION
    ? project.authority
    : null;
  const priorDigest = project.authorityMigration?.sourceDigest || null;
  const pathChanged = !!previous && previous.canonicalPath !== canonicalPath;
  const sourceChanged = priorDigest !== digest;
  const revision = Math.max(1, Number(previous?.registrationRevision) || 1)
    + (previous && sourceChanged ? 1 : 0);
  const registrationId = pathChanged
    ? `registration_${randomUUID()}`
    : opaqueRegistrationId(project, preferredRegistrationId);
  const priorRouting = previous?.routing?.schemaVersion === 1
    && Number.isSafeInteger(previous.routing.generation)
    && previous.routing.generation >= 1
    ? previous.routing
    : null;
  const routing = priorRouting
    ? structuredClone(priorRouting)
    : {
      schemaVersion: 1,
      generation: 1,
      committedAuthorityNodeId: context.authorityNodeId,
      state: 'active',
      transactionId: null,
      portabilityState: 'local',
    };

  const record = {
    schemaVersion: PROJECT_AUTHORITY_SCHEMA_VERSION,
    projectId: opaqueProjectId(project),
    registrationId,
    displayName,
    slug: projectSlug,
    authorityNodeId: context.authorityNodeId,
    canonicalPath,
    availability,
    capabilities: [
      ...PROJECT_AUTHORITY_CAPABILITIES,
      ...getReadyProjectOperationCapabilities(),
      ...getReadyProjectRoutingCapabilities(),
    ],
    registrationRevision: previous ? revision : 1,
    gitIdentity: gitIdentityEvidence(project),
    commandBindingRevision: Math.max(1, Number(previous?.commandBindingRevision) || 1),
    routing,
    projectLease: previous?.projectLease
      ? structuredClone(previous.projectLease)
      : null,
    reconciliationConflicts: Array.isArray(previous?.reconciliationConflicts)
      ? structuredClone(previous.reconciliationConflicts)
      : [],
  };
  if (!record.projectLease) {
    claimProjectAuthorityLease(record, {
      nodeId: context.authorityNodeId,
      authorityNodeId: context.authorityNodeId,
      authorityReachable: true,
    });
  } else if (
    record.projectLease.holderNodeId === context.authorityNodeId
    && Date.parse(record.projectLease.expiresAt) <= Date.now()
  ) {
    claimProjectAuthorityLease(record, {
      nodeId: context.authorityNodeId,
      authorityNodeId: record.authorityNodeId,
      authorityReachable: true,
    });
  }
  const changed = stableJson(previous) !== stableJson(record) || priorDigest !== digest;
  if (changed) {
    project.authority = record;
    project.authorityMigration = {
      schemaVersion: 1,
      sourceDigest: digest,
    };
  }
  return { changed, compatibleLocalOnly: false, record };
}

export function migrateProjectAuthorityRecords(config, options = {}) {
  const projects = config?.projects && typeof config.projects === 'object'
    ? config.projects
    : {};
  const records = [];
  const failures = [];
  let changed = false;
  for (const [slug, project] of Object.entries(projects)) {
    try {
      const migrated = ensureProjectAuthorityRecord(project, { ...options, slug });
      changed ||= migrated.changed;
      if (migrated.record) records.push(migrated.record);
    } catch (error) {
      failures.push({
        slug,
        code: error?.code || 'project_unavailable',
      });
    }
  }
  return { changed, records, failures };
}

export function removeProjectAuthorityRegistration(project) {
  if (!project?.authority) return null;
  return {
    projectId: project.authority.projectId,
    registrationId: project.authority.registrationId,
    authorityNodeId: project.authority.authorityNodeId,
    registrationRevision: project.authority.registrationRevision,
    projectLease: project.authority.projectLease
      ? structuredClone(project.authority.projectLease)
      : null,
  };
}

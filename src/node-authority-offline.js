import { randomUUID } from 'node:crypto';

import { reconcileProjectAuthorityLeases } from './project-authority.js';

export const OFFLINE_AUTHORITY_WARNING = 'Primary node is offline. Continue locally? Work will need reconciliation.';
export const NODE_AUTHORITY_RECONCILIATION_SCHEMA_VERSION = 1;

function normalizedNode(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizedPrompt(value) {
  return String(value ?? '').trim().replace(/^#/, '').toLowerCase();
}

function timestamp(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

function stableValue(value) {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableValue(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function completionIdentity(entry) {
  return `${normalizedNode(entry?.sourceNode || entry?.node || 'legacy')}\0${normalizedPrompt(entry?.promptNumber ?? entry?.number)}`;
}

function sortCompletions(entries) {
  return entries.sort((left, right) => {
    const timeDifference = timestamp(right?.timestamp || right?.date) - timestamp(left?.timestamp || left?.date);
    if (timeDifference) return timeDifference;
    return completionIdentity(left).localeCompare(completionIdentity(right));
  });
}

function evidenceRef(sessionId, kind) {
  return `refs/orbit/node-authority-reconciliation/${sessionId}/${kind}/${randomUUID()}`;
}

function parkUnsafeEvidence({ sessionId, kind, evidence, parkEvidence, report }) {
  const defaultRef = evidenceRef(sessionId, kind);
  let parked = { refName: defaultRef };
  let parkingError = null;
  if (typeof parkEvidence === 'function') {
    try {
      const result = parkEvidence({ refName: defaultRef, evidence: structuredClone(evidence) });
      if (typeof result === 'string') parked = { refName: result };
      else if (result && typeof result === 'object') parked = { refName: defaultRef, ...result };
    } catch (error) {
      parkingError = error?.message || String(error);
    }
  }
  const item = { kind, evidenceRef: parked.refName, parkingError };
  report.evidenceParked.push(item);
  return item;
}

function completionCollisionGroups(authorityEntries, offlineEntries) {
  const groups = new Map();
  for (const entry of [...authorityEntries, ...offlineEntries]) {
    const number = normalizedPrompt(entry?.promptNumber ?? entry?.number);
    if (!number) continue;
    const current = groups.get(number) || [];
    current.push(entry);
    groups.set(number, current);
  }
  const offlineSet = new Set(offlineEntries);
  return [...groups.entries()].filter(([, entries]) => (
    entries.some(entry => offlineSet.has(entry))
    && new Set(entries.map(entry => normalizedNode(entry?.sourceNode || entry?.node || 'legacy'))).size > 1
  ));
}

function mergeCompletionEntries(authorityEntries, offlineEntries, collisionNumbers) {
  const byIdentity = new Map();
  for (const entry of authorityEntries) byIdentity.set(completionIdentity(entry), structuredClone(entry));
  let merged = 0;
  let deduped = 0;
  for (const entry of offlineEntries) {
    const number = normalizedPrompt(entry?.promptNumber ?? entry?.number);
    if (!number || collisionNumbers.has(number)) continue;
    const key = completionIdentity(entry);
    if (byIdentity.has(key)) {
      deduped += 1;
      continue;
    }
    byIdentity.set(key, structuredClone(entry));
    merged += 1;
  }
  return { entries: sortCompletions([...byIdentity.values()]), merged, deduped };
}

/**
 * Reconcile one accepted offline window. Unsafe evidence is parked first and
 * the corresponding authority-side value is never mutated.
 */
export function reconcileOfflineAuthorityWindow({
  sessionId,
  authorityCompletionEntries = [],
  offlineCompletionEntries = [],
  projects = [],
  registryWrites = [],
  numberBlocks = [],
  now = new Date().toISOString(),
  parkEvidence = null,
  notify = null,
} = {}) {
  const reconciliationId = String(sessionId || `reconciliation-${randomUUID()}`);
  const report = {
    schemaVersion: NODE_AUTHORITY_RECONCILIATION_SCHEMA_VERSION,
    reconciliationId,
    reconciledAt: new Date(now).toISOString(),
    automatic: {
      numberBlocks: { checked: numberBlocks.length, action: 'none', reason: 'collision-free by construction' },
      completionLog: { merged: 0, deduped: 0, entries: [] },
      projectLeases: { confirmed: [] },
      registryWrites: { merged: [] },
    },
    needsDecision: {
      projectLeases: [],
      duplicatePromptNumbers: [],
      newerAuthorityValues: [],
    },
    evidenceParked: [],
  };

  const collisionGroups = completionCollisionGroups(authorityCompletionEntries, offlineCompletionEntries);
  const collisionNumbers = new Set(collisionGroups.map(([number]) => number));
  for (const [promptNumber, entries] of collisionGroups) {
    const evidence = {
      type: 'duplicate-prompt-number-alarm',
      promptNumber,
      automaticMerge: false,
      entries: structuredClone(entries),
    };
    const parked = parkUnsafeEvidence({
      sessionId: reconciliationId,
      kind: 'duplicate-prompt-number',
      evidence,
      parkEvidence,
      report,
    });
    const alarm = { ...evidence, evidenceRef: parked.evidenceRef, parkingError: parked.parkingError };
    report.needsDecision.duplicatePromptNumbers.push(alarm);
    if (typeof notify === 'function') {
      try {
        notify({
          type: 'duplicate-prompt-number-alarm',
          severity: 'alarm',
          message: `Prompt #${promptNumber} was produced by more than one node. Orbit did not merge it; the block allocator may be broken.`,
          evidenceRef: parked.evidenceRef,
        });
      } catch { /* the report and parked evidence remain durable */ }
    }
  }

  const completionMerge = mergeCompletionEntries(
    authorityCompletionEntries,
    offlineCompletionEntries,
    collisionNumbers,
  );
  report.automatic.completionLog = completionMerge;

  for (const project of projects) {
    const result = reconcileProjectAuthorityLeases(project.record, {
      provisionalLeases: project.provisionalLeases,
      now,
      parkEvidence: ({ refName, evidence }) => {
        const parked = parkUnsafeEvidence({
          sessionId: reconciliationId,
          kind: 'project-lease',
          evidence,
          parkEvidence: parkEvidence
            ? payload => parkEvidence({ ...payload, suggestedRefName: refName })
            : null,
          report,
        });
        return { refName: parked.evidenceRef };
      },
      notify,
    });
    if (result.status === 'confirmed') {
      report.automatic.projectLeases.confirmed.push(...result.confirmed.map(lease => ({
        projectId: lease.projectId,
        holderNodeId: lease.holderNodeId,
        leaseId: lease.leaseId,
      })));
    } else if (result.status === 'conflict') {
      report.needsDecision.projectLeases.push(...result.conflicts);
    }
  }

  for (const write of registryWrites) {
    const authorityNewer = timestamp(write?.authorityUpdatedAt) > timestamp(write?.offlineUpdatedAt);
    const valuesDiffer = stableValue(write?.authorityValue) !== stableValue(write?.offlineValue);
    if (authorityNewer && valuesDiffer) {
      const evidence = {
        type: 'newer-authority-value',
        registry: write.registry,
        key: write.key,
        authorityValue: structuredClone(write.authorityValue),
        offlineValue: structuredClone(write.offlineValue),
        authorityUpdatedAt: write.authorityUpdatedAt,
        offlineUpdatedAt: write.offlineUpdatedAt,
        automaticMerge: false,
      };
      const parked = parkUnsafeEvidence({
        sessionId: reconciliationId,
        kind: 'newer-authority-value',
        evidence,
        parkEvidence,
        report,
      });
      report.needsDecision.newerAuthorityValues.push({ ...evidence, evidenceRef: parked.evidenceRef });
      continue;
    }
    report.automatic.registryWrites.merged.push({
      registry: write.registry,
      key: write.key,
      value: structuredClone(valuesDiffer ? write.offlineValue : write.authorityValue),
      updatedAt: valuesDiffer ? write.offlineUpdatedAt : write.authorityUpdatedAt,
      deduped: !valuesDiffer,
    });
  }

  report.readable = formatOfflineReconciliationReport(report);
  return report;
}

export function formatOfflineReconciliationReport(report) {
  const automatic = report?.automatic || {};
  const decisions = report?.needsDecision || {};
  const merged = [
    `Number blocks: no action (${automatic.numberBlocks?.reason || 'collision-free by construction'}).`,
    `Completion log: ${automatic.completionLog?.merged || 0} merged, ${automatic.completionLog?.deduped || 0} deduped.`,
    `Project leases: ${automatic.projectLeases?.confirmed?.length || 0} uncontested provisional lease(s) confirmed.`,
    `Registry writes: ${automatic.registryWrites?.merged?.length || 0} safe value(s) merged.`,
  ];
  const decisionCount = (decisions.projectLeases?.length || 0)
    + (decisions.duplicatePromptNumbers?.length || 0)
    + (decisions.newerAuthorityValues?.length || 0);
  const refs = (report?.evidenceParked || []).map(item => item.evidenceRef).filter(Boolean);
  return [
    'Reconciliation report',
    'Merged automatically:',
    ...merged.map(line => `- ${line}`),
    'Needs a decision:',
    `- ${decisionCount} contested item(s): ${decisions.projectLeases?.length || 0} project lease(s), ${decisions.duplicatePromptNumbers?.length || 0} duplicate prompt-number alarm(s), ${decisions.newerAuthorityValues?.length || 0} newer authority value(s).`,
    'Evidence parked:',
    ...(refs.length ? refs.map(ref => `- ${ref}`) : ['- none']),
  ].join('\n');
}

/** One warning/decision and one provenance marker per continuous partition. */
export class OfflineAuthoritySession {
  constructor({ nodeId, now = () => new Date().toISOString(), reconcile = reconcileOfflineAuthorityWindow } = {}) {
    this.nodeId = normalizedNode(nodeId);
    if (!this.nodeId) throw new Error('OfflineAuthoritySession requires nodeId');
    this.now = now;
    this.reconcile = reconcile;
    this.window = null;
    this.lastReport = null;
  }

  detectUnreachable() {
    if (this.window) return { ...this.window, warning: OFFLINE_AUTHORITY_WARNING, warningShown: false };
    const sessionStart = String(this.now());
    this.window = { sessionStart, accepted: null, provenance: null };
    return { ...this.window, warning: OFFLINE_AUTHORITY_WARNING, warningShown: true };
  }

  requestContinuation(confirmContinue) {
    if (this.window && this.window.accepted !== null) {
      return {
        allowed: this.window.accepted,
        warning: OFFLINE_AUTHORITY_WARNING,
        warningShown: false,
        provenance: this.window.provenance,
      };
    }
    const detected = this.window || this.detectUnreachable();
    const sessionStart = detected.sessionStart;
    const accepted = typeof confirmContinue === 'function'
      ? confirmContinue(OFFLINE_AUTHORITY_WARNING) === true
      : false;
    this.window = {
      sessionStart,
      accepted,
      provenance: accepted ? `offline-${this.nodeId}-${sessionStart}` : null,
    };
    return {
      allowed: accepted,
      requiresConfirmation: typeof confirmContinue !== 'function',
      warning: OFFLINE_AUTHORITY_WARNING,
      warningShown: true,
      provenance: this.window.provenance,
    };
  }

  markArtifact(artifact) {
    if (!this.window?.accepted) {
      throw Object.assign(new Error('Offline continuation has not been accepted.'), { code: 'offline_continuation_required' });
    }
    return { ...(artifact || {}), provenance: this.window.provenance };
  }

  authorityReachable(reconciliation = {}) {
    if (!this.window) return { reconnected: false, report: null };
    const window = this.window;
    this.window = null;
    if (!window.accepted) return { reconnected: true, report: null };
    const report = this.reconcile({ sessionId: window.provenance, ...reconciliation });
    this.lastReport = report;
    return { reconnected: true, report };
  }
}

let runtimeSession = null;

export function configureOfflineAuthorityRuntime({ nodeId, now, reconcile } = {}) {
  const normalized = normalizedNode(nodeId);
  if (!normalized) {
    runtimeSession = null;
    return null;
  }
  if (!runtimeSession || runtimeSession.nodeId !== normalized) {
    runtimeSession = new OfflineAuthoritySession({ nodeId: normalized, now, reconcile });
  }
  return getOfflineAuthorityRuntimeStatus();
}

export function detectOfflineAuthority() {
  return runtimeSession?.detectUnreachable() || null;
}

export function decideOfflineAuthorityContinuation(continueLocally) {
  if (!runtimeSession) throw new Error('Offline authority runtime is not configured');
  return runtimeSession.requestContinuation(() => continueLocally === true);
}

export function getOfflineAuthorityRuntimeStatus() {
  const window = runtimeSession?.window || null;
  return {
    offline: !!window,
    confirmationRequired: window?.accepted === null,
    continued: window?.accepted === true,
    declined: window?.accepted === false,
    warning: window ? OFFLINE_AUTHORITY_WARNING : null,
    sessionStart: window?.sessionStart || null,
    provenance: window?.provenance || null,
    lastReport: runtimeSession?.lastReport || null,
  };
}

export function assertOfflineAuthorityContinuation() {
  const status = getOfflineAuthorityRuntimeStatus();
  if (!status.offline || status.continued) return status;
  throw Object.assign(new Error(OFFLINE_AUTHORITY_WARNING), {
    code: 'offline_authority_confirmation_required',
    confirmationRequired: status.confirmationRequired,
  });
}

export function activeOfflineProvenance() {
  return getOfflineAuthorityRuntimeStatus().provenance;
}

export function reconcileOfflineAuthorityOnReconnect(input = {}) {
  return runtimeSession?.authorityReachable(input) || { reconnected: false, report: null };
}

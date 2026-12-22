export const DEPENDENCY_BASELINE_WAIT_CODE = 'DEPENDENCY_BASELINE_BLOCKED';
export const DEPENDENCY_BASELINE_WAIT_REASON = 'dependency_baseline';

// The reported hold lasted over 20 minutes despite 30-second runner ticks.
// Two minutes overdue gives the runner four ordinary cycles before logging.
const OVERDUE_RECHECK_MS = 2 * 60_000;

function objectValue(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function dependencyEvidence(item) {
  if (!item || typeof item !== 'object') return null;
  const label = String(item.label || item.dependency || '').trim();
  if (!label) return null;
  return {
    label,
    project: item.project ? String(item.project) : null,
    promptNumber: item.promptNumber == null ? null : String(item.promptNumber),
    queueRowId: Number.isSafeInteger(Number(item.queueRowId)) ? Number(item.queueRowId) : null,
    commit: item.commit ? String(item.commit) : null,
    identity: item.identity ? String(item.identity) : null,
    evidenceIdentity: item.evidenceIdentity ? String(item.evidenceIdentity) : null,
    changedFields: Array.isArray(item.changedFields)
      ? [...new Set(item.changedFields.map(field => String(field || '').trim()).filter(Boolean))]
      : [],
  };
}

function dependencyList(value) {
  return (Array.isArray(value) ? value : []).map(dependencyEvidence).filter(Boolean);
}

export function dependencyBaselineBlockerFromError(error, {
  stage = 'claim-context',
  source = 'shared-claim-context-resolver',
} = {}) {
  if (String(error?.code || '').toUpperCase() !== DEPENDENCY_BASELINE_WAIT_CODE) return null;
  const dependencies = dependencyList(error.dependencies);
  const missingDependencies = dependencyList(error.missingDependencies);
  const reason = String(error?.message || 'Dependency baseline is not yet available.').trim();
  const fingerprint = JSON.stringify({
    dependencies,
    missingDependencies,
    baselineCommit: error.baselineCommit || null,
    upstreamRef: error.upstreamRef || null,
    upstreamCommit: error.upstreamCommit || null,
    canonicalDivergence: error.canonicalDivergence || null,
    publicationContract: error.publicationContract || null,
    reason,
  });
  return {
    code: DEPENDENCY_BASELINE_WAIT_CODE,
    lifecycleStage: String(stage || 'claim-context'),
    registered: false,
    source,
    reason,
    dependencies,
    missingDependencies,
    baselineCommit: error.baselineCommit ? String(error.baselineCommit) : null,
    upstreamRef: error.upstreamRef ? String(error.upstreamRef) : null,
    upstreamCommit: error.upstreamCommit ? String(error.upstreamCommit) : null,
    canonicalDivergence: error.canonicalDivergence || null,
    publicationContract: error.publicationContract || null,
    evidenceFingerprint: fingerprint,
  };
}

export function dependencyBaselineBlockerFromRow(row) {
  const metadata = objectValue(row?.metadata);
  const stored = objectValue(metadata.dependencyBaselineWait);
  if (String(stored.code || '').toUpperCase() === DEPENDENCY_BASELINE_WAIT_CODE) {
    return {
      ...stored,
      code: DEPENDENCY_BASELINE_WAIT_CODE,
      lifecycleStage: String(stored.lifecycleStage || stored.stage || row?.launch_stage || 'claim-context'),
      registered: false,
      dependencies: dependencyList(stored.dependencies),
      missingDependencies: dependencyList(stored.missingDependencies),
      publicationContract: stored.publicationContract || null,
    };
  }

  // Portable recognition for rows created before typed dependency-wait metadata
  // existed. Registration evidence plus the named resolver error is required;
  // a generic claim refusal remains ordinary transient launch recovery.
  const preparation = objectValue(metadata.launchPreparation);
  const reason = String(preparation.reason || row?.launch_stage_reason || row?.error || '').trim();
  const stage = String(preparation.stage || row?.launch_stage || '').trim();
  if (preparation.registered !== false
      || (stage !== 'claim-context' && stage !== 'queue-claim')
      || !/^Dependency baseline blocked:/i.test(reason)) return null;
  return {
    code: DEPENDENCY_BASELINE_WAIT_CODE,
    lifecycleStage: stage,
    registered: false,
    source: 'legacy-launch-preparation-evidence',
    reason,
    dependencies: [],
    missingDependencies: [],
    baselineCommit: null,
    upstreamRef: null,
    upstreamCommit: null,
    evidenceFingerprint: JSON.stringify({ stage, reason }),
    legacy: true,
  };
}

export function isDependencyBaselineWaitRow(row) {
  return dependencyBaselineBlockerFromRow(row) !== null;
}

export async function recheckDueDependencyBaselineWaits({
  rows, limit, recheck, now = Date.now(), log = () => {},
}) {
  const due = [];
  for (const row of rows) {
    if (row.status !== 'waiting') continue;
    const blocker = dependencyBaselineBlockerFromRow(row);
    if (!blocker || blocker.canonicalDivergence) continue;
    const recheckAt = row.next_recheck_at == null ? now : Date.parse(row.next_recheck_at);
    if (recheckAt > now) continue;
    due.push({ row, blocker, recheckAt: Number.isFinite(recheckAt) ? recheckAt : now });
  }
  due.sort((a, b) => a.recheckAt - b.recheckAt || a.row.id - b.row.id);
  for (const { row, blocker, recheckAt } of due.slice(0, limit)) {
    const evidence = { queueRowId: Number(row.id), project: row.project, lifecycleStage: blocker.lifecycleStage };
    const overdueMs = now - recheckAt;
    if (overdueMs > OVERDUE_RECHECK_MS) {
      log(`[dependency-baseline-overdue] ${JSON.stringify({ ...evidence, overdueMs })}`);
    }
    const outcome = await recheck(row);
    log(`[dependency-baseline-recheck] ${JSON.stringify({
      ...evidence, source: 'project-queue-runner', state: outcome.state,
      unchanged: outcome.unchanged === true, registered: false,
    })}`);
  }
}

export function dependencyBaselineWaitingFor(blocker) {
  const evidence = blocker || {};
  const dependencies = evidence.missingDependencies?.length
    ? evidence.missingDependencies
    : evidence.dependencies || [];
  const labels = [...new Set(dependencies.map(item => String(item?.label || '').trim()).filter(Boolean))];
  return labels.length
    ? labels.map(label => `${label} authoritative baseline`)
    : ['Authoritative dependency baseline'];
}

function dependencyDisplayLabel(item) {
  const number = String(item?.promptNumber || '').trim();
  return number ? `#${number}` : String(item?.label || 'the dependency');
}

export function upstreamDisplayName(upstreamRef) {
  const ref = String(upstreamRef || '').trim();
  return ref ? ref.replace(/^refs\/remotes\//, '') : null;
}

// The resolved publication contract selects the launch authority. Remote-backed
// work waits for its upstream; local-only work uses the canonical local branch.
export function dependencyBaselineWaitUserMessage(blocker) {
  const evidence = blocker || {};
  const divergence = evidence.canonicalDivergence;
  if (divergence) {
    const local = String(divergence.localRef || 'the local canonical branch').replace(/^refs\/heads\//, '');
    const upstream = upstreamDisplayName(divergence.upstreamRef) || 'the tracked upstream';
    const commits = (divergence.localOnlyCommits || [])
      .map(item => `${item.hash} ${item.subject}`.trim())
      .join('; ') || '(local-only commit list unavailable)';
    return `Needs attention: canonical ${local} has diverged from ${upstream}. Local-only commits: ${commits}. Repair: ${divergence.repairAction} No agent has been started.`;
  }
  const missing = (evidence.missingDependencies?.length ? evidence.missingDependencies : evidence.dependencies || [])
    .filter(item => item && (item.label || item.promptNumber));
  const target = upstreamDisplayName(evidence.upstreamRef) || 'the canonical branch';
  const commits = missing.filter(item => item.commit);
  if (!commits.length) {
    const waitingFor = dependencyBaselineWaitingFor(blocker).join(', ');
    return `Waiting for ${waitingFor} to reach ${target}. This prompt starts automatically once it does; no agent has been started.`;
  }
  const named = commits.map(item => `${dependencyDisplayLabel(item)}'s commit ${String(item.commit).slice(0, 9)}`).join(' and ');
  const authority = evidence.publicationContract?.authority;
  const authorityNote = authority ? ` Publication authority: ${authority}.` : '';
  return `Waiting for ${named} to reach ${target}. This prompt starts automatically once ${target === 'the canonical branch' ? 'it does' : `${target} contains it`}; no agent has been started.${authorityNote}`;
}

export async function recheckDependencyBaselineWait({
  row,
  resolve,
  release,
  refresh,
} = {}) {
  const prior = dependencyBaselineBlockerFromRow(row);
  if (!prior) return { handled: false, state: 'not-dependency-baseline-wait' };
  if (typeof resolve !== 'function') throw new Error('dependency baseline recheck requires the shared resolver');
  try {
    const claimContext = await resolve(row);
    const released = await release?.(row, claimContext);
    return { handled: true, state: released === false ? 'release-refused' : 'released', claimContext };
  } catch (error) {
    const current = dependencyBaselineBlockerFromError(error, { stage: 'claim-context' });
    if (current) {
      const refreshResult = await refresh?.(row, current, { unchanged: current.evidenceFingerprint === prior.evidenceFingerprint });
      const refreshed = refreshResult !== false && refreshResult?.ok !== false;
      return {
        handled: true,
        state: 'waiting',
        unchanged: current.evidenceFingerprint === prior.evidenceFingerprint,
        refreshed,
        blocker: current,
      };
    }
    // The prerequisite has not been proven ready. Keep the durable dependency
    // wait and retry it on the same lifecycle cadence; a transient resolver
    // failure is not permission to create a successor or start an agent.
    const refreshResult = await refresh?.(row, prior, {
      unchanged: true,
      recheckError: String(error?.message || error || 'dependency baseline recheck failed'),
    });
    const refreshed = refreshResult !== false && refreshResult?.ok !== false;
    return { handled: true, state: 'recheck-error', unchanged: true, refreshed, error };
  }
}

const ACTIVE_LINEAGE_STATUSES = new Set([
  'pending', 'queued', 'pending_approval', 'pending_review', 'pending_confirmation',
  'waiting', 'retrying', 'suspended', 'launch_failed', 'claimed', 'launching',
  'provisioning', 'running', 'awaiting_input', 'needs_input', 'finalizing',
  'finalizing_blocked', 'executing',
]);
const PROTECTED_RUN_STATUSES = new Set(['launching', 'provisioning', 'running', 'finalizing', 'finalizing_blocked', 'executing']);

function hasProtectedRunEvidence(row) {
  const status = String(row?.status || '').toLowerCase();
  if (PROTECTED_RUN_STATUSES.has(status) || Number(row?.owner_pid) > 0 || Boolean(row?.owner_session_id)) return true;
  if (!row?.launch_attempt_id) return false;
  // A launch-attempt reservation can outlive a claim-context failure. Typed
  // registration evidence is authoritative: registered=false means there was
  // no agent to protect even if the historical reservation id remains. An
  // unclassified attempt stays protected so reconciliation fails closed.
  return dependencyBaselineBlockerFromRow(row)?.registered !== false;
}

export function planDependencyBaselineHistoryReconciliation(rows, preferredRowId = null) {
  const active = (Array.isArray(rows) ? rows : []).filter(row => ACTIVE_LINEAGE_STATUSES.has(String(row?.status || '').toLowerCase()));
  const protectedRuns = active.filter(hasProtectedRunEvidence);
  if (active.length <= 1) {
    return { ok: true, retained: active[0] || null, supersede: [], protected: protectedRuns.length === 1 };
  }
  if (protectedRuns.length > 1) return { ok: false, code: 'MULTIPLE_ACTIVE_RUNS', retained: null, supersede: [] };
  const baselineRows = active.filter(isDependencyBaselineWaitRow);
  const otherRows = active.filter(row => !baselineRows.includes(row) && !protectedRuns.includes(row));
  if (protectedRuns.length && otherRows.length) return { ok: false, code: 'ACTIVE_RUN_WITH_UNCLASSIFIED_LEAF', retained: null, supersede: [] };
  if (otherRows.length > 1) return { ok: false, code: 'MULTIPLE_UNCLASSIFIED_ACTIVE_LEAVES', retained: null, supersede: [] };
  const preferred = active.find(row => Number(row.id) === Number(preferredRowId));
  const retained = protectedRuns[0] || otherRows[0] || preferred || baselineRows.at(-1) || active.at(-1);
  const supersede = baselineRows.filter(row => Number(row.id) !== Number(retained?.id));
  return { ok: true, retained, supersede, protected: protectedRuns.includes(retained) };
}

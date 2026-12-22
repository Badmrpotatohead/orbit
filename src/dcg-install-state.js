const RECOVERABLE_DCG_STATUSES = new Set([
  'failed',
  'hooks-missing',
  'not-applicable',
  'partial',
  'pending-agent',
]);

function onboardingState(config) {
  return config?.onboarding && typeof config.onboarding === 'object'
    ? config.onboarding
    : {};
}

/**
 * Resolve whether Orbit owns a pending dcg install for this user.
 *
 * Older builds did not persist a dcg record when agent detection returned zero.
 * `agentSetupPending` plus an empty detection result is therefore the migration
 * signal for the affected population. An explicit protection opt-out always wins.
 */
export function resolveDcgInstallIntent(config = {}) {
  const onboarding = onboardingState(config);
  const dcg = onboarding.dcg && typeof onboarding.dcg === 'object' ? onboarding.dcg : null;
  if (dcg?.requested === false || dcg?.status === 'skipped') {
    return { requested: false, pending: false, source: 'explicit-opt-out' };
  }
  if (dcg?.requested === true) {
    return {
      requested: true,
      pending: dcg.pending === true || RECOVERABLE_DCG_STATUSES.has(dcg.status),
      source: dcg.intentSource || 'persisted-request',
    };
  }
  if (dcg && RECOVERABLE_DCG_STATUSES.has(dcg.status)) {
    return { requested: true, pending: true, source: 'legacy-dcg-result' };
  }

  const detectedAgents = Array.isArray(onboarding.detectedAgents) ? onboarding.detectedAgents : [];
  if (onboarding.agentSetupPending === true && detectedAgents.length === 0) {
    return { requested: true, pending: true, source: 'legacy-agent-setup-pending' };
  }
  return { requested: false, pending: false, source: 'none' };
}

function uniqueAgentIds(detectedAgents) {
  return [...new Set((Array.isArray(detectedAgents) ? detectedAgents : [])
    .map((agent) => typeof agent === 'string' ? agent : agent?.id)
    .filter(Boolean))];
}

function installationReady(installation, agentIds) {
  if (!installation?.installed || installation.status !== 'working') return false;
  const missing = new Set(Array.isArray(installation.missingHooks) ? installation.missingHooks : []);
  return agentIds.every((id) => !missing.has(id));
}

/**
 * Reconcile one persisted install intent against the agents visible now.
 * Filesystem inspection and installation are injected so the state transition is
 * deterministic in tests and both onboarding and post-onboarding callers share it.
 */
export async function reconcilePendingDcgInstall({
  config = {},
  detectedAgents = [],
  inspectInstallation,
  install,
  requested,
  source = 'agent-detection',
} = {}) {
  const intent = requested === undefined
    ? resolveDcgInstallIntent(config)
    : { requested: requested === true, pending: requested === true, source };
  if (!intent.requested) return null;

  const agents = Array.isArray(detectedAgents) ? detectedAgents : [];
  const agentIds = uniqueAgentIds(agents);
  const inspect = typeof inspectInstallation === 'function'
    ? inspectInstallation
    : () => ({ installed: false, status: 'not-installed', hooks: {}, missingHooks: agentIds });
  const before = inspect(agentIds);

  if (!agentIds.length) {
    return {
      status: 'pending-agent',
      reason: 'Protection is pending until a supported coding agent CLI is connected.',
      requested: true,
      pending: true,
      intentSource: intent.source,
      reconcileSource: source,
      attempted: false,
      agents,
      installation: before,
    };
  }

  if (installationReady(before, agentIds)) {
    return {
      status: 'already-installed',
      reason: 'dcg is installed and hooks are configured for detected agents.',
      requested: true,
      pending: false,
      intentSource: intent.source,
      reconcileSource: source,
      attempted: false,
      agents,
      installation: before,
    };
  }

  const raw = typeof install === 'function'
    ? await install(agentIds)
    : { status: 'failed', reason: 'The dcg installer is unavailable.' };
  const installation = raw?.installation || inspect(agentIds);
  const ready = installationReady(installation, agentIds);
  return {
    ...(raw || {}),
    status: ready ? (raw?.status === 'already-installed' ? 'already-installed' : 'success') : (raw?.status || 'failed'),
    requested: true,
    pending: !ready,
    intentSource: intent.source,
    reconcileSource: source,
    attempted: true,
    agents,
    installation,
  };
}

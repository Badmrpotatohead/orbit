// `project` is required by the shared resolver: bare dependency references are
// scoped to the dependent row's project. Omitting it made lifecycle sweeps
// silently skip every row before they could be re-evaluated.
export const WAITING_DEPENDENCY_SWEEP_SQL = `SELECT id, project, prompt_number, depends_on, pre_approved, metadata, error
  FROM prompts
 WHERE project = ?
   AND status = 'waiting'
   AND depends_on IS NOT NULL
   AND TRIM(depends_on) <> ''
 ORDER BY created_at ASC, id ASC`;

export const WAITING_DEPENDENCY_PAGE_SQL = `SELECT id, project, prompt_number, depends_on, pre_approved, metadata, error
  FROM prompts
 WHERE status = 'waiting'
   AND depends_on IS NOT NULL
   AND TRIM(depends_on) <> ''
   AND id > ?
 ORDER BY id ASC`;

// This is deliberately a dependency-column query, not a queue sweep. The
// caller owns exact parsing because it also owns cross-project resolution.
export const WAITING_TERMINAL_DEPENDENTS_SQL = `SELECT id, project, prompt_number, depends_on, pre_approved, metadata
  FROM prompts
 WHERE status = 'waiting'
   AND depends_on IS NOT NULL
   AND TRIM(depends_on) <> ''
   AND lower(depends_on) LIKE ?
 ORDER BY created_at ASC, id ASC`;

function rowMetadata(row) {
  if (row?.metadata && typeof row.metadata === 'object') return row.metadata;
  try { return row?.metadata ? JSON.parse(row.metadata) : {}; } catch { return {}; }
}

function promptLabel(row) {
  return row?.prompt_number || row?.id || '?';
}

function dependencyLabel(dependencies) {
  return dependencies.map(dependency => `#${dependency}`).join(', ');
}

const TERMINAL_DEPENDENCY_BLOCK_STATES = new Set([
  'PARTIAL',
  'NEEDS_RECOVERY',
  'FAILED',
  'CANCELLED',
  'EVIDENCE_INCOMPLETE',
  'STUCK',
  'TIMEOUT',
  'NEEDS_INPUT',
  'VERIFICATION_FAILED',
]);

function terminalDependencyBlockers(evaluations) {
  return (evaluations || []).filter(evaluation => (
    evaluation?.satisfied !== true
      && TERMINAL_DEPENDENCY_BLOCK_STATES.has(String(evaluation?.resolvedState || '').toUpperCase())
  ));
}

function terminalDependencyBlockMessage(blocked) {
  const needsAttention = blocked.filter(evaluation => (
    String(evaluation?.resolvedState || '').toUpperCase() === 'EVIDENCE_INCOMPLETE'
  ));
  if (needsAttention.length) {
    return `Blocked by a run that needs attention: ${needsAttention.map(evaluation => `#${evaluation.dependency}`).join(', ')}. Manual review required.`;
  }
  const recovery = blocked.filter(evaluation => (
    ['PARTIAL', 'NEEDS_RECOVERY'].includes(String(evaluation?.resolvedState || '').toUpperCase())
      || String(evaluation?.verdict || '').toUpperCase() === 'PARTIAL'
  ));
  if (recovery.length) {
    return recovery.map((evaluation) => {
      const dependency = `#${evaluation.dependency}`;
      const verdict = String(evaluation?.verdict || 'partial').toLowerCase().replace(/_/g, ' ');
      const state = String(evaluation?.resolvedState || 'PARTIAL').toUpperCase();
      const stateSuffix = state !== verdict.toUpperCase().replace(/ /g, '_') ? ` (${state})` : '';
      return `Blocked by dependency ${dependency}, which settled ${verdict}${stateSuffix}. Recover or retry ${dependency}, or remove this dependency to continue. Manual review required.`;
    }).join(' ');
  }
  return `Blocked by failed dependency ${blocked.map(evaluation => `#${evaluation.dependency}`).join(', ')}. Manual review required.`;
}

function unresolvedApproval() {
  return { approved: false, authority: 'legacy_unverified' };
}

function boundedDecisionDiagnostic({ entry, resolution, approval, source, nextStatus }) {
  return {
    dependentQueueRow: Number(entry?.id) || null,
    priorStatus: 'waiting',
    selectedNextStatus: nextStatus || resolution?.nextStatus || 'waiting',
    transitionReason: resolution?.reason || 'dependencies-unresolved',
    releaseSource: source || 'recurring-sweep',
    approvalAuthority: approval?.authority || (approval?.approved ? 'approved' : 'missing'),
    dependencies: (resolution?.evaluations || []).slice(0, 12).map(evaluation => ({
      identifier: String(evaluation?.dependency || ''),
      project: String(evaluation?.dependency || '').includes('#')
        ? String(evaluation.dependency).split('#')[0].trim().toLowerCase()
        : String(entry?.project || '').trim().toLowerCase(),
      state: String(evaluation?.resolvedState || 'UNRESOLVED'),
      evidenceSource: String(evaluation?.reason || 'unknown'),
    })),
  };
}

function logDecision(log, args) {
  log(`[dependency-decision] ${JSON.stringify(boundedDecisionDiagnostic(args))}`);
}

/**
 * Re-evaluate every dependency-blocked waiting row and apply the approval-safe
 * transition selected by the shared dependency decision helper.
 */
export function sweepWaitingDependencyRows({
  db,
  project,
  limit = null,
  afterId = 0,
  resolveDependencies,
  resolveApproval = unresolvedApproval,
  canTransition = () => true,
  release,
  requireApproval,
  refreshWaiting,
  blockFailedDependency,
  markStuck,
  source = 'recurring-sweep',
  log = () => {},
}) {
  const bounded = Number.isSafeInteger(limit) && limit > 0;
  const globalPage = project == null;
  const baseSql = globalPage ? WAITING_DEPENDENCY_PAGE_SQL : WAITING_DEPENDENCY_SWEEP_SQL;
  const args = globalPage ? [Math.max(0, Number(afterId) || 0)] : [project];
  const rows = bounded
    ? db.prepare(`${baseSql}\n LIMIT ?`).all(...args, limit)
    : db.prepare(baseSql).all(...args);
  const result = {
    examined: rows.length,
    refreshed: [],
    released: [],
    approvalRequired: [],
    blocked: [],
    stuck: [],
    lastId: Number(rows.at(-1)?.id) || Math.max(0, Number(afterId) || 0),
    hasMore: bounded && rows.length === limit,
  };

  for (const entry of rows) {
    const approval = resolveApproval(entry) || unresolvedApproval();
    const approved = approval.approved === true;
    // Approval is always explicit in this path. The shared helper's historical
    // approved=true default must never decide whether a waiting row can launch.
    const resolution = resolveDependencies(entry, {
      approved,
      approvalAuthority: approval.authority || (approved ? 'approved' : 'missing'),
      freeSlotAvailable: true,
    });
    if (!resolution?.deps?.length) continue;

    const dependenciesSatisfied = resolution.evaluations?.length > 0
      && resolution.evaluations.every(evaluation => evaluation?.satisfied === true);
    if (!dependenciesSatisfied) {
      const blocked = terminalDependencyBlockers(resolution.evaluations);
      if (blocked.length && typeof blockFailedDependency === 'function' && canTransition(entry, resolution)) {
        const message = terminalDependencyBlockMessage(blocked);
        blockFailedDependency(entry, resolution, message);
        logDecision(log, { entry, resolution, approval, source, nextStatus: 'pending_approval' });
        log(`[dep-check] blocked #${promptLabel(entry)}: ${message}`);
        result.blocked.push(entry.id);
        continue;
      }
      // Waiting rows are deliberately selected whether next_recheck_at is set
      // or NULL. Refresh only when the displayed evidence actually changed.
      // The callback returns false for an idempotent no-op; treating undefined
      // as changed preserves compatibility with older/test callbacks.
      logDecision(log, { entry, resolution, approval, source, nextStatus: 'waiting' });
      const refreshed = refreshWaiting?.(entry, resolution) !== false;
      if (!refreshed) continue;
      result.refreshed.push(entry.id);
      const states = (resolution.evaluations || [])
        .map(evaluation => `#${evaluation?.dependency || '?'}=${evaluation?.resolvedState || 'UNRESOLVED'}`)
        .join(', ');
      log(`[dependency-reconciler] q${entry.id} #${promptLabel(entry)} re-evaluated: ${states || 'no dependency evidence'}`);
      continue;
    }
    if (!canTransition(entry, resolution)) continue;

    const label = promptLabel(entry);
    const deps = dependencyLabel(resolution.deps);
    const stuckAlreadyReported = rowMetadata(entry).dependencyReleaseStuck?.detected === true;
    let intendedStatus = null;

    if (resolution.ready) {
      if (!stuckAlreadyReported) log(`[dep-check] releasing #${label} (depends_on ${deps} now shipped)`);
      release(entry, resolution);
      intendedStatus = 'pending';
    } else if (resolution.nextStatus === 'pending_approval') {
      if (!stuckAlreadyReported) log(`[dep-check] approval required #${label} (depends_on ${deps} now shipped)`);
      requireApproval(entry, resolution);
      intendedStatus = 'pending_approval';
    } else {
      continue;
    }
    logDecision(log, { entry, resolution, approval, source, nextStatus: intendedStatus });

    const current = db.prepare(`SELECT id, status, metadata FROM prompts WHERE id = ?`).get(entry.id);
    if (current?.status !== 'waiting') {
      if (intendedStatus === 'pending') result.released.push(entry.id);
      else result.approvalRequired.push(entry.id);
      continue;
    }

    if (stuckAlreadyReported || rowMetadata(current).dependencyReleaseStuck?.detected === true) continue;

    const message = intendedStatus === 'pending_approval'
      ? 'Dependencies are satisfied, but Orbit could not surface this prompt for approval.'
      : 'Dependencies are satisfied, but Orbit could not release this prompt to the queue.';
    markStuck(entry, resolution, message);
    log(`[dep-check] stuck #${label}: ${message}`);
    result.stuck.push(entry.id);
  }

  return result;
}

/** Re-evaluate only rows which declare a dependency on a just-terminal row. */
export function releaseWaitingDependentsForTerminal({
  db,
  terminalPromptNumber,
  matchesDependency,
  resolveDependencies,
  resolveApproval = unresolvedApproval,
  canTransition = () => true,
  release,
  requireApproval,
  blockFailedDependency,
  source = 'terminal-event',
  log = () => {},
}) {
  const promptNumber = String(terminalPromptNumber || '').replace(/^#/, '').trim();
  if (!promptNumber) return { examined: 0, released: [], approvalRequired: [], blocked: [] };
  const candidates = db.prepare(WAITING_TERMINAL_DEPENDENTS_SQL).all(`%${promptNumber.toLowerCase()}%`);
  const result = { examined: 0, released: [], approvalRequired: [], blocked: [] };

  for (const entry of candidates) {
    if (typeof matchesDependency === 'function' && !matchesDependency(entry)) continue;
    result.examined += 1;
    const approval = resolveApproval(entry) || unresolvedApproval();
    const approved = approval.approved === true;
    const resolution = resolveDependencies(entry, {
      approved,
      approvalAuthority: approval.authority || (approved ? 'approved' : 'missing'),
      freeSlotAvailable: true,
    });
    const evaluations = resolution?.evaluations || [];
    const dependenciesSatisfied = evaluations.length > 0 && evaluations.every(evaluation => evaluation?.satisfied === true);
    if (dependenciesSatisfied) {
      if (!canTransition(entry, resolution)) continue;
      if (resolution.ready) {
        if (release(entry, resolution) !== false) result.released.push(entry.id);
        logDecision(log, { entry, resolution, approval, source, nextStatus: 'pending' });
      } else if (resolution.nextStatus === 'pending_approval') {
        if (requireApproval(entry, resolution) !== false) result.approvalRequired.push(entry.id);
        logDecision(log, { entry, resolution, approval, source, nextStatus: 'pending_approval' });
      }
      continue;
    }
    const blocked = terminalDependencyBlockers(evaluations);
    if (!blocked.length) continue;
    if (!canTransition(entry, resolution)) continue;
    const message = terminalDependencyBlockMessage(blocked);
    blockFailedDependency(entry, resolution, message);
    logDecision(log, { entry, resolution, approval, source, nextStatus: 'pending_approval' });
    log(`[dep-check] blocked #${promptLabel(entry)}: ${message}`);
    result.blocked.push(entry.id);
  }
  return result;
}

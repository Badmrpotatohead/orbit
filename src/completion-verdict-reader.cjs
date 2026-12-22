(function installCompletionVerdictReader(root, factory) {
  'use strict';

  const api = Object.freeze(factory());
  root.OrbitCompletionVerdictAuthority = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
}(typeof globalThis !== 'undefined' ? globalThis : window, function createCompletionVerdictReader() {
  'use strict';

  const COMPLETION_VERDICT_RANKS = Object.freeze({
    manual: 50,
    git_truth_reconciler: 45,
    integration_evidence: 44,
    agent_report: 40,
    result_file_recovery: 35,
    completion_log: 30,
    canonical_git_evidence: 20,
    evidence_timeout: 15,
    inferred: 10,
  });

  const VERDICT_ALIASES = Object.freeze({
    completed: 'shipped',
    'integrated not published': 'integrated_not_published',
    canceled: 'cancelled',
  });

  const VERDICT_SOURCE_ALIASES = Object.freeze({
    git_commit: 'canonical_git_evidence',
    phantom_reconcile: 'canonical_git_evidence',
    classifier: 'inferred',
    stall_sweep: 'inferred',
  });

  function normalizeCompletionVerdict(value) {
    if (typeof value !== 'string' || value.length > 32) return null;
    const normalized = value.trim().toLowerCase();
    const verdict = VERDICT_ALIASES[normalized] || normalized;
    return [
      'shipped', 'integrated_not_published', 'partial', 'failed',
      'evidence_incomplete', 'evidence_conflict', 'cancelled', 'superseded',
    ].includes(verdict) ? verdict : null;
  }

  function normalizeVerdictSource(value) {
    const normalized = String(value || '').trim().toLowerCase();
    if (!normalized) return null;
    if (Object.prototype.hasOwnProperty.call(COMPLETION_VERDICT_RANKS, normalized)) return normalized;
    return VERDICT_SOURCE_ALIASES[normalized] || null;
  }

  function verdictSourceFromRank(rank) {
    if (rank >= 50) return 'manual';
    if (rank >= 45) return 'git_truth_reconciler';
    if (rank >= 44) return 'canonical_git_evidence';
    if (rank >= 40) return 'agent_report';
    if (rank >= 35) return 'result_file_recovery';
    if (rank >= 30) return 'completion_log';
    if (rank >= 20) return 'canonical_git_evidence';
    if (rank >= 15) return 'evidence_timeout';
    if (rank > 0) return 'inferred';
    return null;
  }

  function objectValue(value) {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch { return null; }
  }

  function valueAt(value, path) {
    let current = value;
    for (const key of path) {
      if (!current || typeof current !== 'object') return undefined;
      current = current[key];
    }
    return current;
  }

  function firstValue(sources, paths) {
    for (const source of sources) {
      for (const path of paths) {
        const value = valueAt(source, path);
        if (value !== undefined && value !== null && value !== '') return value;
      }
    }
    return null;
  }

  function firstHash(sources, paths) {
    const candidates = [];
    for (const source of sources) {
      for (const path of paths) candidates.push(valueAt(source, path));
    }
    return candidates.map(value => String(value || '').trim().toLowerCase())
      .find(value => /^[a-f0-9]{7,64}$/.test(value)) || null;
  }

  function trueAt(sources, paths) {
    return sources.some(source => paths.some(path => valueAt(source, path) === true));
  }

  function completionReportDimensions(report = {}) {
    const implementation = String(report.implementationCompleteness ?? report.implementation_completeness
      ?? report.IMPLEMENTATION ?? '').trim().toLowerCase();
    const verification = String(report.verificationStatus ?? report.verification_status
      ?? report.VERIFICATION_STATUS ?? '').trim().toLowerCase().replace(/^verification[ _-]+/, '').replace(/[ -]+/g, '_');
    return {
      implementationCompleteness: ['complete', 'incomplete', 'none'].includes(implementation) ? implementation : null,
      missingScope: String(report.missingScope ?? report.missing_scope ?? report.MISSING_SCOPE ?? '').trim() || null,
      verificationStatus: ['verified', 'pending', 'blocked', 'failed', 'not_applicable'].includes(verification) ? verification : null,
    };
  }

  // Verification is orthogonal to delivery. Only executed failures are failed;
  // unavailable tooling and a missing observation cannot make work incomplete.
  function completionVerificationForRow(row = {}, evidence = {}) {
    const reason = objectValue(row.terminalReason ?? row.terminal_reason) || {};
    const detail = { ...(objectValue(reason.evidence) || {}), ...evidence };
    const contract = detail.promptVerification || detail.verificationContract || row.verificationContract || {};
    const items = Array.isArray(contract.items) ? contract.items : [];
    const explicit = completionReportDimensions(row).verificationStatus
      || completionReportDimensions(detail).verificationStatus;
    const observations = detail.observations || evidence.observations || {};
    const verifyRun = objectValue(row.metadata)?.worktreeIntegrationVerification;
    if (verifyRun && (verifyRun.error || verifyRun.status !== 0)) return 'failed';
    if (observations.acceptance === 'failed'
      || items.some(item => ['fail', 'timeout'].includes(item.status) && item.executed !== false)) return 'failed';
    if (observations.acceptance === 'unavailable'
      || items.some(item => ['spawn-failure', 'queue-starvation'].includes(item.status))) return 'blocked';
    if (observations.acceptance === 'present') return 'verified';
    if (observations.acceptance === 'absent') return 'pending';
    const notRun = items.filter(item => item.status === 'not-run');
    if (notRun.some(item => /environment|credential|network|sandbox|missing service|unavailable|tooling|blocked|not installed|permission|cannot run/i.test(item.evidence || ''))) return 'blocked';
    if (items.some(item => item.answered === false || item.status === 'unreported') || notRun.length) return explicit === 'blocked' ? 'blocked' : 'pending';
    if (items.length && items.every(item => item.status === 'pass' && item.answered !== false)) return explicit === 'pending' || explicit === 'blocked' || explicit === 'failed' ? explicit : 'verified';
    if (explicit) return explicit;
    return 'pending';
  }

  function completionDeliveryProjection(row, verdict, evidence = {}) {
    const dimensions = completionReportDimensions(row);
    const deliveryStatus = verdict === 'partial' && dimensions.implementationCompleteness === 'complete' ? 'not_shipped'
      : { shipped: 'shipped', partial: 'partial_implementation', cancelled: 'cancelled', superseded: 'superseded' }[verdict] || 'not_shipped';
    const verificationStatus = ['cancelled', 'superseded'].includes(deliveryStatus)
      ? 'not_applicable' : completionVerificationForRow(row, evidence);
    const deliveryLabel = { shipped: 'Shipped', partial_implementation: 'Partial implementation', not_shipped: 'Not shipped', cancelled: 'Cancelled', superseded: 'Superseded' }[deliveryStatus];
    const verificationLabel = { verified: 'Verified', pending: 'Verification pending', blocked: 'Verification blocked', failed: 'Verification failed', not_applicable: 'Not applicable' }[verificationStatus];
    const run = objectValue(row.metadata)?.worktreeIntegrationVerification;
    const commandFailure = verificationStatus === 'failed' && run && (run.error || run.status !== 0)
      ? ` (${[run.command, ...(Array.isArray(run.args) ? run.args : [])].join(' ')}, ${run.error || `exit ${run.status}`})` : '';
    return {
      ...dimensions, deliveryStatus, verificationStatus, deliveryLabel, verificationLabel,
      outcomeLabel: `${deliveryLabel} · ${verificationLabel}${commandFailure}`,
      legacyStatusExplanation: verdict === 'partial' && !dimensions.implementationCompleteness
        ? 'Legacy Partial retained: no structured evidence establishes implementation completeness.' : null,
    };
  }

  /**
   * The only reader for a prompt's completion outcome. Confirmed remote Git
   * integration (or canonical reachability when publication is not required)
   * establishes Shipped, but cannot erase missing scope or unclassified legacy
   * Partial. The persisted verdict is otherwise a
   * cache/fallback; lifecycle status and frozen snapshots preserve history.
   */
  function completionVerdictForRow(row = null) {
    const sourceRow = row && typeof row === 'object' ? row : {};
    const move = objectValue(objectValue(sourceRow.metadata)?.relayMove || sourceRow.relayMove);
    if ((sourceRow.status === 'moved' || sourceRow.relayMoveOrigin === true)
      && move?.verdict && ['completed', 'partial', 'failed'].includes(move.state)) {
      // The origin projects the destination's accepted outcome through the same
      // reader as local queue/history/dependency surfaces. Local Git and another
      // same-number completion cannot replace the transfer's negative evidence.
      const remote = completionVerdictForRow({
        ...objectValue(move.resultEvidence), verdict: move.verdict,
        status: move.state, reportedCommitHash: move.commit,
      });
      return Object.freeze({ ...remote, source: 'relay_move',
        resolution: Object.freeze({ authority: 'accepted_remote_transfer',
          reason: move.reason || 'Recorded result for this exact remote transfer.', overrodeStoredVerdict: false }),
      });
    }
    const storedVerdict = normalizeCompletionVerdict(sourceRow.verdict);
    const canonicalSource = normalizeVerdictSource(firstValue([sourceRow], [
      ['verdictSourceCanonical'], ['verdict_source_canonical'],
    ]));
    const storedRank = Number(firstValue([sourceRow], [['verdictRank'], ['verdict_rank']]));
    const terminalReason = objectValue(firstValue([sourceRow], [['terminalReason'], ['terminal_reason']]));
    const evidenceEnvelope = objectValue(firstValue([sourceRow], [['verdictEvidence'], ['verdict_evidence']]));
    const evidenceSource = normalizeVerdictSource(evidenceEnvelope?.source);
    const legacySource = normalizeVerdictSource(firstValue([sourceRow], [
      ['verdictSource'], ['verdict_source'],
    ]));
    const source = canonicalSource
      || evidenceSource
      || (Number.isFinite(storedRank) ? verdictSourceFromRank(storedRank) : null)
      || legacySource;
    const rank = Number.isFinite(storedRank) && storedRank > 0
      ? storedRank
      : COMPLETION_VERDICT_RANKS[source] || 0;
    const rawEvidence = objectValue(evidenceEnvelope?.evidence)
      || objectValue(terminalReason?.evidence)
      || evidenceEnvelope
      || {};
    const terminalReasonEvidence = objectValue(terminalReason?.evidence) || {};
    const detail = objectValue(rawEvidence.detail) || {};
    const metadata = objectValue(sourceRow.metadata) || {};
    const canonical = objectValue(firstValue([sourceRow, rawEvidence, detail], [
      ['canonicalVerdict'], ['canonical_verdict'],
    ])) || {};
    const canonicalCommit = objectValue(firstValue([canonical], [['commitEvidence'], ['commit_evidence']])) || {};
    const sources = [sourceRow, rawEvidence];
    const runCommit = firstHash(sources, [
      ['runCommitHash'], ['run_commit_hash'], ['commitVerifiedHash'], ['commit_verified_hash'],
      ['verifiedCommitHash'], ['attributableTaskCommit'],
    ]);
    const canonicalReachable = trueAt([sourceRow, rawEvidence, canonicalCommit], [
      ['canonicalCommitReachable'], ['canonical_commit_reachable'], ['reachable'],
    ]);
    const recordedIntegration = firstHash(sources, [
      ['integratedCommitHash'], ['integrated_commit_hash'], ['integrationCommit'],
    ]);
    const canonicalCommitHash = firstHash([canonicalCommit], [['hash']]);
    const integratedCommit = recordedIntegration || (canonicalReachable ? canonicalCommitHash : null);
    const pushState = String(firstValue([sourceRow, rawEvidence, canonical], [
      ['integrationPushState'], ['integration_push_state'], ['publishState'], ['publish_state'],
    ]) || '').trim().toLowerCase();
    // Recovery and direct agent pushes carry the same remote ancestry proof as
    // Orbit's push path, even when this process never wrote a push receipt.
    const remoteCanonicalProof = canonicalCommit.reachable === true
      && canonicalCommit.attributed === true
      && String(canonical.publishState || '').toLowerCase() === 'pushed'
      && canonicalCommitHash != null
      && [recordedIntegration, runCommit, firstHash([sourceRow], [
        ['reportedCommitHash'], ['reported_commit_hash'],
      ])].includes(canonicalCommitHash);
    const originReachable = remoteCanonicalProof || Boolean(sourceRow?.pushConfirmedAt ?? sourceRow?.push_confirmed_at);
    const verifiedRemoteIntegration = Boolean(integratedCommit && originReachable);
    const verifiedCanonicalIntegration = verifiedRemoteIntegration
      || Boolean(integratedCommit && canonicalReachable && (pushState === 'policy_not_required'
        || String(canonical.publishState || '').toLowerCase() === 'policy_not_required'));
    const reportStatus = normalizeCompletionVerdict(firstValue([sourceRow], [
      ['reportStatus'], ['report_status'],
    ]));
    const agentReportedPartial = reportStatus === 'partial'
      || normalizeCompletionVerdict(firstValue([rawEvidence, terminalReasonEvidence], [
        ['agentReportedSettlementVerdict'], ['agent_reported_settlement_verdict'],
      ])) === 'partial';
    const implementation = completionReportDimensions(sourceRow).implementationCompleteness
      || completionReportDimensions(rawEvidence).implementationCompleteness;
    // A legacy report label is not a settlement record. Preserve Partial once
    // a canonical verdict or verified integration establishes terminal evidence;
    // report intake/recovery must persist its decision through the writer.
    const preservesAgentPartial = implementation === 'incomplete'
      || (agentReportedPartial && Boolean(storedVerdict || verifiedCanonicalIntegration));
    const sticky = ['cancelled', 'superseded'].includes(storedVerdict);
    const verdict = sticky ? storedVerdict : preservesAgentPartial ? 'partial' : verifiedCanonicalIntegration ? 'shipped'
      : storedVerdict === 'shipped' && integratedCommit ? 'integrated_not_published' : storedVerdict;
    const hasSavedWork = Boolean(runCommit || integratedCommit || canonicalReachable || originReachable);
    const dependencyEvidence = [
      terminalReason?.state, terminalReason?.headline, terminalReason?.body,
      terminalReason?.nextStep, rawEvidence.reason, rawEvidence.error,
      rawEvidence.dependencyMode, rawEvidence.dependency_mode,
      sourceRow.error, sourceRow.notes,
      metadata.dependencyModeRequested, metadata.dependencyModeEffective,
      metadata.dependencyModeRoutingReason,
    ].filter(Boolean).join(' ');
    const needsSeparateDependencies = !hasSavedWork && (
      trueAt([rawEvidence], [['dependencyIsolationRequired'], ['dependency_isolation_required']])
      || /DEPENDENC(?:Y|IES)_INCOMPATIBLE/i.test(String(terminalReason?.state || ''))
      || /(?:dependency|dependencies|node_modules).{0,100}(?:incompatib|own cop|separate cop|isolat|stopp)/i.test(dependencyEvidence)
      || /(?:incompatib|own cop|separate cop|isolat).{0,100}(?:dependency|dependencies|node_modules)/i.test(dependencyEvidence)
    );
    return Object.freeze({
      verdict,
      ...completionDeliveryProjection({ ...sourceRow, implementationCompleteness: implementation }, verdict, rawEvidence),
      storedVerdict,
      rank,
      source,
      resolution: Object.freeze({
        authority: preservesAgentPartial
          ? verifiedRemoteIntegration ? 'verified_remote_integration_agent_partial' : 'agent_incomplete_implementation'
          : verifiedRemoteIntegration ? 'verified_remote_integration' : verifiedCanonicalIntegration ? 'verified_canonical_integration' : 'persisted_verdict',
        reason: preservesAgentPartial
          ? `${integratedCommit ? `Integrated commit ${integratedCommit} does not erase the agent report: ` : ''}the agent reported Partial or required implementation scope remains incomplete.`
          : verifiedRemoteIntegration
          ? `Integrated commit ${integratedCommit} is confirmed reachable on the remote.`
          : storedVerdict
            ? 'No verified remote integration overrides the persisted verdict cache.'
            : 'No verified remote integration or persisted verdict is available.',
        overrodeStoredVerdict: Boolean(verifiedCanonicalIntegration && verdict !== storedVerdict),
      }),
      evidence: Object.freeze({
        raw: rawEvidence,
        runCommit,
        integratedCommit,
        pushState,
        canonicalReachable,
        originReachable,
        verifiedRemoteIntegration,
        hasSavedWork,
        needsSeparateDependencies,
        agentReportedPartial,
      }),
    });
  }

  return {
    COMPLETION_VERDICT_RANKS,
    completionVerdictForRow,
    normalizeCompletionVerdict,
    completionReportDimensions,
    completionVerificationForRow,
    completionDeliveryProjection,
  };
}));

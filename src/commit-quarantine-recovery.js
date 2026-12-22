import { findRepositoryQuarantine, recoverRepositoryQuarantine } from './protected-run.js';
import { spawnSync } from './instrumented-child-process.js';
import { gatherCommitEvidencePack } from './apollo-evidence-pack.js';
import { buildQuarantineInvestigationBrief, decideCommitQuarantineVerdict, QUARANTINE_VERDICTS } from './commit-quarantine-verdict.js';
import { CONTAMINATION_EVIDENCE_STATES } from './commit-contamination-evidence.js';

export function gatherCommitQuarantineEvidence(projectPath, commitHash, { runGit = spawnSync } = {}) {
  return gatherCommitEvidencePack(projectPath, commitHash, { runGit });
}

// This is intentionally downstream of the guard: it only removes a durable
// marker after git has enumerated the quarantined commit and the bounded verdict
// can prove the marker is noise. Every decision is written to the pipeline log.
export function autoResolveCommitQuarantine({
  project,
  projectPath,
  evidence,
  recoverQuarantine = recoverRepositoryQuarantine,
  gatherEvidence = gatherCommitQuarantineEvidence,
  resolveOwnership = () => ({ byPath: {} }),
  revertCommit = (projectPath, commitHash) => spawnSync('git', ['revert', '--no-edit', commitHash], { cwd: projectPath, encoding: 'utf8', windowsHide: true }),
  log = () => {},
} = {}) {
  if (!projectPath || !evidence?.commitHash) return { autoResolved: false, reason: 'missing-quarantine-evidence' };
  const enrichedEvidence = {
    ...evidence,
    gitEvidence: gatherEvidence(projectPath, evidence.commitHash),
    liveRunOwnership: resolveOwnership(projectPath, evidence),
  };
  if (enrichedEvidence.gitEvidence?.verification?.commitSubject !== true) {
    return { autoResolved: false, evidence: enrichedEvidence, reason: 'git-could-not-verify-quarantined-commit' };
  }
  const decision = decideCommitQuarantineVerdict({ ...enrichedEvidence, ...enrichedEvidence.gitEvidence });
  if (decision.evidenceState === CONTAMINATION_EVIDENCE_STATES.MISSING
    || decision.evidenceState === CONTAMINATION_EVIDENCE_STATES.COMMIT_MISMATCH) {
    log(`[pipeline-health] QUARANTINE_EVIDENCE_INVALID ${JSON.stringify({ project, commit: evidence.commitHash, evidenceState: decision.evidenceState, rule: decision.rule })}`);
    return {
      autoResolved: false,
      evidence: enrichedEvidence,
      decision,
      reason: decision.evidenceState,
      diagnosticOnly: true,
    };
  }
  if (decision.verdict !== QUARANTINE_VERDICTS.SAFE_TO_RESUME) return { autoResolved: false, evidence: enrichedEvidence, decision };
  const recovered = recoverQuarantine(projectPath, { commitHash: evidence.commitHash });
  if (!recovered?.ok) return { autoResolved: false, evidence: enrichedEvidence, decision, reason: recovered?.reason || 'marker-recovery-failed' };
  log(`[pipeline-health] QUARANTINE_AUTO_RESOLVED ${JSON.stringify({ project, commit: evidence.commitHash, files: decision.commitPaths, rejectedPaths: decision.rejectedPaths, rule: decision.rule, commitPrompt: decision.commitPrompt || null })}`);
  return { autoResolved: true, evidence: enrichedEvidence, decision, recovered };
}

export function handleCommitQuarantineRecovery({
  req,
  res,
  config,
  queuePausedReasons,
  setQueuePauseState,
  broadcastDeployEvent = () => {},
  findQuarantine = findRepositoryQuarantine,
  recoverQuarantine = recoverRepositoryQuarantine,
  gatherEvidence = gatherCommitQuarantineEvidence,
  resolveOwnership = () => ({ byPath: {} }),
  log = () => {},
} = {}) {
  const project = String(req?.params?.project || '').trim();
  const projectConfig = config?.projects?.[project];
  if (!projectConfig?.path) return res.status(404).json({ ok: false, error: `Project '${project}' not found.` });

  const pause = queuePausedReasons?.get?.(project);
  if (pause?.type !== 'commit-quarantine') {
    return res.status(409).json({ ok: false, error: 'No commit quarantine is active for this project.' });
  }

  const requestedCommit = String(req?.body?.commit || pause.commit || '').trim();
  const evidence = findQuarantine(projectConfig.path, { commitHash: requestedCommit || null });
  if (!evidence) {
    return res.status(404).json({ ok: false, error: 'Quarantine evidence was not found for this repository.' });
  }

  const commit = requestedCommit;
  if (commit && commit !== String(evidence.commitHash || '')) {
    return res.status(409).json({ ok: false, error: 'The requested commit does not match the active quarantine.', evidence });
  }

  if (req?.body?.confirm !== true) {
    const enrichedEvidence = {
      ...evidence,
      gitEvidence: gatherEvidence(projectConfig.path, evidence.commitHash),
      liveRunOwnership: resolveOwnership(projectConfig.path, evidence),
    };
    const quarantineVerdict = decideCommitQuarantineVerdict({ ...enrichedEvidence, ...enrichedEvidence.gitEvidence });
    const investigationBrief = quarantineVerdict.verdict === 'CANNOT_TELL'
      ? buildQuarantineInvestigationBrief({ projectPath: projectConfig.path, evidence: enrichedEvidence, decision: quarantineVerdict })
      : null;
    log(`[commit-quarantine] ${project} ${evidence.commitHash}: ${quarantineVerdict.verdict} ${JSON.stringify({ rejectedPaths: quarantineVerdict.rejectedPaths, concurrentPaths: quarantineVerdict.concurrentPaths, missingOwners: quarantineVerdict.missingOwners, overlappingPaths: quarantineVerdict.overlappingPaths })}`);
    return res.json({
      ok: true,
      requiresConfirmation: true,
      evidence: enrichedEvidence,
      quarantineVerdict,
      investigationBrief,
    });
  }

  const action = String(req?.body?.action || 'accept').trim();
  if (!['accept', 'revert'].includes(action)) return res.status(400).json({ ok: false, error: 'Unsupported quarantine action.' });
  if (action === 'revert') {
    const reverted = revertCommit(projectConfig.path, evidence.commitHash);
    if (reverted?.status !== 0) {
      return res.status(409).json({ ok: false, error: 'Git could not revert the quarantined commit; the queue remains held.', detail: String(reverted?.stderr || reverted?.stdout || '').trim() });
    }
  }
  const recovered = recoverQuarantine(projectConfig.path, { commitHash: evidence.commitHash });
  if (!recovered?.ok) {
    return res.status(409).json({ ok: false, error: 'The quarantine marker could not be recovered safely.', reason: recovered?.reason, evidence });
  }

  setQueuePauseState(project, null, broadcastDeployEvent);
  broadcastDeployEvent({ type: 'queue-updated', project });
  broadcastDeployEvent({ type: 'queue:changed', project, status: 'pending' });
  return res.json({ ok: true, recovered: true, action, evidence: recovered.evidence });
}

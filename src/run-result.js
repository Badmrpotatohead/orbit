// src/run-result.js — Pipeline finalization Phase 1a (#2975)
//
// Pure-Node assembly of the per-run result file written to
// `.orbit/runs/<queueRowId>.result.json`. This module is SHADOW-SAFE: the
// result file is written and logged as an observe-only side-effect. Nothing in
// the legacy finalizer reads it to decide status, commit, summary, or queue
// state this phase. Both the PTY and headless finalize paths build through the
// single `buildResult()` here so the two cannot drift.
//
// PTY exit evidence keeps the agent command marker distinct from the transport
// wrapper status; the caller supplies the one resolved observation. Everything
// else — the commit range,
// expectsCommit (a JS classifier call), needsInput (a DB read), and
// agentSummary (a sentinel parse) — is assembled in Node by the caller and
// handed to buildResult(). PowerShell never emits result-file JSON.

import { mkdirSync, writeFileSync, renameSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// Per-process monotonic counter so concurrent finalizations never collide on a
// temp filename even within the same millisecond. Combined with the pid this
// guarantees a unique temp path without Math.random/Date.now.
let _tmpCounter = 0;

/**
 * Assemble a schema-version-2 result object. Pure — no fs/git/db; the caller
 * gathers every input. Returns a fully normalized, JSON-serializable object.
 *
 * @param {object} a
 * @param {string|number|null} a.queueRowId
 * @param {string|number|null} [a.promptNumber]
 * @param {string|null} [a.project]
 * @param {string|null} [a.runId]                  durable launch/run identity
 * @param {string|null} [a.sessionId]              runner session identity when available
 * @param {number|null} a.exitCode               native exit (headless) / marker exit (PTY)
 * @param {string|null} [a.signal]
 * @param {object|null} [a.exitObservation]       authoritative exit plus named raw transport observations
 * @param {string|null} a.headBefore             git HEAD before the agent ran
 * @param {string|null} a.headAfter              git HEAD after (pre-housekeeping)
 * @param {Array<{hash:string,message:string,committedAt:string|null}>} [a.commits]
 *        candidate commits, normally `git rev-list --reverse headBefore..headAfter`
 * @param {Array<string>} [a.commitEvidenceHashes]
 *        hashes durably associated with this run by direct verification
 * @param {boolean} [a.expectsCommit]            isAuditPromptRequiringArtifact(prompt)
 * @param {{pending:boolean,question:string|null}|null} [a.needsInput]
 *        from the structured needs_input_* DB columns, NOT the stdout sentinel
 * @param {object|null} [a.agentSummary]         parsed <completion_report>, advisory only
 * @param {string|null} [a.completionReport]     raw <completion_report> block, advisory only
 * @param {string|null} [a.spawnMode]            #4960 'pty' | 'headless' — how the agent was actually launched
 * @param {string|null} [a.ptyFallbackReason]    #4960 non-null ONLY when we resolved to headless
 *        while usePTYAgents was on (a cost-relevant unexpected fallback); null otherwise
 * @param {boolean} [a.killedByMonitor]          exact live-monitor termination request reached process exit
 * @param {object|null} [a.monitorTermination]   typed monitor reason/identity evidence
 * @param {object|null} [a.observedDeadAwaitingInput]
 *        exact proven-dead awaiting-input handoff evidence; distinct from monitor kills
 * @param {object|null} [a.recoveredWork]        exact preserved uncommitted-work evidence
 * @param {Array<object>} [a.executedVerification] Orbit-executed prompt checks
 * @param {string|null} [a.timestamp]            override (defaults to now); for tests
 * @returns {object}
 */
export function buildResult({
  queueRowId = null,
  promptNumber = null,
  project = null,
  runId = null,
  sessionId = null,
  exitCode = null,
  signal = null,
  exitObservation = null,
  headBefore = null,
  headAfter = null,
  commits = [],
  commitEvidenceHashes = [],
  expectsCommit = false,
  needsInput = null,
  agentSummary = null,
  completionReport = null,
  spawnMode = null,
  ptyFallbackReason = null,
  killedByMonitor = false,
  monitorTermination = null,
  observedDeadAwaitingInput = null,
  recoveredWork = null,
  executedVerification = [],
  treeDebt = null,
  timestamp = null,
} = {}) {
  const windowCommits = (Array.isArray(commits) ? commits : []).map((c) => ({
    hash: c && c.hash != null ? String(c.hash) : null,
    message: c && c.message != null ? String(c.message) : '',
    committedAt: c && c.committedAt != null ? String(c.committedAt) : null,
  }));
  const evidenceHashes = new Set((Array.isArray(commitEvidenceHashes) ? commitEvidenceHashes : [])
    .map(hash => String(hash || '').trim().toLowerCase()).filter(Boolean));
  const number = String(promptNumber || '').trim().replace(/^#/, '');
  const escapedNumber = number.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const promptTag = number
    ? new RegExp(`(?:^|\\W)(?:prompt\\s*#|#)${escapedNumber}(?![a-z\\d~])`, 'i')
    : null;
  const sameEvidenceHash = (hash) => {
    const value = String(hash || '').trim().toLowerCase();
    return [...evidenceHashes].some(candidate => candidate === value
      || candidate.startsWith(value) || value.startsWith(candidate));
  };
  // Window membership is observational only. An [orbit-auto] commit is never
  // a run-owned implementation commit, even if an accidental tag is present.
  const isOrbitAuto = (commit) => /^\s*\[orbit-auto\]/i.test(String(commit?.message || ''));
  const normCommits = windowCommits.filter(commit => !isOrbitAuto(commit)
    && (sameEvidenceHash(commit.hash) || promptTag?.test(commit.message)));
  const unownedWindowCommits = windowCommits.filter(commit => !normCommits.some(owned =>
    String(owned.hash || '').toLowerCase() === String(commit.hash || '').toLowerCase()));

  const ni = needsInput && typeof needsInput === 'object' ? needsInput : {};

  let normExit = null;
  if (typeof exitCode === 'number' && Number.isFinite(exitCode)) {
    normExit = exitCode;
  } else if (exitCode != null && exitCode !== '') {
    const n = Number(exitCode);
    normExit = Number.isFinite(n) ? n : null;
  }

  return {
    schemaVersion: 2,
    queueRowId: queueRowId != null ? queueRowId : null,
    promptNumber: promptNumber != null ? promptNumber : null,
    project: project != null ? String(project) : null,
    runId: runId != null ? String(runId) : null,
    sessionId: sessionId != null ? String(sessionId) : null,
    exitCode: normExit,
    signal: signal != null ? String(signal) : null,
    exitObservation: exitObservation && typeof exitObservation === 'object'
      ? JSON.parse(JSON.stringify(exitObservation))
      : null,
    headBefore: headBefore != null ? String(headBefore) : null,
    headAfter: headAfter != null ? String(headAfter) : null,
    commits: normCommits,
    windowCommits: unownedWindowCommits,
    expectsCommit: !!expectsCommit,
    needsInput: {
      pending: !!ni.pending,
      question: ni.question != null ? String(ni.question) : null,
    },
    agentSummary: agentSummary != null ? agentSummary : null,
    completionReport: completionReport != null ? String(completionReport) : null,
    spawnMode: spawnMode != null ? String(spawnMode) : null,
    ptyFallbackReason: ptyFallbackReason != null ? String(ptyFallbackReason) : null,
    killedByMonitor: killedByMonitor === true,
    monitorTermination: monitorTermination && typeof monitorTermination === 'object'
      ? { ...monitorTermination }
      : null,
    observedDeadAwaitingInput: observedDeadAwaitingInput && typeof observedDeadAwaitingInput === 'object'
      ? { ...observedDeadAwaitingInput }
      : null,
    recoveredWork: recoveredWork && typeof recoveredWork === 'object'
      ? { ...recoveredWork }
      : null,
    executedVerification: Array.isArray(executedVerification)
      ? executedVerification.map(item => ({ ...item }))
      : [],
    treeDebt: treeDebt && typeof treeDebt === 'object' ? treeDebt : null,
    timestamp: timestamp != null ? String(timestamp) : new Date().toISOString(),
  };
}

/**
 * Atomically write the result object to `.orbit/runs/<queueRowId>.result.json`
 * under `baseDir` (the project worktree root). Write-temp-then-rename, so a
 * reader can never observe a half-written file. Creates `.orbit/runs/` if absent.
 * If the final file already exists, preserve it and return its path.
 * On any failure the temp file is removed and the error re-thrown — the caller
 * swallows it (this is a best-effort side-effect that must never disturb the run).
 *
 * @param {string|number} queueRowId
 * @param {object} resultObj
 * @param {string} [baseDir] project worktree root; defaults to process.cwd()
 * @returns {string} the final result-file path
 */
export function writeResultFileAtomic(queueRowId, resultObj, baseDir = process.cwd()) {
  const runsDir = join(baseDir, '.orbit', 'runs');
  mkdirSync(runsDir, { recursive: true });
  const finalPath = join(runsDir, `${queueRowId}.result.json`);
  if (existsSync(finalPath)) return finalPath;
  const tmpPath = join(runsDir, `.${queueRowId}.result.json.${process.pid}.${_tmpCounter++}.tmp`);
  const json = JSON.stringify(resultObj, null, 2);
  try {
    writeFileSync(tmpPath, json, 'utf8');
    renameSync(tmpPath, finalPath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch { /* best-effort cleanup */ }
    throw err;
  }
  return finalPath;
}

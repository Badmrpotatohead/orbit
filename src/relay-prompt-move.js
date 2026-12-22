// #7838 — "Run in:" node re-routing for queued prompts.
//
// The originating node owns the move. It reserves the queue row (status
// 'moved', relayMove.state 'sending') with a compare-and-set before anything
// leaves the machine, sends the prompt with its number and the operator's
// approval, and settles on the receiving node's ack:
//   queued            → the row stays 'moved' and mirrors the remote progress
//   rejected / error  → the exact previous status is restored, reason recorded
//   no ack in time    → same restore; a late 'queued' ack re-reserves the row
//                       while it has still not started here (never runs twice)
//
// The receiving node's half lives in relay-client.js (_acceptIncomingMovedPrompt)
// and queue.js (enqueueRelayMovedPrompt): the number is carried, never
// allocated, and the prompt enters that node's ordinary FIFO dispatch.

import { randomUUID } from 'node:crypto';
import { normalizeImportGitRemote } from './import-existing-clone.js';
import { relayMetadata, movedResultMatchesOrigin, isAcceptedMovedResult, isMovedResultSuccessor, isMovedResultEnrichment } from './relay-move-result.js';

// Receiving side rejects a frame older than this (expiresAt); the originating
// side waits a little longer so a receiver with a correct clock can never
// accept after the sender gave up. Measured need: an ack is sent synchronously
// in the same handler that queues the row, so the budget is relay transit only.
export const RELAY_MOVE_ACK_TIMEOUT_MS = 30_000;
export const RELAY_MOVE_ACK_GRACE_MS = 5_000;

const REMOTE_VERDICT_STATE = Object.freeze({
  shipped: 'completed',
  integrated_not_published: 'completed',
  partial: 'partial',
  failed: 'failed',
  evidence_incomplete: 'failed',
  evidence_conflict: 'failed',
  cancelled: 'failed',
  superseded: 'failed',
});

function text(value) {
  return value == null ? '' : String(value);
}

function nodeKey(node) {
  return text(node?.nodeId || node?.node_id || node?.id || node?.nodeName || node?.name).trim();
}

function nodeLabel(node) {
  return text(node?.nodeLabel || node?.label || node?.nodeName || node?.name || nodeKey(node)).trim();
}

function nodeProjects(node) {
  const projects = Array.isArray(node?.projects) ? node.projects : [];
  return projects.map(project => {
    const slug = text(typeof project === 'string' ? project : project?.slug).trim();
    const remote = normalizeImportGitRemote(project?.remote || project?.normalizedRemote || null);
    return slug ? { slug, slugKey: slug.toLowerCase(), remote } : null;
  }).filter(Boolean);
}

/**
 * Prompt numbers belong to the primary node's project slug. A moved row runs
 * under its receiver-local slug, so all number/collision/registration callers
 * must use this one accessor rather than row.project.
 */
export function numberingProjectForRow(row) {
  try {
    const metadata = row?.metadata
      ? (typeof row.metadata === 'object' ? row.metadata : JSON.parse(row.metadata))
      : {};
    const canonical = text(metadata?.numberingProject || metadata?.relayMove?.numberingProject).trim();
    if (canonical) return canonical;
  } catch { /* malformed metadata falls back to the local row identity */ }
  return text(row?.project).trim() || null;
}

/**
 * Every OTHER node in the roster, with eligibility for this project. The local
 * node is never listed — "Live" already means "run here".
 */
export function relayMoveTargets({ nodes = [], project, projectRemote = null, localNodeId = null, localNodeLabel = null } = {}) {
  const slug = text(project).trim().toLowerCase();
  const remote = normalizeImportGitRemote(projectRemote);
  const localId = text(localNodeId).trim().toLowerCase();
  const localLabel = text(localNodeLabel).trim().toLowerCase();
  const seen = new Set();
  const targets = [];
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const id = nodeKey(node);
    if (!id) continue;
    const idKey = id.toLowerCase();
    const label = nodeLabel(node) || id;
    if (node?.isLocal === true || idKey === 'local' || (localId && idKey === localId)
      || (localLabel && label.toLowerCase() === localLabel && !localId)) continue;
    if (seen.has(idKey)) continue;
    seen.add(idKey);
    const online = node?.online !== false && node?.connected !== false;
    const projects = nodeProjects(node);
    const hasRemoteRoster = projects.some(projectEntry => projectEntry.remote != null);
    const remoteMatches = remote ? projects.filter(projectEntry => projectEntry.remote === remote) : [];
    // Slug equality remains the deliberate compatibility path only when neither
    // endpoint can establish repository identity.
    const slugMatches = (!remote && !hasRemoteRoster)
      ? projects.filter(projectEntry => projectEntry.slugKey === slug)
      : [];
    const matches = remoteMatches.length ? remoteMatches : slugMatches;
    const targetProject = matches.length === 1 ? matches[0] : null;
    const hasProject = targetProject != null;
    let reason = null;
    if (!online) reason = 'Offline';
    else if (matches.length > 1) reason = `ambiguous: matches ${matches.map(match => match.slug).join(', ')}`;
    else if (!hasProject && remote && !hasRemoteRoster) reason = `${label} runs an older Orbit — update it to move across different project names`;
    else if (!hasProject) reason = `No ${project} on this node`;
    const displayLabel = targetProject && targetProject.slugKey !== slug
      ? `${label} — as ${targetProject.slug}`
      : label;
    targets.push({
      nodeId: id,
      nodeLabel: displayLabel,
      baseNodeLabel: label,
      platform: node?.platform || null,
      online,
      hasProject,
      targetProject: targetProject?.slug || null,
      projectRemote: remote,
      eligible: online && hasProject,
      reason,
    });
  }
  targets.sort((a, b) => (Number(b.eligible) - Number(a.eligible)) || a.nodeLabel.localeCompare(b.nodeLabel));
  return targets;
}

/**
 * Turn the receiving node's git status into the confirmation copy. The move is
 * always allowed; a behind / dirty / unknown copy only changes the wording and
 * the primary button ("Run anyway").
 */
export function describeRemoteGitStatus({ nodeLabel: label, projectName, info = null, failed = false, reason = null } = {}) {
  const who = `${label || 'The other node'}'s copy of ${projectName || 'this project'}`;
  if (failed || !info) {
    return {
      level: 'unknown',
      requiresConfirmation: true,
      message: `Couldn't check ${who}${reason ? ` (${reason})` : ''}. It may be out of date — run there anyway?`,
      behind: null, ahead: null, changedFiles: null,
    };
  }
  if (info.exists === false) {
    return { level: 'unknown', requiresConfirmation: true, message: `${who} was not found. Run there anyway?`, behind: null, ahead: null, changedFiles: null };
  }
  if (info.aheadBehindChecked !== true) {
    return {
      level: 'unknown',
      requiresConfirmation: true,
      message: `${label || 'The other node'} is running an older Orbit that can't report how far behind ${projectName || 'the project'} is. Run there anyway?`,
      behind: null, ahead: null, changedFiles: info.dirty ? null : 0,
    };
  }
  const behind = Number.isFinite(Number(info.behind)) ? Number(info.behind) : null;
  const ahead = Number.isFinite(Number(info.ahead)) ? Number(info.ahead) : null;
  const changedFiles = Number(info.changedFiles) || 0;
  const problems = [];
  if (behind && behind > 0) problems.push(`is ${behind} commit${behind === 1 ? '' : 's'} behind the remote repository`);
  if (changedFiles > 0) problems.push(`has ${changedFiles} uncommitted change${changedFiles === 1 ? '' : 's'}`);
  if (!info.upstream) problems.push('has no upstream branch to compare with');
  const fetchNote = info.fetchOk === false ? ' (it could not fetch, so the count may be stale)' : '';
  if (problems.length) {
    return {
      level: 'warn',
      requiresConfirmation: true,
      message: `${who} ${problems.join(' and ')}${fetchNote} — run there anyway?`,
      behind, ahead, changedFiles,
    };
  }
  return {
    level: 'ok',
    requiresConfirmation: false,
    message: `${who} is up to date${fetchNote}.`,
    behind, ahead, changedFiles,
  };
}

/**
 * @param {object} deps
 * @param {(id:number)=>object|null} deps.getRow
 * @param {Function} deps.reserve             reservePromptForRelayMove
 * @param {Function} deps.settleAck           settleRelayMoveAck
 * @param {Function} deps.acceptLate          acceptLateRelayMove
 * @param {Function} deps.updateProgress      updateRelayMoveProgress
 * @param {Function} deps.findByRelayPromptId findRelayMovedPrompt
 * @param {Function} [deps.commitReachableFromPublication] (row, commit) => boolean|Promise<boolean>
 *        Shipped is kept only when this reports the remote commit reachable
 *        from the configured publication target. Partial and Failed are kept
 *        as reported.
 * @param {Function} deps.sendPrompt          (targetNodeId, project, content, {id,nodeLabel,metadata}) → id|null
 * @param {Function} [deps.broadcast]         SSE fan-out
 * @param {Function} [deps.onRestored]        row restored to a claimable status → nudge dispatch
 * @param {Function} [deps.localNodeLabel]
 */
export function createRelayPromptMoveCoordinator(deps = {}) {
  const {
    getRow,
    reserve,
    settleAck,
    acceptLate,
    updateProgress,
    findByRelayPromptId,
    commitReachableFromPublication = null,
    sendPrompt,
    broadcast = () => {},
    onRestored = () => {},
    localNodeLabel = () => null,
    localNodeId = () => null,
    log = () => {},
    now = () => Date.now(),
    newId = () => `move-${Date.now()}-${randomUUID().slice(0, 8)}`,
    setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    clearTimer = (t) => clearTimeout(t),
    ackTimeoutMs = RELAY_MOVE_ACK_TIMEOUT_MS,
    ackGraceMs = RELAY_MOVE_ACK_GRACE_MS,
  } = deps;

  const pending = new Map(); // relayPromptId → { resolve, timer, rowId }
  const moved = new Map();   // relayPromptId → { rowId, project, promptNumber, nodeLabel }

  function rowMove(row) {
    try {
      const meta = row?.metadata ? (typeof row.metadata === 'object' ? row.metadata : JSON.parse(row.metadata)) : {};
      return meta?.relayMove || null;
    } catch { return null; }
  }

  function remember(row) {
    const move = rowMove(row);
    if (!row || !move?.relayPromptId) return null;
    const entry = {
      rowId: Number(row.id),
      project: row.project,
      promptNumber: move.promptNumber || row.prompt_number || null,
      nodeLabel: move.targetNodeLabel || move.targetNodeId || null,
    };
    moved.set(String(move.relayPromptId), entry);
    return entry;
  }

  function lookup(relayPromptId) {
    const key = String(relayPromptId || '');
    if (!key) return null;
    if (moved.has(key)) return moved.get(key);
    const row = findByRelayPromptId(key);
    return row ? remember(row) : null;
  }

  function emitRowChange(row, extra = {}) {
    if (!row) return;
    try {
      broadcast({ type: 'relay:move', project: row.project, queueRowId: Number(row.id), status: row.status, relayMove: rowMove(row), ...extra });
      broadcast({ type: 'queue-updated', project: row.project });
    } catch { /* SSE fan-out must never break a move */ }
  }

  function settle(relayPromptId, outcome) {
    const entry = pending.get(relayPromptId);
    if (!entry) return false;
    pending.delete(relayPromptId);
    clearTimer(entry.timer);
    entry.resolve(outcome);
    return true;
  }

  function restore(relayPromptId, reason) {
    const result = settleAck(relayPromptId, { accepted: false, error: reason });
    if (result?.ok && result.row) {
      emitRowChange(result.row, { restored: true, reason });
      try { onRestored(result.row); } catch { /* dispatch nudge is best effort */ }
    }
    return result;
  }

  async function startMove({ rowId, targetNodeId, targetNodeLabel = null, targetProject = null, projectRemote = null } = {}) {
    const row = getRow(Number(rowId));
    if (!row) return { ok: false, code: 'not_found', error: `Entry #${rowId} not found.` };
    if (!targetNodeId) return { ok: false, code: 'invalid_target', error: 'Choose a node to move this prompt to.' };
    const label = targetNodeLabel || targetNodeId;
    const relayPromptId = newId();
    const originLabel = localNodeLabel() || null;
    const reserved = reserve(row.id, {
      relayPromptId,
      targetNodeId,
      targetNodeLabel: label,
      targetProject,
      projectRemote,
      originNodeLabel: originLabel,
      originNodeId: localNodeId() || undefined,
    });
    if (!reserved?.ok) return { ok: false, code: reserved?.code || 'not_movable', error: reserved?.error || 'This prompt cannot be moved right now.' };
    const reservedRow = reserved.row;
    const move = rowMove(reservedRow) || {};
    emitRowChange(reservedRow);
    const sentAt = now();
    const metadata = {
      source: 'relay-move',
      ...(relayMetadata(reservedRow).effortOverride ? { effortOverride: relayMetadata(reservedRow).effortOverride } : {}),
      ...(relayMetadata(reservedRow).modelColumnSource ? { modelColumnSource: relayMetadata(reservedRow).modelColumnSource } : {}),
      relayMove: {
        originQueueRowId: Number(reservedRow.id),
        originNodeLabel: originLabel,
        numberingProject: move.numberingProject || numberingProjectForRow(reservedRow),
        projectRemote: move.projectRemote || null,
        promptNumber: move.promptNumber || null,
        approvalReceipt: move.approvalReceipt,
        expiresAt: new Date(sentAt + ackTimeoutMs).toISOString(),
      },
      ...(reservedRow.model ? { model: reservedRow.model } : {}),
    };
    const outcomePromise = new Promise((resolve) => {
      const timer = setTimer(() => {
        if (!pending.has(relayPromptId)) return;
        pending.delete(relayPromptId);
        resolve({ kind: 'timeout' });
      }, ackTimeoutMs + ackGraceMs);
      pending.set(relayPromptId, { resolve, timer, rowId: Number(reservedRow.id) });
    });
    let sentId = null;
    try {
      sentId = sendPrompt(targetNodeId, move.targetProject || reservedRow.project, reservedRow.content, { id: relayPromptId, nodeLabel: label, metadata });
    } catch (err) {
      log(`[relay-move] send threw for q${reservedRow.id}: ${err?.message || err}`);
    }
    if (!sentId) settle(relayPromptId, { kind: 'rejected', error: 'This node is not connected to the relay.' });
    log(`[relay-move] q${reservedRow.id} #${move.promptNumber || '?'} → ${label}: ${sentId ? 'sent, waiting for ack' : 'not sent'}`);

    const outcome = await outcomePromise;
    if (outcome.kind === 'queued') {
      const result = settleAck(relayPromptId, {
        accepted: true,
        remoteQueueRowId: outcome.queueRowId ?? null,
        receiverConfirmedMove: outcome.moveAccepted === true,
        remotePromptNumber: outcome.promptNumber ?? null,
      });
      if (result?.row) {
        remember(result.row);
        emitRowChange(result.row);
      }
      log(`[relay-move] q${reservedRow.id} moved to ${label} (remote row ${outcome.queueRowId ?? '?'})${outcome.moveAccepted === true ? '' : ' — receiver did not confirm the number/approval handoff'}`);
      return {
        ok: true,
        state: 'queued',
        relayPromptId,
        remoteQueueRowId: outcome.queueRowId ?? null,
        receiverConfirmedMove: outcome.moveAccepted === true,
        row: result?.row || null,
      };
    }
    const reason = outcome.kind === 'timeout'
      ? `${label} did not answer within ${Math.round((ackTimeoutMs + ackGraceMs) / 1000)} seconds. The prompt stayed here.`
      : `${label} did not accept the prompt: ${outcome.error || 'no reason given'}. The prompt stayed here.`;
    const restored = restore(relayPromptId, reason);
    log(`[relay-move] q${reservedRow.id} move to ${label} failed (${outcome.kind}): ${reason}`);
    return {
      ok: false,
      code: outcome.kind === 'timeout' ? 'timeout' : 'rejected',
      error: reason,
      restoredStatus: restored?.restoredStatus || null,
      relayPromptId,
    };
  }

  function handleAck(payload = {}) {
    const promptId = String(payload.promptId || '');
    if (!promptId) return;
    const status = String(payload.status || '').toLowerCase();
    if (pending.has(promptId)) {
      settle(promptId, status === 'queued'
        ? { kind: 'queued', queueRowId: payload.queueRowId ?? null, moveAccepted: payload.moveAccepted === true, promptNumber: payload.promptNumber ?? null }
        : { kind: 'rejected', error: payload.error || status || 'rejected' });
      return;
    }
    if (status !== 'queued') return;
    // Late acceptance: the local row was restored after a timeout (or this
    // process restarted mid-handoff). The other node now holds the prompt, so
    // the local copy must not run.
    const reservedRow = findByRelayPromptId(promptId);
    if (reservedRow?.status === 'moved' && rowMove(reservedRow)?.state === 'sending') {
      const result = settleAck(promptId, { accepted: true, remoteQueueRowId: payload.queueRowId ?? null, receiverConfirmedMove: payload.moveAccepted === true, remotePromptNumber: payload.promptNumber ?? null });
      if (result?.row) { remember(result.row); emitRowChange(result.row); }
      return;
    }
    const late = acceptLate(promptId, { remoteQueueRowId: payload.queueRowId ?? null, remotePromptNumber: payload.promptNumber ?? null });
    if (late?.ok && late.row) {
      remember(late.row);
      emitRowChange(late.row, { lateAcceptance: true });
      log(`[relay-move] late acceptance for ${promptId}: q${late.row.id} re-reserved as moved before it started here`);
    } else if (late?.code === 'already_started') {
      log(`[relay-move] CONFLICT: ${promptId} was accepted remotely after the move timed out, but q${late.row?.id} had already started here`);
      emitRowChange(late.row, { conflict: true });
    }
  }

  function handleError(payload = {}) {
    const promptId = String(payload.promptId || '');
    if (!pending.has(promptId)) return;
    const code = text(payload.code);
    const error = code === 'NODE_OFFLINE' ? 'the node is offline'
      : code === 'NODE_NOT_FOUND' ? 'the node was not found'
        : (payload.message || code || 'relay error');
    settle(promptId, { kind: 'rejected', error });
  }

  function handleOutputChunk(payload = {}) {
    const entry = lookup(payload.promptId);
    if (!entry) return false;
    const row = getRow(entry.rowId);
    const move = rowMove(row);
    if (move && ['queued', 'sending'].includes(move.state)) {
      const updated = updateProgress(String(payload.promptId), { state: 'running', startedAt: new Date(now()).toISOString() });
      if (updated) emitRowChange(updated);
    }
    const label = payload.nodeLabel || entry.nodeLabel || 'the other node';
    try {
      broadcast({
        type: 'relay:moved-output',
        project: entry.project,
        queueRowId: entry.rowId,
        promptNumber: entry.promptNumber,
        nodeLabel: label,
        seq: payload.seq ?? null,
        chunk: text(payload.chunk),
      });
    } catch { /* output echo is best effort */ }
    return true;
  }

  function terminalMove(current) {
    return !!(current && ['completed', 'partial', 'failed'].includes(String(current.state || '').toLowerCase()) && current.verdict);
  }

  function applyMovePatch(promptId, patch) {
    const updated = updateProgress(String(promptId), patch);
    if (updated) emitRowChange(updated);
    return true;
  }

  // Remote final verdicts keep their own result. Shipped additionally requires
  // the reported commit to be reachable from the publication target. A miss
  // reconciliation can be replaced by the real terminal frame; a terminal
  // frame is not replaced by a later one.
  function remoteFinalPatch(payload, reachable) {
    const verdict = text(payload.verdict).toLowerCase();
    const commit = text(payload.commit).trim();
    const kept = {
      commit: commit || undefined,
      branch: payload.branch || undefined,
      relayBranch: payload.relayBranch || undefined,
      completedAt: new Date(now()).toISOString(),
      resultSource: 'remote-terminal',
      reportedVerdict: verdict,
      reconciliationSource: null,
      resultIdentity: payload.resultIdentity,
      resultLineage: payload.resultLineage,
      resultEvidence: payload.resultEvidence,
    };
    const negative = ['partial', 'failed', 'evidence_incomplete', 'evidence_conflict', 'cancelled', 'superseded'];
    if (negative.includes(verdict)) {
      return {
        ...kept,
        state: REMOTE_VERDICT_STATE[verdict] || 'failed',
        verdict,
        reason: payload.reason || undefined,
      };
    }
    if (verdict === 'integrated_not_published') {
      return { ...kept, state: 'completed', verdict, reason: payload.reason || undefined };
    }
    if (verdict === 'shipped') {
      const hashOk = /^[a-f0-9]{7,64}$/i.test(commit);
      if (hashOk && reachable === true) {
        return { ...kept, state: 'completed', verdict: 'shipped', reason: payload.reason || undefined };
      }
      if (hashOk && reachable?.retryable === true) {
        const reporter = text(payload.nodeLabel || payload.sourceNode || payload.resultIdentity?.nodeId).trim() || 'the remote node';
        return {
          ...kept,
          state: 'finalizing',
          verdict: 'publication_pending',
          reconciliationSource: 'relay-publication-refresh-pending',
          reason: `Shipped on ${reporter}, not yet confirmed here${reachable.reason ? `: ${reachable.reason}` : '.'}`,
        };
      }
      return {
        ...kept,
        state: 'partial',
        verdict: 'evidence_incomplete',
        reason: payload.reason || 'The remote node reported Shipped, but that commit is not reachable from the configured publication target.',
      };
    }
    if (payload.status === 'failed') {
      return { ...kept, state: 'failed', verdict: 'failed', reason: payload.reason || undefined };
    }
    return {
      ...kept,
      state: 'partial',
      verdict: 'evidence_incomplete',
      reason: payload.reason || 'The remote node finished without a verdict and publication evidence.',
    };
  }

  function reportedShippedPayload(move) {
    return {
      promptId: move.relayPromptId,
      verdict: 'shipped',
      commit: move.commit,
      branch: move.branch,
      relayBranch: move.relayBranch,
      reason: move.reason,
      nodeLabel: move.nodeLabel || move.targetNodeLabel || null,
      resultIdentity: move.resultIdentity,
      resultLineage: move.resultLineage,
      resultEvidence: move.resultEvidence,
    };
  }

  function handleComplete(payload = {}) {
    const entry = lookup(payload.promptId);
    if (!entry) return false;
    if (payload.final === true) {
      const row = getRow(entry.rowId);
      if (!movedResultMatchesOrigin(row, payload)) return false;
      const current = rowMove(row);
      if (isAcceptedMovedResult(current) && !isMovedResultSuccessor(current, payload) && !isMovedResultEnrichment(current, payload)) return true;
      const verdict = text(payload.verdict).toLowerCase();
      const commit = text(payload.commit).trim();
      const finish = (reachable) => applyMovePatch(payload.promptId, remoteFinalPatch(payload, reachable));
      if (verdict !== 'shipped' || typeof commitReachableFromPublication !== 'function') return finish(false);
      let reachable;
      try {
        reachable = commitReachableFromPublication(getRow(entry.rowId), commit);
      } catch (err) {
        log(`[relay-move] publication reachability failed for ${payload.promptId}: ${err?.message || err}`);
        return finish(false);
      }
      if (reachable && typeof reachable.then === 'function') {
        return reachable.then(finish, (err) => {
          log(`[relay-move] publication reachability failed for ${payload.promptId}: ${err?.message || err}`);
          return finish({ retryable: true, reason: 'publication refresh failed' });
        });
      }
      return finish(reachable);
    }
    const failed = payload.status === 'failed' || (typeof payload.exitCode === 'number' && payload.exitCode !== 0);
    const current = rowMove(getRow(entry.rowId));
    // A final verdict may already have landed (sync replay can deliver the
    // process-exit completion afterwards); never regress it.
    if (terminalMove(current)) return true;
    const patch = failed
      ? { state: 'failed', exitCode: payload.exitCode ?? null, completedAt: new Date(now()).toISOString() }
      : { state: 'finalizing', exitCode: payload.exitCode ?? 0 };
    return applyMovePatch(payload.promptId, patch);
  }

  // Startup recovery deliberately revisits only remote-reported Shipped rows
  // whose first local ancestry observation was incomplete. There is no second
  // scheduler: a fetch failure leaves the row active for the ordinary relay
  // reconnect/sync final frame, and only a later positive proof can settle it.
  async function recheckUnconfirmedShippedMoves(rows = []) {
    if (typeof commitReachableFromPublication !== 'function') return 0;
    let settled = 0;
    for (const row of rows) {
      const move = rowMove(row);
      if (String(move?.reportedVerdict || '').toLowerCase() !== 'shipped'
        || String(move?.verdict || '').toLowerCase() !== 'evidence_incomplete'
        || !move?.relayPromptId
        || !/^[a-f0-9]{7,64}$/i.test(text(move.commit).trim())) continue;
      let reachable;
      try {
        // eslint-disable-next-line no-await-in-loop -- each refresh mutates one repository's tracking ref
        reachable = await commitReachableFromPublication(row, move.commit);
      } catch (err) {
        log(`[relay-move] publication recheck failed for ${move.relayPromptId}: ${err?.message || err}`);
        reachable = { retryable: true, reason: 'publication refresh failed' };
      }
      const updated = applyMovePatch(move.relayPromptId, remoteFinalPatch(reportedShippedPayload(move), reachable));
      if (updated && reachable === true) settled += 1;
    }
    return settled;
  }

  function handleStatus(payload = {}) {
    const entry = lookup(payload.promptId);
    if (!entry) return false;
    const state = text(payload.status).toLowerCase();
    const nextState = state === 'finishing' ? 'finalizing' : state;
    if (!['queued', 'running', 'finalizing'].includes(nextState)) return false;
    const patch = { state: nextState };
    if (nextState === 'running') patch.startedAt = new Date(now()).toISOString();
    if (nextState === 'finalizing') patch.finishingAt = new Date(now()).toISOString();
    const updated = updateProgress(String(payload.promptId), patch);
    if (updated) emitRowChange(updated);
    return true;
  }

  async function handleSyncMiss(payload = {}) {
    const promptId = String(payload.promptId || '');
    const entry = lookup(promptId);
    if (!entry) return false;
    const row = getRow(entry.rowId);
    const current = rowMove(row);
    if (current?.resultSource === 'remote-terminal') return true;
    if (current && ['completed', 'partial', 'failed'].includes(String(current.state || '').toLowerCase())) return true;

    // A transcript miss is not completion evidence. Only the destination's
    // accepted row, returned over the existing sync path, can settle this move.
    const patch = {
      state: 'partial',
      verdict: 'evidence_incomplete',
      reason: 'The remote result could not be recovered with exact transfer and retry identities. The transfer remains recoverable on reconnect; review its destination record before retrying.',
      reconciliationSource: 'relay-sync-miss',
      completedAt: new Date(now()).toISOString(),
    };
    const updated = updateProgress(promptId, patch);
    if (updated) emitRowChange(updated, { reconciled: true, reconciliationSource: patch.reconciliationSource });
    return updated != null;
  }

  /**
   * A reservation can only outlive its ack wait if this process stopped during
   * the handoff. Restore any such row whose wait has expired; a late 'queued'
   * ack still re-reserves it through handleAck → acceptLate.
   */
  function recoverStaleReservations(rows = []) {
    let restored = 0;
    for (const row of rows) {
      const move = rowMove(row);
      if (!move?.relayPromptId || move.state !== 'sending' || pending.has(String(move.relayPromptId))) continue;
      const requestedAt = Date.parse(move.requestedAt || '');
      if (Number.isFinite(requestedAt) && now() - requestedAt < ackTimeoutMs + ackGraceMs) continue;
      const result = restore(String(move.relayPromptId), `Orbit restarted before ${move.targetNodeLabel || 'the other node'} confirmed the move. The prompt stayed here.`);
      if (result?.ok) restored += 1;
    }
    return restored;
  }

  function handleRelayEvent(kind, payload) {
    switch (kind) {
      case 'prompt:ack': return handleAck(payload);
      case 'prompt:error': return handleError(payload);
      case 'prompt:status': return handleStatus(payload);
      case 'output:chunk': return handleOutputChunk(payload);
      case 'prompt:complete': return handleComplete(payload);
      case 'sync:miss': return handleSyncMiss(payload);
      default: return undefined;
    }
  }

  return {
    startMove,
    handleRelayEvent,
    handleAck,
    handleError,
    handleOutputChunk,
    handleStatus,
    handleComplete,
    handleSyncMiss,
    recheckUnconfirmedShippedMoves,
    recoverStaleReservations,
    pendingCount: () => pending.size,
  };
}

/**
 * Receiving node: the final completion echo for a moved prompt, sent when the
 * row reaches a terminal status (after finalization, so it carries the verdict
 * and the commit that actually landed). Returns null for any other row.
 */
export function buildMovedPromptFinalCompletion(row, { nodeLabel = null, nodeId = null, lineage = [row] } = {}) {
  const metadata = relayMetadata(lineage[0]);
  if (!metadata?.relay || !metadata.relayMove || !(metadata.sourceNodeId || metadata.sourceNode) || !metadata.relayPromptId) return null;
  const status = text(row.status).toLowerCase();
  if (!['completed', 'partial', 'failed', 'cancelled', 'superseded', 'evidence_incomplete', 'evidence_conflict', 'integrated_not_published'].includes(status)) return null;
  const verdict = text(row.verdict).toLowerCase() || (['cancelled', 'superseded'].includes(status) ? status : 'evidence_incomplete');
  const resultEvidence = {
    implementationCompleteness: row.implementation_completeness || null,
    missingScope: row.missing_scope || null,
    verificationStatus: row.verification_status || null,
    originalReport: row.completion_original_report || null,
    reportStatus: row.report_status || null,
    reportSummary: row.report_summary || null,
    verdictEvidence: row.verdict_evidence || null,
    terminalReason: row.terminal_reason || null,
  };
  return {
    type: 'prompt:complete',
    promptId: metadata.relayPromptId,
    target: metadata.sourceNodeId || metadata.sourceNode,
    sourceNode: metadata.sourceNode,
    final: true,
    status: ['completed', 'integrated_not_published'].includes(status) || verdict === 'shipped' ? 'completed' : 'failed',
    verdict: verdict || null,
    exitCode: null,
    commit: row.commit_verified_hash || row.integrated_commit_hash || row.reported_commit_hash || null,
    branch: row.push_ref || metadata.relayBranch || null,
    relayBranch: metadata.relayBranch || null,
    reason: row.error || null,
    resultIdentity: nodeId && row.id ? {
      transferId: metadata.relayPromptId,
      originQueueRowId: metadata.relayMove.originQueueRowId,
      receiverQueueRowId: lineage[0].id,
      queueRowId: row.id,
      project: row.project,
      nodeId,
      launchAttemptId: row.launch_attempt_id || null,
      verdictWriteSeq: Number(row.verdict_write_seq || 0),
    } : undefined,
    resultLineage: lineage.map(attempt => ({
      queueRowId: attempt.id,
      retryOfQueueRowId: attempt.retry_of_queue_id || null,
      replacedByQueueRowId: attempt.replaced_by_queue_id || null,
      launchAttemptId: attempt.launch_attempt_id || null,
      verdictWriteSeq: Number(attempt.verdict_write_seq || 0),
      status: attempt.status,
      verdict: attempt.verdict || null,
      commit: attempt.commit_verified_hash || attempt.integrated_commit_hash || attempt.reported_commit_hash || null,
      branch: attempt.push_ref || relayMetadata(attempt).relayBranch || null,
      originalReport: attempt.completion_original_report || null,
      implementationCompleteness: attempt.implementation_completeness || null,
      missingScope: attempt.missing_scope || null,
      verificationStatus: attempt.verification_status || null,
      verdictEvidence: attempt.verdict_evidence || null,
      terminalReason: attempt.terminal_reason || null,
    })),
    resultEvidence,
    nodeLabel,
    timestamp: new Date().toISOString(),
  };
}

/** True for a queue row that arrived here as a moved prompt (#7838). */
export function isRelayMovedPromptRow(row) {
  let metadata = {};
  try { metadata = row?.metadata ? (typeof row.metadata === 'object' ? row.metadata : JSON.parse(row.metadata)) : {}; } catch { metadata = {}; }
  return !!(metadata?.relay && metadata.relayMove && typeof metadata.relayMove === 'object');
}

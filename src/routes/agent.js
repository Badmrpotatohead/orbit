// ── Agent execution routes (Phase 2g modular split) ──────────────────────
// Extracted from src/server.js — see context/audits/audit-1792-server-split.md §45.
//
// Mounts 10 /agent/* routes on the passed Express app:
//   • GET/POST /agent/config/:project                       — read/save per-project agent config
//   • POST /agent/run                                       — kick off a manual agent run
//   • GET  /agent/pipeline                                  — 5-second hot endpoint; pipeline state
//   • GET  /agent/processes                                 — active process list
//   • POST /agent/processes/:sessionId/dismiss              — dismiss a session row
//   • GET/POST /agent/sessions/:slug                        — list / start sessions
//   • POST /agent/sessions/:slug/:sessionId/kill            — SIGKILL session
//   • GET  /agent/logs/:slug/stream                         — SSE log stream for a session
//
// Inline helpers also moved (sat between routes in the original block):
//   • _readCodeLogIdentity, _streamSessionLog (Region A2)
//
// What deliberately STAYS in src/server.js (per Phase 2g hard rule — anything
// called from queue runner, spawn fast-path, or MCP server stays):
//   • _writeCodeLogIdentity — defined at server.js:16800. ALSO called by the
//     spawn fast-path (server.js:6902). Reference is left in place.
//   • activeCodeProcesses — Map at createApp scope. The audit's #4 hotspot.
//     Used by spawn fast-path, queue runner, /queue/cancel, MCP server, and
//     the dashboard's 5-second pipeline poll. Mutation through the captured
//     ref reaches all consumers.
//   • _pipelineDismissedIds — Set at createApp scope; also used by /queue/all
//     and /pipeline/dismiss-related routes.
//   • killProcessTree (server.js:5013),
//     getSpawnEnv (server.js:853), syncProjectsFromDisk (server.js:9608),
//     _getCompletionEntries — all called from non-agent code.
//   • broadcastDeployEvent + spawnClaudeCode — closure-bound.
//
// Helpers imported directly from peer modules:
//   • _extractCodexJsonEvents from ../codex-stream.js (Phase 1a extraction).
//   • spawn + spawnSync from node:child_process; spawnAgent from
//     ../spawn-helpers.js; log from ../logger.js.
//   • Queue.js helpers (getQueue, getById as queueGetById, updateStatus as
//     queueUpdateStatus, getRecentTerminal) — same aliases server.js uses.

import express from 'express';
import { isPipelineItemDismissed } from '../pipeline-dismissal.js';
import { spawn } from '../managed-child-process.js';
import { spawnSync } from '../instrumented-child-process.js';
import stripAnsi from 'strip-ansi';
import { writeFileSync, readFileSync, existsSync, statSync, mkdirSync, readdirSync, openSync, readSync, closeSync, createWriteStream, watch as fsWatch } from 'node:fs';
import { open as openFile, stat as statFile } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, basename } from 'node:path';
import { logsDir, promptLogsDir } from '../paths.js';
import { log } from '../logger.js';
import { spawnAgent } from '../spawn-helpers.js';
import { VENDOR_DEFAULT_MODEL_IDS } from '../apollo-model-catalog.js';
import { withOrbitDeadlineContext, ORBIT_DEADLINE_KINDS } from '../terminal-reason.js';
import { provisionProtectedRunLaunch } from '../protected-run-launch.js';
import { setVerdict as setGuardVerdict } from '../queue.js';
import {
  DESTRUCTIVE_GUARD_STATUS,
  destructiveGuardDiagnostics,
  preflightDestructiveGuard,
  startDestructiveGuardHealthMonitor,
} from '../destructive-command-guard.js';
import {
  _drainCodexDiagnosticQueue,
  _extractCodexJsonEvents,
  _filterCodexPlaintextFallback,
  _flushCodexDiagnosticCoordinator,
  _queueCodexPlaintextFallback,
} from '../codex-stream.js';
import { classifyRawEnvelope, processExitEnvelope } from '../agent-stream-contract.js';
import { getUserFacingErrorNotifications } from '../user-facing-errors.js';
import {
  buildNeedsYouEntries,
  buildNeedsYouInventory,
  queueCausalState,
} from '../needs-you.js';
import { normalizeClaudeStreamJsonLine } from '../claude-stream-normalizer.js';
import { matchLocksAgainstFiles } from '../file-locks.js';
import { readPtyFinalScreen } from '../pty-final-screen.js';
import { replayFinishedPtyCapture } from '../pty-capture-replay.js';
import { resolvePtyStreamStartOffset } from '../pty-replay-policy.js';
import { isProcessAlive } from '../utils/process-alive.js';
import {
  CLI_SESSION_LIFECYCLE,
  resolveCliSessionLifecycle,
} from '../cli-session-lifecycle.js';
import { createCliStreamRetention } from '../cli-stream-retention.js';
import { createMobileOutputBroadcaster } from '../mobile-output-broadcast.js';
import {
  getQueue,
  getById as queueGetById,
  updateStatus as queueUpdateStatus,
  setVerdict as queueSetVerdict,
  getPromptLogPath,
  setPromptLogPath,
  getRecentTerminal,
  getRecentCompleted,
  markStreamActivity,
  mergeMetadata as queueMergeMetadata,
} from '../queue.js';

const PTY_CAPTURE_COMPLETE_WAIT_MS = 1_000;
const PTY_CAPTURE_COMPLETE_POLL_MS = 25;

export async function waitForPtyCaptureComplete(rawPtyCapturePath, {
  timeoutMs = PTY_CAPTURE_COMPLETE_WAIT_MS,
  pollMs = PTY_CAPTURE_COMPLETE_POLL_MS,
} = {}) {
  if (!rawPtyCapturePath) return false;
  const markerPath = `${rawPtyCapturePath}.complete`;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  do {
    if (existsSync(markerPath)) return true;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, Math.max(1, pollMs)));
  } while (true);
  return existsSync(markerPath);
}

export function mountAgentRoutes({
  app,
  config,
  requireLocalhost,
  // Closure-bound state passed by reference (mutation reaches non-agent consumers):
  activeCodeProcesses,
  _pipelineDismissedIds,
  // Closure-bound functions:
  broadcastDeployEvent,
  spawnClaudeCode,
  terminateVerifiedRunner = async () => ({ ok: false, reason: 'verified-termination-authority-unavailable' }),
  disposeAgentPtyScreenMirror = () => {},
  deleteActiveCodeProcess = null,
  tombstoneActiveCodeProcess,
  scheduleActiveCodeProcessDeletion,
  syncProjectsFromDisk,
  _getCompletionEntries,
  getSpawnEnv,
  createManualQueueRow,
  inferManualRunner,
  parsePromptNumber,
  parseComplexityLevel,
  getProjectColor,
  getAllSessionsForSlug = () => [],
  loadConfig = () => ({ projects: {} }),
  saveConfig = () => {},
  getQaBatchResults = () => ({}),
  getQaEnabledDate = () => null,
  spawnManualSession = async () => ({ success: false, error: 'manual-session-authority-unavailable' }),
  // The queued-items and manual-rows pipeline sections build their display
  // descriptions with this server closure; omitting it threw a ReferenceError
  // that silently hid every active row from the pipeline (found 2026-08-04).
  promptDescriptionFromContent = () => null,
  getPartialMasterStatesForRows = () => new Map(),
  hydrateAgentProcessInventory,
  resolveCodexSessionJsonlForRun,
  writeCodeLogIdentity,
  readFinalPtyScreen = readPtyFinalScreen,
}) {
  const CLI_STREAM_RESPONSE_BUFFER_LIMIT = 512 * 1024;
  const CLI_LIFECYCLE_DIAGNOSTIC_LIMIT = 32;
  const cliLifecycleDiagnostics = new Map();
  let getCliStreamSubscriberCount = () => 0;

  function _recordCliLifecycleDiagnostic(sessionId, diagnostic) {
    if (!sessionId || !diagnostic) return;
    let records = cliLifecycleDiagnostics.get(sessionId);
    if (!records) {
      records = [];
      cliLifecycleDiagnostics.set(sessionId, records);
    }
    records.push({ ...diagnostic, observedAt: new Date().toISOString() });
    if (records.length > CLI_LIFECYCLE_DIAGNOSTIC_LIMIT) records.splice(0, records.length - CLI_LIFECYCLE_DIAGNOSTIC_LIMIT);
  }

  function _cliRawCaptureOffset(entry) {
    const queued = Number(entry?._promptLogWriter?.rawPtyBytesQueued);
    if (Number.isSafeInteger(queued) && queued >= 0) return queued;
    const path = entry?.logPath ? `${entry.logPath}.pty.raw` : null;
    try { return path && existsSync(path) ? statSync(path).size : 0; } catch { return 0; }
  }

  function _resolveCliLifecycle(sessionId, { proposedEvent = null } = {}) {
    const entry = sessionId ? activeCodeProcesses.get(sessionId) || null : null;
    const queueRowId = Number(entry?.queueRowId || _queueRowIdFromSessionId(sessionId));
    let queueRow = null;
    if (Number.isSafeInteger(queueRowId) && queueRowId > 0) {
      try { queueRow = queueGetById(queueRowId, { decorateDispatch: false }); } catch { queueRow = null; }
    }
    const pid = Number(entry?.pid ?? queueRow?.owner_pid ?? queueRow?.process_pid ?? queueRow?.pid);
    let pidAlive = null;
    if (Number.isInteger(pid) && pid > 0) {
      try { pidAlive = isProcessAlive(pid); } catch { pidAlive = null; }
    }
    const lifecycle = resolveCliSessionLifecycle({
      sessionId,
      activeEntry: entry,
      queueRow,
      pidAlive,
      proposedEvent,
      proposedGeneration: proposedEvent?.generation,
    });
    const scanCoverage = entry?._ptyScanCoverageFault
      || entry?._child?._ptyScanCoverageSnapshot?.()
      || null;
    const trackedRawOffset = Number(scanCoverage?.rawBytes);
    const rawOffset = Number.isSafeInteger(trackedRawOffset) && trackedRawOffset > 0
      ? trackedRawOffset
      : _cliRawCaptureOffset(entry);
    const deliveredOffset = Math.max(0, Number(entry?._cliLastDeliveredOffset) || 0);
    const result = {
      ...lifecycle,
      queueRowId: queueRow?.id ?? (Number.isSafeInteger(queueRowId) && queueRowId > 0 ? queueRowId : null),
      rawOffset,
      deliveredOffset,
      deliveryLag: Math.max(0, rawOffset - deliveredOffset),
      subscriberCount: entry?._cliViewerSubscribers || getCliStreamSubscriberCount(entry?.slug || queueRow?.project || null, sessionId),
      transportOwner: entry?._cliTransportOwner || null,
      viewerState: entry?._cliViewerState || null,
      viewerRecovery: entry?._cliViewerRecovery || null,
      viewerGap: entry?._cliViewerGap || null,
      reconnectCount: Number(entry?._cliReconnectCount || 0),
      lastWebSocketClose: entry?._cliLastWebSocketClose || null,
      scanCoverage,
      proposedTransition: proposedEvent ? {
        type: proposedEvent.type || null,
        source: proposedEvent.source || 'stream',
        generation: proposedEvent.generation || null,
        accepted: lifecycle.allowTerminalEvent,
      } : null,
      rejectedEvents: cliLifecycleDiagnostics.get(sessionId)?.slice(-8) || [],
    };
    if (proposedEvent && !lifecycle.allowTerminalEvent) {
      _recordCliLifecycleDiagnostic(sessionId, {
        kind: 'rejected-terminal-event',
        eventType: proposedEvent.type || null,
        eventGeneration: proposedEvent.generation || null,
        currentGeneration: lifecycle.generation,
        state: lifecycle.state,
        reason: lifecycle.rejectedTerminalEvent || lifecycle.reason,
        source: proposedEvent.source || 'stream',
      });
      result.rejectedEvents = cliLifecycleDiagnostics.get(sessionId)?.slice(-8) || [];
    }
    return result;
  }

  const cliStreamRetention = createCliStreamRetention({
    validateScope: (slug, sessionId) => {
      if (!slug || !sessionId) return false;
      return activeCodeProcesses.get(sessionId)?.slug === slug;
    },
    isSessionActive: sessionId => activeCodeProcesses.has(sessionId),
    decorateBatch: ({ sessionId, event, payload }) => {
      const entry = activeCodeProcesses.get(sessionId) || null;
      const offsetEnd = _cliRawCaptureOffset(entry);
      const offsetStart = Number.isSafeInteger(entry?._cliPendingPublishStart)
        ? entry._cliPendingPublishStart
        : Math.max(0, offsetEnd - payload.length);
      if (entry) entry._cliPendingPublishStart = null;
      return {
        ...event,
        offsetStart,
        offsetEnd,
        generation: _resolveCliLifecycle(sessionId).generation,
      };
    },
    log,
  });
  const mobileOutputBroadcaster = createMobileOutputBroadcaster({ broadcastDeployEvent });
  function _deleteActiveProcessRecord(sessionId, reason) {
    if (typeof deleteActiveCodeProcess === 'function') {
      return deleteActiveCodeProcess(sessionId, reason);
    }
    cliStreamRetention.retire(sessionId);
    disposeAgentPtyScreenMirror(activeCodeProcesses.get(sessionId));
    return activeCodeProcesses.delete(sessionId);
  }

  app.get('/agent/operator-errors', (_req, res) => {
    const items = getUserFacingErrorNotifications().map((entry) => {
      const numericReference = /^\d+$/.test(String(entry.referenceId || ''))
        ? Number(entry.referenceId)
        : null;
      let row = null;
      if (numericReference != null) {
        try { row = queueGetById(numericReference); } catch { /* a referenceId need not be a queue row */ }
      }
      // One home per item: consult the canonical admission policy rather than
      // reproducing Needs You decisions in this notification endpoint.
      if (row && buildNeedsYouEntries({ rows: [row] }).length > 0) {
        return null;
      }
      const promptFields = row ? _promptDisplayFieldsForRow(row) : {};
      let terminalReason = null;
      if (row?.terminal_reason) {
        try {
          const parsedReason = typeof row.terminal_reason === 'string'
            ? JSON.parse(row.terminal_reason)
            : row.terminal_reason;
          terminalReason = parsedReason && typeof parsedReason === 'object' ? parsedReason : null;
        } catch { /* terminal reason is optional enrichment */ }
      }
      return {
        ...entry,
        project: row?.project || null,
        projectName: row?.project ? (config.projects[row.project]?.display_name || row.project) : null,
        queueRowId: row?.id ?? numericReference,
        promptNumber: promptFields.promptNumber ?? null,
        promptTitle: row ? promptDescriptionFromContent(row.content, promptFields.promptNumber, 160) : null,
        terminalReason,
        reason: terminalReason?.headline || terminalReason?.body || row?.error || entry.cause || null,
      };
    }).filter(Boolean);
    res.json({ ok: true, items });
  });

  function publishToCliStream(slug, sessionId, event) {
    if (event?.type === 'cli-raw' && event?.data != null) {
      const entry = activeCodeProcesses.get(sessionId) || null;
      const rawOffset = _cliRawCaptureOffset(entry);
      const bytes = Buffer.byteLength(String(event.data), 'utf8');
      if (entry && !Number.isSafeInteger(entry._cliPendingPublishStart)) {
        entry._cliPendingPublishStart = Math.max(0, rawOffset - bytes);
      }
      // Mobile output only flows while a phone CLI window holds a watch lease;
      // unwatched sessions skip the prompt-number lookup and broadcast entirely.
      if (mobileOutputBroadcaster.isWatched(sessionId)) _publishMobileOutput(slug, sessionId, event, entry);
    }
    return cliStreamRetention.publish(slug, sessionId, event);
  }

  function _publishMobileOutput(slug, sessionId, event, entry) {
    const queueRowId = event.queueRowId ?? entry?.queueRowId ?? null;
    let promptNumber = event.promptNumber ?? event.promptNum ?? null;
    if (promptNumber == null && queueRowId != null) {
      // Resolve once per session row, not per PTY chunk. 2026-09-12 live
      // profile (3 agents, 30s): this lookup ran a full SELECT * plus
      // dispatch-approval decoration on every chunk — 6.2s of 30.8s
      // main-thread time, event loop avg 284ms vs the 50ms budget.
      if (entry && entry._cliPromptNumberRowId === queueRowId) {
        promptNumber = entry._cliPromptNumber;
      } else {
        try {
          const row = queueGetById(Number(queueRowId), { decorateDispatch: false });
          promptNumber = _promptDisplayFieldsForRow(row || {}).promptNumber ?? null;
        } catch { /* mobile metadata is best-effort; desktop delivery is authoritative */ }
        if (entry) {
          entry._cliPromptNumberRowId = queueRowId;
          entry._cliPromptNumber = promptNumber;
        }
      }
    }
    try {
      mobileOutputBroadcaster.publish({
        project: slug,
        sessionId,
        runner: event.agent || entry?.runner,
        data: event.data,
        queueRowId,
        promptNumber,
      });
    } catch (error) {
      log(`[mobile-output] ${sessionId}: broadcast skipped — ${error.message}`);
    }
  }

  const _registerCliStreamSubscriber = cliStreamRetention.register;
  getCliStreamSubscriberCount = cliStreamRetention.countSubscribers;

  function _continuationFieldsForRow(row) {
    const parentId = Number(row?.resumed_from_id || 0);
    if (!parentId) return {};
    let parentRow = null;
    try { parentRow = queueGetById(parentId); } catch { /* optional enrichment */ }
    const parentPromptNumber = parentRow?.prompt_number
      || parentRow?.authoritative_prompt_number
      || parsePromptNumber(parentRow?.content)
      || parentId;
    return {
      resumedFromId: parentId,
      resumedFromPromptNumber: parentPromptNumber,
    };
  }

  function _promptDisplayFieldsForRow(row) {
    const continuation = _continuationFieldsForRow(row);
    const parsed = continuation.resumedFromId
      ? (row.prompt_number || row.authoritative_prompt_number || null)
      : (row.prompt_number || row.authoritative_prompt_number || parsePromptNumber(row.content));
    return {
      promptNumber: parsed || row.id,
      promptNumberParsed: !!parsed,
      ...continuation,
    };
  }

  // ── Region A1: lines 16271-16794 of pre-extraction server.js ──
  // ==========================================================================
  // Agent execution endpoints
  // ==========================================================================

  // GET /agent/config/:project — read current agent config
  app.get('/agent/config/:project', (req, res) => {
    const { project: slug } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    const agentConfig = config.projects[slug].agent || null;
    res.json({ project: slug, agent: agentConfig });
  });

  // POST /agent/config/:project — save agent config
  app.post('/agent/config/:project', (req, res) => {
    const { project: slug } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    const { command, args } = req.body || {};
    if (!command) return res.status(400).json({ error: '"command" field is required.' });
    config.projects[slug].agent = { command, args: args || [] };
    try {
      const diskConfig = loadConfig();
      if (diskConfig.projects[slug]) {
        diskConfig.projects[slug].agent = { command, args: args || [] };
        saveConfig(diskConfig);
      }
    } catch (err) { return res.status(500).json({ error: `Config write failed: ${err.message}` }); }
    res.json({ ok: true, agent: config.projects[slug].agent });
  });

  // POST /agent/run — spawn agent with prompt, SSE stream of output
  app.post('/agent/run', requireLocalhost, async (req, res) => {
    const { project: slug, prompt } = req.body || {};
    if (!slug) return res.status(400).json({ error: '"project" field is required.' });
    if (!prompt) return res.status(400).json({ error: '"prompt" field is required.' });

    const projectConfig = config.projects[slug];
    if (!projectConfig) return res.status(404).json({ error: `Project '${slug}' not found.` });

    const agentConfig = projectConfig.agent || { command: 'claude', args: ['-p'] };
    const runner = inferManualRunner(agentConfig.command);

    // SSE headers
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();

    const sendEvt = (obj) => { if (!res.writableEnded) { res.write(`data: ${JSON.stringify(obj)}\n\n`); resetAgentPing(); } };

    // SSE comment heartbeat (30s) — reset on data emission.
    let agentPing = setInterval(() => { if (!res.writableEnded) res.write(': heartbeat\n\n'); }, 30000);
    const clearAgentPing = () => clearInterval(agentPing);
    const resetAgentPing = () => { clearAgentPing(); agentPing = setInterval(() => { if (!res.writableEnded) res.write(': heartbeat\n\n'); }, 30000); };
    res.on('close', clearAgentPing);
    res.on('finish', clearAgentPing);

    // Log file
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const logDir = logsDir;
    try { mkdirSync(logDir, { recursive: true }); } catch { /* ignore */ }
    const logPath = join(logDir, `${slug}-agent-${ts}.log`);
    let logStream;
    try { logStream = createWriteStream(logPath, { flags: 'a' }); } catch { /* ignore */ }
    let manualQueueRow;
    try {
      manualQueueRow = createManualQueueRow(slug, prompt, {
        runner,
        command: agentConfig.command,
        args: agentConfig.args || [],
        logPath,
      });
    } catch (err) {
      sendEvt({ type: 'error', message: `Failed to create manual queue row: ${err.message}` });
      try { logStream?.end(); } catch { /* ignore */ }
      res.end(); return;
    }
    const queueRowId = manualQueueRow.id;
    try { setPromptLogPath(queueRowId, logPath); } catch (err) { log(`[agent] ${slug}: failed to persist log path for q${queueRowId} - ${err.message}`); }
    const sessionId = `${slug}--agent-q${queueRowId}`;
    const numberedPrompt = manualQueueRow.content || prompt;
    const destructiveGuard = preflightDestructiveGuard({
      complexity: parseComplexityLevel(numberedPrompt) || 'medium',
      runner,
      sessionId,
      queueRowId,
      interceptionMode: 'agent-child-shells-uncovered',
    });
    try { queueMergeMetadata(queueRowId, { destructiveCommandGuard: destructiveGuard }); } catch { /* preflight result remains authoritative */ }
    if (!destructiveGuard.allowed) {
      const message = destructiveGuard.warning || 'Destructive-command guard unavailable; launch refused.';
      log(`[dcg-guard] CRITICAL ${slug} q${queueRowId} runner=${runner}: ${message}`);
      queueSetVerdict(queueRowId, 'failed', {
        source: 'classifier',
        evidence: { writer: 'mountAgentRoutes', stage: 'destructive-guard', message },
        error: message,
      });
      sendEvt({ type: 'error', message, queueRowId, sessionId, guardStatus: destructiveGuard.status });
      broadcastDeployEvent({
        type: 'destructive-guard-health',
        status: DESTRUCTIVE_GUARD_STATUS.DEAD,
        project: slug,
        sessionId,
        queueRowId,
        runner,
        message,
      });
      try { logStream?.end(); } catch { /* ignore */ }
      res.end();
      return;
    }
    if (destructiveGuard.warning) {
      log(`[dcg-guard] ${slug} q${queueRowId} runner=${runner} status=${destructiveGuard.status}: ${destructiveGuard.warning}`);
    }

    let protectedLaunch;
    try {
      protectedLaunch = await provisionProtectedRunLaunch({
        row: { ...manualQueueRow, session_id: sessionId },
        repositoryRoot: projectConfig.path,
      });
    } catch (err) {
      const message = `Protected commit boundary provisioning failed: ${err.message}`;
      log(`[protected-run] ${slug} q${queueRowId} runner=${runner}: ${message}`);
      setGuardVerdict(queueRowId, 'failed', {
        source: 'classifier',
        evidence: { writer: 'mountAgentRoutes', stage: 'protected-run-launch', code: err.code || null },
        error: message,
      });
      sendEvt({ type: 'error', message, queueRowId, sessionId });
      try { logStream?.end(); } catch { /* ignore */ }
      res.end();
      return;
    }

    const writeLog = (text) => { try { logStream?.write(text); } catch { /* ignore */ } };
    writeLog(`# Agent run: ${slug}\n# Queue row: q${queueRowId}\n# ${new Date().toISOString()}\n# Command: ${agentConfig.command} ${(agentConfig.args || []).join(' ')}\n\n${numberedPrompt}\n\n---\n\n`);

    // Sprint 3.3: migrated raw spawn() → spawnAgent. STREAMING: stdout/stderr
    // chunks forward to the SSE consumer via onStdout/onStderr callbacks.
    // Prompt content delivered via opts.stdin (HIGH-004) — already pre-3.3
    // pattern but now enforced by the helper (one-shot stdin write + end).
    // getSpawnEnv(slug) may return ANTHROPIC_API_KEY / OPENAI_API_KEY /
    // GEMINI_API_KEY; allowSecretsInEnv: true is required to forward them
    // intentionally for runners that need API auth.
    const spawnArgs = [...(agentConfig.args || [])];
    if (runner === 'claude' && !spawnArgs.some(arg => arg === '--model' || arg.startsWith('--model='))) {
      spawnArgs.push('--model', VENDOR_DEFAULT_MODEL_IDS.anthropic);
    }
    let child = null;
    activeCodeProcesses.set(sessionId, {
      slug,
      pid: null,
      startTime: Date.now(),
      lastActivityTime: Date.now(),
      logPath,
      exitCode: null,
      error: null,
      dismissed: false,
      outputFormat: 'text',
      source: 'manual',
      queueRowId,
      sessionId,
      sessionLabel: `Manual ${runner} q${queueRowId}`,
      promptDesc: (numberedPrompt.split(/\r?\n/).find(l => l.trim()) || `Manual ${runner}`).trim(),
      runner,
      _promptContent: String(numberedPrompt || '').split(/\r?\n/, 1)[0].slice(0, 160),
      _child: null,
      _cancelledByClient: false,
      _destructiveCommandGuard: destructiveGuard,
      _protectedRunTokenId: protectedLaunch.protectedRun.tokenId,
    });

    if (destructiveGuard.health === 'active') {
      startDestructiveGuardHealthMonitor({
        shouldContinue: () => {
          const entry = activeCodeProcesses.get(sessionId);
          return !!entry && entry.exitCode === null;
        },
        onFailure: (health) => {
          const deadRecord = {
            ...destructiveGuard,
            status: DESTRUCTIVE_GUARD_STATUS.DEAD,
            health: 'dead',
            checkedAt: health.checkedAt || new Date().toISOString(),
            reason: health.reason || 'dcg health check failed mid-session',
            warning: `UNGUARDED: destructive-command guard died mid-session (${health.reason || 'health check failed'}).`,
          };
          const entry = activeCodeProcesses.get(sessionId);
          if (entry) entry._destructiveCommandGuard = deadRecord;
          try { queueMergeMetadata(queueRowId, { destructiveCommandGuard: deadRecord }); } catch { /* loud event/log remain */ }
          log(`[dcg-guard] CRITICAL ${slug} q${queueRowId} session=${sessionId}: ${deadRecord.warning}`);
          sendEvt({ type: 'guard-health', status: deadRecord.status, message: deadRecord.warning, queueRowId, sessionId });
          broadcastDeployEvent({
            type: 'destructive-guard-health',
            status: deadRecord.status,
            project: slug,
            sessionId,
            queueRowId,
            runner,
            message: deadRecord.warning,
          });
          broadcastDeployEvent({ type: 'queue-updated', project: slug, queueRowId });
        },
      });
    }

    req.on('close', () => {
      clearInterval(agentPing);
      const entry = activeCodeProcesses.get(sessionId);
      try { entry?._child?.kill?.(); } catch { /* ignore */ }
      try { logStream?.end(); } catch { /* ignore */ }
      if (entry && entry.exitCode === null) {
        entry._cancelledByClient = true;
        entry.exitCode = -1;
        entry.error = 'Manual agent stream closed by client';
        entry.pid = null;
        queueUpdateStatus(queueRowId, 'cancelled', 'Manual agent stream closed by client');
        broadcastDeployEvent({ type: 'queue-updated', project: slug });
      }
    });

    spawnAgent({
      cmd: agentConfig.command,
      args: spawnArgs,
      cwd: projectConfig.path,
      projectRoot: projectConfig.path,
      stdin: numberedPrompt,
      env: { ...getSpawnEnv(slug), ...protectedLaunch.env },
      allowSecretsInEnv: true,
      label: `agent-run:${slug}`,
      timeoutMs: 600_000,
      onSpawn: (c) => {
        child = c;
        const entry = activeCodeProcesses.get(sessionId);
        if (entry) {
          entry.pid = child.pid;
          entry._child = child;
        }
        sendEvt({ type: 'running', pid: child.pid, command: agentConfig.command, logPath, queueRowId, sessionId, promptNumber: manualQueueRow.promptNumber });
        log(`[agent] ${slug}: spawned ${agentConfig.command} pid=${child.pid} queue_id=${queueRowId}`);
      },
      onStdout: (chunk) => {
        const text = chunk.toString('utf8');
        writeLog(text);
        const entry = activeCodeProcesses.get(sessionId);
        if (entry) entry.lastActivityTime = Date.now();
        sendEvt({ type: 'stdout', text: stripAnsi(text) });
      },
      onStderr: (chunk) => {
        const text = chunk.toString('utf8');
        writeLog(text);
        const entry = activeCodeProcesses.get(sessionId);
        if (entry) entry.lastActivityTime = Date.now();
        sendEvt({ type: 'stderr', text: stripAnsi(text) });
      },
    }).then((result) => {
      clearInterval(agentPing);
      const code = result.code;
      writeLog(`\n---\n# Exit code: ${code}\n`);
      try { logStream?.end(); } catch { /* ignore */ }
      const entry = activeCodeProcesses.get(sessionId);
      if (entry) { entry.exitCode = code; entry.pid = null; }
      const wasCancelled = !!(entry && entry._cancelledByClient);
      if (wasCancelled) {
        queueUpdateStatus(queueRowId, 'cancelled', 'Manual agent stream closed by client');
      } else {
        const error = code === 0 ? null : `Manual agent exited with code ${code}`;
        queueSetVerdict(queueRowId, code === 0 ? 'shipped' : 'failed', {
          source: 'agent_report',
          evidence: { writer: 'mountAgentRoutes', exitCode: code, sessionId },
          error,
        });
      }
      broadcastDeployEvent({ type: 'queue-updated', project: slug });
      sendEvt({ type: 'done', exitCode: code, logPath, queueRowId, sessionId });
      log(`[agent] ${slug}: pid=${child?.pid ?? '?'} exited code=${code} queue_id=${queueRowId}`);
      tombstoneActiveCodeProcess?.(sessionId);
      scheduleActiveCodeProcessDeletion?.(sessionId);
      if (!res.writableEnded) res.end();
    }).catch((err) => {
      clearInterval(agentPing);
      writeLog(`\n---\n# Error: ${err.message}\n`);
      try { logStream?.end(); } catch { /* ignore */ }
      const entry = activeCodeProcesses.get(sessionId);
      if (entry) { entry.exitCode = -1; entry.error = err.message; entry.pid = null; }
      queueSetVerdict(queueRowId, 'failed', {
        source: 'agent_report',
        evidence: { writer: 'mountAgentRoutes', sessionId, error: err.message },
        error: `Manual agent error: ${err.message}`,
      });
      sendEvt({ type: 'error', message: err.message, queueRowId, sessionId });
      broadcastDeployEvent({ type: 'queue-updated', project: slug });
      tombstoneActiveCodeProcess?.(sessionId);
      scheduleActiveCodeProcessDeletion?.(sessionId);
      if (!res.writableEnded) res.end();
    });
  });

  // ── Pipeline endpoint — global job queue across all projects ──────────────
  app.get('/agent/pipeline', async (_req, res) => {
    syncProjectsFromDisk();
    const items = [];
    const activeQueueRowIds = new Set();
    const now = Date.now();

    // Build lookup of queue row IDs with active sessions for merging
    const sessionByQueueRow = new Map();
    for (const [sessionId, entry] of activeCodeProcesses) {
      if (entry.queueRowId) sessionByQueueRow.set(entry.queueRowId, sessionId);
    }

    // Queued items from SQLite prompt queue (single source of truth)
    try {
      const queueRows = getQueue();
      const partialMasterStatesByQueueRowId = getPartialMasterStatesForRows(queueRows);
      const rowAdmissionInventory = buildNeedsYouInventory({ rows: queueRows, partialMasterStatesByQueueRowId });
      const rowAdmissionById = new Map([...rowAdmissionInventory.needsYou, ...rowAdmissionInventory.reference]
        .map(entry => [Number(entry.queueRowId), entry]));
      for (const row of queueRows) {
        // #857: coordinator subtasks must never appear in the pipeline or queue
        // views — they live entirely in the coordinator panel.
        if (row.coordinator_id) continue;
        activeQueueRowIds.add(Number(row.id));
        const proj = config.projects[row.project];
        const firstLine = (row.content || '').split('\n')[0].replace(/^#+\s*/, '').trim();
        const isRunning = row.status === 'running';
        const sid = sessionByQueueRow.get(row.id);
        const session = sid ? activeCodeProcesses.get(sid) : null;
        const elapsed = (isRunning && session && session.pid !== null && session.exitCode === null)
          ? Math.round((now - session.startTime) / 1000) : undefined;
        // #2293a — advisory: warn when Memtrace preflight likelyFiles overlap
        // active file locks. Pre-execution states only; never blocks approval.
        let lockWarning = null;
        if (!isRunning && row.status !== 'stuck' && row.preflight_json) {
          try {
            const _pf = JSON.parse(row.preflight_json);
            const _likely = Array.isArray(_pf?.likelyFiles) ? _pf.likelyFiles : [];
            const _hits = matchLocksAgainstFiles(row.project, _likely);
            if (_hits.length) {
              const _files = [...new Set(_hits.map(h => h.file))];
              lockWarning = `Locked files may be affected: ${_files.join(', ')}`;
            }
          } catch { /* preflight json optional / malformed */ }
        }
        const promptFields = _promptDisplayFieldsForRow(row);
        const rowMetadata = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
        const destructiveGuard = session?._destructiveCommandGuard || rowMetadata.destructiveCommandGuard || null;
        const needsYouDisposition = rowAdmissionById.get(Number(row.id)) || null;
        const pipelineOwnedOutcome = needsYouDisposition?.admission?.surface === 'pipeline';
        items.push({
          id: `queued-${row.project}-${row.id}`,
          project: row.project,
          projectName: proj?.display_name || row.project,
          // Persisted status is placement truth. Collapsing unfamiliar active
          // states to `queued` strands cards in the wrong section even when
          // getQueue() correctly returns them (notably partial and
          // finalizing_blocked). The client already has a total status router;
          // report the row verbatim and let that router choose its visible lane.
          status: row.status,
          ...promptFields,
          complexity: parseComplexityLevel(row.content) || null,
          description: promptDescriptionFromContent(row.content, promptFields.promptNumber, 120) || firstLine.substring(0, 120) || `Queue item #${row.id}`,
          sessionId: sid || null,
          sessionLabel: session?.sessionLabel || null,
          source: session?.source || (row.metadata && typeof row.metadata === 'object' ? row.metadata.source : null) || 'queue',
          time: (isRunning && session) ? new Date(session.startTime).toISOString() : (row.created_at || new Date().toISOString()),
          relativeTime: elapsed != null ? `${elapsed}s` : undefined,
          elapsed,
          startedAt: (isRunning && session) ? new Date(session.startTime).toISOString() : (row.started_at || null),
          retries: row.retries || 0,
          queueRowId: row.id,
          needsYouOwned: needsYouDisposition?.admission?.admitted === true,
          needsYouAdmission: needsYouDisposition?.admission || null,
          needsAttentionReason: needsYouDisposition?.admission?.admitted === true || pipelineOwnedOutcome
            ? stripAnsi(String(needsYouDisposition.reason || '')).replace(/[\x00-\x1F\x7F]/g, ' ').replace(/\s+/g, ' ').trim()
            : null,
          needsAttentionKind: needsYouDisposition?.kind || null,
          needsAttentionConditionId: needsYouDisposition?.conditionId || null,
          needsAttentionActions: needsYouDisposition?.admission?.admitted === true || pipelineOwnedOutcome
            ? (Array.isArray(needsYouDisposition.actions) ? needsYouDisposition.actions : [])
            : [],
          needsAttentionAt: needsYouDisposition?.admission?.admitted === true || pipelineOwnedOutcome
            ? (needsYouDisposition.createdAt || null)
            : null,
          causalState: queueCausalState(row, queueRows),
          isParallel: session?._isParallel || false,
          conflictWarning: session?._conflictWarning || null,
          lockWarning,
          guardStatus: destructiveGuard?.status || null,
          guardHealth: destructiveGuard?.health || null,
          guardCoverage: destructiveGuard?.coverage || null,
          ...destructiveGuardDiagnostics({ guard: destructiveGuard, session, sessionId: sid || null, queueRowId: row.id, harness: rowMetadata.agentHarness }),
          guardVersion: destructiveGuard?.version || null,
          autoQueuedFromAudit: (row.metadata && typeof row.metadata === 'object' ? row.metadata.auto_queued_from_audit : null) || null,
        });
      }
    } catch (queueSectionErr) {
      // Never swallow this silently: when this block throws, EVERY queued and
      // running row vanishes from the pipeline display while the runs continue
      // (found 2026-08-04 — users watched approved prompts "disappear" until
      // they resurfaced in history). Log loudly so the root cause is visible.
      log(`[pipeline] queued-items section failed — active rows omitted from display: ${queueSectionErr?.stack || queueSectionErr?.message || queueSectionErr}`);
    }

    // Non-queue sessions (manual, watchdog, on-exit) only
    for (const [sessionId, entry] of activeCodeProcesses) {
      const isRunning = entry.pid !== null && entry.exitCode === null;
      if (entry.queueRowId) continue; // queue-sourced sessions merged above
      if (isRunning) {
        const elapsed = Math.round((now - entry.startTime) / 1000);
        items.push({
          id: `running-${sessionId}`,
          project: entry.slug,
          projectName: config.projects[entry.slug]?.display_name || entry.slug,
          status: 'running',
          description: entry.sessionLabel || 'Claude Code session',
          sessionId,
          sessionLabel: entry.sessionLabel || null,
          source: entry.source || 'queue',
          time: new Date(entry.startTime).toISOString(),
          relativeTime: `${elapsed}s`,
          elapsed,
          queueRowId: null,
          guardStatus: entry._destructiveCommandGuard?.status || null,
          guardHealth: entry._destructiveCommandGuard?.health || null,
          guardCoverage: entry._destructiveCommandGuard?.coverage || null,
          ...destructiveGuardDiagnostics({ guard: entry._destructiveCommandGuard, session: entry, sessionId, queueRowId: entry.queueRowId ?? null }),
          guardVersion: entry._destructiveCommandGuard?.version || null,
        });
      } else if (entry.exitCode !== null && entry.exitCode !== 0) {
        const failTime = entry.startTime;
        items.push({
          id: `failed-${sessionId}-${failTime}`,
          project: entry.slug,
          projectName: config.projects[entry.slug]?.display_name || entry.slug,
          status: 'failed',
          description: entry.error || `Exited with code ${entry.exitCode}`,
          sessionId,
          sessionLabel: entry.sessionLabel || null,
          source: entry.source || 'queue',
          time: new Date(failTime).toISOString(),
          exitCode: entry.exitCode,
        });
      }
    }

    // Manual rows may complete without a completion-log entry; keep them visible
    // by reading terminal queue rows directly.
    const terminalRowsById = new Map();
    try {
      const terminalRows = getRecentTerminal(30);
      for (const row of terminalRows) {
        terminalRowsById.set(Number(row.id), row);
        const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
        if (!meta.manual) continue;
        // Actionable statuses (partial, needs_input, cleanup failures, ...) are
        // already emitted by the authoritative active feed. The terminal tail
        // exists for settled history only and must not duplicate the same row.
        if (activeQueueRowIds.has(Number(row.id))) continue;
        const proj = config.projects[row.project];
        if (!proj) continue;
        const firstLine = (row.content || '').split('\n')[0].replace(/^#+\s*/, '').trim();
        const promptFields = _promptDisplayFieldsForRow(row);
        items.push({
          id: `queued-${row.project}-${row.id}`,
          project: row.project,
          projectName: proj.display_name || row.project,
          status: row.status === 'completed' ? 'done' : row.status,
          ...promptFields,
          complexity: parseComplexityLevel(row.content) || null,
          description: promptDescriptionFromContent(row.content, promptFields.promptNumber, 120) || firstLine.substring(0, 120) || `Manual prompt q${row.id}`,
          source: 'manual',
          time: row.completed_at || row.updated_at || row.created_at || null,
          queueRowId: row.id,
          error: row.error || null,
        });
      }
    } catch { /* ignore */ }

    // Build complexity lookup for completed items (project:promptNumber → complexity)
    const completedComplexityMap = new Map();
    const completedRowIdMap = new Map(terminalRowsById);
    try {
      const completedRows = getRecentCompleted(30);
      for (const row of completedRows) {
        completedRowIdMap.set(Number(row.id), row);
        const pn = parsePromptNumber(row.content);
        if (pn) {
          const key = `${row.project}:${pn}`;
          if (!completedComplexityMap.has(key)) completedComplexityMap.set(key, parseComplexityLevel(row.content) || null);
        }
      }
    } catch { /* ignore */ }

    // Done items from each project's completion log: the newest per project by
    // completion time (limit per project keeps cross-project coverage). The
    // default reads only the log heads; `doneLimit` is History's "Show older".
    const doneLimit = Math.max(20, Math.min(500, Math.floor(Number(_req.query?.doneLimit)) || 20));
    for (const [slug, proj] of Object.entries(config.projects)) {
      try {
        const entries = await _getCompletionEntries(slug, config, false, doneLimit, { newest: true });
        for (let rank = 0; rank < entries.length; rank++) {
          const e = entries[rank];
          let matchedRow = e.queueRowId ? completedRowIdMap.get(Number(e.queueRowId)) : null;
          if (!matchedRow && e.queueRowId) {
            try { matchedRow = queueGetById(Number(e.queueRowId)); } catch { /* ignore */ }
          }
          const itemId = matchedRow?.id ? `done-${slug}-q${matchedRow.id}` : `done-${slug}-${e.number}`;
          if (items.some(item => item.id === itemId || (matchedRow?.id && item.queueRowId === matchedRow.id))) continue;
          const promptFields = _promptDisplayFieldsForRow(matchedRow || {});
          items.push({
            id: itemId,
            project: slug,
            projectName: proj.display_name || slug,
            status: e.status?.includes('❌') ? 'failed' : 'done',
            promptNumber: promptFields.resumedFromId ? promptFields.promptNumber : e.number,
            promptNumberParsed: promptFields.resumedFromId ? promptFields.promptNumberParsed : true,
            resumedFromId: promptFields.resumedFromId || null,
            resumedFromPromptNumber: promptFields.resumedFromPromptNumber || null,
            complexity: parseComplexityLevel(matchedRow?.content || '') || completedComplexityMap.get(`${slug}:${e.number}`) || null,
            description: e.description,
            time: e.date || null,
            commit: e.commit,
            notes: e.notes || null,
            logStatus: e.status || null,
            queueRowId: e.queueRowId || matchedRow?.id || null,
            _rank: rank, // position within this project (0 = most recent); used for cross-project interleaving when timestamps tie
          });
        }
      } catch { /* ignore */ }
    }

    // Orphaned-completion pass: completed DB rows not covered by any completion-log entry
    // remain visible with a diagnostic note so they don't silently vanish from history.
    try {
      const _agentCoveredRowIds = new Set();
      for (const item of items) {
        if (item.queueRowId != null) _agentCoveredRowIds.add(Number(item.queueRowId));
      }
      for (const [rowId, row] of completedRowIdMap) {
        if (_agentCoveredRowIds.has(rowId)) continue;
        if (!row.content && !row.project) continue; // skip lookup-only stubs
        const proj = config.projects[row.project];
        if (!proj) continue;
        const firstLine = (row.content || '').split('\n')[0].replace(/^#+\s*/, '').trim();
        const promptFields = _promptDisplayFieldsForRow(row);
        items.push({
          id: `queued-${row.project}-${row.id}`,
          project: row.project,
          projectName: proj.display_name || row.project,
          status: 'done',
          ...promptFields,
          complexity: parseComplexityLevel(row.content) || null,
          description: firstLine.substring(0, 120) || `Queue item #${row.id}`,
          time: row.completed_at || row.updated_at || row.created_at || null,
          queueRowId: row.id,
          notes: 'Completed — completion log missing',
          _orphanedCompletion: true,
        });
      }
    } catch { /* ignore */ }

    // Compute isParallel dynamically: true when 2+ items are running in the same project
    const pipeRunningPerProject = {};
    for (const item of items) {
      if (item.status === 'running') pipeRunningPerProject[item.project] = (pipeRunningPerProject[item.project] || 0) + 1;
    }
    for (const item of items) {
      if (item.status === 'running') item.isParallel = (pipeRunningPerProject[item.project] || 0) >= 2;
    }

    // Add color to all items
    for (const item of items) {
      const c = getProjectColor(item.project);
      item.color = c.hex;
      item.colorIndex = c.colorIndex;
    }

    // Sort: running first, then staged, queued, failed, done — newest first within each group
    // Tiebreakers: completed_at DESC → prompt# DESC (same project) → project name ASC
    //
    // parseTime: safely parse a date string to ms-since-epoch.
    // Returns 0 for null/missing/unparseable so those entries sink to the bottom.
    // Extracts the ISO portion from strings with trailing garbage (e.g. "...Z 17:12 ET").
    // Clamps future timestamps to Date.now() so entries with malformed future timestamps
    // don't sort above genuinely recent entries.
    const _sortNow = Date.now();
    const parseTime = (str) => {
      if (!str) return 0;
      // Strip trailing non-ISO garbage (e.g. "2026-04-08T17:14:16.255Z 17:12 ET")
      const isoMatch = str.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/);
      const clean = isoMatch ? isoMatch[0] : str;
      const t = new Date(clean).getTime();
      if (isNaN(t)) return 0;
      // Clamp future timestamps to now — prevents malformed entries from sorting to top
      return Math.min(t, _sortNow);
    };
    items.sort((a, b) => {
      // Active work sorts above history, ALWAYS. Two long-standing bugs here
      // (found 2026-08-04): `statusOrder[s] || 5` turned running's rank 0 into
      // 5 (falsy zero), and pending_approval/launching/finalizing/stuck were
      // missing from the map — so every active row sorted below done/failed
      // history and the final slice(0, 100) cut it from the response entirely.
      // Users watched approved prompts vanish until they resurfaced as done.
      const statusOrder = {
        running: 0, launching: 0, finalizing: 0, stuck: 0, awaiting_input: 0,
        pending_confirmation: 1, pending_approval: 1, staged: 1,
        queued: 2, waiting: 2,
        failed: 3, done: 4,
      };
      const rank = (s) => (statusOrder[s] ?? 2); // unknown statuses stay visible above history
      const so = rank(a.status) - rank(b.status);
      if (so !== 0) return so;
      // Primary: timestamp DESC — null/missing/unparseable sorts to bottom (treated as oldest)
      const ta = parseTime(a.time);
      const tb = parseTime(b.time);
      if (ta && !tb) return -1; // a has time, b doesn't → a first
      if (!ta && tb) return 1;  // b has time, a doesn't → b first
      if (ta !== tb) return tb - ta;
      // Secondary: prompt number DESC — higher prompt number = more recent work.
      // (Date-only entries from the same day all share midnight UTC, so this is the
      // reliable cross-project tiebreaker when timestamps are equal.)
      const pa = parseInt(a.promptNumber) || 0;
      const pb = parseInt(b.promptNumber) || 0;
      if (pa !== pb) return pb - pa;
      // Tertiary: project name ASC (stable tiebreaker)
      return (a.project || '').localeCompare(b.project || '');
    });

    // ── Batch-fetch QA badge results for all done items (single query per project) ──
    // Group done items by project, then batch-fetch in one SQL call per project.
    // Attaches qa_result and qa_enabled_date to each done item.
    try {
      const byProject = new Map();
      for (const item of items) {
        if ((item.status === 'done' || item.status === 'failed') && item.promptNumber) {
          if (!byProject.has(item.project)) byProject.set(item.project, []);
          byProject.get(item.project).push(String(item.promptNumber));
        }
      }
      for (const [slug, pnums] of byProject) {
        const batchResults = getQaBatchResults(slug, pnums);
        const enabledDate = getQaEnabledDate(slug);
        for (const item of items) {
          if (item.project === slug && item.promptNumber) {
            const pn = String(item.promptNumber);
            item.qa_enabled_date = enabledDate;
            item.qa_result = (pn in batchResults) ? batchResults[pn] : null;
          }
        }
      }
    } catch { /* ignore — QA DB may not be ready */ }

    // #833-followup: filter dismissed ids (same Set used by /queue/all at 5790)
    if (_pipelineDismissedIds.size > 0) {
      for (let i = items.length - 1; i >= 0; i--) {
        if (isPipelineItemDismissed(items[i].id, _pipelineDismissedIds)) items.splice(i, 1);
      }
    }

    res.type('application/json; charset=utf-8').send(JSON.stringify(items.slice(0, 100)));
  });

  // ── Claude Code process status ───────────────────────────────────────────
  app.get('/agent/processes', async (req, res) => {
    try {
      const filterSlug = req.query.project || null;
      if (typeof hydrateAgentProcessInventory === 'function') {
        await hydrateAgentProcessInventory(filterSlug);
      }
      const result = [];
      // Replacer skips any value that isn't JSON-safe (functions, timers, circular refs)
      const _safeReplacer = (key, val) => {
        if (key.startsWith('_child') || key === '_noOutputTimer' || key === '_maxTimeTimer' || key === '_stdinInterval') return undefined;
        if (typeof val === 'function') return undefined;
        if (val && typeof val === 'object') {
          if (typeof val.pipe === 'function') return undefined;
          if (val.constructor && (val.constructor.name === 'Timeout' || val.constructor.name === 'Timer')) return undefined;
          if (typeof val.ref === 'function' && typeof val.unref === 'function') return undefined;
        }
        return val;
      };
      for (const [sessionId, entry] of activeCodeProcesses) {
        if (filterSlug && entry.slug !== filterSlug) continue;
        // Round-trip through JSON with replacer to strip non-serializable fields
        const safe = JSON.parse(JSON.stringify(entry, _safeReplacer));
        if (entry.queueRowId != null) {
          try {
            const row = queueGetById(Number(entry.queueRowId));
            const promptFields = _promptDisplayFieldsForRow(row || {});
            if (promptFields.promptNumber != null) {
              safe.promptNumber = promptFields.promptNumber;
              safe.promptNumberParsed = promptFields.promptNumberParsed;
            }
          } catch { /* process inventory remains available if its queue row was archived */ }
        }
        const lifecycle = _resolveCliLifecycle(sessionId);
        const logicalEnded = lifecycle.terminal;
        result.push({
          sessionId,
          ...safe,
          running: lifecycle.state === CLI_SESSION_LIFECYCLE.LIVE,
          parkedComplete: !!entry._ptyCompletionFinalized,
          logicalEnded,
          lifecycle,
          generation: lifecycle.generation,
        });
      }
      res.json(result);
    } catch (err) {
      log(`[agent/processes] error: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/agent/sessions/:slug/:sessionId/lifecycle', (req, res) => {
    const { slug, sessionId } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    const entry = activeCodeProcesses.get(sessionId) || null;
    const queueRowId = Number(entry?.queueRowId || _queueRowIdFromSessionId(sessionId));
    let queueRow = null;
    if (Number.isSafeInteger(queueRowId) && queueRowId > 0) {
      try { queueRow = queueGetById(queueRowId); } catch { queueRow = null; }
    }
    if (entry?.slug && entry.slug !== slug) return res.status(404).json({ error: 'Session not found.' });
    if (!entry && queueRow?.project && queueRow.project !== slug) return res.status(404).json({ error: 'Session not found.' });
    const proposedEvent = req.query.event ? {
      type: String(req.query.event),
      generation: req.query.generation ? String(req.query.generation) : null,
      source: req.query.source ? String(req.query.source) : 'browser-validation',
    } : null;
    return res.json(_resolveCliLifecycle(sessionId, { proposedEvent }));
  });

  app.post('/agent/processes/:sessionId/dismiss', (req, res) => {
    const { sessionId } = req.params;
    // Support legacy slug-based dismiss by checking both keys
    if (activeCodeProcesses.has(sessionId)) {
      disposeAgentPtyScreenMirror(activeCodeProcesses.get(sessionId));
      _deleteActiveProcessRecord(sessionId, 'operator-dismiss');
    } else {
      // Fallback: dismiss all sessions for a slug (legacy compat)
      for (const [id, entry] of activeCodeProcesses) {
        if (entry.slug === sessionId) {
          disposeAgentPtyScreenMirror(entry);
          _deleteActiveProcessRecord(id, 'operator-dismiss-legacy');
        }
      }
    }
    res.json({ ok: true });
  });

  // ── Session management endpoints ─────────────────────────────────────────
  // List sessions for a project
  app.get('/agent/sessions/:slug', (req, res) => {
    const { slug } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    const sessions = getAllSessionsForSlug(slug);
    // Omit internal _child reference from JSON response
    res.json(sessions.map(s => { const { _child, ...safe } = s; return safe; }));
  });

  app.get('/agent/sessions/:slug/:sessionId/final-screen', async (req, res) => {
    const { slug, sessionId } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    try {
      const safeSlug = _sanitizeCliLogSegment(slug, 'project', { required: true });
      const safeSessionId = _sanitizeCliLogSegment(sessionId, 'sessionId', { required: true });
      if (!safeSessionId.startsWith(`${safeSlug}--`)) return res.status(404).json({ error: 'Final screen not found.' });
      const snapshot = await readFinalPtyScreen(safeSessionId);
      if (!snapshot) return res.status(404).json({ error: 'Final screen not found.' });
      res.set({
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Content-Length': String(snapshot.length),
      });
      return res.send(snapshot);
    } catch (error) {
      log(`[pty-final-screen] read failed session=${sessionId}: ${error?.message || error}`);
      return res.status(500).json({ error: 'Final screen unavailable.' });
    }
  });

  // Spawn a manual session (user-initiated, not from queue)
  app.post('/agent/sessions/:slug', async (req, res) => {
    const { slug } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    const { label, worktreePath } = req.body || {};

    const result = await spawnManualSession(slug, label, { worktreePath: worktreePath || null });
    if (!result.success) return res.status(500).json(result);
    res.json(result);
  });

  // Resize a PTY-backed agent session to match the dashboard xterm viewport.
  app.post('/agent/sessions/:slug/:sessionId/resize', async (req, res) => {
    const { sessionId } = req.params;
    const entry = activeCodeProcesses.get(sessionId);
    const cols = Math.max(20, Math.min(400, Number(req.body?.cols) || 0));
    const rows = Math.max(5, Math.min(120, Number(req.body?.rows) || 0));
    if (!entry || entry.pid === null || entry.exitCode !== null) return res.status(404).json({ error: 'Session not found or already exited.' });
    if (!entry._ptyMode || typeof entry._child?._ptyResize !== 'function') return res.status(400).json({ error: 'Session is not PTY-backed.' });
    if (!cols || !rows) return res.status(400).json({ error: 'cols and rows are required.' });
    try {
      await entry._child._ptyResize(cols, rows);
      entry._ptyCols = cols;
      entry._ptyRows = rows;
      res.json({ ok: true, cols, rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Phone CLI window watch lease. Mobile output for a session streams only while
  // a lease is held; `?tail=1` returns the recent ANSI-free output so a freshly
  // opened window catches up before live chunks arrive.
  const MOBILE_WATCH_TAIL_READ_BYTES = 64 * 1024;
  const MOBILE_WATCH_TAIL_MAX_CHARS = 8 * 1024;
  app.post('/agent/sessions/:slug/:sessionId/mobile-watch', async (req, res) => {
    const { slug, sessionId } = req.params;
    const entry = activeCodeProcesses.get(sessionId);
    if (!entry || entry.slug !== slug) return res.status(404).json({ error: 'Session not found.' });
    const expiresAt = mobileOutputBroadcaster.watch(sessionId);
    if (String(req.query?.tail || '') !== '1') return res.json({ ok: true, expiresAt });
    let tail = '';
    const rawPath = entry.logPath ? `${entry.logPath}.pty.raw` : null;
    if (rawPath) {
      let handle = null;
      try {
        const { size } = await statFile(rawPath);
        const length = Math.min(size, MOBILE_WATCH_TAIL_READ_BYTES);
        handle = await openFile(rawPath, 'r');
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, size - length);
        tail = stripAnsi(buffer.toString('utf8')).slice(-MOBILE_WATCH_TAIL_MAX_CHARS);
      } catch { /* no capture yet — the window fills from live output */ }
      finally { await handle?.close().catch(() => {}); }
    }
    return res.json({ ok: true, expiresAt, tail });
  });

  app.delete('/agent/sessions/:slug/:sessionId/mobile-watch', (req, res) => {
    mobileOutputBroadcaster.unwatch(req.params.sessionId);
    res.json({ ok: true });
  });

  // Kill a session
  app.post('/agent/sessions/:slug/:sessionId/kill', requireLocalhost, async (req, res) => {
    const { sessionId } = req.params;
    const entry = activeCodeProcesses.get(sessionId);
    if (!entry || entry.pid === null) return res.status(404).json({ error: 'Session not found or already exited.' });
    const result = await terminateVerifiedRunner(entry, `session-kill: ${sessionId}`, 'agent-route-kill');
    if (!result.ok) return res.status(409).json({ ok: false, error: result.reason, evidence: result.evidence || null });
    res.json({ ok: true, termination: result });
  });


  // ── Region A2: lines 16809-17179 of pre-extraction server.js ──
  function _readCodeLogIdentity(logPath) {
    if (!logPath) return null;
    const metaPath = `${logPath}.meta.json`;
    if (!existsSync(metaPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
      const runner = ['codex', 'claude', 'gemini', 'antigravity'].includes(parsed?.runner) ? parsed.runner : null;
      const outputFormat = typeof parsed?.outputFormat === 'string' ? parsed.outputFormat : null;
      const pty = parsed?.pty === true;
      // This path is written only by the Codex PTY runner after it anchors the
      // matching rollout transcript. Keep the narrow filename check here because
      // this metadata is used to select a file outside Orbit's prompt-log folder.
      const codexSessionJsonl = typeof parsed?.codexSessionJsonl === 'string'
        && isAbsolute(parsed.codexSessionJsonl)
        && /^rollout-.*\.jsonl$/i.test(basename(parsed.codexSessionJsonl))
        ? parsed.codexSessionJsonl
        : null;
      if (!runner && !outputFormat && !pty && !codexSessionJsonl) return null;
      return { runner, outputFormat, pty, codexSessionJsonl };
    } catch (err) {
      log(`[cli-stream] metadata read failed for ${logPath}: ${err.message}`);
      return null;
    }
  }

  const CODE_LOG_SSE_FLUSH_MAX_BYTES = 50 * 1024;

  function _queueRowIdFromSessionId(sessionId) {
    const match = String(sessionId || '').match(/--(?:agent-)?q(\d+)$/);
    return match ? Number(match[1]) : null;
  }

  const CLI_LOG_SAFE_SEGMENT_RE = /^[a-zA-Z0-9_-]+$/;

  function _sanitizeCliLogSegment(value, label, { required = false } = {}) {
    const text = String(value ?? '').trim();
    if (!text) {
      if (required) throw new Error(`${label} is required.`);
      return null;
    }
    if (!CLI_LOG_SAFE_SEGMENT_RE.test(text)) throw new Error(`${label} is invalid.`);
    return text;
  }

  function _isLogPathInsideLogsDir(logPath) {
    if (!logPath) return false;
    const base = resolve(logsDir);
    const candidate = resolve(String(logPath));
    const rel = relative(base, candidate);
    return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
  }

  function _sendLogPathError(res, status, message) {
    if (!res.headersSent) return res.status(status).json({ error: message });
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ type: 'error', message })}\n\n`);
      res.end();
    }
    return null;
  }

  function _sendMissingLogSse(res, { logPath, slug, sessionId }) {
    const message = `Log file not found: ${logPath || 'unknown'}`;
    res.set({
      'Content-Type':  'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection':    'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ type: 'init', mode: 'raw', sessionId: sessionId || null })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'error', message, slug, sessionId: sessionId || null })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done', sessionId: sessionId || null })}\n\n`);
    res.end();
    return null;
  }

  function _newestExistingLogPath(paths) {
    const readable = [];
    for (const path of paths) {
      if (!path || !_isLogPathInsideLogsDir(path)) continue;
      try {
        if (existsSync(path)) readable.push({ path, mtimeMs: statSync(path).mtimeMs });
      } catch {
        readable.push({ path, mtimeMs: 0 });
      }
    }
    readable.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return readable[0]?.path || null;
  }

  function _resolveCliReplayLogPath({ slug, sessionId, query, proc }) {
    const safeProject = _sanitizeCliLogSegment(query.project || slug, 'project', { required: true });
    const safeSessionId = _sanitizeCliLogSegment(sessionId, 'sessionId');
    const promptNumber = _sanitizeCliLogSegment(query.promptNumber, 'promptNumber');
    const queueId = _sanitizeCliLogSegment(query.queueId, 'queueId');
    const paths = [];

    if (proc?.logPath) paths.push(proc.logPath);

    const queueRowId = queueId || _queueRowIdFromSessionId(safeSessionId);
    if (queueRowId) {
      try {
        const dbPath = getPromptLogPath(Number(queueRowId));
        if (dbPath) paths.push(dbPath);
      } catch { /* DB lookup is best-effort for replay. */ }
    }

    if (promptNumber && queueRowId) {
      paths.push(join(promptLogsDir, `${promptNumber}-${safeProject}--q${queueRowId}.log`));
      paths.push(join(promptLogsDir, 'prompts', `${promptNumber}-${safeProject}--q${queueRowId}.log`));
    }

    const found = _newestExistingLogPath(paths);
    if (found) return found;

    if (promptNumber && queueRowId) return join(promptLogsDir, `${promptNumber}-${safeProject}--q${queueRowId}.log`);
    if (paths.length > 0) return paths[0];
    return null;
  }

  async function _streamSessionLog(req, res, resolvedSessionId, slug) {
    let logPath = null;
    let proc = null;
    let persistedLogPathRequested = false;

    try {
      _sanitizeCliLogSegment(slug, 'project', { required: true });
      if (resolvedSessionId) _sanitizeCliLogSegment(resolvedSessionId, 'sessionId');
      if (req.query.promptNumber != null) _sanitizeCliLogSegment(req.query.promptNumber, 'promptNumber');
      if (req.query.project != null) _sanitizeCliLogSegment(req.query.project, 'project');
      if (req.query.queueId != null) _sanitizeCliLogSegment(req.query.queueId, 'queueId');
    } catch (err) {
      return _sendLogPathError(res, 400, err.message);
    }

    if (resolvedSessionId && activeCodeProcesses.has(resolvedSessionId)) {
      proc = activeCodeProcesses.get(resolvedSessionId);
      logPath = proc.logPath;
    } else {
      const queueRowId = _queueRowIdFromSessionId(resolvedSessionId);
      if (queueRowId) {
        persistedLogPathRequested = true;
        try { logPath = getPromptLogPath(queueRowId); } catch { logPath = null; }
      }

      // Fallback: find the most recent log file for this slug (any session)
      if (!persistedLogPathRequested) try {
        const files = readdirSync(logsDir)
          .filter(f => f.startsWith(`${slug}`) && f.includes('-code-') && f.endsWith('.log'))
          .sort()
          .reverse();
        if (!logPath && files.length > 0) logPath = join(logsDir, files[0]);
      } catch { /* no logs dir yet */ }

      // Also check activeCodeProcesses for any running session for this slug.
      // Active process logPath takes priority over stale log files on disk.
      if (!proc && !persistedLogPathRequested) {
        for (const [sid, entry] of activeCodeProcesses) {
          if (entry.slug === slug && entry.pid !== null && entry.exitCode === null) {
            proc = entry;
            resolvedSessionId = sid;
            logPath = entry.logPath;
            break;
          }
        }
      }
    }

    const isActive = proc && proc.pid !== null && proc.exitCode === null;
    const initialLifecycle = _resolveCliLifecycle(resolvedSessionId);
    const streamShouldRemainOpen = !initialLifecycle.terminal;
    if (!logPath && proc?.logPath) logPath = proc.logPath;
    try {
      const replayPath = _resolveCliReplayLogPath({ slug, sessionId: resolvedSessionId, query: req.query || {}, proc });
      if (!logPath && replayPath) {
        logPath = replayPath;
        persistedLogPathRequested = true;
      }
    } catch (err) {
      return _sendLogPathError(res, 400, err.message);
    }

    // A Codex interactive PTY log is a terminal repaint stream, not an agent
    // transcript. Prefer the runner's anchored rollout JSONL so both live output
    // and replay arrive as codex-event records for the pretty renderer.
    const initialLogIdentity = _readCodeLogIdentity(logPath);
    // The durable .log is deliberately line-annotated for human inspection.
    // A PTY replay needs the parallel raw byte capture instead; it is the exact
    // stream sent to xterm while the session was live.
    const annotatedLogPath = logPath;
    const rawPtyCapturePath = annotatedLogPath ? `${annotatedLogPath}.pty.raw` : null;
    const replayPtyIsTerminal = !!(proc && (proc._ptyCompletionFinalized || proc.exitCode !== null));
    const rawPtyCaptureComplete = replayPtyIsTerminal
      ? await waitForPtyCaptureComplete(rawPtyCapturePath)
      : true;
    const hasRawPtyCapture = !!(rawPtyCapturePath
      && existsSync(rawPtyCapturePath)
      && statSync(rawPtyCapturePath).size > 0
      && (proc?._ptyMode === true || initialLogIdentity?.pty === true));
    if (hasRawPtyCapture) logPath = rawPtyCapturePath;
    let codexTranscriptPath = (proc?.runner === 'codex'
      ? (proc._codexStructuredLogPath || proc._codexAnchoredSessionJsonl || null)
      : null) || initialLogIdentity?.codexSessionJsonl || null;
    if (!codexTranscriptPath && proc?.runner === 'codex' && proc._codexRunAnchor && typeof resolveCodexSessionJsonlForRun === 'function') {
      const resolvedTranscript = resolveCodexSessionJsonlForRun({
        anchor: proc._codexRunAnchor,
        spawnTimeIso: proc.startTime ? new Date(proc.startTime).toISOString() : null,
        spawnTs: proc.startTime || Date.now(),
      });
      if (resolvedTranscript?.ok && resolvedTranscript.source === 'anchor') {
        codexTranscriptPath = resolvedTranscript.path;
        proc._codexStructuredLogPath = resolvedTranscript.path;
        proc._codexAnchoredSessionJsonl = resolvedTranscript.path;
        try {
          writeCodeLogIdentity?.(proc.logPath, {
            runner: 'codex',
            outputFormat: proc.outputFormat || 'codex-jsonl',
            pty: true,
            codexSessionJsonl: resolvedTranscript.path,
          });
        } catch { /* structured replay remains available for this live process */ }
      }
    }
    // #5065/#5074 regression: routing Codex to its structured rollout transcript
    // rendered a sparse, gap-ridden pane instead of the native terminal. Codex
    // renders as the raw PTY terminal (like Claude Code). Force-disable structured
    // replay so logPath stays the PTY capture and init reports cli-raw/pty. The
    // transcript resolution above is left intact but unused. (restored #5080)
    const useCodexStructuredTranscript = false;
    if (useCodexStructuredTranscript) logPath = codexTranscriptPath;

    if (logPath && !_isLogPathInsideLogsDir(logPath) && !useCodexStructuredTranscript) {
      log(`[cli-stream] blocked log path outside logs dir for ${resolvedSessionId || slug}`);
      return _sendLogPathError(res, 403, 'Log path is not allowed.');
    }

    if (persistedLogPathRequested && (!logPath || !existsSync(logPath)) && initialLifecycle.terminal) {
      return _sendMissingLogSse(res, { logPath, slug, sessionId: resolvedSessionId });
    }

    res.set({
      'Content-Type':  'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection':    'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();

    const unregisterCliStreamSubscriber = _registerCliStreamSubscriber(slug, resolvedSessionId, res);
    const releaseCliStreamSubscriber = () => {
      unregisterCliStreamSubscriber();
      if (proc?._cliTransportOwner === 'durable-sse'
          && getCliStreamSubscriberCount(slug, resolvedSessionId) === 0) {
        proc._cliTransportOwner = null;
      }
    };
    if (proc) proc._cliTransportOwner = 'durable-sse';
    res.on('close', releaseCliStreamSubscriber);
    res.on('finish', releaseCliStreamSubscriber);

    let fileOffset = 0;
    let responseBackpressured = false;
    let drainListenerArmed = false;
    let lastViewerState = null;
    let deliveredOffset = 0;
    let pendingDeliveryOffset = null;
    const sendEvt = (obj) => {
      if (res.writableEnded || res.destroyed) return false;
      if (Number(res.writableLength || 0) >= CLI_STREAM_RESPONSE_BUFFER_LIMIT) {
        if (!responseBackpressured) {
          responseBackpressured = true;
          _recordCliLifecycleDiagnostic(resolvedSessionId, {
            kind: 'slow-viewer-disconnect',
            bufferedBytes: Number(res.writableLength || 0),
            rawOffset: fileOffset || 0,
            source: 'sse-backpressure',
          });
          log(`[cli-stream] ${resolvedSessionId || slug}: slow viewer exceeded ${CLI_STREAM_RESPONSE_BUFFER_LIMIT} buffered bytes; reconnect required`);
        }
        res.end();
        return false;
      }
      const accepted = res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (accepted === false) responseBackpressured = true;
      resetLogPing();
      return accepted;
    };
    const sendTerminalFrames = (lifecycle, { code = 0, signal = null } = {}) => {
      const proposed = { type: 'prompt-completed', generation: lifecycle.generation, source: 'cli-log-stream' };
      const authority = _resolveCliLifecycle(resolvedSessionId, { proposedEvent: proposed });
      if (!authority.allowTerminalEvent) {
        sendEvt({ type: 'lifecycle', ...authority });
        return false;
      }
      sendEvt({ type: 'lifecycle', ...authority });
      sendEvt({ type: 'prompt-completed', sessionId: resolvedSessionId || null, slug, code, signal, generation: authority.generation, authority: authority.authority });
      sendEvt({ type: 'exit', sessionId: resolvedSessionId || null, code, signal, generation: authority.generation, authority: authority.authority });
      return true;
    };
    const sendEnvelopePair = (agent, text, scope, meta = {}) => {
      const pair = classifyRawEnvelope(agent, text, scope, meta);
      let sent = 0;
      if (pair.semantic) { sendEvt(pair.semantic); sent++; }
      if (pair.raw) { sendEvt(pair.raw); sent++; }
      return sent;
    };
    const touchLiveStreamActivity = (entry, rowId) => {
      if (!entry || entry.pid === null || entry.exitCode !== null || !rowId) return;
      const now = Date.now();
      entry.lastActivityTime = now;
      entry._hadOutput = true;
      if (!entry._lastStreamActivityPersistMs || now - entry._lastStreamActivityPersistMs >= 3000) {
        try {
          if (markStreamActivity(rowId, { now: new Date(now) })) entry._lastStreamActivityPersistMs = now;
        } catch (err) {
          log(`[cli-stream] ${resolvedSessionId || slug}: failed to persist stream activity for q${rowId}: ${err?.message || err}`);
          entry._lastStreamActivityPersistMs = now;
        }
      }
    };
    const sendCodexCoordinatorQueue = (scope) => {
      let sent = 0;
      for (const item of _drainCodexDiagnosticQueue(codexJsonState)) {
        if (item.type === 'diagnostic') {
          sendEvt({ type: 'codex-event', event: item.event, ts: new Date().toISOString() });
          sent++;
        } else if (item.type === 'stdout') {
          const text = _filterCodexPlaintextFallback(stripAnsi(item.text));
          if (text) sent += sendEnvelopePair('codex', text, scope, item.meta);
        }
      }
      return sent;
    };
    const flushCodexCoordinatorQueue = (scope) => {
      let sent = 0;
      for (const item of _flushCodexDiagnosticCoordinator(codexJsonState)) {
        if (item.type === 'diagnostic') {
          sendEvt({ type: 'codex-event', event: item.event, ts: new Date().toISOString() });
          sent++;
        } else if (item.type === 'stdout') {
          const text = _filterCodexPlaintextFallback(stripAnsi(item.text));
          if (text) sent += sendEnvelopePair('codex', text, scope, item.meta);
        }
      }
      return sent;
    };

    // SSE comment heartbeat (30s) — reset on data emission.
    let logPing = setInterval(() => { if (!res.writableEnded) res.write(': heartbeat\n\n'); }, 30000);
    const clearLogPing = () => clearInterval(logPing);
    const resetLogPing = () => { clearLogPing(); logPing = setInterval(() => { if (!res.writableEnded) res.write(': heartbeat\n\n'); }, 30000); };
    res.on('close', clearLogPing);
    res.on('finish', clearLogPing);

    const persistedLogIdentity = initialLogIdentity || _readCodeLogIdentity(logPath);
    const replayRunner = proc?.runner || persistedLogIdentity?.runner || null;
    const replayOutputFormat = proc?.outputFormat || persistedLogIdentity?.outputFormat || null;
    const replayIsPty = !useCodexStructuredTranscript && hasRawPtyCapture;
    const replayIsAnnotatedPtyFallback = !hasRawPtyCapture
      && !useCodexStructuredTranscript
      && (proc?._ptyMode === true || persistedLogIdentity?.pty === true);
    const replayIsApiExecutor = replayOutputFormat === 'api-executor-raw';
    const replayCaptureIncomplete = replayPtyIsTerminal && !rawPtyCaptureComplete;
    if (replayCaptureIncomplete) {
      sendEvt({ type: 'capture-incomplete', sessionId: resolvedSessionId || null, message: 'Final terminal capture is still incomplete; showing durable frames available.' });
    }

    // New queue logs persist runner identity in a sidecar so Codex replays can use codex-event.
    // Old pre-sidecar -code- logs keep the legacy Claude-style structured fallback.
    const isStructured = replayOutputFormat === 'stream-json'
      || (!proc && !persistedLogIdentity && !!logPath && logPath.includes('-code-') && logPath.endsWith('.log'));
    // replay=500 query param: skip to last N lines for reconnect replay
    const replayLines = parseInt(req.query.replay, 10) || 0;

    if (!logPath || !existsSync(logPath)) {
      sendEvt({ type: 'init', mode: (replayIsPty || replayIsApiExecutor) ? 'cli-raw' : (isStructured || useCodexStructuredTranscript ? 'structured' : 'raw'), sessionId: resolvedSessionId || null, runner: replayRunner, outputFormat: replayOutputFormat, pty: replayIsPty, structuredTranscript: useCodexStructuredTranscript, generation: initialLifecycle.generation });
      sendEvt({ type: 'lifecycle', ...initialLifecycle });
      sendEvt({ type: 'status', status: initialLifecycle.state });
      if (initialLifecycle.terminal) {
        sendTerminalFrames(initialLifecycle, { code: proc?.exitCode ?? 0, signal: proc?.exitSignal ?? null });
        sendEvt({ type: 'done', sessionId: resolvedSessionId || null, generation: initialLifecycle.generation });
        res.end();
        return;
      }
    }
    const requestedOffset = Number.parseInt(req.query.offset, 10);
    let initialReplaySize = 0;
    if (logPath && existsSync(logPath)) {
      try { initialReplaySize = statSync(logPath).size; } catch { initialReplaySize = 0; }
    }
    fileOffset = resolvePtyStreamStartOffset({
      fileSize: initialReplaySize,
      requestedOffset,
      replayLines,
      isPty: replayIsPty,
      isTerminal: replayPtyIsTerminal,
    });
    deliveredOffset = fileOffset;
    let watcher = null;
    let closed = false;
    let deferredFlushTimer = null;
    let lineBuf = '';
    const codexJsonState = { buffer: '' };
    const hasPendingReplayBytes = () => {
      if (deferredFlushTimer) return true;
      if (!logPath || !existsSync(logPath)) return false;
      try {
        return statSync(logPath).size > fileOffset;
      } catch {
        return false;
      }
    };

    // If replay is requested, compute the starting offset to send only the last N lines
    if (replayLines > 0 && logPath && existsSync(logPath)) {
      try {
        const { size } = statSync(logPath);
        // Read the full file and count lines from the end to find offset
        const allBuf = Buffer.alloc(size);
        const fd = openSync(logPath, 'r');
        readSync(fd, allBuf, 0, size, 0);
        closeSync(fd);
        const text = allBuf.toString('utf8');
        const allLines = text.split('\n');
        // Find byte offset for the last N lines
        if (allLines.length > replayLines) {
          const skipLines = allLines.length - replayLines;
          let skipBytes = 0;
          for (let i = 0; i < skipLines; i++) {
            skipBytes += Buffer.byteLength(allLines[i], 'utf8') + 1; // +1 for \n
          }
          fileOffset = skipBytes;
        }
        // else: file has fewer lines than replay limit, start from 0
      } catch { /* fall back to offset 0 */ }
    }
    if (fileOffset > 0 && logPath && existsSync(logPath)) {
      try {
        if (fileOffset > statSync(logPath).size) fileOffset = 0;
      } catch { fileOffset = 0; }
    }
    let replayCatchupEnd = 0;
    if (logPath && existsSync(logPath)) {
      try { replayCatchupEnd = statSync(logPath).size; } catch { replayCatchupEnd = 0; }
    }

    let _flushCount = 0;
    let flushInFlight = false;
    let flushRequested = false;
    const scheduleDeferredFlush = () => {
      if (closed || deferredFlushTimer) return;
      // res.write(false) means the frame was accepted into Node's response
      // buffer, but the producer must stop until `drain`. Before #7404 this
      // route immediately read more 50 KiB slices until the 512 KiB hard ceiling
      // severed the viewer. Pausing here preserves every byte and lets the
      // transport, rather than reconnect churn, set the delivery rate.
      if (responseBackpressured) {
        if (!drainListenerArmed && !res.writableEnded && !res.destroyed) {
          drainListenerArmed = true;
          res.once('drain', () => {
            drainListenerArmed = false;
            responseBackpressured = false;
            if (pendingDeliveryOffset != null) {
              deliveredOffset = Math.max(deliveredOffset, pendingDeliveryOffset);
              pendingDeliveryOffset = null;
              if (proc) proc._cliLastDeliveredOffset = Math.max(Number(proc._cliLastDeliveredOffset || 0), deliveredOffset);
            }
            scheduleDeferredFlush();
          });
        }
        return;
      }
      deferredFlushTimer = setTimeout(() => {
        deferredFlushTimer = null;
        flushNew();
      }, 0);
    };
    const flushNew = async () => {
      if (closed) return;
      if (responseBackpressured) { scheduleDeferredFlush(); return; }
      if (flushInFlight) { flushRequested = true; return; }
      flushInFlight = true;
      if (!logPath || !existsSync(logPath)) {
        if (persistedLogPathRequested) {
          sendEvt({ type: 'error', message: 'Log unavailable.' });
          closed = true;
          res.end();
          return;
        }
        // Re-discover log path
        if (resolvedSessionId) {
          const p = activeCodeProcesses.get(resolvedSessionId);
          if (p?.logPath && existsSync(p.logPath)) { logPath = p.logPath; }
          else { flushInFlight = false; return; }
        } else {
          // Legacy: check any session for the slug
          for (const [, entry] of activeCodeProcesses) {
            if (entry.slug === slug && entry.logPath && existsSync(entry.logPath)) {
              logPath = entry.logPath;
              break;
            }
          }
          if (!logPath) { flushInFlight = false; return; }
        }
      }
      try {
        const { size } = await statFile(logPath);
        const reportViewerState = (confirmedOffset) => {
          if (!replayIsPty || !isActive) return;
          const safeDeliveredOffset = Math.max(0, Number(confirmedOffset) || 0);
          const deliveryLag = Math.max(0, size - safeDeliveredOffset);
          const viewerState = deliveryLag > CLI_STREAM_RESPONSE_BUFFER_LIMIT
            ? 'degraded'
            : deliveryLag > 0 ? 'recovering' : 'healthy';
          if (viewerState === lastViewerState) return;
          lastViewerState = viewerState;
          const recovery = 'durable-byte-replay';
          if (proc) {
            proc._cliViewerState = viewerState;
            proc._cliViewerRecovery = recovery;
            proc._cliViewerGap = deliveryLag > 0
              ? { offsetStart: safeDeliveredOffset, offsetEnd: size, gapBytes: deliveryLag }
              : null;
          }
          sendEvt({
            type: 'viewer-state',
            state: viewerState,
            recovery,
            rawOffset: size,
            deliveredOffset: safeDeliveredOffset,
            deliveryLag,
            sessionId: resolvedSessionId || null,
          });
        };
        reportViewerState(deliveredOffset);
        if (size <= fileOffset) return;
        const readStartOffset = fileOffset;
        const isReplayFlush = readStartOffset < replayCatchupEnd;
        const emitLogEvt = (obj) => sendEvt(isReplayFlush ? { ...obj, replay: true } : obj);
        const pendingBytes = size - fileOffset;
        const newBytes = Math.min(pendingBytes, CODE_LOG_SSE_FLUSH_MAX_BYTES);
        const readBuf = Buffer.alloc(newBytes);
        const handle = await openFile(logPath, 'r');
        let bytesRead = 0;
        try {
          ({ bytesRead } = await handle.read(readBuf, 0, readBuf.length, fileOffset));
        } finally {
          await handle.close();
        }
        if (bytesRead <= 0) return;
        const buf = bytesRead === readBuf.length ? readBuf : readBuf.subarray(0, bytesRead);
        fileOffset += bytesRead;
        const hasMoreBufferedBytes = fileOffset < size;
        let sentInFlush = 0;
        const entry = resolvedSessionId ? activeCodeProcesses.get(resolvedSessionId) : null;
        const outputFormat = entry?.outputFormat || replayOutputFormat;
        const runner = entry?.runner || replayRunner;
        const isGemini = runner === 'gemini';
        const isCodex  = runner === 'codex';
        const isAntigravity = runner === 'antigravity' || outputFormat === 'antigravity-jsonl';
        const isPty = !useCodexStructuredTranscript && hasRawPtyCapture;
        const isAnnotatedPtyFallback = !hasRawPtyCapture && !useCodexStructuredTranscript
          && (entry?._ptyMode === true || persistedLogIdentity?.pty === true);
        const isApiExecutorRaw = outputFormat === 'api-executor-raw';
        const streamScope = { project: slug, sessionId: resolvedSessionId || null, queueRowId: entry?.queueRowId ?? null };
        const replayMeta = { replay: isReplayFlush, replayOffset: readStartOffset, replayBytes: bytesRead };

        // ── PTY passthrough ────────────────────────────────────────
        // When the agent ran inside a real PTY, the log file contains raw
        // terminal bytes (ANSI control sequences, CRs, etc). Skip every
        // line-based parser below and forward the bytes as `cli-raw` so
        // xterm.js renders ANSI exactly as it would in a real terminal.
        // This path intentionally bypasses codex-stream.js and
        // agent-stream-contract.js.
        if (isPty || isApiExecutorRaw) {
          const chunkText = buf.toString('utf8');
          if (chunkText) {
            const MAX_PTY_RAW = 8 * 1024;
            let offset = 0;
            let sliceByteOffset = 0;
            while (offset < chunkText.length) {
              const slice = chunkText.slice(offset, offset + MAX_PTY_RAW);
              offset += MAX_PTY_RAW;
              const sliceBytes = Buffer.byteLength(slice, 'utf8');
              const offsetStart = readStartOffset + sliceByteOffset;
              const offsetEnd = Math.min(readStartOffset + bytesRead, offsetStart + sliceBytes);
              sliceByteOffset = offsetEnd - readStartOffset;
              const evt = {
                type: 'cli-raw',
                ...streamScope,
                ts: new Date().toISOString(),
                agent: runner || 'unknown',
                data: slice,
                channel: isApiExecutorRaw ? 'api-executor' : 'pty',
                reason: isApiExecutorRaw ? 'api-executor-replay' : 'pty-passthrough',
                offsetStart,
                offsetEnd,
                replayOffset: offsetStart,
                replayBytes: Math.max(0, offsetEnd - offsetStart),
                ...(isReplayFlush ? { replay: true } : {}),
              };
              sendEvt(evt);
              sentInFlush++;
            }
          }
          _flushCount++;
          if (_flushCount <= 3 || sentInFlush > 0) {
            log(`[cli-stream] ${resolvedSessionId || slug}: PTY flush #${_flushCount} — read ${bytesRead}b, ${sentInFlush} cli-raw events (ANSI preserved)`);
          }
          sendEvt({ type: 'log-offset', offset: fileOffset, sessionId: resolvedSessionId || null });
          if (responseBackpressured) {
            pendingDeliveryOffset = Math.max(Number(pendingDeliveryOffset || 0), fileOffset);
          } else {
            deliveredOffset = Math.max(deliveredOffset, fileOffset);
            if (entry) entry._cliLastDeliveredOffset = Math.max(Number(entry._cliLastDeliveredOffset || 0), deliveredOffset);
          }
          reportViewerState(deliveredOffset);
          if (hasMoreBufferedBytes) scheduleDeferredFlush();
          return;
        }

        // Older PTY sessions can have only the annotated durable log while the
        // raw sidecar is still absent. Recognize that transport before any
        // runner parser: a Codex parser must never turn [stdout]/[stderr]
        // annotations into fallback envelopes or semantic diagnostics.
        if (isAnnotatedPtyFallback) {
          const text = lineBuf + buf.toString('utf8');
          const lines = text.split('\n');
          lineBuf = lines.pop();
          for (const line of lines) {
            if (!line.trim()) continue;
            // This is presentation cleanup for the legacy annotated transport
            // only. The raw PTY capture above remains byte-for-byte untouched.
            const cleanLine = line.replace(/^\[\d{2}:\d{2}:\d{2}\]\s+\[(?:stdout|stderr)\]\s?/, '');
            emitLogEvt({ type: 'cli-raw', ...streamScope, data: `${cleanLine}\n`, channel: 'pty-fallback', reason: 'annotated-pty-fallback', replayOffset: readStartOffset, replayBytes: bytesRead });
            sentInFlush++;
          }
          _flushCount++;
          if (_flushCount <= 3 || sentInFlush > 0) {
            log(`[cli-stream] ${resolvedSessionId || slug}: annotated PTY fallback #${_flushCount} — read ${bytesRead}b, ${sentInFlush} cli-raw events`);
          }
          const pendingLineBytes = Buffer.byteLength(lineBuf || '', 'utf8');
          sendEvt({ type: 'log-offset', offset: Math.max(0, fileOffset - pendingLineBytes), sessionId: resolvedSessionId || null });
          if (hasMoreBufferedBytes) scheduleDeferredFlush();
          return;
        }

        if (isCodex) {
          const parsed = _extractCodexJsonEvents(buf, codexJsonState);
          for (const codexEvt of parsed.events) {
            if (codexEvt?.type === 'codex-diagnostic') continue;
            emitLogEvt({ type: 'codex-event', event: codexEvt, ts: new Date().toISOString(), replayOffset: readStartOffset, replayBytes: bytesRead });
            sentInFlush++;
          }
          for (const line of parsed.stdout) {
            const text = _filterCodexPlaintextFallback(line);
            if (text) _queueCodexPlaintextFallback(codexJsonState, text, { ...replayMeta, reason: 'codex-replay-leftover', rawType: 'codex-replay-leftover' });
          }
          sentInFlush += sendCodexCoordinatorQueue(streamScope);
          _flushCount++;
          if (_flushCount <= 3 || sentInFlush > 0) {
            log(`[cli-stream] ${resolvedSessionId || slug}: flush #${_flushCount} — read ${bytesRead}b, codex events/stdout sent ${sentInFlush}`);
          }
          const codexPendingBytes = Buffer.byteLength(codexJsonState.buffer || '', 'utf8');
          sendEvt({ type: 'log-offset', offset: Math.max(0, fileOffset - codexPendingBytes), sessionId: resolvedSessionId || null });
          if (hasMoreBufferedBytes) scheduleDeferredFlush();
          return;
        }

        const text = lineBuf + buf.toString('utf8');
        const lines = text.split('\n');
        lineBuf = lines.pop();

        for (const line of lines) {
          if (!line.trim()) continue;
          const claudeLine = normalizeClaudeStreamJsonLine(line);
          if (claudeLine.ok && (claudeLine.claudeLike || claudeLine.prefixed.prefixed || isStructured)) {
            touchLiveStreamActivity(entry, entry?.queueRowId);
            emitLogEvt({
              type: 'ndjson',
              event: claudeLine.event,
              ts: new Date().toISOString(),
              channel: claudeLine.prefixed.channel || undefined,
              logTime: claudeLine.prefixed.timestamp || undefined,
              replayOffset: readStartOffset,
              replayBytes: newBytes,
            });
            sentInFlush++;
            continue;
          }

          if (outputFormat === 'antigravity-jsonl') {
            try {
              const evt = JSON.parse(line.trim());
              const evType = typeof evt?.type === 'string' ? evt.type : '';
              if (['token', 'thought', 'tool_call', 'tool_result', 'agent_done', 'agent_error', 'agent_start'].includes(evType)) {
                const data = evt.data && typeof evt.data === 'object' ? evt.data : {};
                emitLogEvt({
                  type: 'antigravity-event',
                  event: { ...evt, type: evType, data },
                  ts: new Date().toISOString(),
                  replayOffset: readStartOffset,
                  replayBytes: newBytes,
                });
                sentInFlush++;
                continue;
              }
            } catch { /* not JSON, fall through */ }
          }

          if (outputFormat === 'gemini-stream-json') {
            try {
              const evt = JSON.parse(line);
              if (['tool_use', 'tool_result', 'message', 'error', 'result'].includes(evt.type)) {
                emitLogEvt({ type: 'gemini-event', event: evt, ts: new Date().toISOString(), replayOffset: readStartOffset, replayBytes: newBytes });
                sentInFlush++;
                continue;
              }
              if (evt.type === 'tool_use') {
                const toolName = evt.tool_name || evt.name || '?';
                const toolInput = evt.input ? JSON.stringify(evt.input).slice(0, 100) : '';
                sentInFlush += sendEnvelopePair('gemini', `[tool] ${toolName} ${toolInput}`, streamScope, { ...replayMeta, reason: 'gemini-replay-tool-use', rawType: 'gemini-replay-tool-use' });
                continue;
              }
              if (evt.type === 'tool_result') {
                const outputLen = evt.output ? String(evt.output).length : 0;
                const status = evt.status === 'success' ? '✓' : '✗';
                sentInFlush += sendEnvelopePair('gemini', `[${status}] ${evt.tool_id?.split('_').slice(0,-1).join('_') || 'tool'} (${outputLen} bytes)`, streamScope, { ...replayMeta, reason: 'gemini-replay-tool-result', rawType: 'gemini-replay-tool-result' });
                continue;
              }
              if (evt.type === 'message' && evt.chunk) {
                sentInFlush += sendEnvelopePair('gemini', evt.chunk, streamScope, { ...replayMeta, reason: 'gemini-replay-message-fragment', rawType: 'gemini-replay-message-fragment' });
                continue;
              }
              if (evt.type === 'result') {
                sentInFlush += sendEnvelopePair('gemini', `[done] ${evt.result || ''}`, streamScope, { ...replayMeta, reason: 'gemini-replay-result', rawType: 'gemini-replay-result' });
                continue;
              }
            } catch { /* not JSON, fall through */ }
          }

          if (isStructured) {
            try {
              const parsed = JSON.parse(line);
              emitLogEvt({ type: 'ndjson', event: parsed, ts: new Date().toISOString() });
              sentInFlush++;
              continue;
            } catch { /* fall through to raw */ }
          }

          if (isAntigravity) {
            try {
              const evt = JSON.parse(line.trim());
              const data = evt?.data && typeof evt.data === 'object' ? evt.data : {};
              emitLogEvt({ type: 'antigravity-event', event: { ...evt, data }, ts: new Date().toISOString(), replayOffset: readStartOffset, replayBytes: newBytes });
              sentInFlush++;
              continue;
            } catch { /* non-JSON startup/error text falls through to raw */ }
          }

          if (isGemini) {
            // Try parsing as Gemini CLI stream-json format first.
            // processGeminiLine matches text patterns on raw JSON strings (e.g. line.includes('read_file'))
            // which returns gemini-event types the frontend has no handler for — those get silently dropped.
            let gEvtHandled = false;
            try {
              const gEvt = JSON.parse(line);
          if (['message', 'tool_use', 'tool_result', 'error', 'result'].includes(gEvt.type)) {
            emitLogEvt({ type: 'gemini-event', event: gEvt, ts: new Date().toISOString(), replayOffset: readStartOffset, replayBytes: newBytes });
            sentInFlush++;
            gEvtHandled = true;
          } else
          if (gEvt.type === 'message') {
            const text = gEvt.chunk || gEvt.text || '';
            if (text) sentInFlush += sendEnvelopePair('gemini', stripAnsi(text), streamScope, { ...replayMeta, reason: 'gemini-replay-message-fragment', rawType: 'gemini-replay-message-fragment' });
            gEvtHandled = true;
          } else if (gEvt.type === 'tool_use') {
            const toolName = gEvt.toolName || gEvt.name || '?';
            sentInFlush += sendEnvelopePair('gemini', stripAnsi(`[tool] ${toolName}`), streamScope, { ...replayMeta, reason: 'gemini-replay-tool-use', rawType: 'gemini-replay-tool-use' });
            gEvtHandled = true;
          } else if (gEvt.type === 'error') {
            sentInFlush += sendEnvelopePair('gemini', stripAnsi(`[error] ${gEvt.message || gEvt.error || line}`), streamScope, { ...replayMeta, reason: 'gemini-replay-error', rawType: 'gemini-replay-error' });
            gEvtHandled = true;
          } else if (gEvt.type === 'result') {
            gEvtHandled = true; // exit event already shows completion message
              }
            } catch { /* non-JSON (startup warnings etc) — fall through to processGeminiLine */ }

            if (gEvtHandled) continue;

            // Non-JSON line (PTY plain text, ANSI, startup messages): pass through directly
            sentInFlush += sendEnvelopePair('gemini', stripAnsi(line), streamScope, { ...replayMeta, reason: 'gemini-replay-leftover', rawType: 'gemini-replay-leftover' });
            continue;
          }

          sentInFlush += sendEnvelopePair(runner || 'unknown', stripAnsi(line), streamScope, { ...replayMeta, reason: 'generic-replay-leftover', rawType: 'generic-replay-leftover' });
        }
        _flushCount++;
        if (_flushCount <= 3 || sentInFlush > 0) {
          log(`[cli-stream] ${resolvedSessionId || slug}: flush #${_flushCount} — read ${bytesRead}b, ${lines.length} lines, sent ${sentInFlush} events`);
        }
        const pendingLineBytes = Buffer.byteLength(lineBuf || '', 'utf8');
        sendEvt({ type: 'log-offset', offset: Math.max(0, fileOffset - pendingLineBytes), sessionId: resolvedSessionId || null });
        if (hasMoreBufferedBytes) scheduleDeferredFlush();
      } catch (err) {
        log(`[cli-stream] ${resolvedSessionId || slug}: flushNew error — ${err.message}`);
        sendEvt({ type: 'error', message: `Log file not found: ${logPath || 'unknown'}` });
        closed = true;
        res.end();
      } finally {
        flushInFlight = false;
        if (flushRequested && !closed) {
          flushRequested = false;
          scheduleDeferredFlush();
        }
      }
    };

    const logLabel = resolvedSessionId || slug;
    log(`[cli-stream] ${logLabel}: SSE opened — logPath=${logPath ? 'yes' : 'null'} isActive=${isActive} isStructured=${isStructured} replay=${replayLines}`);
    const finishedPtyReplay = replayIsPty && initialLifecycle.terminal === true && hasRawPtyCapture && rawPtyCapturePath;
    if (finishedPtyReplay) {
      sendEvt({
        type: 'init',
        mode: 'cli-finished-screen',
        sessionId: resolvedSessionId || null,
        runner: replayRunner,
        outputFormat: replayOutputFormat,
        pty: true,
        structuredTranscript: false,
        generation: initialLifecycle.generation,
      });
      sendEvt({ type: 'lifecycle', ...initialLifecycle });
      sendEvt({ type: 'status', status: initialLifecycle.state });
      try {
        const replayed = await replayFinishedPtyCapture(rawPtyCapturePath);
        sendEvt({
          type: 'cli-finished-screen',
          project: slug,
          sessionId: resolvedSessionId || null,
          queueRowId: proc?.queueRowId ?? null,
          ts: new Date().toISOString(),
          agent: replayRunner || 'unknown',
          data: replayed.serialized,
          cols: replayed.cols,
          rows: replayed.rows,
          inferred: replayed.inferred === true,
          geometrySource: replayed.geometrySource,
          channel: 'pty',
          reason: 'pty-finished-replay',
          replay: true,
        });
        log(`[cli-stream] ${logLabel}: finished PTY replay ${replayed.cols}x${replayed.rows} source=${replayed.geometrySource}`);
      } catch (err) {
        log(`[cli-stream] ${logLabel}: finished PTY replay failed — ${err?.message || err}`);
        sendEvt({ type: 'error', message: `Finished terminal replay failed: ${err?.message || err}` });
      }
      sendTerminalFrames(initialLifecycle, { code: proc?.exitCode ?? 0, signal: proc?.exitSignal ?? null });
      sendEvt({ type: 'done', sessionId: resolvedSessionId || null, generation: initialLifecycle.generation });
      res.end();
      return;
    }
    if (logPath && existsSync(logPath)) {
      sendEvt({ type: 'init', mode: (replayIsPty || replayIsApiExecutor) ? 'cli-raw' : (isStructured || useCodexStructuredTranscript ? 'structured' : 'raw'), sessionId: resolvedSessionId || null, runner: replayRunner, outputFormat: replayOutputFormat, pty: replayIsPty, structuredTranscript: useCodexStructuredTranscript, generation: initialLifecycle.generation });
      sendEvt({ type: 'lifecycle', ...initialLifecycle });
      sendEvt({ type: 'status', status: initialLifecycle.state === CLI_SESSION_LIFECYCLE.LIVE ? 'streaming' : initialLifecycle.state });
      if (replayIsApiExecutor && !isActive) {
        sendEvt({
          type: 'cli-raw',
          project: slug,
          sessionId: resolvedSessionId || null,
          queueRowId: proc?.queueRowId ?? null,
          ts: new Date().toISOString(),
          agent: replayRunner || 'api-executor',
          data: '\n--- Log history: Stream completed (reconnected) ---\n',
          channel: 'api-executor',
          reason: 'api-executor-reconnected-history',
          replay: true,
        });
      }
      flushNew();
    } else {
      sendEvt({ type: 'init', mode: (replayIsPty || replayIsApiExecutor) ? 'cli-raw' : (isStructured || useCodexStructuredTranscript ? 'structured' : 'raw'), sessionId: resolvedSessionId || null, runner: replayRunner, outputFormat: replayOutputFormat, pty: replayIsPty, structuredTranscript: useCodexStructuredTranscript, generation: initialLifecycle.generation });
      sendEvt({ type: 'lifecycle', ...initialLifecycle });
      sendEvt({ type: 'status', status: initialLifecycle.state });
    }

    if (streamShouldRemainOpen) {
      try {
        watcher = fsWatch(logPath || logsDir, { persistent: false }, () => flushNew());
        // fs.watch emits 'error' ASYNCHRONOUSLY — on Windows an EPERM fires
        // when the watched log file is rotated/deleted out from under it.
        // With no 'error' listener that becomes an uncaught exception and
        // crashes the Electron main process. Attach a handler; the 500ms
        // flushPoll below keeps streaming working without the watcher.
        watcher.on('error', (err) => {
          log(`[cli-stream] ${logLabel}: log watcher error (${err && (err.code || err.message)}) — closing watcher, poll continues`);
          try { watcher.close(); } catch { /* already closed */ }
        });
      } catch { /* ignore */ }

      const flushPoll = setInterval(() => flushNew(), 500);

      const exitCheck = setInterval(() => {
        const current = resolvedSessionId ? activeCodeProcesses.get(resolvedSessionId) : null;
        const lifecycle = _resolveCliLifecycle(resolvedSessionId);
        if (lifecycle.terminal) {
          flushNew();
          if (hasPendingReplayBytes()) return;
          // Flush any remaining buffered output with no trailing newline.
          if ((current?.runner || replayRunner) === 'codex' && codexJsonState.buffer.trim()) {
            const streamScope = { project: slug, sessionId: resolvedSessionId || null, queueRowId: current?.queueRowId ?? null };
            _queueCodexPlaintextFallback(codexJsonState, codexJsonState.buffer.trim(), { reason: 'codex-exit-buffer-flush', rawType: 'codex-exit-buffer-flush', flush: true });
            codexJsonState.buffer = '';
            flushCodexCoordinatorQueue(streamScope);
          } else if (lineBuf.trim()) {
            sendEnvelopePair(current?.runner || replayRunner || 'unknown', stripAnsi(lineBuf), { project: slug, sessionId: resolvedSessionId || null, queueRowId: current?.queueRowId ?? null }, { reason: 'exit-buffer-flush', rawType: 'exit-buffer-flush', flush: true });
            lineBuf = '';
          }
          clearInterval(exitCheck);
          clearInterval(flushPoll);
          clearInterval(logPing);
          if (deferredFlushTimer) { clearTimeout(deferredFlushTimer); deferredFlushTimer = null; }
          const code = current?.exitCode ?? 0;
          const signal = current?.exitSignal ?? null;
          const exitSemantic = processExitEnvelope(current?.runner || replayRunner || 'unknown', { code, signal }, { project: slug, sessionId: resolvedSessionId || null, queueRowId: current?.queueRowId ?? null });
          if (exitSemantic) sendEvt(exitSemantic);
          sendTerminalFrames(lifecycle, { code, signal });
          res.end();
        } else if (lifecycle.state !== current?._lastCliLifecycleState) {
          if (current) current._lastCliLifecycleState = lifecycle.state;
          sendEvt({ type: 'lifecycle', ...lifecycle });
          sendEvt({ type: 'status', status: lifecycle.state });
        }
      }, 1000);

      res.on('close', () => {
        closed = true;
        clearInterval(exitCheck);
        clearInterval(flushPoll);
        clearInterval(logPing);
        if (deferredFlushTimer) { clearTimeout(deferredFlushTimer); deferredFlushTimer = null; }
        try { watcher?.close(); } catch { /* ignore */ }
      });
    } else {
      const finishInactiveReplay = () => {
        if (closed || hasPendingReplayBytes()) return false;
        const lifecycle = _resolveCliLifecycle(resolvedSessionId);
        if (!lifecycle.terminal) {
          sendEvt({ type: 'lifecycle', ...lifecycle });
          return false;
        }
        if (replayRunner === 'codex' && codexJsonState.buffer.trim()) {
          const streamScope = { project: slug, sessionId: resolvedSessionId || null, queueRowId: proc?.queueRowId ?? null };
          _queueCodexPlaintextFallback(codexJsonState, codexJsonState.buffer.trim(), { reason: 'codex-inactive-buffer-flush', rawType: 'codex-inactive-buffer-flush', flush: true, replay: true });
          codexJsonState.buffer = '';
          flushCodexCoordinatorQueue(streamScope);
        } else if (lineBuf.trim()) {
          sendEnvelopePair(replayRunner || 'unknown', stripAnsi(lineBuf), { project: slug, sessionId: resolvedSessionId || null, queueRowId: proc?.queueRowId ?? null }, { reason: 'inactive-buffer-flush', rawType: 'inactive-buffer-flush', flush: true, replay: true });
          lineBuf = '';
        }
        clearInterval(logPing);
        sendTerminalFrames(lifecycle, { code: proc?.exitCode ?? 0, signal: proc?.exitSignal ?? null });
        sendEvt({ type: 'done', sessionId: resolvedSessionId || null, generation: lifecycle.generation });
        res.end();
        return true;
      };
      if (!finishInactiveReplay()) {
        const completionPoll = setInterval(() => {
          flushNew();
          if (finishInactiveReplay()) clearInterval(completionPoll);
        }, 25);
        res.on('close', () => {
          closed = true;
          clearInterval(completionPoll);
          clearInterval(logPing);
          if (deferredFlushTimer) { clearTimeout(deferredFlushTimer); deferredFlushTimer = null; }
        });
      }
    }
  }

  app.get('/agent/logs/:slug/stream', (req, res) => {
    const { slug } = req.params;
    const sessionId = req.query.session || null;
    _streamSessionLog(req, res, sessionId, slug);
  });

  return {
    publishToCliStream,
    getCliStreamSubscriberCount,
    retireCliStreamSession: cliStreamRetention.retire,
    cliStreamRetentionSnapshot: cliStreamRetention.snapshot,
  };
}

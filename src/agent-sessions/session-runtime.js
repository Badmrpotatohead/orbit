// ============================================================
// Orbit — Agent Sessions live runtime (the Phase 1 Supervisor)
// ============================================================
// Owns the live PTY, the input broker and the emulator mirror for every running
// Session, and streams output to attached viewers.
//
// WHERE THIS RUNS, AND WHY THAT IS ENOUGH FOR NOW. Spec section 9.3 requires a
// "desktop-local Session Supervisor — not the UI renderer" that keeps the process,
// PTY and broker alive across UI or main-window failure. Orbit's HTTP server already
// runs as its own OS process, separate from the Electron renderer, so hosting the
// runtime here satisfies exactly that: a renderer crash, a window close, or a reload
// leaves the PTY and its broker untouched, and a reconnecting viewer reattaches to
// the same live epoch with no input replayed.
//
// What this does NOT yet provide is survival across a restart of the SERVER itself,
// which the spec's fully detached Supervisor would add. That is a deliberate, stated
// gap: on server loss the durable epoch fence permanently blocks the old epoch
// (`reconcileInputFences`), so the failure is conservative — a Session becomes
// non-reattachable rather than becoming writable by a second broker.
//
// THE RENDERER NEVER MINTS A FRAME ID. Viewers send `{type:'input', data}` and this
// module mints the trusted frame id through the broker. Invariant I6 requires ids to
// come from trusted Orbit input code, and a renderer is untrusted by construction —
// so the untrusted side supplies bytes and nothing else. It also cannot supply a
// sequence, an epoch, or a lease.

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REVIEW_API_RUNNER } from './review-api-adapter.js';
import { buildNativeReviewLaunch, nativeReviewResult } from './review-native.js';
import { spawnCodexReviewChannel } from './codex-review-channel.js';

import { AXES, recomputeOutcome, launchRefusalMessage } from './outcome-matrix.js';
import {
  RECORDED_AXES,
  RECORDED_IMPLEMENTATION_GATES,
  recordedLaunchEnvironment,
  recordedSetFor,
  recordingSupportFor,
  structuredModeSupportFor,
  structuredPermissionArgsFor,
  recordedRetainedReviewChannel,
} from './recorded-outcomes.js';
import { getCodingRunnerDefinition } from '../coding-runner-registry.js';
import { addClaudeIsolatedAllowRule, mergeClaudeOrbitReadPermissions } from '../agent-config-isolation.js';
import { explicitLaunchModelId, readOpenCodeOperatorProviderBlock } from './runner-model-catalog.js';
import { MCP_WRITE_TOOL_NAMES } from '../mcp-tool-effects.js';
import { agentPermissionConfigFor } from './agent-permission-config.js';
import { createMessageBroker, MESSAGE_OUTCOMES } from './message-broker.js';
import { WRITE_OUTCOMES } from './input-broker.js';
import { computeContextMeter, createHandoffTriggerState, evaluateHandoffTrigger, reArmAfterNotNow } from './handoff-trigger.js';
import { spawnAcpChannel } from './acp-channel.js';
import { spawnCodexAppServerChannel } from './codex-app-server-channel.js';
import { spawnStructuredChannel } from './structured-channel.js';
import { STRUCTURED_KINDS, readBillingPosture, readMessageBlocks, readRateLimitFacts } from './structured-stream.js';
import { agentSessionsAvailability } from './availability.js';
import { buildCapabilityGrant, fullAccessDisclosureLines } from './capability-grant.js';
import {
  bindAndEnableInput,
  buildResumeArgs,
  captureVendorConversationId,
  createAgentSession,
  endSessionProcess,
  evaluateLaunchAdmission,
  readAgentSession,
  reconcileAgentSessionProcesses,
  recordEpochObservedDead,
  recordVendorConversationCapture,
  reserveSessionLaunch,
  vendorResumeSupportFor,
} from './session-manager.js';
import { blockInputEpoch, mintSupervisorInstanceId } from './input-fence.js';
import { BILLING_SOURCES, SURFACE_KINDS, describeSurface, persistentSessionChrome } from './session-identity.js';
import {
  CAPTURE_ADMISSION, evaluateRunnerCaptureAdmission, runnerCredentialPath, createCaptureAuthMonitor,
} from './auth-boundary.js';
import { appendSessionEvent, beginRecording, captureSnapshot, invalidatePendingSnapshots, stopRecording } from './transcript-store.js';
import { createPtyScreenMirror } from '../pty-screen-mirror.js';
import { createSessionControls, measuredContextForEvent, updateSessionControls } from './session-controls.js';
import { recordSessionResultUsage } from '../swarm-meter.js';
import { getSwarmRuntime } from '../swarm-runtime.js';
import { loadAgentSessionsSettings } from './handoff-protocol-settings.js';

const require = createRequire(import.meta.url);

function sessionOrbitMcpConnectorName(workspaceRoot) {
  // The connector name is a CLI-visible part of the tool spelling. Read the
  // session's project MCP configuration rather than assuming that every machine
  // calls Orbit "orbit".
  try {
    const configPath = path.join(String(workspaceRoot || ''), '.mcp.json');
    if (!existsSync(configPath)) return null;
    const value = JSON.parse(readFileSync(configPath, 'utf8'));
    const servers = value?.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return null;
    const found = Object.entries(servers).find(([, server]) => server && typeof server === 'object'
      && /\/mcp-v2\/?$/i.test(String(server.url || ''))
      && /^Bearer\s+\S+/.test(String(server.headers?.Authorization || '')));
    return found ? found[0] : null;
  } catch {
    return null;
  }
}

function canAlwaysAllowOrbitTool(record, toolName) {
  if (record.agentId !== 'claude' && record.agentId !== 'claude-code') return false;
  if (!record.configDir || !record.orbitMcpConnectorName) return false;
  const expected = `mcp__${record.orbitMcpConnectorName}__`;
  if (!String(toolName || '').startsWith(expected)) return false;
  const orbitTool = String(toolName).slice(expected.length);
  if (!orbitTool.startsWith('orbit_')) return false;
  // Writes are eligible unless their action is intrinsically destructive or
  // externally effectful. This keeps queueing a prompt removable per-tool while
  // never offering a standing rule for deletion, shell execution, queue bypass,
  // notification, deployment, or environment mutation.
  if (!MCP_WRITE_TOOL_NAMES.has(orbitTool)) return true;
  return !/(?:delete|exec|bypass.queue|(?:send|notify)$|deploy|(?:^|_)write(?:_|$)|(?:^|_)set_env|(?:^|_)env_set|sync_env)/i.test(orbitTool);
}

// ── Recording wiring (spec amendment 001, invariant I2b) ─────
//
// WHAT THIS SECTION IS AND IS NOT. This is where a live Session actually starts
// writing to the canonical event stream — the transcript store, snapshots, search
// and titles were all built and tested against a database directly, but until this
// module calls them nothing a Session does ever reaches that store. Two hard limits
// on what gets fed in, both enforced structurally rather than left as discipline:
//
//   1. ONLY while `record.recording` is true. That flag is set exactly once, at
//      launch, from `evaluateCaptureAdmission()` — a content-free stat of the
//      isolated CLI's credential file — and only ever moves false thereafter (on
//      auth loss or a manual Stop Recording). It never turns true mid-Session: an
//      authentication flow happens, by construction, while unauthenticated, so a
//      Session that started unauthenticated must never gain capture later within
//      the same epoch. See auth-boundary.js's `evaluateCaptureAdmission` header for
//      the full reasoning; this module only consumes its verdict.
//
//   2. NEVER raw streaming input. Section 7.1 of the spec is explicit that the
//      canonical stream "does not contain raw key frames, raw paste payloads,
//      clipboard payloads, terminal-protocol reply bytes, vendor auth content, or
//      private-input payloads" — and input-fence.js's own header states the
//      streaming lane leaves "no durable trace of a keystroke anywhere" as a
//      DELIBERATE absence, not an oversight. The only user-authored content the
//      canonical stream may ever hold is a certified Composer Send, which this
//      checkout has no adapter to certify (`inputMode` never reaches
//      `COMPOSER_READY` here) — so `attachViewer`'s raw `frame.type === 'input'`
//      path below is untouched by this section on purpose. Wiring a composer
//      lane through `submitComposerFrame` with `SESSION_EVENT_PROVENANCE.
//      user_composer` is future work for whenever a certified adapter exists; doing
//      it against raw keys instead would be exactly the I9 violation the spec calls
//      out by name.
function authPollIntervalMsFromEnv() {
  const raw = Number(process.env.ORBIT_AGENT_SESSION_AUTH_POLL_INTERVAL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 15_000; // rotating refresh tokens invalidate several times/day, not per second
}

function snapshotIntervalMsFromEnv() {
  const raw = Number(process.env.ORBIT_AGENT_SESSION_SNAPSHOT_INTERVAL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 45_000;
}

/**
 * The credential file the child will actually consult.
 *
 * WAS `path.join(configDir, '.credentials.json')` for every runner. That name is
 * Claude's; Codex, Grok and OpenCode keep theirs in `auth.json`, so the old helper
 * stat-ed a path that cannot exist for three of the five — and AGY has no credential
 * file at all. `runnerCredentialPath` asks
 * auth-boundary.js's recorded per-runner signal instead, and returns null rather than
 * a guess when the runner keeps no file.
 */
function credentialPathFor(agentId, configDir) {
  return runnerCredentialPath(agentId, configDir);
}

function clearRecordingTimers(record) {
  if (record.authPollTimer) { clearInterval(record.authPollTimer); record.authPollTimer = null; }
  if (record.snapshotTimer) { clearInterval(record.snapshotTimer); record.snapshotTimer = null; }
}

/**
 * Tear down everything a live record holds that outlives the JS reference to it:
 * its capture timers, its screen mirror, and — when `killChild` is true — the real
 * child process itself. Used by both `endAgentSession` (which kills the child
 * through its own DB-aware `terminateExact` path first, so it passes
 * `killChild: false` here to avoid signalling twice) and `_resetRuntimeForTests`
 * (which has no `db` handle to go through that path at all, so it passes
 * `killChild: true` and this is the ONLY place that ever kills that child).
 *
 * GAP FOUND 2026-08-31: before this helper existed, `_resetRuntimeForTests` was
 * exactly `live.clear()` — it dropped the Map entry but never touched the record
 * itself. A record that was still live at that point (a real node-pty child from a
 * test that threw, or was simply still running, before reaching its own
 * `endAgentSession` call) kept its `authPollTimer`/`snapshotTimer` firing and its
 * real OS child process running for the rest of that test file's process
 * lifetime — `live.delete`/`live.clear` only ever removed the Map's reference,
 * never the resources the record was holding open. Losing the Map entry also means
 * a later `endAgentSession(db, sessionId)` call for that same session returns
 * `{ ok: false, reason: 'session-not-found' }` and skips its own cleanup entirely
 * (see its `if (!record) return ...` guard below), so nothing else in this module
 * would ever kill that child either.
 */
function hardTeardownRecord(record, { killChild = false } = {}) {
  if (!record) return;
  clearRecordingTimers(record);
  try { record.mirror?.dispose(); } catch { /* mirror teardown never affects the process */ }
  record.mirror = null;
  if (killChild) {
    try { record.child?.kill?.(); } catch { /* the child may already be gone */ }
  }
  record.endedAt = record.endedAt || new Date().toISOString();
}

/**
 * The single path that ever moves a Session OUT of 'recording'. Both callers (auth
 * loss and manual Stop Recording) share it so the ordering contract is enforced in
 * one place: transcript-store.js's `invalidatePendingSnapshots` header requires
 * invalidation to happen BEFORE the broker commits the irreversible capture-stop
 * marker, so that call comes first, synchronously, with nothing awaited in between.
 */
function closeCapture(db, record, reason) {
  if (!record.recording) return; // nothing was ever admitted; nothing to close
  invalidatePendingSnapshots(db, { sessionId: record.sessionId, epochId: record.epochId, reason: `capture-stop:${reason}` });
  record.broker.stopCapture(reason);
  stopRecording(db, record.sessionId, { reason });
  record.recording = false;
  record.transcriptState = 'capture_stopped';
  clearRecordingTimers(record);
  try { record.mirror?.dispose(); } catch { /* mirror teardown never affects the PTY */ }
  record.mirror = null;
  // stopCapture() moves the broker to `private_input` or `raw`. The composer is gone
  // from this moment on, so the viewer is told at the moment it happens rather than
  // discovering it when a keystroke is refused.
  broadcastInputMode(record);
}

/**
 * The natural PTY exit authority transition (#7688).
 *
 * Before this, the natural `child.onExit` callback recorded `endedAt`, tore down the
 * capture machinery and broadcast `exit`, but left the broker believing its process
 * was still running and the durable input fence still open. A late viewer frame could
 * therefore reach the PTY write callback on a process that no longer existed. The
 * structured channel's exit path and the intentional end path (`endSessionProcess`)
 * already perform the authority transition; this is the missing PTY natural-exit half.
 *
 * IDEMPOTENT BY A RECORD FLAG, deliberately not by `endedAt`: `attachViewer`'s
 * liveness probe delegates here when it finds a dead process that never reported
 * an exit. Repeated callbacks skip retirement. Intentional End owns its terminal
 * notice, so a callback during/after that operation does not publish another one.
 */
function retireExitedPtyProcess(record, { exitCode = null, signal = null, reason = 'process-exited' } = {}) {
  if (!record || record.processExitRetired) return { ok: true, alreadyRetired: true };
  record.processExitRetired = true;
  record.endedAt = record.endedAt || new Date().toISOString();
  // The process is gone, so nothing can be delivered to it any more. `setProcessState`
  // also withdraws reply authority and supersedes every open ask on the message channel.
  try { record.broker?.setProcessState('exited'); } catch { /* teardown continues */ }
  // Revoke input through the same durable fence every other revocation uses:
  // `epochBlocked` immediately in memory, and `input_blocked` with reason
  // `process-exited` on disk. `blockEpoch` no-ops once blocked, so this is safe when an
  // intentional end already revoked input, and the durable UPDATE only touches a fence
  // still `open`/`capture_stopped` — it can never reopen or downgrade an ended epoch.
  try { record.broker?.revokeInput('process-exited'); } catch { /* already blocked */ }
  clearRecordingTimers(record);
  try { record.mirror?.dispose(); } catch { /* mirror teardown never affects the exited process */ }
  record.mirror = null;
  record.leaseHolder = null;
  try { record.broker?.transferLease(`lease:retired:${randomUUID()}`); } catch { /* already retired */ }
  if (record.db) recordEpochObservedDead(record.db, { sessionId: record.sessionId, epochId: record.epochId, reason });
  broadcastLease(record);
  broadcastInputMode(record);
  if (!record.endInProgress) broadcast(record, { type: 'exit', exitCode, signal, reason, newSessionRequired: true });
  return { ok: true, alreadyRetired: false };
}

// A snapshot is a best-effort convenience (see the header below) — it must never
// be allowed to hang the caller forever if the mirror's underlying xterm instance
// ever fails to settle a write/serialize callback. This bounds it defensively:
// exceeding it just means a missed snapshot, same as any other snapshot failure.
const SNAPSHOT_SERIALIZE_TIMEOUT_MS = 5_000;

function withTimeout(promise, ms, reason) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(reason)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Capture one terminal snapshot from the record's live mirror, if it has one.
 * Best-effort and silent on failure — a missed snapshot degrades a future reattach
 * to READ_ONLY instead of RECORDED_RESTART, it never affects the running Session.
 */
async function takeSnapshotIfPossible(db, record, contentKey) {
  if (!record.recording || !record.mirror || record.endedAt) return;
  try {
    const result = await captureSnapshot(db, {
      sessionId: record.sessionId,
      epochId: record.epochId,
      // Bounded so a mirror whose xterm instance never settles a pending write or
      // serialize callback (see pty-screen-mirror.js) degrades to a missed
      // snapshot instead of hanging this call — and everything awaiting it —
      // forever. No production code path currently awaits this synchronously with
      // the Session's own liveness, but a test calling `_captureSnapshotNowForTests`
      // does, and an unbounded await there is exactly the "no unbounded await"
      // failure mode this module must not have.
      serializeEmulator: () => withTimeout(record.mirror.snapshot(), SNAPSHOT_SERIALIZE_TIMEOUT_MS, 'snapshot-serialize-timed-out'),
      sourceSequence: record.lastEventSequence,
      captureGeneration: record.broker.state.captureGeneration,
      terminalSchemaRevision: 'xterm-headless-serialize-v1',
    }, contentKey);
    if (result.ok) record.lastSnapshotId = result.snapshotId;
  } catch { /* best-effort; a snapshot failure must never affect the live Session */ }
}

// Bounded replay so a reconnecting viewer sees recent screen state. This is a
// VIEWER convenience held in memory, never a transcript — nothing here is persisted,
// and it is dropped when the Session ends.
const VIEWER_REPLAY_BYTES = 256 * 1024;

/** sessionId -> live runtime record. Module-scoped: one runtime per server process. */
const live = new Map();

// ── Idle policy + concurrent-session cap ─────────────────────
// GAP #1 (2026-08-31 audit pass): before this, every Session ever opened kept a
// live PTY and a real CLI child alive for as long as the Orbit server process
// lived, with no cap on how many could run at once. Both thresholds are
// configurable through the environment rather than hardcoded, because "how
// long is idle" and "how many is too many" are operational judgment calls, not
// facts about the code — a machine running one huge project session needs a
// different answer than a machine fanning out several small ones.
//
// IDLE MEANS NO INPUT AND NO OUTPUT, NOT WALL-CLOCK SINCE START. A Session
// running a long unattended build (or waiting on a slow tool call) is not
// idle just because a human has not typed in a while, so `lastActivityAt` is
// bumped by BOTH directions of traffic: PTY output in the `child.onData`
// handler below, and successfully-written input in `attachViewer`'s input
// frame handler. A Session nobody is watching and that is producing no output
// of its own IS idle, and that is exactly the case this exists to reap.
const DEFAULT_MAX_CONCURRENT_SESSIONS = 4;
const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 60 * 1000; // 1 minute

function idleTimeoutMsFromEnv() {
  const rawValue = process.env.ORBIT_AGENT_SESSION_IDLE_TIMEOUT_MS;
  if (rawValue == null || String(rawValue).trim() === '') return null;
  const raw = Number(rawValue);
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

function maxConcurrentSessionsFromEnv() {
  const raw = Number(process.env.ORBIT_AGENT_SESSION_MAX_CONCURRENT);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_MAX_CONCURRENT_SESSIONS;
}

/**
 * Pure decision function: which of the given runtime records are idle right
 * now. Takes `records` as an explicit argument (rather than reading the
 * module-scoped `live` map itself) specifically so it is testable without a
 * PTY, a database, or the module's mutable state — a test can hand it a plain
 * array of `{sessionId, endedAt, lastActivityAt}` objects.
 */
export function computeIdleSessionIds(records, { now = Date.now(), idleTimeoutMs } = {}) {
  const threshold = idleTimeoutMs === undefined ? idleTimeoutMsFromEnv() : Number(idleTimeoutMs);
  if (!Number.isFinite(threshold) || threshold <= 0) return [];
  const idle = [];
  for (const record of records || []) {
    if (!record || record.endedAt || record.swarmId) continue; // swarms own their member lifetimes
    if (record.reviewSessionId && record.readReviewState
      && ['awaiting_user_decision', 'awaiting_prompt_approval', 'format_error'].includes(record.readReviewState())) continue;
    const last = Number(record.lastActivityAt) || 0;
    if (Number(now) - last >= threshold) idle.push(record.sessionId);
  }
  return idle;
}

function hasPendingPermissionAsk(record) {
  try {
    return typeof record?.broker?.listPending === 'function' && record.broker.listPending().length > 0;
  } catch {
    return true;
  }
}

function isReviewProtected(record) {
  return Boolean(record?.reviewSessionId && record?.readReviewState
    && ['awaiting_user_decision', 'awaiting_prompt_approval', 'format_error'].includes(record.readReviewState()));
}

/**
 * Pure slot-pressure selection. A Session must have been quiet for at least one
 * sweep interval, have no pending permission ask, and not be in a retained-review
 * state before it can be yielded. Among eligible Sessions, oldest activity wins.
 */
export function selectIdleSessionId(records, { now = Date.now(), idleIntervalMs = DEFAULT_IDLE_SWEEP_INTERVAL_MS } = {}) {
  const interval = Number(idleIntervalMs);
  if (!Number.isFinite(interval) || interval <= 0) return null;
  const cutoff = Number(now) - interval;
  let selected = null;
  let selectedLastActivity = Infinity;
  for (const record of records || []) {
    if (!record || record.endedAt || record.endInProgress || record.swarmId || hasPendingPermissionAsk(record) || isReviewProtected(record)) continue;
    const lastActivity = Number(record.lastActivityAt) || 0;
    if (lastActivity > cutoff) continue;
    if (lastActivity < selectedLastActivity) {
      selected = record;
      selectedLastActivity = lastActivity;
    }
  }
  return selected?.sessionId || null;
}

function liveRecords() {
  return [...live.values()].filter(record => record && !record.endedAt && !record.endInProgress);
}

function concurrentSessionCapacityRefusal(limit) {
  return {
    ok: false,
    refused: true,
    reason: 'concurrent-session-cap',
    message: `Orbit allows at most ${limit} Agent Session${limit === 1 ? '' : 's'} running at once. End an existing Session before starting another.`,
    limit,
  };
}

// Launches arrive from both the local route and the retained-review coordinator.
// Serialize the preflight so two launches cannot both observe the cap and yield the
// same Session (or both exceed it) while their asynchronous end paths overlap.
let slotYieldQueue = Promise.resolve();

/** Yield one quiet Session when a new launch needs the concurrent-session slot. */
export async function ensureAgentSessionSlot(db, { now = Date.now(), intervalMs = DEFAULT_IDLE_SWEEP_INTERVAL_MS } = {}) {
  let release;
  const previous = slotYieldQueue;
  slotYieldQueue = new Promise(resolve => { release = resolve; });
  await previous;
  try {
    const limit = maxConcurrentSessionsFromEnv();
    const records = liveRecords();
    if (records.length < limit) return { ok: true, yielded: null, limit };

    const sessionId = selectIdleSessionId(records, { now, idleIntervalMs: intervalMs });
    if (!sessionId) return concurrentSessionCapacityRefusal(limit);
    const record = live.get(sessionId);
    const idleForMs = Math.max(0, Number(now) - (Number(record?.lastActivityAt) || 0));
    const sessionLabel = String(record?.projectName || record?.projectId || sessionId);
    const ended = await endAgentSession(db, sessionId, {
      reason: 'slot-yield',
      idleForMs,
      sessionLabel,
    });
    if (!ended.ok) return concurrentSessionCapacityRefusal(limit);
    return {
      ok: true,
      limit,
      yielded: { sessionId, sessionLabel, idleForMs },
    };
  } finally {
    release();
  }
}

/**
 * Run one idle sweep against the live runtime and end every idle Session
 * CLEANLY through the same `endAgentSession` path a user-requested end uses —
 * never a bare process kill. The reason is always recorded and always
 * `'idle-timeout'`, so a user (or a future audit) can tell an idle reap apart
 * from every other way a Session ends; see endAgentSession's broadcast, which
 * now carries `reason` for exactly this.
 */
export async function sweepIdleSessions(db, { now = Date.now(), idleTimeoutMs } = {}) {
  const idleIds = computeIdleSessionIds([...live.values()], { now, idleTimeoutMs });
  const configuredTimeout = idleTimeoutMs === undefined ? idleTimeoutMsFromEnv() : Number(idleTimeoutMs);
  const ended = [];
  for (const sessionId of idleIds) {
    try {
      const record = live.get(sessionId);
      const idleForMs = Math.max(0, Number(now) - (Number(record?.lastActivityAt) || 0));
      // eslint-disable-next-line no-await-in-loop
      const result = await endAgentSession(db, sessionId, {
        reason: 'idle-timeout', idleTimeoutMs: configuredTimeout, idleForMs,
      });
      ended.push({ sessionId, ok: result?.ok === true });
    } catch (error) {
      ended.push({ sessionId, ok: false, error: error?.message || 'idle-sweep-end-failed' });
    }
  }
  return { ok: true, ended };
}

export function isLiveOwnedAgentSession({ sessionId, epoch = null } = {}) {
  const record = live.get(String(sessionId || ''));
  if (!record || record.endedAt) return false;
  if (epoch?.pid != null && record.child?.pid != null && Number(epoch.pid) !== Number(record.child.pid)) return false;
  return probeSessionLiveness(record).alive;
}

export async function sweepAgentSessionProcesses(db, { now = new Date() } = {}) {
  return reconcileAgentSessionProcesses(db, {
    now,
    isLiveOwnedProcess: ({ session, epoch }) => isLiveOwnedAgentSession({ sessionId: session?.session_id, epoch }),
  });
}

/**
 * Start the periodic idle sweep. Returns a handle with `.stop()`.
 *
 * `.unref()` is deliberate: a background reaper must never be the reason the
 * Orbit server process fails to exit, and every test in this suite that does
 * not explicitly call `.stop()` must not be left with a dangling timer either.
 *
 * The Agent Sessions route host calls this once during server startup. The
 * first pass reconciles durable process ownership before the periodic idle
 * reaper begins, and each later pass repeats that reconciliation.
 */
export function startIdleSweep(db, { intervalMs = DEFAULT_IDLE_SWEEP_INTERVAL_MS, idleTimeoutMs, onSweep = null } = {}) {
  const configuredTimeout = idleTimeoutMs === undefined ? idleTimeoutMsFromEnv() : Number(idleTimeoutMs);
  void sweepAgentSessionProcesses(db).catch(() => {});
  const handle = setInterval(() => {
    Promise.resolve().then(() => onSweep?.()).catch(() => {});
    sweepAgentSessionProcesses(db).catch(() => {});
    if (Number.isFinite(configuredTimeout) && configuredTimeout > 0) sweepIdleSessions(db, { idleTimeoutMs: configuredTimeout }).catch(() => {});
  }, Math.max(1000, Number(intervalMs) || DEFAULT_IDLE_SWEEP_INTERVAL_MS));
  handle.unref?.();
  return { stop: () => clearInterval(handle) };
}

// ── Liveness probe (gap #2) ───────────────────────────────────
// A Session record surviving in the `live` map is NOT proof its process still
// exists: node-pty's `onExit` sets `record.endedAt` but nothing previously
// removed the record from `live` or told a reattaching viewer, so a process
// that died hours ago — including from something entirely outside Orbit, like
// the vendor's own remote-worker contention closing it — could be presented to
// a reconnecting viewer as an ordinary live Session, right up until the first
// keystroke revealed otherwise. This is the labelling step the handoff asks
// for: a probe run at reattach time, whose result is surfaced to the viewer
// rather than assumed.
//
// WHAT THIS DOES AND DOES NOT PROVE. `process.kill(pid, 0)` (no signal sent,
// just existence-checked) proves the OS process still exists. It does NOT
// prove the vendor's remote session or auth is still valid — no local signal
// can prove that; only the CLI's own next response can, and this module does
// not parse the CLI's output. `verified` on the result names exactly this
// boundary so a caller can never mistake "the process exists" for "the
// conversation is usable."
export function probeSessionLiveness(record, { killFn = process.kill } = {}) {
  if (!record) return { alive: false, verified: 'session-absent', reason: 'session-not-found' };
  if (record.endedAt) return { alive: false, verified: 'recorded-ended', reason: 'process-already-ended' };
  const pid = record.child?.pid;
  if (!pid) {
    if (record.broker) retireExitedPtyProcess(record, { reason: 'observed-dead-no-process' });
    return { alive: false, verified: 'no-process-handle', reason: 'no-process' };
  }
  try {
    killFn(pid, 0);
    return { alive: true, verified: 'os-process-liveness-only', reason: 'process-signal-0-ok' };
  } catch (error) {
    if (record.broker) retireExitedPtyProcess(record, { reason: 'observed-dead-on-reattach' });
    return { alive: false, verified: 'os-process-liveness-only', reason: `process-not-found:${error?.code || 'unknown'}` };
  }
}

function loadPty() {
  try {
    return { ok: true, pty: require('node-pty') };
  } catch (error) {
    return { ok: false, reason: `node-pty-unavailable:${error?.message || 'load failed'}` };
  }
}

// ── The two channels a Session can run on ─────────────────────
//
// `pty` is the original: a real terminal, raw bytes both ways, governed by
// `input-broker.js`. It stays regardless of what structured mode becomes, because most
// runners have no structured protocol at all and because a terminal is the honest
// fallback when a protocol is not measured.
//
// `structured` is the mode audit-017 measured: no terminal anywhere in the process
// tree, a bidirectional NDJSON conversation over stdio, governed by
// `message-broker.js`. It is what the design's conversation surface renders from.
//
// The two are never mixed inside one epoch. A byte written into a JSON stdin does not
// degrade gracefully — it corrupts the protocol framing for the remainder of the
// Session — so `attachViewer` refuses raw input on a structured Session rather than
// forwarding it, and `submitStreamingFrame` simply does not exist on the message broker.
export const CHANNEL_MODES = Object.freeze({ PTY: 'pty', STRUCTURED: 'structured' });

function pushReplay(record, chunk) {
  record.replay.push(chunk);
  record.replayBytes += Buffer.byteLength(chunk);
  while (record.replayBytes > VIEWER_REPLAY_BYTES && record.replay.length > 1) {
    record.replayBytes -= Buffer.byteLength(record.replay.shift());
  }
}

function broadcast(record, frame) {
  const payload = JSON.stringify(frame);
  for (const viewer of record.viewers) {
    try {
      if (viewer.socket.readyState === 1) viewer.socket.send(payload);
    } catch { /* a dead viewer is dropped on its own close event */ }
  }
}

const FORBIDDEN_CLIENT_STRUCTURE_FIELDS = Object.freeze([
  'frameId', 'sequence', 'seq', 'epoch', 'epochId', 'lease', 'leaseId', 'authorityGeneration',
]);

function currentLeaseViewer(record) {
  if (!record.leaseHolder) return null;
  return [...record.viewers].find(viewer => viewer.id === record.leaseHolder) || null;
}

function leaseLabel(viewer) {
  return viewer?.kind === 'mobile' ? 'Your phone' : 'Desktop';
}

function leaseFrameFor(record, viewer) {
  const holder = currentLeaseViewer(record);
  return {
    type: 'lease',
    hasLease: Boolean(holder && holder.id === viewer.id),
    holder: holder ? { kind: holder.kind, label: leaseLabel(holder) } : null,
    readOnly: Boolean(holder && holder.id !== viewer.id),
    // #7927b — how many viewers are attached, this one included. A window renders its
    // "also open elsewhere" line only when this is above one; it is a count, never an
    // identity, so no viewer learns anything about another beyond that it exists.
    viewers: record.viewers.size,
  };
}

/**
 * The broker's own `inputMode` (input-broker.js INPUT_MODES), pushed to every viewer.
 *
 * The renderer has six designed input surfaces and, until #7052, could read none of
 * them: it inferred three blocking gates from conversation state instead, which meant
 * `raw`, `private_input` and `auth_blocked` degraded into the wrong copy. This is the
 * ONLY thing that crosses: a closed-enum string this module owns. No generation, no
 * lease id, no frame id — the renderer stays an untrusted surface.
 */
function currentInputMode(record) {
  try { return record?.broker?.state?.inputMode || null; } catch { return null; }
}

function broadcastInputMode(record) {
  const inputMode = currentInputMode(record);
  if (!inputMode) return;
  broadcast(record, { type: 'input-mode', inputMode });
}

function broadcastLease(record) {
  for (const viewer of record.viewers) {
    try {
      if (viewer.socket.readyState === 1) viewer.socket.send(JSON.stringify(leaseFrameFor(record, viewer)));
    } catch { /* a dead viewer is dropped on its own close event */ }
  }
}

function refuseViewerAction(socket, viewer, type, reason) {
  console.warn(`[agent-sessions] viewer action refused kind=${viewer.kind} type=${type} reason=${reason}`);
  try { socket.send(JSON.stringify({ type: `${type}-refused`, reason })); } catch { /* viewer is going away */ }
}

/**
 * Who is actually paying for this Session.
 *
 * THE CLAIM THIS REPLACES. Every Agent Session surface carries "Runs on your own Claude
 * subscription and counts against your plan limits." Until now that was HARDCODED —
 * asserted at launch, never checked. A single inherited environment variable
 * (`ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, a Bedrock switch) would have made it false
 * with nothing in Orbit noticing. `recordedLaunchEnvironment` now strips those, but
 * stripping is a precaution and a precaution is not a measurement.
 *
 * Structured mode can do better than a precaution: the agent's own `system:init` reports
 * `apiKeySource`, and audit-017 §2.2 established that `none` plus a `five_hour` window is
 * what a subscription session looks like. So the claim becomes a reading.
 *
 * UNKNOWN is the honest starting state, not a failure. Before `system:init` arrives Orbit
 * genuinely does not know, and the vocabulary already has copy for exactly that
 * ("Billing source not established for this Session."). A surface that claimed the
 * subscription one second early would be guessing.
 *
 * The PTY channel is left on the recorded default, because it has no such signal to read
 * and the recorded axis is what stands behind it there. That asymmetry is deliberate:
 * measure where you can, and say so where you cannot.
 */
function resolveBillingSource(record) {
  if (record.agentId === REVIEW_API_RUNNER && record.reviewSessionId) return BILLING_SOURCES.USER_VENDOR_API_KEY;
  if (record.nativeReview && record.agentId === 'codex' && record.agentInit?.reviewAuth === 'chatgpt') return BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION;
  if (record.channelMode !== CHANNEL_MODES.STRUCTURED) return BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION;
  const apiKeySource = record.agentInit?.apiKeySource ?? null;
  if (apiKeySource == null) return BILLING_SOURCES.UNKNOWN;
  const posture = readBillingPosture(record.agentInit, record.rateLimitEvent);
  if (posture.readsAsSubscription) return BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION;
  // The agent named a key source other than "none". Whatever it is, it is not the plan,
  // and saying "your subscription" here would be the confident lie the rules forbid.
  if (apiKeySource !== 'none') return BILLING_SOURCES.USER_VENDOR_API_KEY;
  // `none`, but no five-hour window seen yet. Still genuinely unknown.
  return BILLING_SOURCES.UNKNOWN;
}

// Repeat only a model the agent reported. Claude Code has used several init
// envelope shapes, so unknown shapes remain unknown instead of echoing the request.
function reportedModelFromInit(event) {
  const candidates = [event?.model, event?.modelId, event?.model_id,
    event?.message?.model, event?.message?.modelId, event?.message?.model_id];
  for (const candidate of candidates) {
    const value = candidate && typeof candidate === 'object'
      ? (candidate.id ?? candidate.name ?? candidate.display_name)
      : candidate;
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/**
 * Drop every form of a model selection from an argument vector.
 *
 * Both forms, because the route composes one and a caller may supply the other, and a
 * half-stripped vector would leave a bare model id sitting where a subcommand's own
 * positional argument is read.
 */
function withoutModelFlags(args) {
  const source = Array.isArray(args) ? args : [];
  const kept = [];
  for (let index = 0; index < source.length; index += 1) {
    const value = String(source[index]);
    if (value === '--model') { index += 1; continue; }
    if (value.startsWith('--model=')) continue;
    kept.push(source[index]);
  }
  return kept;
}

function hasPermissionModeFlag(args) {
  return Array.isArray(args) && args.some(arg => {
    const value = String(arg);
    return value === '--permission-mode' || value.startsWith('--permission-mode=')
      || value === '--dangerously-skip-permissions';
  });
}

function hasModelFlag(args) {
  return Array.isArray(args) && args.some(arg => {
    const value = String(arg);
    return value === '--model' || value.startsWith('--model=');
  });
}

/**
 * Handle one classified event from a structured Session's agent.
 *
 * THE ONE THING THIS FUNCTION MUST GET RIGHT. A permission ask is broadcast from
 * ORBIT'S RECORD of it — the frozen object `permission-broker.js` built when the ask
 * was registered — and the raw `control_request` is deliberately NOT also sent to
 * viewers. If both were on the wire, a renderer could build its approval card from
 * the raw one, and the register's guarantee that the approved input is the displayed
 * input would be true of an object nobody looked at. One shape reaches the UI, and it
 * is the same shape the answer is built from.
 *
 * Everything else here is agent-controlled content being carried, not believed.
 */
function handleStructuredEvent(db, record, decoded, contentKey) {
  record.lastActivityAt = Date.now();

  // These facts exist only on structured assistant messages. Terminal Sessions keep
  // this null rather than receiving invented values from a byte stream.
  if (decoded.kind === STRUCTURED_KINDS.ASSISTANT) {
    const controls = updateSessionControls(record.sessionControls, decoded.event);
    if (controls !== record.sessionControls) {
      record.sessionControls = controls;
      broadcast(record, { type: 'chrome', chrome: sessionChrome(record.sessionId) });
    }
  }

  if (decoded.kind === STRUCTURED_KINDS.PERMISSION_ASK) {
    const registered = record.broker.registerPermissionAsk(decoded.event);
    if (registered.ok) {
      // Orbit has no permission policy: it never answers on the human's behalf, so there
      // is no auto-approval path here at all. The ask goes to the surface and waits for a
      // person. If a user wants to be asked less often, that belongs in the agent's own
      // configuration, where the agent honours it and Orbit simply receives fewer asks.
      broadcast(record, {
        type: 'permission-ask',
        ask: { ...registered.ask, alwaysAllowEligible: canAlwaysAllowOrbitTool(record, registered.ask.toolName) },
      });
    } else {
      // A duplicate or malformed ask is a real condition worth showing, because the
      // agent is now waiting for an answer that Orbit will never let anyone give.
      broadcast(record, { type: 'permission-ask-refused', reason: registered.reason });
    }
    return;
  }

  if (decoded.kind === STRUCTURED_KINDS.INIT) {
    // The agent's own account of what it is. Untrusted like everything else on this
    // stream — it is READ to decide what Orbit may claim, never to grant anything.
    record.agentInit = decoded.event;
    const resolved = resolveBillingSource(record);
    const previousModel = record.reportedModel;
    record.reportedModel = reportedModelFromInit(decoded.event);
    if (resolved !== record.billingSource || previousModel !== record.reportedModel) {
      record.billingSource = resolved;
      broadcast(record, { type: 'chrome', chrome: sessionChrome(record.sessionId) });
    }
  }

  if (decoded.kind === STRUCTURED_KINDS.RATE_LIMIT) {
    // audit-017 section 2.2 named this a state the UI must explain, and until now nothing
    // carried it. The facts are lifted out and put on the wire; no sentence is composed
    // here. STRINGS.md supplies no copy for this state, and inventing normative copy in
    // the backend is how a surface ends up saying something the design never approved.
    //
    // Two rules ride on this data and belong to whoever renders it. Never speculate about
    // when the block will lift — `resetsAt` is whatever the AGENT said, displayed and
    // never relied on. And never imply the user caused it.
    const facts = readRateLimitFacts(decoded.event);
    if (facts) {
      record.rateLimit = facts;
      record.rateLimitEvent = decoded.event;
      // The five-hour window is the second of the two signals the subscription claim
      // needs, so a limit event can be what settles who is paying.
      const resolved = resolveBillingSource(record);
      if (resolved !== record.billingSource) record.billingSource = resolved;
      broadcast(record, { type: 'rate-limit', rateLimit: facts });
      // A limit that has stopped being `allowed` is the case worth being loud about: on
      // this account `overageStatus: "rejected"` means the plan window REFUSES rather
      // than silently spending money, which is the reassuring half of an otherwise
      // alarming state and must not be lost.
      if (facts.status && facts.status !== 'allowed') {
        broadcast(record, { type: 'chrome', chrome: sessionChrome(record.sessionId) });
      }
    }
  }

  if (decoded.kind === STRUCTURED_KINDS.CONTROL_ACK) {
    // The agent answering a control_request ORBIT sent — today only an interrupt. The
    // id is matched against the one Orbit minted, so an agent cannot clear an interrupt
    // Orbit never sent.
    const settled = record.broker.settleInterrupt(decoded.acknowledgedRequestId);
    if (settled.ok) broadcast(record, { type: 'interrupt-acknowledged' });
  }

  if (decoded.kind === STRUCTURED_KINDS.RESULT) {
    recordSessionResultUsage(record.sessionId, decoded.event);
    record.turnState = 'idle';
    // The turn is over. Any ask still open belongs to a world that has moved on, and
    // superseding bumps the register's generation so a late answer cannot land in the
    // next turn against a different tool call.
    record.broker.supersedePermissionAsks('turn-ended');
    // Whatever an in-flight interrupt was aimed at has finished one way or the other.
    record.broker.clearOutstandingInterrupt();

    // #7219a — the ONLY place the handoff trigger is evaluated. RESULT is Orbit's
    // between-turns signal: no tool is running and no permission ask can still be open
    // (supersedePermissionAsks just cleared it above), so a modal offered here can never
    // land mid-turn. `handoffWriteInProgress` additionally guards the trigger while
    // Orbit's own governed handoff-write message is in flight, so a handoff cannot offer
    // to hand off itself.
    if (!record.handoffWriteInProgress) {
      const meter = computeContextMeter(record.sessionControls, { structured: record.channelMode === CHANNEL_MODES.STRUCTURED });
      const evaluated = evaluateHandoffTrigger(record.handoffTrigger, meter);
      record.handoffTrigger = evaluated.nextState;
      if (evaluated.fire) {
        broadcast(record, { type: 'handoff-trigger', pct: meter.pct, thresholdPct: evaluated.thresholdPct });
      }
    }
  }

  if (decoded.kind === STRUCTURED_KINDS.MALFORMED || decoded.kind === STRUCTURED_KINDS.OVERSIZED) {
    // No payload crosses this line. The bytes were agent-chosen and did not parse;
    // forwarding them would put unparsed agent output into Orbit's own chrome.
    broadcast(record, { type: 'agent-stream-fault', kind: decoded.kind, reason: decoded.reason });
    return;
  }

  // Content blocks are extracted HERE rather than in the renderer. The whole point of
  // structured mode is that the surface never reaches into raw agent JSON; handing it an
  // envelope and letting it dig would give back exactly the parsing problem this mode
  // exists to remove. `blocks` is structure only — nothing here names a tool card.
  const blocks = (decoded.kind === STRUCTURED_KINDS.ASSISTANT || decoded.kind === STRUCTURED_KINDS.USER)
    ? readMessageBlocks(decoded.event)
    : null;
  if (decoded.kind === STRUCTURED_KINDS.ASSISTANT) {
    const line = agentTextLine(blocks?.text);
    if (line) record.lastAgentText = line;
  }
  // A turn navigator can only colour a mark from this assistant message's measured
  // usage and a limit already established for its model. Preserve both facts on the
  // event instead of asking a renderer to reconstruct them from raw agent JSON later.
  const turnContext = decoded.kind === STRUCTURED_KINDS.ASSISTANT
    ? measuredContextForEvent(decoded.event)
    : null;
  broadcast(record, {
    type: 'agent-event', kind: decoded.kind, event: decoded.event, blocks,
    timestamp: Date.now(),
    context: turnContext,
    contextLimit: turnContext ? record.sessionControls.contextLimit : null,
  });

  // Same admission rules as PTY output: only while recording, never after the Session
  // ended, and `appendSessionEvent` re-checks transcript state and capture generation
  // inside its own transaction rather than trusting the check made here.
  if (record.recording && !record.endedAt) {
    const appended = appendSessionEvent(db, {
      sessionId: record.sessionId,
      epochId: record.epochId,
      eventKind: 'agent_structured_event',
      // The provenance vocabulary is a closed set of three, written before this mode
      // existed. 'untrusted_terminal' is the one that means "agent-controlled content,
      // never authority", which is exactly what this is; only its NAME is specific to
      // terminals. Widening the enum is a schema migration with a storage trigger, not
      // something to do in passing — recorded in audit-018 as a wart to clean up.
      provenance: 'untrusted_terminal',
      payload: { kind: decoded.kind, event: decoded.event },
      captureGeneration: record.broker.state.captureGeneration,
    }, contentKey);
    if (appended.ok) record.lastEventSequence = appended.sequence;
  }
}

/**
 * Evaluate whether a Session may start, without starting one.
 *
 * Exposed so the UI can show an honest refusal BEFORE offering a button, rather
 * than offering one that fails.
 */
export function inspectLaunchAdmission(db, { sessionId, workspaceRoot, projectMappingRevision = null }) {
  const admission = evaluateLaunchAdmission(db, {
    sessionId,
    workspaceRoot,
    projectMappingRevision,
    recordedOutcomes: RECORDED_AXES,
    // The ship switch must give the SAME answer here as at launch. A probe that says
    // "yes" while the launch path says "no" is how a UI offers a button that fails —
    // the exact bug this panel already had once.
    featureFlags: { newSessionsDisabled: !agentSessionsAvailability().available },
    implementationGates: RECORDED_IMPLEMENTATION_GATES,
  });
  // `message` is part of this function's contract with the UI: something it can put on
  // screen without inspecting it. That held while every launch was refused and every
  // message came from launchRefusalMessage(). Now that launches are admitted, the
  // underlying admission carries a structured object here and launchRefusalMessage()
  // correctly returns null, so the old `a || b` produced an OBJECT for the admitted
  // case. Nothing rendered it yet only because the panel ignores the message when it is
  // not refusing — a latent "[object Object]" waiting for the first screen that shows it.
  const refusal = launchRefusalMessage(admission.outcome);
  const message = admission.admitted
    ? `This Session may start, as ${admission.outcome?.label || 'an unlabelled preview'}.`
    : ((typeof admission.message === 'string' && admission.message)
      || refusal
      || 'Agent Sessions cannot start in this build.');

  return {
    admitted: admission.admitted,
    reason: admission.reason,
    message,
    label: admission.outcome?.label ?? null,
    blockers: admission.outcome?.failures?.rawParityFoundation ?? [],
  };
}

/**
 * #7927b — keep the launch base with the Session row, so the Changes pane can still
 * pin to it after the process ends or Orbit restarts. Commit ids and a branch name are
 * repository metadata, not transcript content, so they are stored in the clear like
 * the sidebar columns. Best-effort: a Session must not fail to start over this.
 */
function persistSessionBase(db, sessionId, baseCommit, baseBranch) {
  if (!baseCommit && !baseBranch) return;
  try {
    db.prepare('UPDATE agent_sessions SET base_commit = ?, base_branch = ? WHERE session_id = ?')
      .run(baseCommit ? String(baseCommit) : null, baseBranch ? String(baseBranch).slice(0, 255) : null, sessionId);
  } catch { /* an older schema without the columns leaves the pane on its no-base state */ }
}

/**
 * How many permission asks are waiting on a person, and what the first one names.
 * The display name is the agent's own label for the tool, carried as data.
 */
function pendingAskSummary(record) {
  let asks = [];
  try { asks = record.broker?.listPermissionAsks?.() || []; } catch { asks = []; }
  if (!asks.length) return { count: 0, first: null };
  const first = asks[0] || {};
  const label = String(first.displayName || first.toolName || '').slice(0, 120) || null;
  return { count: asks.length, first: label };
}

/** One readable line of the agent's latest prose, for the rail's idle status line. */
function agentTextLine(texts) {
  const joined = (Array.isArray(texts) ? texts : []).join(' ').replace(/\s+/g, ' ').trim();
  return joined ? joined.slice(0, 200) : null;
}

/**
 * Start a governed Session. Returns a refusal object rather than throwing when the
 * recorded outcome set does not permit a launch — a refusal is a normal product
 * state the UI must be able to explain.
 */
export function startAgentSession(db, {
  projectId,
  projectName,
  workspaceRoot,
  sessionTitle = null,
  agentId = 'claude-code',
  agentLabel = 'Claude Code',
  agentVendor = null,
  command,
  args = [],
  cols = 120,
  rows = 30,
  orbitDir,
  // Which home the runner's existing login is read from. Defaults to the operator's real
  // home, which is what every production caller wants; injectable so a fixture can build
  // the genuinely-unauthenticated state the capture invariant is about without depending
  // on whether the machine running the tests happens to be signed in.
  homeDir,
  cliVersion = null,
  profileKind = 'full_access',
  confirmationReceiptId,
  swarmLaunch = null,
  // Callers must explicitly opt in after reading the durable default at their
  // launch boundary. An omitted value is never permission to capture content.
  recordingRequested = false,
  contentKey,
  // gap #3: the vendor's own conversation id to resume, if the caller already
  // has one on hand (from readVendorConversationCapture against a prior
  // Session). Absent for an ordinary fresh launch.
  resumeVendorConversationId = null,
  // Which channel this Session runs on. See CHANNEL_MODES. Defaults to the PTY
  // channel, so every existing caller keeps exactly the behaviour it had.
  channelMode = CHANNEL_MODES.PTY,
  modelId = null,
  // Internal review coordinator only; routes never forward a client launch object.
  reviewApi = null,
  reviewNative = null,
  // #7927b — the commit and branch the workspace was on when this launch was asked
  // for, read by the route before the agent could touch anything. The Sessions
  // workspace's read-only Changes pane is pinned to them. Null when the folder is not
  // a repository or has no commit yet; the pane then says so instead of guessing.
  baseCommit = null,
  baseBranch = null,
}) {
  const apiReview = agentId === REVIEW_API_RUNNER;
  if (getSwarmRuntime()?.active() && !getSwarmRuntime().node.canLaunch(swarmLaunch)) {
    return { ok: false, refused: true, reason: 'swarm-roster-fixed', message: 'The active swarm does not authorize another Orbit session.' };
  }
  const nativeReview = Boolean(reviewNative);
  let nativeLaunch;
  if (nativeReview) {
    if (apiReview || reviewApi || channelMode !== CHANNEL_MODES.STRUCTURED || resumeVendorConversationId) return { ok: false, reason: 'native-review-configuration-invalid' };
    try { nativeLaunch = buildNativeReviewLaunch({ runnerId: agentId, model: modelId, ...reviewNative, prefixArgs: args }); }
    catch { return { ok: false, reason: 'native-review-configuration-invalid' }; }
    args = nativeLaunch.args;
    profileKind = 'project_access';
  }
  if (apiReview) {
    if (!reviewApi?.reviewSessionId || !reviewApi.apiKey || !modelId || channelMode !== CHANNEL_MODES.STRUCTURED) {
      return { ok: false, reason: 'review-api-configuration-required' };
    }
    command = process.execPath;
    args = [fileURLToPath(new URL('./review-api-worker.js', import.meta.url))];
    profileKind = 'project_access';
    agentLabel = 'Anthropic API review';
    agentVendor = 'Anthropic';
  } else if (reviewApi) {
    return { ok: false, reason: 'review-api-runner-mismatch' };
  }
  const definition = getCodingRunnerDefinition(agentId === 'claude-code' ? 'claude' : agentId);
  if (definition) {
    agentId = definition.id === 'claude' ? 'claude-code' : definition.id;
    agentLabel = definition.label;
    agentVendor = recordedSetFor(definition.id)?.vendor || agentVendor || definition.providers?.[0] || null;
  }
  const recordingWasRequested = recordingRequested === true;
  const recordingSupport = recordingSupportFor(agentId);
  recordingRequested = recordingWasRequested && recordingSupport.supported;
  // Empty and Agent default both mean "pass no --model". Substituting the
  // catalogue head here launched a different model from the one the sheet showed.
  const requestedModel = explicitLaunchModelId(modelId) || null;
  const structured = channelMode === CHANNEL_MODES.STRUCTURED;
  // The route normally composes this flag, but keep the runtime boundary complete for
  // direct callers and fixtures: an explicit model is part of the launch contract.
  const modelArgs = requestedModel && !hasModelFlag(args)
    ? [...args, '--model', requestedModel] : args;
  // Concurrent-session cap (gap #1). Checked FIRST, before recomputing the
  // outcome matrix or asking for a confirmation receipt — there is no point
  // proving eligibility, or making a human confirm Full Access, for a launch
  // that is about to be refused anyway purely on capacity.
  const maxConcurrent = maxConcurrentSessionsFromEnv();
  if (liveRecords().length >= maxConcurrent) return concurrentSessionCapacityRefusal(maxConcurrent);

  // Layer 2 of the ship switch. Redundant while the routes are unmounted, and
  // deliberately so: an in-process caller — a script, a test, a future feature that
  // forgets — must not be able to start a Session in a build that is not supposed to
  // have them. It rides on the outcome matrix's existing `newSessionsDisabled` flag
  // rather than adding a second refusal path, so the refusal is explained by the same
  // machinery that explains every other one.
  const outcome = recomputeOutcome({
    recorded: RECORDED_AXES,
    gates: RECORDED_IMPLEMENTATION_GATES,
    flags: { newSessionsDisabled: !agentSessionsAvailability().available },
  });
  if (!outcome.canLaunch) {
    return { ok: false, refused: true, reason: 'launch-refused', message: launchRefusalMessage(outcome), outcome };
  }
  if (!confirmationReceiptId) {
    // Full Access requires an explicit human confirmation before the first launch.
    return { ok: false, refused: true, reason: 'confirmation-required', message: 'This Session needs your explicit confirmation before it can start.' };
  }

  // Structured mode is refused for any runner whose invocation has not been measured,
  // rather than falling back to the PTY channel. A silent fallback would give the
  // caller a Session that cannot do what it asked for, and the design's conversation
  // surface would render an empty stream that looks like a bug in Orbit.
  //
  // TWO TRANSPORTS NOW CARRY THAT ONE CHANNEL. Claude Code's is bidirectional
  // stream-json (audit-017); a runner with committed ACP frames gets `acp-channel.js`
  // (audit-043). Which one is a MEASUREMENT read off the recorded set, never a guess
  // from the runner id — a runner with no committed samples still has no structured
  // invocation and still gets the terminal.
  const structuredSupport = apiReview ? { supported: true, transport: 'stream-json', args: [] }
    : (nativeReview && recordedRetainedReviewChannel(agentId)) || structuredModeSupportFor(agentId);
  if (structured && !structuredSupport.supported) {
    return {
      ok: false,
      refused: true,
      reason: 'structured-mode-unsupported',
      message: `${agentLabel} has no measured structured-stream invocation, so this Session cannot run as a conversation. Start it as a terminal Session instead.`,
    };
  }

  // Resume composition is an admission decision, not a spawn fallback. In particular,
  // Codex needs a leading subcommand while Grok/OpenCode need conflicting
  // new-session selectors removed. If composition refuses, return before a Session row,
  // launch reservation, PTY, or structured child can exist.
  // An ACP invocation carries a SUBCOMMAND, and a `--model` is not one of its flags. So
  // the model flags come back off — including one the route already appended — and the
  // subcommand goes after whatever the executable resolution produced, because a shim
  // resolves to an interpreter plus an entry path and dropping those would not launch at
  // all. The requested model is still recorded on the Session and still compared with the
  // model the agent declares in its handshake, so the difference is stated in the chrome
  // rather than disappearing.
  // #8595: review launches are project_access, so only a real Full Access Claude Session
  // gets the permission-mode flag; it never reaches the API/native review workers.
  const permissionArgs = structured && !apiReview && !nativeReview && !hasPermissionModeFlag(args)
    ? structuredPermissionArgsFor(agentId, profileKind) : [];
  const channelArgs = structured
    ? (structuredSupport.excludesModelArgs === true
      ? [...withoutModelFlags(args), ...structuredSupport.args]
      : [...modelArgs, ...structuredSupport.args, ...permissionArgs])
    : modelArgs;
  const resumeRequested = Boolean(resumeVendorConversationId);
  const resumeBuild = resumeRequested
    ? buildResumeArgs({ agentId, vendorConversationId: resumeVendorConversationId, baseArgs: channelArgs })
    : { ok: false, args: channelArgs, reason: 'resume-not-requested' };
  if (resumeRequested && !resumeBuild.ok) {
    return {
      ok: false,
      refused: true,
      reason: resumeBuild.reason,
      message: `${agentLabel} could not compose a proved resume invocation. No fresh Session was started.`,
      resume: { requested: true, resumed: false, reason: resumeBuild.reason },
    };
  }
  const launchArgs = resumeBuild.ok ? resumeBuild.args : channelArgs;
  const resumeInfo = {
    requested: resumeRequested,
    resumed: resumeRequested && resumeBuild.ok,
    reason: resumeBuild.reason,
  };

  // The PTY backend is only required for the PTY channel. Structured mode never loads
  // node-pty, which also means it runs where node-pty does not.
  const loaded = structured ? { ok: true, pty: null } : loadPty();
  if (!loaded.ok) return { ok: false, reason: loaded.reason, message: 'The terminal backend is unavailable in this build.' };

  const created = createAgentSession(db, {
    projectId, agentId, displayPath: workspaceRoot, title: sessionTitle, cliVersion,
  }, contentKey);
  const sessionId = created.sessionId;
  persistSessionBase(db, sessionId, baseCommit, baseBranch);

  const admission = evaluateLaunchAdmission(db, {
    sessionId,
    workspaceRoot,
    recordedOutcomes: RECORDED_AXES,
    featureFlags: { newSessionsDisabled: !agentSessionsAvailability().available },
    implementationGates: RECORDED_IMPLEMENTATION_GATES,
  });
  if (!admission.admitted) {
    return { ok: false, refused: true, reason: admission.reason, message: admission.message, sessionId };
  }

  // Isolated CLI configuration is CONDITIONAL as of #7059, and it is decided per runner
  // by the same function the queue runner calls. What amendment 001 protects is that a
  // Session never rotates away or logs out the user's terminal login; isolation is one way
  // to get that, and reusing the user's own credential store — without copying it — is
  // another. `launchEnv.disclosure` states which case this Session is in, so the surface
  // above it never promises an isolation this launch does not have.
  const launchEnv = apiReview ? {
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ELECTRON_RUN_AS_NODE: '1', ORBIT_REVIEW_API_KEY: reviewApi.apiKey },
    authPlan: null, credential: { hasCredential: true }, configDir: null, effectiveConfigDir: null,
  } : nativeReview ? { env: nativeLaunch.env, authPlan: null, credential: null, configDir: null, effectiveConfigDir: null }
    : recordedLaunchEnvironment({ orbitDir, baseEnv: process.env, runnerId: agentId, ...(homeDir === undefined ? {} : { homeDir }) });
  // Orbit Swarm wake-on-note: the agent can name this Session when it identifies on
  // Bridge (orbit_agent_identify agent_session_id + agent_session_token). The token
  // proves the claim came from inside this Session's own environment.
  if (!apiReview && !nativeReview && launchEnv.env && typeof launchEnv.env === 'object') {
    launchEnv.env = { ...launchEnv.env, ORBIT_AGENT_SESSION_ID: sessionId, ORBIT_AGENT_SESSION_TOKEN: agentSessionWakeToken(sessionId) };
  }
  const normalConfiguration = launchEnv.authPlan?.runnerId === 'claude' && !launchEnv.authPlan.isolate;
  const identity = admission.identity;
  const grant = buildCapabilityGrant({
    sessionId,
    projectId,
    profileKind,
    workspaceIdentity: identity,
    cliIdentity: agentId,
    cliVersionRange: cliVersion || '*',
    enforcementMechanism: (apiReview || nativeReview) ? 'immutable-message-snapshot-no-executable-tools' : profileKind === 'full_access' ? 'none-full-access-is-explicit' : 'unproved',
    normalConfiguration,
    displayedScope: nativeReview ? { filesystem: 'none; immutable prompt evidence only', network: 'Vendor subscription; native tools and connectors disabled' } : apiReview ? { filesystem: 'none; immutable prompt evidence only', network: 'Anthropic Messages API' }
      : { filesystem: 'entire user account', network: 'unrestricted' },
    confirmationReceiptId,
  });

  const reserved = reserveSessionLaunch(db, {
    sessionId, grantId: grant.grantId, grantRevision: grant.revision, identity, requestedModel,
  }, contentKey);

  // For isolated OpenCode Sessions the XDG_CONFIG_HOME is redirected away from the
  // operator's real home, making any self-hosted providers in opencode.json invisible.
  // Carry only the "provider" block — never credentials — into the isolated config dir
  // so local servers (llama.cpp, LM Studio, Ollama) remain reachable. No-op when not
  // isolated, when not opencode, or when the operator has no provider block.
  if (!apiReview && !nativeReview && agentId === 'opencode' && launchEnv.authPlan?.isolate) {
    try {
      const _operatorProvider = readOpenCodeOperatorProviderBlock();
      if (_operatorProvider) {
        // XDG_CONFIG_HOME → {isolatedDir}/config, so opencode reads {isolatedDir}/config/opencode/opencode.json
        const _isolatedOpencodeDir = path.join(launchEnv.isolatedConfigDir, 'config', 'opencode');
        mkdirSync(_isolatedOpencodeDir, { recursive: true });
        const _isolatedConfigPath = path.join(_isolatedOpencodeDir, 'opencode.json');
        writeFileSync(_isolatedConfigPath, `${JSON.stringify({ provider: _operatorProvider }, null, 2)}\n`, 'utf8');
      }
    } catch { /* seeding failure is never a launch failure; the session simply has no local providers */ }
  }
  const orbitMcpConnectorName = (apiReview || nativeReview || (agentId !== 'claude-code' && agentId !== 'claude'))
    ? null
    : sessionOrbitMcpConnectorName(workspaceRoot);
  // Shared Claude Sessions drop automatic Orbit read pre-allows, as on macOS.
  // Never merge permissions into the operator's ~/.claude/settings.json. Only the
  // explicit debug-isolation path can write the separate agent-owned settings.
  const seededOrbitReadPermissions = orbitMcpConnectorName && launchEnv.authPlan?.isolate
    ? mergeClaudeOrbitReadPermissions(launchEnv.isolatedConfigDir, orbitMcpConnectorName)
    : { changed: false, reason: 'not-an-isolated-claude-session', count: 0 };
  // Read the agent-owned file at the moment this Session starts. It is not turned
  // into launch flags or an Orbit decision: this is only the factual launch
  // disclosure that the UI can show alongside the Session.
  let permissionRules = { text: '', silencesAsk: null, readError: null };
  try {
    const adapter = agentPermissionConfigFor(agentId, { orbitDir });
    if (adapter) permissionRules = { ...adapter.read(), readError: null };
  } catch (error) {
    permissionRules = { text: '', silencesAsk: null, readError: String(error?.message || error) };
  }

  const record = {
    reviewSessionId: apiReview ? reviewApi.reviewSessionId : nativeReview ? reviewNative.reviewSessionId : null,
    nativeReview,
    pendingReviewTurn: null,
    reviewListeners: new Set(),
    sessionId,
    projectId,
    projectName,
    sessionTitle: sessionTitle == null ? null : String(sessionTitle).trim().slice(0, 200) || null,
    epochId: reserved.epochId,
    supervisorInstanceId: mintSupervisorInstanceId(),
    channelMode,
    child: null,
    // The structured channel handle, when this Session runs one. Distinct from
    // `child`: `child` is the raw process, `channel` owns the decoder and the single
    // write path, and only the broker is allowed to touch the latter.
    channel: null,
    broker: null,
    viewers: new Set(),
    leaseHolder: null,
    replay: [],
    replayBytes: 0,
    profileKind,
    agentId,
    agentLabel,
    agentVendor,
    requestedModel,
    reportedModel: null,
    cliVersion,
    workspaceRoot,
    baseCommit: baseCommit || null,
    baseBranch: baseBranch || null,
    // #7927b — the rail's status line. 'working' from a delivered message until the
    // agent's RESULT; the last assistant prose is kept as one short line. Neither is
    // inferred for a terminal Session, which has no turn boundary Orbit can read.
    turnState: 'idle',
    lastAgentText: null,
    normalConfiguration,
    configDir: launchEnv.configDir,
    effectiveConfigDir: launchEnv.effectiveConfigDir,
    authPlanMode: launchEnv.authPlan?.mode || null,
    orbitMcpConnectorName,
    seededOrbitReadPermissions,
    permissionRules,
    startedAt: new Date().toISOString(),
    lastActivityAt: Date.now(),
    endedAt: null,
    endInProgress: false,
    // #7688 — set by the first natural-exit observation. See `retireExitedPtyProcess`.
    processExitRetired: false,
    db,
    // Recording wiring (amendment 001, invariant I2b) — see the section header
    // above `authPollIntervalMsFromEnv`. `recording` is decided once, below, right
    // after input is enabled; everything here starts in the safe "not recording"
    // posture so a code path that returns early before that decision never
    // accidentally captures anything.
    recording: false,
    transcriptState: 'unrecorded',
    // Latest rate-limit facts the agent reported, or null if it never has. Structured
    // facts only — the sentence shown to a person is the surface's to compose.
    rateLimit: null,
    rateLimitEvent: null,
    // The agent's own system:init, and what Orbit concluded from it about who pays.
    // UNKNOWN until measured on the structured channel; see resolveBillingSource.
    agentInit: null,
    billingSource: null,
    mirror: null,
    authMonitor: null,
    authPollTimer: null,
    snapshotTimer: null,
    lastEventSequence: -1,
    lastSnapshotId: null,
    // #7219a — the between-turns context-meter handoff trigger. Read once at launch
    // rather than live off the setting each turn, so a mid-session settings edit never
    // retroactively changes when THIS Session already offered (or already declined) a
    // handoff. A PTY Session never fires (see handoff-trigger.js), but still carries the
    // state for uniformity.
    handoffTrigger: createHandoffTriggerState(loadAgentSessionsSettings().handoffThresholdPct),
    handoffWriteInProgress: false,
    handoff: null,
  };

  /**
   * The structured channel's spawn. No PTY, no geometry, no terminal.
   *
   * The `write` property is deliberately absent from what this returns: on a
   * structured Session there is no byte write path at all, and the message broker is
   * handed `writeLine` directly. A caller reaching for `child.write` here gets
   * `undefined` rather than a silently corrupting byte write into a JSON stream.
   */
  const spawnStructuredChild = () => {
    // One shape, two protocols. Everything below the `spawn*` call — the event handler,
    // the exit handler, the fault handler, the writable handle the broker is given —
    // is identical, which is the property that keeps the conversation surface free of
    // runner-specific branches.
    const spawnChannel = structuredSupport.transport === 'codex-review' ? spawnCodexReviewChannel
      : structuredSupport.transport === 'acp' ? spawnAcpChannel
      // #7641. A third transport joins the same shape: `codex app-server` is JSON-RPC over
      // stdio, decoded by codex-app-server-channel.js into this exact vocabulary. Which
      // one is a MEASUREMENT read off the recorded set, never a guess from the runner id.
      : structuredSupport.transport === 'codex-app-server' ? spawnCodexAppServerChannel
      : spawnStructuredChannel;
    const channel = spawnChannel({
      command,
      args: launchArgs,
      cwd: workspaceRoot,
      env: launchEnv.env,
      model: modelId,
      effort: reviewNative?.effort,
      onEvent: (decoded) => {
        // A straggling event can arrive after the Session ended and after the caller
        // may have closed its database handle — the same race the PTY path hits.
        if (!record.broker || record.endedAt) return;
        handleStructuredEvent(db, record, decoded, contentKey);
        if (record.reviewSessionId && decoded.kind === STRUCTURED_KINDS.RESULT) {
          const event = record.nativeReview ? nativeReviewResult(decoded.event, record.pendingReviewTurn) : decoded.event;
          record.pendingReviewTurn = null;
          for (const listener of record.reviewListeners) {
            try { if (event) listener(event); } catch { /* receipt handling must not disrupt the session */ }
          }
        }
      },
      onExit: ({ exitCode, signal }) => {
        retireExitedPtyProcess(record, { exitCode, signal });
      },
      onChannelFault: (reason) => {
        // A deliberate end revokes input and kills the child through the normal
        // teardown path. The child closes stdin as part of that kill, so it must not
        // be reported as an ambiguous delivery failure to the user.
        if (record.endedAt || record.endInProgress) return;
        // Ambiguous by nature: anything already written may or may not have arrived.
        // Blocking is the conservative answer and it is irreversible by design.
        try { record.broker?.revokeInput(`channel-fault:${reason}`); } catch { /* already blocked */ }
        broadcast(record, { type: 'input-blocked', reason: `channel-fault:${reason}` });
        broadcastInputMode(record);
      },
    });
    record.channel = channel;
    record.child = channel.child;
    return {
      pid: channel.pid,
      startIdentity: channel.startIdentity,
      jobGroupIdentity: channel.jobGroupIdentity,
      ptyIdentity: channel.ptyIdentity,
    };
  };

  const bound = bindAndEnableInput(db, {
    launchId: reserved.launchId,
    launchToken: reserved.launchToken,
    sessionId,
    epochId: reserved.epochId,
    identity,
    supervisorInstanceId: record.supervisorInstanceId,
    supervisorPid: process.pid,
    executablePath: command,
    contentKey,
    brokerFactory: structured
      ? (({ db: brokerDb, sessionId: brokerSession, epochId: brokerEpoch, supervisorInstanceId: brokerSupervisor }) =>
        createMessageBroker({
          db: brokerDb,
          sessionId: brokerSession,
          epochId: brokerEpoch,
          supervisorInstanceId: brokerSupervisor,
          // The sole writable handle on the agent's stdin, handed to exactly one object.
          writeLine: record.channel.writeLine,
          onEpochBlocked: (reason) => {
            if (record.endedAt || record.endInProgress) return;
            broadcast(record, { type: 'input-blocked', reason });
            broadcastInputMode(record);
          },
        }))
      : null,
    spawnChild: structured ? spawnStructuredChild : () => {
      const child = loaded.pty.spawn(command, launchArgs, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: workspaceRoot,
        env: { ...launchEnv.env, TERM: 'xterm-256color' },
      });
      record.child = child;
      child.onData((data) => {
        record.lastActivityAt = Date.now(); // idle policy (gap #1): output counts as activity
        pushReplay(record, data);
        broadcast(record, { type: 'data', data });
        // Canonical-stream wiring: PTY output is 'untrusted_terminal' provenance —
        // this module never trusts it as authority (invariant I3), it only stores
        // it, and only while `record.recording` is true. `appendSessionEvent`
        // itself re-checks transcript_state and the fence's capture_generation
        // inside one transaction, so a race that flips either mid-flight is
        // refused there, not assumed safe here.
        // `!record.endedAt` matters beyond `record.recording` alone: node-pty can
        // still deliver a buffered chunk asynchronously after `endAgentSession`
        // has already returned and the caller may have closed its own database
        // handle (a real race this file's own tests hit) — `record.endedAt` is set
        // synchronously before that happens, so this is the one flag guaranteed to
        // already be true by the time a straggler chunk like that arrives.
        if (record.recording && !record.endedAt) {
          record.mirror?.feed(data);
          const appended = appendSessionEvent(db, {
            sessionId,
            epochId: record.epochId,
            eventKind: 'pty_output',
            provenance: 'untrusted_terminal',
            payload: data,
            captureGeneration: record.broker.state.captureGeneration,
          }, contentKey);
          if (appended.ok) record.lastEventSequence = appended.sequence;
        }
      });
      child.onExit(({ exitCode, signal }) => {
        // #7688 — a natural exit is an authority transition, not just a teardown.
        // See `retireExitedPtyProcess` for why the broker state and the durable
        // fence move here rather than waiting for a viewer to notice.
        retireExitedPtyProcess(record, { exitCode, signal });
      });
      return {
        pid: child.pid,
        startIdentity: null,
        jobGroupIdentity: null,
        ptyIdentity: `pty:${child.pid}`,
        write: (payload) => { child.write(payload); return { ok: true }; },
      };
    },
  });

  if (!bound.ok) {
    try { record.child?.kill?.(); } catch { /* the child may never have spawned */ }
    return { ok: false, reason: bound.reason, message: 'The Session could not be started safely.', sessionId };
  }

  record.broker = bound.broker;
  live.set(sessionId, record);

  // ── Capture admission decision (amendment 001, invariant I2b) ──────────────
  // Made exactly once, here, right after input is enabled and the broker exists —
  // never re-evaluated to true later in this epoch.
  //
  // CHANGED #7081. This used to be one stat of one Claude-shaped file path under
  // `launchEnv.effectiveConfigDir`. Since #7059 only Claude may be isolated, and for a
  // SHARED store that stat answers a question about the computer rather than about the
  // Session: the operator's credential file pre-exists the Session and always will, so
  // the gate returned "authenticated" unconditionally. `evaluateRunnerCaptureAdmission`
  // asks the per-runner question instead — it takes the isolation plan and the measured
  // credential availability that `recordedLaunchEnvironment` already computed against
  // the environment this child will actually receive, so a credential that exists only
  // as a provider key neutralisation removed no longer counts as a login. Both inputs
  // remain content-free: a stat of the isolated path, and a set of variable names.
  //
  // The user chooses before launch whether this Session may be recorded. `false`
  // is a permanent no for this epoch: there is deliberately no path that flips it
  // to true later. Authentication remains an additional mandatory admission gate.
  const captureDecision = recordingRequested === true
    ? evaluateRunnerCaptureAdmission({
      runnerId: agentId,
      decision: launchEnv.authPlan,
      availability: launchEnv.credential,
      configDir: launchEnv.effectiveConfigDir,
    })
    : { admission: CAPTURE_ADMISSION.DENIED, reason: 'recording-not-requested' };
  if (recordingRequested === true && captureDecision.admission === CAPTURE_ADMISSION.ADMITTED) {
    const began = beginRecording(db, sessionId);
    if (began.ok) {
      record.recording = true;
      record.transcriptState = 'recording';
      // The screen mirror and the snapshots taken from it exist to reconstruct a
      // TERMINAL. A structured Session has no terminal to reconstruct — its canonical
      // stream is already the conversation, in order, with nothing to replay through an
      // emulator. So structured mode records events and takes no snapshots, rather than
      // mirroring a screen that does not exist.
      record.mirror = structured
        ? null
        : createPtyScreenMirror({ cols, rows, onDiagnostic: () => { /* mirror faults degrade to no-snapshot, never a Session failure */ } });
      // An Orbit-owned lifecycle event, not terminal content — section 7.1 lists
      // these as one of the three admissible kinds in the canonical stream.
      const started = appendSessionEvent(db, {
        sessionId,
        epochId: record.epochId,
        eventKind: 'session_started',
        provenance: 'orbit_trusted',
        payload: { agentId, agentLabel, profileKind, workspaceRoot },
        captureGeneration: record.broker.state.captureGeneration,
      }, contentKey);
      if (started.ok) record.lastEventSequence = started.sequence;

      // Only reachable when the gate above ADMITTED, which today requires the isolated
      // plan — so the path handed to the monitor is the isolated credential file whose
      // disappearance really does mean this Session lost its own login.
      record.authMonitor = createCaptureAuthMonitor({
        credentialPath: credentialPathFor(agentId, launchEnv.effectiveConfigDir),
        onLostAuthentication: () => {
          closeCapture(db, record, 'auth_blocked');
          broadcast(record, { type: 'chrome', chrome: sessionChrome(sessionId) });
        },
      });
      // Establish the `authenticated: true` baseline immediately. createCaptureAuthMonitor
      // only fires `onLostAuthentication` on a TRANSITION away from a previously
      // observed `true`, and its very first poll ever always just records
      // whatever it sees with no transition check — so without this call the
      // monitor would silently never fire until whichever poll happens to be the
      // FIRST one after launch, which by construction can never itself detect a
      // loss no matter what it observes. We already know this Session is
      // authenticated right now (that is exactly why `record.recording` is true),
      // so polling here costs one extra stat and removes that whole class of bug.
      record.authMonitor.poll();
      record.authPollTimer = setInterval(() => {
        try { record.authMonitor.poll(); } catch { /* a failed poll retries on the next tick */ }
      }, authPollIntervalMsFromEnv());
      record.authPollTimer.unref?.();

      if (!structured) {
        record.snapshotTimer = setInterval(() => {
          takeSnapshotIfPossible(db, record, contentKey).catch(() => { /* best-effort */ });
        }, snapshotIntervalMsFromEnv());
        record.snapshotTimer.unref?.();
      }
    }
  }

  // gap #3, best-effort capture. Fire-and-forget: a capture failure or a slow
  // filesystem must never delay or affect the Session that is already running.
  // See captureVendorConversationId's own header for exactly what is and is
  // not proved about this mechanism.
  const captureSupport = vendorResumeSupportFor(agentId);
  if (captureSupport.supported && !nativeReview) {
    captureVendorConversationId({
      agentId,
      homeDir,
      isolatedConfigDir: launchEnv.isolatedConfigDir,
      isolationDecision: launchEnv.authPlan,
      workspaceRoot,
      sinceTimeMs: Date.parse(record.startedAt),
    })
      .then((captured) => {
        recordVendorConversationCapture(db, {
          sessionId,
          agentId,
          epochId: record.epochId,
          vendorConversationId: captured.ok ? captured.vendorConversationId : null,
          captureState: captured.ok ? 'captured' : 'capture_failed',
          captureMechanism: captured.ok ? captured.mechanism : captureSupport.captureMechanism,
          captureReason: captured.reason,
        }, contentKey);
      })
      .catch(() => { /* best-effort; never lets a capture failure surface as a Session failure */ });
  } else {
    recordVendorConversationCapture(db, {
      sessionId, agentId, epochId: record.epochId, vendorConversationId: null,
      captureState: 'resume_unsupported', captureMechanism: null, captureReason: 'vendor-resume-unsupported',
    }, contentKey);
  }

  return {
    ok: true,
    sessionId,
    epochId: record.epochId,
    pid: record.child?.pid ?? null,
    configDir: record.configDir,
    resume: resumeInfo,
    disclosures: nativeReview ? ['Review receives immutable prompt evidence only. Native tools, hooks and connectors are disabled.', `Uses your ${agentId === 'codex' ? 'ChatGPT' : 'Claude'} subscription and holds a session slot until closed.`] : apiReview ? ['Review receives immutable prompt evidence only. No file or command tools are available.', 'Charged to your Anthropic API key.'] : fullAccessDisclosureLines(grant),
    // Anything the launch environment had to remove, so it can be disclosed rather than
    // done behind the operator's back. Empty on a clean environment.
    environmentNeutralised: launchEnv.neutralised ?? [],
    surface: describeSurface({
      kind: SURFACE_KINDS.AGENT_SESSION,
      // At launch a structured Session has not read `system:init` yet, so who pays is
      // genuinely not established. Claiming the subscription one second early would be
      // guessing, and the vocabulary already has honest copy for "not established".
      billingSource: apiReview ? BILLING_SOURCES.USER_VENDOR_API_KEY : structured ? BILLING_SOURCES.UNKNOWN : BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION,
      agentLabel,
      agentVendor,
      normalConfiguration,
    }),
    recording: {
      requested: recordingRequested === true,
      active: record.recording === true,
      reason: recordingWasRequested && !recordingSupport.supported
        ? 'recording-not-proved-for-runner'
        : captureDecision.reason,
    },
  };
}

/**
 * The persistent chrome a running Session must show (section 2.2).
 *
 * `transcriptState` defaults to the LIVE record's own `record.transcriptState`
 * rather than a hardcoded 'unrecorded' — before recording was wired up here, this
 * default was the only value any caller ever saw, so the "Recording" row always
 * read "Off" even for a Session that (once this module could admit one) was
 * actually capturing. A caller may still override it explicitly for a case this
 * module cannot see for itself (e.g. a persisted Session reattaching without a
 * live record yet).
 */
export function sessionChrome(sessionId, { transcriptState } = {}) {
  const record = live.get(sessionId);
  if (!record) return null;
  const concurrent = [...live.values()].some(other => other !== record && other.workspaceRoot === record.workspaceRoot && !other.endedAt);
  // Measured on the structured channel, recorded on the PTY one. See resolveBillingSource.
  const billingSource = record.billingSource ?? resolveBillingSource(record);
  return {
    surface: describeSurface({
      kind: SURFACE_KINDS.AGENT_SESSION,
      billingSource,
      agentLabel: record.agentLabel,
      channelMode: record.channelMode ?? CHANNEL_MODES.PTY,
      normalConfiguration: record.normalConfiguration === true,
    }),
    rows: persistentSessionChrome({
      projectName: record.projectName,
      workspacePath: record.workspaceRoot,
      profileKind: record.profileKind,
      normalConfiguration: record.normalConfiguration === true,
      cliIdentity: record.agentLabel,
      runnerId: record.agentId,
      processState: record.endedAt ? 'ended' : 'running',
      transcriptState: transcriptState ?? record.transcriptState ?? 'unrecorded',
      billingSource,
      agentVendor: record.agentVendor,
      concurrentSessionsKnown: concurrent,
      requestedModel: record.requestedModel,
      reportedModel: record.reportedModel,
      structuredChannel: record.channelMode === CHANNEL_MODES.STRUCTURED,
      concurrentSessionLimit: maxConcurrentSessionsFromEnv(),
      // The agent's own opening message has landed, so its silence about a model is
      // now a fact rather than a gap. Only a structured channel has such a message;
      // a terminal Session never settles this and never claims the agent said nothing.
      modelReportingSettled: record.channelMode === CHANNEL_MODES.STRUCTURED && record.agentInit != null,
    }),
    // Which channel this Session runs on, so a viewer knows whether it is attaching to
    // a terminal or to a conversation without having to infer it from what arrives.
    // A renderer that guessed wrong would either send keystrokes into a JSON stream or
    // sit waiting for terminal bytes that are never coming.
    channelMode: record.channelMode ?? CHANNEL_MODES.PTY,
    // Null until the agent reports one. `null` means "not known", NEVER "fine" — a
    // surface that rendered an absent rate limit as healthy would be inventing a fact.
    rateLimit: record.rateLimit ?? null,
    // What Orbit actually knows about who pays, and whether it READ that or assumed it.
    // A surface must be able to tell those apart.
    billing: {
      source: billingSource,
      measured: record.channelMode === CHANNEL_MODES.STRUCTURED && record.agentInit != null,
      apiKeySource: record.agentInit?.apiKeySource ?? null,
    },
    permissionRules: {
      applies: Boolean(String(record.permissionRules?.text || '').trim() || record.permissionRules?.silencesAsk),
      silencesAsk: record.permissionRules?.silencesAsk ?? null,
      readError: record.permissionRules?.readError ?? null,
      orbitReadPreallowed: Array.isArray(record.permissionRules?.seededOrbitReadRules)
        ? record.permissionRules.seededOrbitReadRules.length : 0,
    },
    sessionControls: record.channelMode === CHANNEL_MODES.STRUCTURED ? record.sessionControls : null,
    // #7219a — {used, window, pct, measured}. `measured` is true only on the structured
    // channel; a PTY Session gets `measured:false` and no automatic handoff trigger,
    // exactly as the design requires. `window`/`pct` stay null whenever the agent's own
    // CLI has not declared a context window — see handoff-trigger.js's header for why
    // there is deliberately no static fallback here.
    context: computeContextMeter(record.sessionControls, { structured: record.channelMode === CHANNEL_MODES.STRUCTURED }),
    handoff: record.handoff || null,
    continuation: record.handoff?.continuation || null,
    model: {
      requested: record.requestedModel || null,
      reported: record.reportedModel || null,
      mismatch: Boolean(record.requestedModel && record.reportedModel && record.requestedModel !== record.reportedModel),
      // Whether the agent has had its say. `reported: null` with `settled: true` means
      // THIS AGENT DID NOT REPORT A MODEL; with `settled: false` it means Orbit has not
      // heard from it yet. A surface that collapsed the two would call a silence a
      // failure.
      settled: record.channelMode === CHANNEL_MODES.STRUCTURED && record.agentInit != null,
    },
    // WHAT THE RECORDING PILL MUST READ, and the reason it exists as a fact rather than
    // being inferred from the transcript row. `state` alone cannot distinguish "this
    // Session is not being recorded" from "this runner can never be recorded", and a
    // chrome that showed the first for the second invites the reading that recording is
    // merely switched off and could be switched on. The transcript axis is what stands
    // behind the answer, so the axis travels with it.
    recording: {
      supported: recordingSupportFor(record.agentId).supported,
      active: record.recording === true,
      state: record.transcriptState ?? 'unrecorded',
      transcriptAxis: recordedSetFor(record.agentId)?.axes?.[AXES.TRANSCRIPT] ?? null,
      label: record.agentLabel || null,
    },
    inputLease: (() => {
      const holder = currentLeaseViewer(record);
      return holder ? { held: true, holder: holder.kind, holderLabel: leaseLabel(holder) } : { held: false, holder: null, holderLabel: null };
    })(),
  };
}

export function listAgentSessions() {
  return [...live.values()].map(record => {
    // gap #2: a listing is a form of reattach surface too — a dashboard row
    // must not claim "running" for a record whose process is actually gone.
    const liveness = probeSessionLiveness(record);
    return {
      sessionId: record.sessionId,
      projectId: record.projectId,
      projectName: record.projectName,
      title: record.sessionTitle || null,
      workspacePath: record.workspaceRoot || null,
      agentId: record.agentId,
      agentLabel: record.agentLabel,
      pid: record.child?.pid ?? null,
      startedAt: record.startedAt,
      lastActivityAt: record.lastActivityAt ?? null,
      endedAt: record.endedAt,
      processState: record.endedAt ? 'ended' : 'running',
      viewers: record.viewers.size,
      hasLease: Boolean(record.leaseHolder),
      leaseHolder: currentLeaseViewer(record)?.kind || null,
      alive: liveness.alive,
      staleReason: liveness.alive ? null : liveness.reason,
      // #7927b — the Sessions workspace rail. All read from what this record already
      // holds; nothing is inferred for a terminal Session's turn state.
      channelMode: record.channelMode,
      baseCommit: record.baseCommit || null,
      baseBranch: record.baseBranch || null,
      turnState: record.channelMode === CHANNEL_MODES.STRUCTURED ? (record.turnState || 'idle') : null,
      lastAgentText: record.lastAgentText || null,
      pendingAsks: pendingAskSummary(record),
    };
  });
}

export function getLiveSession(sessionId) {
  return live.get(sessionId) || null;
}

// Review turns use exactly the same fenced message writer as the composer. The
// queue coordinator has already claimed the durable action before calling here.
export function bindRetainedReview(sessionId, reviewSessionId, { onResult, readState }) {
  const record = live.get(sessionId);
  if (!record || record.endedAt || record.reviewSessionId !== reviewSessionId) throw new Error('REVIEW_SESSION_OWNERSHIP_MISMATCH');
  record.readReviewState = readState;
  record.reviewListeners.add(onResult);
  return {
    send(text) {
      if (record.endedAt) throw new Error('REVIEW_SESSION_ENDED');
      if (record.nativeReview) {
        if (record.pendingReviewTurn) throw new Error('REVIEW_TURN_IN_FLIGHT');
        const request = JSON.parse(text);
        if (!request.turnId || !['review', 'integration', 'correct_review', 'correct_integration'].includes(request.kind)) throw new Error('REVIEW_ACTION_INVALID');
        record.pendingReviewTurn = { turnId: request.turnId, kind: request.kind };
      }
      const frameId = record.broker.mintMessageFrame();
      const result = record.broker.sendUserMessage({ frameId, text });
      if (result.outcome !== 'sent') {
        record.pendingReviewTurn = null;
        throw new Error('REVIEW_INPUT_NOT_DELIVERED');
      }
      record.lastActivityAt = Date.now();
      return result;
    },
    detach() { record.reviewListeners.delete(onResult); record.readReviewState = null; },
  };
}

/**
 * Attach a viewer socket.
 *
 * The FIRST viewer takes the input lease; later viewers are read-only until it is
 * released, which is section 7.3's "at most one visible desktop client holds the
 * input lease" with every other window explicitly read-only.
 *
 * `db` is OPTIONAL and defaults to null: this keeps the two-argument call site
 * in src/routes/agent-sessions.js working unchanged. When a caller does pass
 * `db`, a liveness finding of "actually dead" is also mirrored durably via
 * `recordEpochObservedDead` (gap #2); without it the label below still applies
 * for this reattach, it just is not written to the database.
 */
export function attachViewer(sessionId, socket, db = null, { viewerKind = 'desktop' } = {}) {
  const record = live.get(sessionId);
  if (!record) {
    if (db) {
      // Older launches did not store current_epoch_id. With no runtime for this
      // Session, none of its retained epochs may keep an open input fence.
      const epochs = db.prepare('SELECT epoch_id FROM agent_session_epochs WHERE session_id = ?').all(String(sessionId));
      for (const epoch of epochs) blockInputEpoch(db, {
        epochId: epoch.epoch_id, reason: 'supervisor-lost-epoch-non-reattachable',
      });
    }
    try { socket.send(JSON.stringify({ type: 'error', reason: 'session-not-found' })); socket.close(); } catch { /* socket already gone */ }
    return { ok: false, reason: 'session-not-found' };
  }

  // gap #2: probe BEFORE deciding anything about the lease or the greeting. A
  // stale record never grants the input lease — writing to a process that is
  // already gone would just fail on the first keystroke anyway, silently.
  if (db) record.db = db;
  const liveness = probeSessionLiveness(record);

  const viewer = { id: randomUUID(), socket, kind: viewerKind === 'mobile' ? 'mobile' : 'desktop' };
  record.viewers.add(viewer);

  const takesLease = liveness.alive && !record.endInProgress && !record.leaseHolder;
  if (takesLease) {
    record.leaseHolder = viewer.id;
    record.broker.transferLease(`lease:${viewer.id}`);
  }

  try {
    socket.send(JSON.stringify({
      type: 'attached',
      sessionId,
      viewerId: viewer.id,
      hasLease: takesLease,
      // The broker's current input mode, so the composer's six designed surfaces are
      // driven by what the broker actually holds rather than inferred by the renderer.
      inputMode: currentInputMode(record),
      // A stale reattach is LABELLED, never presented silently as live —
      // exactly the gap #2 requirement. `liveness.verified` tells the UI what
      // was actually checked (OS process existence only, never vendor auth).
      stale: !liveness.alive,
      liveness,
      replay: record.replay.join(''),
      chrome: sessionChrome(sessionId),
      handoff: record.handoff || null,
    }));
  } catch { /* if the greeting fails the close handler cleans up */ }
  broadcastLease(record);

  socket.on('message', (raw) => {
    let frame = null;
    try { frame = JSON.parse(String(raw)); } catch { return; }
    if (!frame || typeof frame !== 'object') return;

    const structuralField = FORBIDDEN_CLIENT_STRUCTURE_FIELDS.find(field => Object.prototype.hasOwnProperty.call(frame, field));
    if (structuralField) {
      refuseViewerAction(socket, viewer, 'frame', `client-structure-forbidden:${structuralField}`);
      return;
    }

    if (frame.type === 'take-lease') {
      if (!liveness.alive || record.endedAt || record.endInProgress) {
        refuseViewerAction(socket, viewer, 'lease', 'session-not-live');
        return;
      }
      if (record.leaseHolder !== viewer.id) {
        record.leaseHolder = viewer.id;
        record.broker.transferLease(`lease:${viewer.id}`);
        broadcastLease(record);
      }
      return;
    }

    if (frame.type === 'release-lease') {
      if (record.leaseHolder !== viewer.id) {
        refuseViewerAction(socket, viewer, 'lease', 'input-lease-required');
        return;
      }
      record.leaseHolder = null;
      record.broker.transferLease(`lease:released:${randomUUID()}`);
      broadcastLease(record);
      return;
    }

    if (frame.type === 'input') {
      if (record.endedAt) {
        refuseViewerAction(socket, viewer, 'input', 'process-exited');
        return;
      }
      // A structured Session has no byte channel. Forwarding these bytes would write
      // them into a JSON stdin and corrupt the protocol framing for the rest of the
      // Session, so this refuses loudly rather than degrading: a renderer that sends
      // keystrokes to a conversation Session has a bug, and a silent drop would hide it.
      if (record.channelMode === CHANNEL_MODES.STRUCTURED) {
        try {
          socket.send(JSON.stringify({ type: 'input-refused', reason: 'raw-input-unavailable-on-structured-channel' }));
        } catch { /* viewer is going away */ }
        return;
      }
      // Read-only viewers are silently ignored rather than errored: a second window
      // is a normal state, not a fault.
      if (record.leaseHolder !== viewer.id) {
        refuseViewerAction(socket, viewer, 'input', 'input-lease-required');
        return;
      }
      const data = typeof frame.data === 'string' ? frame.data : '';
      if (!data) return;
      // The frame id is minted HERE, by trusted code, never accepted from the wire.
      const frameId = record.broker.mintStreamingFrame();
      const result = record.broker.submitStreamingFrame({ frameId, payload: data, kind: 'key' });
      if (result.outcome !== 'written' && result.outcome !== 'duplicate') {
        try {
          socket.send(JSON.stringify({ type: 'input-refused', reason: result.reason }));
        } catch { /* viewer is going away */ }
      }
      if (result.outcome === 'written') record.lastActivityAt = Date.now(); // idle policy (gap #1)
      return;
    }

    // ── The structured channel's two governed writes ──────────────────────────
    //
    // Both take CONTENT and never structure. The renderer cannot hand this module a
    // protocol envelope to forward, because no code path here accepts one — see
    // message-broker.js's header for why that matters more on a message channel than
    // it ever did on a byte channel: one JSON stream carries both the user's words
    // and the approvals, so a passthrough would let an untrusted renderer forge a
    // permission response and self-approve an ask nobody saw.

    if (frame.type === 'message') {
      if (record.reviewSessionId) {
        refuseViewerAction(socket, viewer, 'message', 'use-review-actions');
        return;
      }
      if (record.channelMode !== CHANNEL_MODES.STRUCTURED) {
        try {
          socket.send(JSON.stringify({ type: 'message-refused', reason: 'messages-unavailable-on-terminal-channel' }));
        } catch { /* viewer is going away */ }
        return;
      }
      if (record.leaseHolder !== viewer.id) {
        refuseViewerAction(socket, viewer, 'message', 'input-lease-required');
        return;
      }
      // #7219a — Orbit's own governed handoff-write message is in flight
      // (requestHandoffWrite) and is waiting on the agent's reply to THAT message; a
      // user message landing in between would answer for a different turn than the one
      // being captured as the handoff summary.
      if (record.handoffWriteInProgress) {
        refuseViewerAction(socket, viewer, 'message', 'handoff-write-in-progress');
        return;
      }
      const text = typeof frame.text === 'string' ? frame.text : '';
      if (!text) return;
      // The frame id is minted HERE, by trusted code, exactly as on the byte path.
      const frameId = record.broker.mintMessageFrame();
      const result = record.broker.sendUserMessage({ frameId, text });
      if (result.outcome !== 'sent' && result.outcome !== 'duplicate') {
        try {
          socket.send(JSON.stringify({ type: 'message-refused', reason: result.reason }));
        } catch { /* viewer is going away */ }
      }
      if (result.outcome === 'sent') {
        record.lastActivityAt = Date.now();
        record.turnState = 'working';
      }
      return;
    }

    if (frame.type === 'permission-answer' || frame.type === 'permission-always-allow') {
      if (record.channelMode !== CHANNEL_MODES.STRUCTURED) return;
      if (record.leaseHolder !== viewer.id) {
        refuseViewerAction(socket, viewer, 'permission-answer', 'input-lease-required');
        return;
      }
      // requestId identifies WHICH ask. The decision is one of two enum values. What
      // gets approved is read from Orbit's record of the ask inside the register, so
      // nothing about the subject of the approval comes off this wire.
      const requestId = typeof frame.requestId === 'string' ? frame.requestId : '';
      if (frame.type === 'permission-always-allow') {
        const ask = record.broker.listPermissionAsks().find((entry) => entry.requestId === requestId);
        if (!ask || !canAlwaysAllowOrbitTool(record, ask.toolName)) {
          refuseViewerAction(socket, viewer, 'permission-answer', 'always-allow-unavailable');
          return;
        }
        const saved = addClaudeIsolatedAllowRule(record.configDir, ask.toolName);
        if (!saved.ok) {
          refuseViewerAction(socket, viewer, 'permission-answer', saved.reason);
          return;
        }
      }
      const answered = record.broker.answerPermissionAsk({
        requestId,
        decision: frame.type === 'permission-always-allow' ? 'allow' : frame.decision,
      });
      try {
        socket.send(JSON.stringify({
          type: 'permission-answered',
          requestId: typeof frame.requestId === 'string' ? frame.requestId : null,
          outcome: answered.outcome,
          reason: answered.reason,
          // An answer that was settled but could not be delivered is the one state a
          // person has to be told about plainly: the agent may never have heard it,
          // and Orbit will not retry.
          undelivered: answered.undelivered === true,
          // Present only when "Allow for this chat" actually stood a grant up, so the
          // surface can say what is now open rather than assuming the button worked.
          grant: answered.grant || null,
        }));
      } catch { /* viewer is going away */ }
      if (answered.outcome === 'sent') record.lastActivityAt = Date.now();
      return;
    }

    if (frame.type === 'interrupt') {
      if (record.channelMode !== CHANNEL_MODES.STRUCTURED) return;
      if (record.leaseHolder !== viewer.id) {
        refuseViewerAction(socket, viewer, 'interrupt', 'input-lease-required');
        return;
      }
      // Orbit mints the request id; the renderer supplies nothing at all here, which is
      // the same rule as everywhere else on this channel.
      const result = record.broker.requestInterrupt();
      try {
        socket.send(JSON.stringify({
          type: 'interrupt-result',
          outcome: result.outcome,
          reason: result.reason,
          // Deliberately two separate facts. Orbit knows the message left; it does not
          // know the agent stopped, and a control that implied otherwise would be a
          // confident lie in Orbit's own chrome.
          delivered: result.delivered === true,
          acknowledged: false,
          note: result.note || null,
        }));
      } catch { /* viewer is going away */ }
      return;
    }

    if (frame.type === 'resize') {
      const cols = Number(frame.cols);
      const rowsCount = Number(frame.rows);
      if (Number.isFinite(cols) && Number.isFinite(rowsCount) && cols > 0 && rowsCount > 0) {
        try { record.child?.resize?.(Math.floor(cols), Math.floor(rowsCount)); } catch { /* resize is best effort */ }
        // Keep the snapshot emulator's geometry in step with the real PTY, or a
        // later serialize() would reflow against the wrong width/height.
        if (record.recording) { try { record.mirror?.resize(Math.floor(cols), Math.floor(rowsCount)); } catch { /* best effort */ } }
      }
      return;
    }

    if (frame.type === 'stop-recording') {
      if (record.leaseHolder !== viewer.id) {
        refuseViewerAction(socket, viewer, 'stop-recording', 'input-lease-required');
        return;
      }
      // The user's explicit Stop Recording shares the exact same irreversible
      // capture-stop path auth loss uses (spec section 7.2: "the same irreversible
      // capture-stop transition"), including invalidating pending snapshots BEFORE
      // the broker commits its marker. `db` is optional on this function (see its
      // header) — without one there is no store to persist the transition into, so
      // this falls back to stopping the broker alone, exactly as it did before this
      // module could record anything.
      if (db) closeCapture(db, record, 'manual_stop_recording');
      else record.broker.stopCapture('manual_stop_recording');
      broadcast(record, { type: 'chrome', chrome: sessionChrome(sessionId) });
      broadcastInputMode(record);
    }
  });

  socket.on('close', () => {
    record.viewers.delete(viewer);
    if (record.leaseHolder === viewer.id) {
      record.leaseHolder = null;
      // Hand the lease to whichever viewer remains, so closing one window does not
      // strand a live Session as read-only.
      const next = record.viewers.values().next().value;
      if (next && !record.endedAt && !record.endInProgress) {
        record.leaseHolder = next.id;
        record.broker.transferLease(`lease:${next.id}`);
      }
    }
    // #7927b — always, not only when the holder left: the remaining viewers' count
    // changed, and a window still saying "also open elsewhere" after the other one
    // closed would be describing a viewer that no longer exists.
    broadcastLease(record);
  });

  return { ok: true, viewerId: viewer.id, hasLease: takesLease };
}

/** End a Session: revoke input first, then signal only the exact owned process. */
export async function endAgentSession(db, sessionId, {
  reason = 'user-requested', idleTimeoutMs = null, idleForMs = null, sessionLabel = null,
} = {}) {
  const record = live.get(sessionId);
  if (!record) {
    const reconciled = await reconcileAgentSessionProcesses(db, {
      sessionId,
      reason: 'process-lost-on-reconcile',
      isLiveOwnedProcess: () => false,
    });
    if (reconciled.reconciled.length > 0) {
      return { ok: true, reason: 'process-lost-on-reconcile', reconciled: reconciled.reconciled[0] };
    }
    const durable = readAgentSession(db, sessionId);
    return durable?.process_state === 'ended'
      ? { ok: true, reason: 'already-ended' }
      : { ok: false, reason: 'session-not-found' };
  }

  if (record.endPromise) return record.endPromise;
  const alreadyNotified = record.processExitRetired;
  record.endInProgress = true;
  record.broker?.revokeInput(`ending:${reason}`);
  record.leaseHolder = null;
  record.broker?.transferLease(`lease:ending:${randomUUID()}`);
  broadcastLease(record);
  record.endPromise = Promise.resolve().then(async () => {
    const ended = await endSessionProcess(db, {
      sessionId,
      epochId: record.epochId,
      broker: record.broker,
      profileKind: record.profileKind,
      reason,
      terminateExact: async () => {
        try { record.child?.kill?.(); return { ok: true, reason: 'exact-child-signalled' }; }
        catch (error) { return { ok: false, reason: `kill-failed:${error?.code || 'unknown'}` }; }
      },
    });

    record.endedAt = new Date().toISOString();
    // Recording is left in whatever state it was in — 'recording' stays 'recording'
    // (section 7.1's RECORDED_RESTART is exactly for a Session that recorded and then
    // ended). Only the LIVE machinery (timers, the in-memory emulator) is torn down;
    // there is no more PTY output coming, so nothing left to feed either one. The
    // child was already signalled above via `terminateExact`, so `killChild: false`
    // here — this is timer/mirror teardown only, not a second kill.
    hardTeardownRecord(record, { killChild: false });
    // `reason` rides on the wire now specifically so a viewer can tell an idle
    // reap (gap #1) apart from a user-requested end or any other cause, without
    // this becoming a new trusted-identity channel: it is a fixed closed-enum
    // string this module itself chose, never anything the renderer supplied.
    const endFrame = { type: 'ended', reason, limitations: ended.limitations };
    if (reason === 'idle-timeout' && Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) > 0) {
      endFrame.idleTimeoutMs = Number(idleTimeoutMs);
    }
    if (reason === 'slot-yield') {
      endFrame.idleForMs = Math.max(0, Number(idleForMs) || 0);
      endFrame.sessionLabel = String(sessionLabel || record.projectName || record.projectId || sessionId);
    }
    if (!alreadyNotified) broadcast(record, endFrame);
    live.delete(sessionId);
    return ended;
  });
  return record.endPromise;
}

/**
 * #7219a — send Orbit's governed HANDOFF WRITE PROTOCOL message to a structured
 * Session's own running agent on the message lane, and capture the agent's OWN reply
 * text (never any text Orbit composes) as the session summary for src/handoff.js's
 * assembler. This is the one place that content is allowed to become "what the agent
 * wrote for its handoff" — see the FAILURE CONDITION this exists to avoid: a handoff
 * written by Orbit instead of the running agent.
 *
 * Structured-channel only. A PTY Session has no parsed message blocks to read the
 * agent's reply from — only raw terminal bytes — so writing a handoff from a PTY
 * source is refused rather than guessed at from a byte stream.
 */
export async function requestHandoffWrite(sessionId, { protocolText, timeoutMs = 180000 } = {}) {
  const record = live.get(String(sessionId || ''));
  if (!record) return { ok: false, reason: 'session-not-found' };
  if (record.channelMode !== CHANNEL_MODES.STRUCTURED) return { ok: false, reason: 'handoff-write-requires-structured-channel' };
  if (record.endedAt || record.endInProgress) return { ok: false, reason: 'session-already-ended' };
  if (record.handoffWriteInProgress) return { ok: false, reason: 'handoff-write-already-in-progress' };
  const protocolMessage = String(protocolText || '').trim();
  if (!protocolMessage) return { ok: false, reason: 'handoff-write-protocol-text-required' };

  record.handoffWriteInProgress = true;
  // The renderer's cue to show "Writing handoff…" and block input until this settles.
  broadcast(record, { type: 'handoff-write-status', status: 'writing' });

  let latestAssistantText = '';
  let settle;
  const settled = new Promise((resolve) => { settle = resolve; });
  // A server-internal, non-renderer "viewer": the only way to observe this Session's
  // broadcast stream from inside session-runtime.js itself is the same fan-out every
  // real viewer receives, so this reuses that exact path rather than adding a second,
  // untested notification mechanism.
  const writerViewer = {
    id: `handoff-writer:${randomUUID()}`,
    kind: 'system',
    socket: {
      readyState: 1,
      send(payload) {
        let frame;
        try { frame = JSON.parse(payload); } catch { return; }
        if (frame.type === 'agent-event' && frame.kind === STRUCTURED_KINDS.ASSISTANT) {
          // `blocks` is `readMessageBlocks`'s shape — {role, text: string[], toolUses,
          // toolResults} — not a flat array; see structured-stream.js.
          const text = Array.isArray(frame.blocks?.text) ? frame.blocks.text.join('\n').trim() : '';
          if (text) latestAssistantText = text;
        } else if (frame.type === 'agent-event' && frame.kind === STRUCTURED_KINDS.RESULT) {
          settle({ ok: true, text: latestAssistantText });
        } else if (frame.type === 'ended') {
          settle({ ok: false, reason: `session-ended-before-handoff-write-completed:${frame.reason}` });
        } else if (frame.type === 'agent-stream-fault') {
          settle({ ok: false, reason: `agent-stream-fault:${frame.reason}` });
        }
      },
    },
  };
  record.viewers.add(writerViewer);

  try {
    const frameId = record.broker.mintMessageFrame();
    const sent = record.broker.sendUserMessage({ frameId, text: protocolMessage });
    if (sent.outcome !== MESSAGE_OUTCOMES.SENT) {
      return { ok: false, reason: `handoff-write-message-not-sent:${sent.outcome}:${sent.reason}` };
    }
    let timeoutHandle;
    const timedOut = new Promise((resolve) => {
      timeoutHandle = setTimeout(() => resolve({ ok: false, reason: 'handoff-write-timed-out' }), timeoutMs);
    });
    try {
      return await Promise.race([settled, timedOut]);
    } finally {
      clearTimeout(timeoutHandle);
    }
  } finally {
    record.viewers.delete(writerViewer);
    record.handoffWriteInProgress = false;
    broadcast(record, { type: 'handoff-write-status', status: 'idle' });
  }
}

/** "Not now" on the handoff-trigger modal: re-arms the trigger at the fixed 90% tier. */
export function dismissHandoffTrigger(sessionId) {
  const record = live.get(String(sessionId || ''));
  if (!record) return { ok: false, reason: 'session-not-found' };
  record.handoffTrigger = reArmAfterNotNow(record.handoffTrigger);
  return { ok: true, armedThresholdPct: record.handoffTrigger.armedThresholdPct };
}

/**
 * #7219a — deliver a handoff document as the first user message of a freshly-launched
 * Session: structured Sessions get it on the message lane, PTY Sessions get it typed as
 * one paste through the input broker's streaming lane — matching how a human would
 * deliver it either way (see #5's "works today on their PTY channel").
 */
export function deliverFirstMessage(sessionId, text) {
  const record = live.get(String(sessionId || ''));
  if (!record) return { ok: false, reason: 'session-not-found' };
  if (record.endedAt || record.endInProgress) return { ok: false, reason: 'session-already-ended' };
  const content = String(text || '');
  if (!content.trim()) return { ok: false, reason: 'handoff-delivery-text-required' };
  if (!record.broker) return { ok: false, reason: 'handoff-delivery-broker-unavailable' };

  if (record.channelMode === CHANNEL_MODES.STRUCTURED) {
    const frameId = record.broker.mintMessageFrame();
    const sent = record.broker.sendUserMessage({ frameId, text: content });
    return sent.outcome === MESSAGE_OUTCOMES.SENT
      ? { ok: true }
      : { ok: false, reason: `handoff-delivery-not-sent:${sent.outcome}:${sent.reason}` };
  }

  if (typeof record.broker.submitStreamingFrame !== 'function' || typeof record.broker.mintStreamingFrame !== 'function') {
    return { ok: false, reason: 'handoff-delivery-pty-broker-unavailable' };
  }
  const frameId = record.broker.mintStreamingFrame();
  const submitted = record.broker.submitStreamingFrame({ frameId, payload: content, kind: 'paste' });
  return submitted?.outcome === WRITE_OUTCOMES.WRITTEN
    ? { ok: true }
    : { ok: false, reason: `handoff-delivery-not-sent:${submitted?.outcome}:${submitted?.reason || 'unknown'}` };
}

// Orbit Swarm Phase 1 — wake-on-note. A Session counts as busy while its turn is
// running (structured channel), while it holds an unanswered permission ask, or
// (terminal channel, where no turn state is measured) while it printed output in
// the last `quietMs`. A busy Session is never typed into.
export const WAKE_PTY_QUIET_MS_DEFAULT = 20_000;

// Per-process secret: a token minted before a restart no longer binds, and a
// Session launched after it gets a fresh one.
const WAKE_TOKEN_SECRET = randomBytes(32);
export function agentSessionWakeToken(sessionId) {
  return createHmac('sha256', WAKE_TOKEN_SECRET).update(`orbit-wake:${String(sessionId || '')}`).digest('hex').slice(0, 40);
}
export function verifyAgentSessionWakeToken(sessionId, token) {
  const expected = Buffer.from(agentSessionWakeToken(sessionId));
  const given = Buffer.from(String(token || ''));
  return Boolean(sessionId) && given.length === expected.length && timingSafeEqual(given, expected);
}

export function wakeTargetState(sessionId, { now = Date.now(), quietMs = WAKE_PTY_QUIET_MS_DEFAULT } = {}) {
  const record = live.get(String(sessionId || ''));
  if (!record) return { state: 'not-live' };
  if (record.endedAt || record.endInProgress) return { state: 'ended', agentId: record.agentId };
  const base = { agentId: record.agentId, channelMode: record.channelMode };
  if (pendingAskSummary(record).count > 0) return { ...base, state: 'busy', reason: 'permission-ask-open' };
  if (record.handoffWriteInProgress) return { ...base, state: 'busy', reason: 'handoff-in-progress' };
  if (record.channelMode === CHANNEL_MODES.STRUCTURED) {
    return record.turnState === 'working'
      ? { ...base, state: 'busy', reason: 'turn-running' }
      : { ...base, state: 'idle' };
  }
  const quietFor = Number(now) - (Number(record.lastActivityAt) || 0);
  return quietFor < quietMs
    ? { ...base, state: 'busy', reason: 'recent-terminal-output', quietForMs: Math.max(0, quietFor) }
    : { ...base, state: 'idle', quietForMs: quietFor };
}

// Text typed into a terminal must not carry escape sequences of its own: strip
// every C0/C1 control except newline and tab before bracketing it as a paste.
export function sanitizeWakeText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    .trim();
}

/**
 * Deliver a wake prompt into an idle Session as its next turn. Structured Sessions
 * get it on the message lane; terminal Sessions get one bracketed paste followed by
 * Enter through the input broker's streaming lane. Re-checks busy state itself, so a
 * caller that raced a new turn is refused rather than typing mid-turn.
 */
export function deliverWakeMessage(sessionId, text, { now = Date.now(), quietMs = WAKE_PTY_QUIET_MS_DEFAULT } = {}) {
  const state = wakeTargetState(sessionId, { now, quietMs });
  if (state.state !== 'idle') return { ok: false, reason: `session-${state.state}`, detail: state.reason || null };
  const record = live.get(String(sessionId || ''));
  const content = sanitizeWakeText(text);
  if (!content) return { ok: false, reason: 'wake-text-required' };
  if (!record.broker) return { ok: false, reason: 'wake-broker-unavailable' };
  if (record.channelMode === CHANNEL_MODES.STRUCTURED) {
    const frameId = record.broker.mintMessageFrame();
    const sent = record.broker.sendUserMessage({ frameId, text: content });
    if (sent.outcome !== MESSAGE_OUTCOMES.SENT) return { ok: false, reason: `wake-not-sent:${sent.outcome}:${sent.reason || 'unknown'}` };
    record.lastActivityAt = Date.now();
    record.turnState = 'working';
    return { ok: true, channelMode: record.channelMode };
  }
  if (typeof record.broker.submitStreamingFrame !== 'function' || typeof record.broker.mintStreamingFrame !== 'function') {
    return { ok: false, reason: 'wake-pty-broker-unavailable' };
  }
  const pasted = record.broker.submitStreamingFrame({
    frameId: record.broker.mintStreamingFrame(), payload: `\u001b[200~${content}\u001b[201~`, kind: 'paste',
  });
  if (pasted?.outcome !== WRITE_OUTCOMES.WRITTEN) return { ok: false, reason: `wake-not-sent:${pasted?.outcome}:${pasted?.reason || 'unknown'}` };
  const entered = record.broker.submitStreamingFrame({ frameId: record.broker.mintStreamingFrame(), payload: '\r', kind: 'key' });
  if (entered?.outcome !== WRITE_OUTCOMES.WRITTEN) return { ok: false, reason: `wake-enter-not-sent:${entered?.outcome}:${entered?.reason || 'unknown'}` };
  record.lastActivityAt = Date.now();
  return { ok: true, channelMode: record.channelMode };
}

/** True when one more Session can start without yielding (ending) another one. */
export function hasFreeAgentSessionSlot() {
  return liveRecords().length < maxConcurrentSessionsFromEnv();
}

/**
 * Attach the Orbit-owned handoff metadata to a freshly launched Session. The pointer
 * is kept in memory until the first viewer attaches, while the explicit frame below
 * also updates a viewer that raced the launch. Neither path carries the assembled body.
 */
export function setSessionHandoff(sessionId, handoff) {
  const record = live.get(String(sessionId || ''));
  if (!record) return { ok: false, reason: 'session-not-found' };
  if (!handoff || typeof handoff !== 'object' || !String(handoff.pointer || '').trim()) {
    return { ok: false, reason: 'handoff-pointer-required' };
  }
  record.handoff = Object.freeze({
    pointer: String(handoff.pointer).trim(),
    marker: String(handoff.marker || 'Sent by Orbit from the previous session'),
    previousSessionId: handoff.previousSessionId ? String(handoff.previousSessionId) : null,
    previousTitle: String(handoff.previousTitle || 'the previous session'),
    newSessionId: handoff.newSessionId ? String(handoff.newSessionId) : record.sessionId,
    newTitle: String(handoff.newTitle || 'the new session'),
    handoffPath: String(handoff.handoffPath || ''),
    continuation: Object.freeze({
      sessionId: handoff.previousSessionId ? String(handoff.previousSessionId) : null,
      title: String(handoff.previousTitle || 'the previous session'),
    }),
  });
  broadcast(record, { type: 'handoff-pointer', handoff: record.handoff });
  broadcast(record, { type: 'chrome', chrome: sessionChrome(sessionId) });
  return { ok: true };
}

/** Tell the old viewer which freshly launched Session now owns the continuation. */
export function notifySessionHandoff(sessionId, { newSessionId, newTitle } = {}) {
  const record = live.get(String(sessionId || ''));
  if (!record) return { ok: false, reason: 'session-not-found' };
  const targetId = String(newSessionId || '').trim();
  if (!targetId) return { ok: false, reason: 'new-session-id-required' };
  broadcast(record, {
    type: 'handoff-notice',
    text: `Handed off to ${String(newTitle || 'the new session')}`,
    newSessionId: targetId,
    newTitle: String(newTitle || 'the new session'),
  });
  return { ok: true };
}

/**
 * Test-only: drop all live state without signalling anything.
 *
 * "Without signalling anything" always meant no database writes and no viewer
 * broadcast — it never meant leaving a real child process and its timers running
 * unattended. See `hardTeardownRecord`'s header (near `clearRecordingTimers`,
 * above) for the leak this closes: `killChild: true` here because this function
 * has no `db` to route a kill through `endAgentSession`'s normal, DB-aware path,
 * and this is a test's last chance to reclaim the real process before its
 * reference is dropped.
 */
export function _resetRuntimeForTests() {
  for (const record of live.values()) hardTeardownRecord(record, { killChild: true });
  live.clear();
}

/**
 * Test-only: feed one decoded structured event through the real
 * `handleStructuredEvent` for a Session injected via `_injectLiveSessionForTests`, so
 * chrome/context-meter/handoff-trigger/broadcast behaviour can be exercised without a
 * real structured child process. `db`/`contentKey` are only reached when
 * `record.recording` is true, which an injected Session never is by default.
 */
export function _dispatchStructuredEventForTests(sessionId, decoded, { db = null, contentKey = null } = {}) {
  const record = live.get(String(sessionId || ''));
  if (!record) throw new Error(`_dispatchStructuredEventForTests: no live session ${sessionId}`);
  handleStructuredEvent(db, record, decoded, contentKey);
}

/**
 * Test-only: insert a synthetic runtime record directly, bypassing the launch
 * pipeline entirely.
 *
 * Needed because the recorded outcome set currently refuses every real launch
 * (DEVELOPER_PARITY is BLOCKED — see recorded-outcomes.js), so idle-sweep,
 * liveness-probe and reattach-labelling behaviour cannot be exercised through
 * `startAgentSession` at all today. This lets those three concerns be tested
 * against the actual `attachViewer`/`listAgentSessions`/`sweepIdleSessions`
 * code paths without needing a real PTY, a real CLI, or a passing launch gate.
 */
export function _injectLiveSessionForTests(sessionId, overrides = {}) {
  const record = {
    sessionId,
    projectId: 'test-project',
    projectName: 'Test Project',
    epochId: `epoch:${sessionId}`,
    supervisorInstanceId: mintSupervisorInstanceId(),
    child: null,
    broker: {
      transferLease: () => {},
      mintStreamingFrame: () => `frame:${randomUUID()}`,
      submitStreamingFrame: () => ({ outcome: 'written' }),
      stopCapture: () => {},
      revokeInput: () => {},
    },
    viewers: new Set(),
    leaseHolder: null,
    replay: [],
    replayBytes: 0,
    profileKind: 'full_access',
    agentId: 'claude-code',
    agentLabel: 'Claude Code',
    requestedModel: null,
    reportedModel: null,
    cliVersion: null,
    workspaceRoot: process.cwd(),
    configDir: null,
    startedAt: new Date().toISOString(),
    lastActivityAt: Date.now(),
    endedAt: null,
    endInProgress: false,
    processExitRetired: false,
    recording: false,
    transcriptState: 'unrecorded',
    // Latest rate-limit facts the agent reported, or null if it never has. Structured
    // facts only — the sentence shown to a person is the surface's to compose.
    rateLimit: null,
    rateLimitEvent: null,
    // Only structured assistant events can establish these values. Never seed them
    // from launch configuration: the stream is the source of what is answering.
    sessionControls: createSessionControls(),
    // The agent's own system:init, and what Orbit concluded from it about who pays.
    // UNKNOWN until measured on the structured channel; see resolveBillingSource.
    agentInit: null,
    billingSource: null,
    mirror: null,
    authMonitor: null,
    authPollTimer: null,
    snapshotTimer: null,
    lastEventSequence: -1,
    lastSnapshotId: null,
    handoffTrigger: createHandoffTriggerState(),
    handoffWriteInProgress: false,
    handoff: null,
    ...overrides,
  };
  live.set(sessionId, record);
  return record;
}

/**
 * Test-only: force one authenticated-state poll for a live Session's capture
 * monitor, synchronously, instead of waiting on the real interval. Exists because
 * `authPollIntervalMsFromEnv()` defaults to 15s — real for production (the token
 * rotates a few times a day, not every tick), unusable for a deterministic test
 * that needs to simulate "the credential just disappeared" on demand.
 */
export function _pollCaptureAuthForTests(sessionId) {
  const record = live.get(sessionId);
  if (!record?.authMonitor) return null;
  return record.authMonitor.poll();
}

/**
 * Test-only: force one snapshot capture for a live Session right now, instead of
 * waiting on the snapshot interval. Returns `null` when the Session is not
 * recording or has no mirror yet — the same conditions `takeSnapshotIfPossible`
 * itself no-ops on.
 */
export async function _captureSnapshotNowForTests(db, sessionId, contentKey) {
  const record = live.get(sessionId);
  if (!record?.recording || !record.mirror) return null;
  await takeSnapshotIfPossible(db, record, contentKey);
  return record.lastSnapshotId;
}

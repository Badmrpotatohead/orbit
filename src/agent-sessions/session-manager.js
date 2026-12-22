// ============================================================
// Orbit — Agent Sessions session manager
// ============================================================
// The composition root. Every other module in this directory owns one authority;
// this one owns the ORDER they are consulted in, which is where most of the spec's
// hard invariants actually live.
//
// The ordering rules it enforces, each traceable:
//
//   * Nothing starts without a fresh outcome recomputation (section 4.5). The
//     recorded axis set is re-read before EVERY launch, never cached across one,
//     so a stale window cannot retain authority the tuple no longer has.
//   * The launch is durably reserved BEFORE a child exists (H6), so reconciliation
//     can always distinguish "never spawned" from "may exist".
//   * Input is enabled only after workspace identity, grant, auth state and the
//     input fence have each been revalidated at that moment (section 9.3) — not
//     trusted from launch time, because minutes can pass in between.
//   * Ending revokes input FIRST, then signals only the exact owned process, and
//     never claims to have undone side effects (I11, I13).
//   * Startup reconciliation resolves every unresolved fence, composer receipt and
//     launch operation BEFORE any writer, lease or reply authority starts.
//
// WHAT IT DELIBERATELY DOES NOT DO. It does not spawn the process itself and does
// not verify process identity itself. Both are injected, because Orbit already has
// hardened, incident-tested implementations (`process-identity-authority.js`,
// `verified-process-ownership.js`) and a second weaker answer to either question
// would be a liability, not a convenience.

import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { normaliseRunnerId, resolveConfigIsolation } from '../agent-config-isolation.js';
import { ensureAgentSessionsSchema } from './schema.js';
import { openNativeDatabase } from '../db-driver.js';
import { encryptContent, decryptContent } from './content-crypto.js';
import { resolveWorkspaceIdentity, revalidateWorkspaceIdentity, workspaceIdentityAdmits } from './workspace-identity.js';
import { recomputeOutcome, launchRefusalMessage } from './outcome-matrix.js';
import {
  advanceLaunch,
  canEnableInput,
  reconcileLaunch,
  replacementEpochAdmitted,
  reserveLaunch,
  unresolvedLaunches,
} from './launch-operation.js';
import {
  blockInputEpoch,
  endInputEpoch,
  mintSupervisorInstanceId,
  openInputEpochFence,
  readInputEpochFence,
  reconcileComposerReceipts,
  reconcileInputFences,
} from './input-fence.js';
import { createInputBroker } from './input-broker.js';
import { appendSessionEvent } from './transcript-store.js';

function iso(now = new Date()) {
  return (now instanceof Date ? now : new Date(now)).toISOString();
}

/**
 * Create a Session row. Creates no process, no grant and no workspace binding —
 * those belong to a launch, and a Session may outlive many launches.
 */
export function createAgentSession(db, {
  projectId, agentId, displayPath, title = null, cliIdentity = null, cliVersion = null, now = new Date(),
}, contentKey) {
  ensureAgentSessionsSchema(db);
  const sessionId = randomUUID();
  db.prepare(`
    INSERT INTO agent_sessions (
      session_id, project_id, display_path_enc, title_enc, agent_id, cli_identity, cli_version,
      transcript_state, process_state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'unrecorded', 'not_started', ?, ?)
  `).run(
    sessionId,
    String(projectId),
    displayPath ? encryptContent(contentKey, String(displayPath)) : null,
    title == null || String(title).trim() === '' ? null : encryptContent(contentKey, String(title).trim().slice(0, 200)),
    String(agentId),
    cliIdentity == null ? null : String(cliIdentity),
    cliVersion == null ? null : String(cliVersion),
    iso(now),
    iso(now),
  );
  return { ok: true, sessionId };
}

export function readAgentSession(db, sessionId) {
  ensureAgentSessionsSchema(db);
  return db.prepare('SELECT * FROM agent_sessions WHERE session_id = ?').get(String(sessionId || '')) || null;
}

function setProcessState(db, sessionId, state, { errorCode = null, now = new Date() } = {}) {
  db.prepare(`
    UPDATE agent_sessions SET process_state = ?, last_error_code = ?, updated_at = ? WHERE session_id = ?
  `).run(String(state), errorCode == null ? null : String(errorCode), iso(now), String(sessionId));
}

/**
 * Everything that must be true before a launch may be attempted.
 *
 * Returns a refusal rather than throwing, because every one of these is a normal,
 * expected product state that the UI has to explain in plain language.
 */
export function evaluateLaunchAdmission(db, {
  sessionId, workspaceRoot, projectMappingRevision = null, recordedOutcomes = {}, featureFlags = {}, implementationGates = {},
}) {
  ensureAgentSessionsSchema(db);

  // 1. The outcome set, recomputed now. Never cached across a launch.
  const outcome = recomputeOutcome({
    recorded: recordedOutcomes, flags: featureFlags, gates: implementationGates,
  });
  if (!outcome.canLaunch) {
    return { admitted: false, reason: 'outcome-matrix-refuses-launch', message: launchRefusalMessage(outcome), outcome };
  }

  // 2. No unresolved launch from a previous epoch in this Session.
  const replacement = replacementEpochAdmitted(db, sessionId);
  if (!replacement.admitted) {
    return {
      admitted: false,
      reason: replacement.reason,
      message: 'A previous process for this Session has not been resolved. Resolve it before starting another.',
      outcome,
    };
  }

  // 3. A workspace identity that the filesystem confirms, not a path string.
  const identity = resolveWorkspaceIdentity(workspaceRoot, { projectMappingRevision });
  if (!identity.ok) {
    return { admitted: false, reason: identity.reason, message: 'The selected project folder could not be confirmed.', outcome };
  }

  return { admitted: true, reason: 'launch-admitted', outcome, identity: identity.identity };
}

/**
 * Reserve a launch. Durable, and committed before any child process exists.
 */
export function reserveSessionLaunch(db, {
  sessionId, grantId, grantRevision, identity, requestedModel = null, now = new Date(),
}, contentKey) {
  ensureAgentSessionsSchema(db);
  const epochId = randomUUID();

  db.prepare(`
    INSERT INTO agent_session_workspace_identities (
      identity_id, revision, session_id, project_mapping_revision, canonical_root_enc,
      real_root_enc, traverses_link, volume_id, root_object_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    identity.identityId,
    identity.revision,
    String(sessionId),
    identity.projectMappingRevision,
    encryptContent(contentKey, identity.canonicalRoot),
    identity.realRoot ? encryptContent(contentKey, identity.realRoot) : null,
    identity.traversesLink ? 1 : 0,
    identity.volumeId,
    identity.rootObjectId,
    iso(now),
  );

  db.prepare(`
    INSERT INTO agent_session_epochs (
      epoch_id, session_id, grant_id, grant_revision, process_state, started_at, start_reason
    ) VALUES (?, ?, ?, ?, 'starting', ?, 'user-requested')
  `).run(epochId, String(sessionId), String(grantId), Number(grantRevision) || 1, iso(now));

  const reserved = reserveLaunch(db, {
    sessionId,
    epochId,
    grantId,
    grantRevision,
    workspaceIdentityId: identity.identityId,
    workspaceIdentityRevision: identity.revision,
    requestedModel,
    now,
  });
  if (reserved.ok) db.prepare('UPDATE agent_sessions SET current_epoch_id = ? WHERE session_id = ?').run(epochId, String(sessionId));
  setProcessState(db, sessionId, 'starting', { now });
  return { ...reserved, epochId };
}

/**
 * Bind a Supervisor, a child process and its input channel to a reserved launch,
 * then enable input — but only after re-checking everything section 9.3 requires.
 *
 * `spawnChild` is injected and must return
 * `{ pid, startIdentity, jobGroupIdentity, ptyIdentity, write }`.
 *
 * `brokerFactory` is injected too, and defaults to the PTY input broker. Structured
 * mode passes the message broker instead. It is one parameter rather than a second
 * launch function on purpose: the durable state machine, the workspace revalidation,
 * the fence and the reconciliation that depends on all three are the SAME for both
 * channels, and a parallel path would be a second, weaker answer to a question this
 * module already answers once. What differs between the channels is only which object
 * ends up holding the sole writable handle.
 *
 * The factory receives `{ db, sessionId, epochId, supervisorInstanceId, child }` and
 * must return a broker exposing at least `transferLease`, `revokeInput` and `state`.
 */
export function bindAndEnableInput(db, {
  launchId, launchToken, sessionId, epochId, identity, supervisorInstanceId, supervisorPid,
  executablePath, spawnChild, brokerFactory = null,
  grantRevoked = false, authBlocked = false, contentKey, now = new Date(),
}) {
  ensureAgentSessionsSchema(db);

  const ready = advanceLaunch(db, {
    launchId, launchToken, from: 'reserved', to: 'supervisor_ready',
    fields: { supervisorInstanceId, supervisorPid }, now,
  });
  if (!ready.ok) return { ok: false, reason: ready.reason };

  // Revalidate the workspace immediately before the spawn. A rename or a junction
  // swap between reservation and spawn would otherwise put the child somewhere the
  // grant does not describe.
  const preSpawn = revalidateWorkspaceIdentity(identity, { projectMappingRevision: identity.projectMappingRevision });
  if (!preSpawn.ok) {
    advanceLaunch(db, { launchId, launchToken, from: 'supervisor_ready', to: 'ownership_uncertain', fields: { reconciliationResult: preSpawn.reason }, now });
    return { ok: false, reason: `workspace-changed-before-spawn:${preSpawn.result}` };
  }

  let child;
  try {
    child = spawnChild();
  } catch (error) {
    advanceLaunch(db, { launchId, launchToken, from: 'supervisor_ready', to: 'ended', fields: { reconciliationResult: 'spawn-failed' }, now });
    setProcessState(db, sessionId, 'error', { errorCode: 'spawn-failed', now });
    return { ok: false, reason: `spawn-failed:${error?.code || 'unknown'}` };
  }

  const bound = advanceLaunch(db, {
    launchId, launchToken, from: 'supervisor_ready', to: 'child_identity_bound',
    fields: {
      childPid: child.pid,
      childStartIdentity: child.startIdentity || null,
      jobGroupIdentity: child.jobGroupIdentity || null,
      executablePath,
    },
    contentKey,
    now,
  });
  if (!bound.ok) return { ok: false, reason: bound.reason };

  const ptyBound = advanceLaunch(db, {
    launchId, launchToken, from: 'child_identity_bound', to: 'pty_bound',
    fields: { ptyIdentity: child.ptyIdentity || null }, now,
  });
  if (!ptyBound.ok) return { ok: false, reason: ptyBound.reason };

  const fence = openInputEpochFence(db, {
    epochId, sessionId, supervisorInstanceId, inputAuthorityGeneration: 1, now,
  });
  if (!fence.ok) return { ok: false, reason: fence.reason };

  const gate = canEnableInput({
    launch: ptyBound.launch,
    workspaceRevalidation: revalidateWorkspaceIdentity(identity, { projectMappingRevision: identity.projectMappingRevision }),
    grantRevoked,
    authBlocked,
    fenceOpen: readInputEpochFence(db, epochId)?.state === 'open',
  });
  if (!gate.ok) {
    blockInputEpoch(db, { epochId, reason: `input-not-enabled:${gate.blockers.join(',')}`, now });
    return { ok: false, reason: `input-refused:${gate.blockers.join(',')}` };
  }

  const enabled = advanceLaunch(db, { launchId, launchToken, from: 'pty_bound', to: 'input_enabled', now });
  if (!enabled.ok) return { ok: false, reason: enabled.reason };

  const broker = typeof brokerFactory === 'function'
    ? brokerFactory({ db, sessionId, epochId, supervisorInstanceId, child })
    : createInputBroker({ db, sessionId, epochId, supervisorInstanceId, ptyWrite: child.write });
  if (!broker) return { ok: false, reason: 'broker-factory-returned-nothing' };
  broker.transferLease(`lease:${randomUUID()}`);

  db.prepare(`
    UPDATE agent_session_epochs
       SET pid = ?, process_start_identity = ?, pty_identity = ?, process_state = 'running', authority_generation = 1
     WHERE epoch_id = ?
  `).run(child.pid, child.startIdentity || null, child.ptyIdentity || null, epochId);
  setProcessState(db, sessionId, 'running', { now });

  return { ok: true, broker, epochId, launchId, reason: 'input-enabled' };
}

/**
 * End a Session's process. Input is revoked FIRST, then the exact owned process is
 * signalled through the injected verified-termination authority.
 *
 * The returned `limitations` array is not decoration: section 10.3 and invariant
 * I11 require Orbit to say plainly what ending a Session does NOT do.
 */
export async function endSessionProcess(db, {
  sessionId, epochId, broker, terminateExact, reason = 'user-requested', profileKind = 'full_access', now = new Date(),
}) {
  ensureAgentSessionsSchema(db);

  // 1. Revoke input before signalling anything.
  if (broker) broker.revokeInput(`ending:${reason}`);
  const alreadyEnded = db.prepare('SELECT process_state FROM agent_session_epochs WHERE epoch_id = ?').get(String(epochId))?.process_state === 'ended';
  if (!alreadyEnded) setProcessState(db, sessionId, 'ending', { now });

  // 2. Signal only the exact owned process/tree.
  let termination = alreadyEnded ? { ok: true, reason: 'already-ended' } : { ok: false, reason: 'no-terminator-provided' };
  if (!alreadyEnded && typeof terminateExact === 'function') {
    try {
      termination = await terminateExact();
    } catch (error) {
      termination = { ok: false, reason: `terminate-failed:${error?.code || 'unknown'}` };
    }
  }

  endInputEpoch(db, { epochId, now });
  db.prepare(`
    UPDATE agent_session_epochs SET process_state = 'ended', ended_at = COALESCE(ended_at, ?), end_reason = COALESCE(end_reason, ?) WHERE epoch_id = ?
  `).run(iso(now), String(reason), String(epochId));
  setProcessState(db, sessionId, termination.ok ? 'ended' : 'ownership_uncertain', {
    errorCode: termination.ok ? null : 'termination-unproved',
    now,
  });

  const limitations = [
    'Ending this Session does not undo changes already made to the project.',
    'It does not reverse commands the agent already ran, or their effects on other systems.',
    'It does not remove anything you copied to the clipboard or saved to a file.',
  ];
  if (profileKind === 'full_access') {
    limitations.push(
      'Full Access may have started processes or services outside this Session. Orbit ends only the process it owns and cannot end those.',
    );
  }

  return { ok: termination.ok, reason: termination.reason, limitations };
}

/**
 * Startup reconciliation. Must complete before any writer, lease or terminal-reply
 * authority starts anywhere in the process.
 */
export async function reconcileAgentSessionsOnStartup(db, { verifyIdentity, liveSupervisorInstanceId = null, now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);

  // Composer receipts first: an unresolved receipt must block its epoch before the
  // fence pass decides anything about that epoch.
  const composer = reconcileComposerReceipts(db, { now });
  const fences = reconcileInputFences(db, { liveSupervisorInstanceId, now });

  const launches = [];
  for (const launch of unresolvedLaunches(db)) {
    const resolved = await reconcileLaunch(db, launch, { verifyIdentity, now });
    launches.push({ launchId: launch.launch_id, ...resolved });
  }

  const sessions = await reconcileAgentSessionProcesses(db, { now });

  return {
    ok: true,
    composerConverted: composer.converted.length,
    fencesBlocked: fences.blocked.length,
    launchesResolved: launches.length,
    launches,
    sessionsReconciled: sessions.reconciled.length,
    sessions,
  };
}

/**
 * Reconcile durable Session rows against the Supervisor's current ownership.
 * A PID alone is never ownership: the caller must prove that the current Orbit
 * runtime owns this exact Session and epoch. Anything else is fenced and ended
 * with one durable receipt so a ghost cannot remain visible forever.
 */
export async function reconcileAgentSessionProcesses(db, {
  isLiveOwnedProcess = () => false,
  sessionId = null,
  now = new Date(),
  reason = 'process-lost-on-reconcile',
} = {}) {
  ensureAgentSessionsSchema(db);
  const params = [];
  let where = "process_state IN ('running', 'starting')";
  if (sessionId != null) {
    where += ' AND session_id = ?';
    params.push(String(sessionId));
  }
  const rows = db.prepare(`SELECT * FROM agent_sessions WHERE ${where} ORDER BY created_at`).all(...params);
  const reconciled = [];
  const preserved = [];
  for (const session of rows) {
    const epoch = session.current_epoch_id
      ? db.prepare('SELECT * FROM agent_session_epochs WHERE epoch_id = ?').get(session.current_epoch_id)
      : db.prepare('SELECT * FROM agent_session_epochs WHERE session_id = ? ORDER BY started_at DESC LIMIT 1').get(session.session_id);
    let owned = false;
    try {
      const verdict = await isLiveOwnedProcess({ session, epoch });
      owned = verdict === true || verdict?.owned === true || verdict === 'live-owned';
    } catch {
      owned = false;
    }
    if (owned) {
      preserved.push(session.session_id);
      continue;
    }

    const epochId = String(epoch?.epoch_id || session.current_epoch_id || `reconcile:${session.session_id}`);
    const receipt = appendSessionEvent(db, {
      sessionId: session.session_id,
      epochId,
      eventKind: reason,
      provenance: 'orbit_trusted',
      payload: undefined,
      captureGeneration: 0,
    });
    if (epoch?.epoch_id) {
      endInputEpoch(db, { epochId: epoch.epoch_id, now });
      db.prepare(`
        UPDATE agent_session_epochs
           SET process_state = 'ended', ended_at = COALESCE(ended_at, ?),
               end_reason = COALESCE(end_reason, ?),
               authority_generation = authority_generation + 1
         WHERE epoch_id = ? AND process_state <> 'ended'
      `).run(iso(now), String(reason), epoch.epoch_id);
      db.prepare(`
        UPDATE agent_session_launch_operations
           SET state = 'ended', reconciliation_result = ?, reconciled_at = ?, updated_at = ?
         WHERE epoch_id = ? AND state NOT IN ('ended', 'ownership_uncertain')
      `).run(String(reason), iso(now), iso(now), epoch.epoch_id);
    }
    db.prepare(`
      UPDATE agent_sessions
         SET process_state = 'ended', last_error_code = ?, updated_at = ?
       WHERE session_id = ? AND process_state IN ('running', 'starting')
    `).run(String(reason), iso(now), session.session_id);
    reconciled.push({
      sessionId: session.session_id,
      epochId,
      reason,
      receipt: receipt.ok ? { sequence: receipt.sequence, eventKind: reason } : { ok: false, reason: receipt.reason },
    });
  }
  return { ok: true, inspected: rows.length, reconciled, preserved };
}

// ============================================================
// Gap #2 — liveness on reattach: mark an epoch/Session observed dead
// ============================================================
// The runtime (session-runtime.js) owns the actual OS-level liveness probe
// because only it holds the live process handle. This is the durable half:
// once the runtime observes a process it believed was running is actually
// gone — most often on a viewer reattach, days later, before the first
// keystroke reveals it the hard way — that observation has to be written down,
// not just held in the in-memory runtime record, or a server restart would
// forget it happened and a NEW reconciliation pass would have to rediscover
// the same fact from scratch.
//
// Observed death is stronger evidence than uncertain ownership: settle the
// existing epoch as ended. Repeated observations preserve its first reason,
// authority generation, and content-free lifecycle receipt.
export function recordEpochObservedDead(db, { sessionId, epochId, reason = 'observed-dead-on-reattach', now = new Date() } = {}) {
  ensureAgentSessionsSchema(db);
  const session = String(sessionId || '');
  const epoch = String(epochId || '');
  if (!session || !epoch) return { ok: false, reason: 'observed-dead-identity-incomplete' };

  // Known death settles history immediately. The same irreversible fence protects
  // input and terminal replies, even if no runtime broker survives the observation.
  db.transaction(() => {
    blockInputEpoch(db, { epochId: epoch, reason: 'process-exited', now });
    const changed = db.prepare(`
      UPDATE agent_session_epochs
         SET process_state = 'ended', ended_at = COALESCE(ended_at, ?),
             end_reason = COALESCE(end_reason, ?), authority_generation = authority_generation + 1
       WHERE epoch_id = ? AND session_id = ? AND process_state <> 'ended'
    `).run(iso(now), String(reason), epoch, session);
    db.prepare(`UPDATE agent_session_launch_operations
       SET state = 'ended', reconciliation_result = ?, reconciled_at = ?, updated_at = ?
       WHERE epoch_id = ? AND state <> 'ended'`).run(String(reason), iso(now), iso(now), epoch);
    if (changed.changes) {
      appendSessionEvent(db, { sessionId: session, epochId: epoch, eventKind: reason,
        provenance: 'orbit_trusted', payload: undefined, captureGeneration: 0 });
    }
    db.prepare(`UPDATE agent_sessions SET process_state = 'ended', last_error_code = ?, updated_at = ?
       WHERE session_id = ? AND process_state <> 'ended'`).run(String(reason), iso(now), session);
  })();
  return { ok: true, reason: 'epoch-marked-observed-dead' };
}

// ============================================================
// Gap #3 — resume through the vendor's own session
// ============================================================
// The recorded outcome set (recorded-outcomes.js, never edited by this module)
// keeps Orbit's OWN transcript at RAW_UNRECORDED_ONLY, so a server restart
// still loses Orbit's canonical event stream. What this section adds is
// independent of that axis: Claude Code keeps its OWN conversation state under
// the isolated CLAUDE_CONFIG_DIR amendment 001 already requires, addressable
// later with `--resume <id>`. Persisting the mapping from an Orbit Session to
// that vendor id, and offering the resume flag when relaunching, restores
// vendor-side continuity WITHOUT touching the transcript axis at all.
//
// THIS IS ENGINEERING CAPABILITY DATA, NOT A RECORDED-OUTCOMES AXIS. It gates
// nothing about whether a Session may launch — outcome-matrix.js and
// RECORDED_AXES still own that decision exclusively. It only decides whether
// a resume FLAG gets appended to an otherwise-already-admitted launch, and it
// degrades to "no resume flag, ordinary fresh launch" for anything it does not
// know how to resume — never to a guess.

/**
 * Which runners this module knows how to resume, and how.
 *
 * `resumeShape` is deliberately structural. Claude and AGY accept a flag, Codex
 * and Codex require a leading subcommand, and Grok/OpenCode have new-session
 * flags that must be removed on return. Flattening those into one `resumeFlag`
 * recreates the exact silent-fresh-launch failure this table exists to prevent.
 *
 * The argv below was checked against each installed CLI's own help for #7079.
 * OpenCode is supported because the root help (unlike `session --help`) proves
 * `--session <id>` continues a session. No path is inferred from the session
 * management subcommand.
 */
const VENDOR_RESUME_SUPPORT = Object.freeze({
  claude: Object.freeze({
    supported: true,
    resumeShape: 'append-flag',
    resumeSelector: '--resume',
    // Claude Code writes one JSONL transcript file per conversation under
    // <CLAUDE_CONFIG_DIR>/projects/<encoded-workspace-path>/<conversation-id>.jsonl.
    // Observed for #7079: `C:\Sivants Projects` encodes as
    // `C--Sivants-Projects`. The scanner still deliberately does not predict it:
    // captureVendorConversationId() deliberately does not depend on it: it scans
    // recursively for the newest matching file instead of predicting one path.
    captureMechanism: 'newest-jsonl-under-config-dir-projects',
    captureKind: 'claude-jsonl',
  }),
  codex: Object.freeze({
    supported: true,
    resumeShape: 'leading-subcommand',
    resumeSelector: 'resume',
    captureMechanism: 'newest-codex-rollout-session-meta',
    captureKind: 'codex-rollout-jsonl',
  }),
  grok: Object.freeze({
    supported: true,
    resumeShape: 'grok-resume-flag',
    resumeSelector: '--resume',
    captureMechanism: 'newest-grok-session-summary',
    captureKind: 'grok-summary-json',
  }),
  antigravity: Object.freeze({
    supported: true,
    resumeShape: 'append-flag',
    resumeSelector: '--conversation',
    captureMechanism: 'newest-antigravity-conversation-db',
    captureKind: 'antigravity-conversation-db',
  }),
  opencode: Object.freeze({
    supported: true,
    resumeShape: 'opencode-session-flag',
    resumeSelector: '--session',
    captureMechanism: 'newest-opencode-session-row',
    captureKind: 'opencode-sqlite',
  }),
});

const UNSUPPORTED_VENDOR_RESUME = Object.freeze({
  supported: false,
  resumeShape: null,
  resumeSelector: null,
  captureMechanism: null,
  captureKind: null,
});

export function vendorResumeSupportFor(agentId) {
  return VENDOR_RESUME_SUPPORT[normaliseRunnerId(agentId)] || UNSUPPORTED_VENDOR_RESUME;
}

function withoutOptions(args, optionsWithValues, booleanOptions) {
  const cleaned = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = String(args[index]);
    const withValue = optionsWithValues.find((option) => value === option || value.startsWith(`${option}=`));
    if (withValue) {
      if (value === withValue) index += 1;
      continue;
    }
    if (booleanOptions.includes(value)) continue;
    cleaned.push(args[index]);
  }
  return cleaned;
}

/**
 * Compose the vendor's complete resume invocation, or say plainly why not.
 *
 * NEVER silently starts a plain launch when a resume was actually requested —
 * `ok: false` tells the caller a real resume could not be attempted, so a
 * caller that cares (a UI showing "Resuming previous conversation...") can
 * show the true state ("could not resume; starting a new conversation")
 * instead of a fresh Session that looks like a continued one.
 */
export function buildResumeArgs({ agentId, vendorConversationId, baseArgs = [] } = {}) {
  const support = vendorResumeSupportFor(agentId);
  const args = Array.isArray(baseArgs) ? [...baseArgs] : [];
  if (!support.supported) {
    return { ok: false, args, reason: 'vendor-resume-unsupported', support };
  }
  const conversationId = String(vendorConversationId || '').trim();
  if (!conversationId) {
    return { ok: false, args, reason: 'no-vendor-conversation-id-recorded', support };
  }
  let composed;
  switch (support.resumeShape) {
    case 'leading-subcommand':
      composed = [support.resumeSelector, conversationId, ...args];
      break;
    case 'grok-resume-flag': {
      // --session-id names a NEW session. With --resume it is legal only when
      // --fork-session is also present, which is not Orbit's "keep talking" action.
      const cleaned = withoutOptions(args, ['--session-id', '-s'], ['--fork-session', '--continue', '-c']);
      composed = [...cleaned, support.resumeSelector, conversationId];
      break;
    }
    case 'opencode-session-flag': {
      // OpenCode's --fork creates a sibling and --continue selects a different
      // session. Remove both, plus any stale selector, before adding the exact id.
      const cleaned = withoutOptions(args, ['--session', '-s'], ['--fork', '--continue', '-c']);
      composed = [support.resumeSelector, conversationId, ...cleaned];
      break;
    }
    case 'append-flag':
      composed = [...args, support.resumeSelector, conversationId];
      break;
    default:
      return { ok: false, args, reason: 'vendor-resume-shape-unsupported', support };
  }
  return { ok: true, args: composed, reason: 'resume-args-built', support };
}

/**
 * Resolve the store the child actually uses from the same isolation decision
 * as launch. Shared-login runners read their real home; isolated runners read
 * their relocated store. There is no universal "Agent Sessions config dir".
 */
export function resolveVendorSessionStore({
  agentId, homeDir = homedir(), env = process.env, isolatedConfigDir = null,
  isolationDecision = null,
} = {}) {
  const support = vendorResumeSupportFor(agentId);
  if (!support.supported) return { ok: false, reason: 'vendor-resume-unsupported', support };
  const decision = isolationDecision || resolveConfigIsolation({ runnerId: agentId, homeDir, env });
  let rootDir;
  if (decision.isolate) {
    const isolated = String(isolatedConfigDir || '').trim();
    if (!isolated) return { ok: false, reason: 'isolated-config-dir-required', support, isolationDecision: decision };
    rootDir = normaliseRunnerId(agentId) === 'opencode'
      ? path.join(isolated, 'data', 'opencode')
      : isolated;
  } else {
    rootDir = String(decision.sharedConfigDir || '').trim();
    if (!rootDir) return { ok: false, reason: 'shared-config-dir-unavailable', support, isolationDecision: decision };
  }
  return { ok: true, rootDir, support, isolationDecision: decision };
}

async function readFirstLine(filePath, maxBytes = 64 * 1024) {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8').split(/\r?\n/, 1)[0];
  } finally {
    await handle.close();
  }
}

async function newestFile(rootDir, since, accepts) {
  const found = [];
  async function walk(current) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && accepts(entry.name, full)) {
        try {
          const stats = await stat(full);
          if (stats.mtimeMs >= since) found.push({ full, mtimeMs: stats.mtimeMs });
        } catch { /* deleted between readdir and stat */ }
      }
    }
  }
  await walk(rootDir);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found;
}

async function captureFromFileStore(captureKind, rootDir, since) {
  if (captureKind === 'claude-jsonl') {
    const files = await newestFile(path.join(rootDir, 'projects'), since, (name) => name.toLowerCase().endsWith('.jsonl'));
    if (!files[0]) return null;
    return { vendorConversationId: path.basename(files[0].full, '.jsonl'), filePath: files[0].full };
  }
  if (captureKind === 'codex-rollout-jsonl') {
    const files = await newestFile(path.join(rootDir, 'sessions'), since,
      (name) => name.startsWith('rollout-') && name.toLowerCase().endsWith('.jsonl'));
    for (const candidate of files) {
      try {
        const first = JSON.parse(await readFirstLine(candidate.full));
        const id = first?.type === 'session_meta' && (first.payload?.id || first.payload?.session_id);
        if (id) return { vendorConversationId: String(id), filePath: candidate.full };
      } catch { /* incomplete or non-session rollout; try the next candidate */ }
    }
    return null;
  }
  if (captureKind === 'grok-summary-json') {
    const files = await newestFile(path.join(rootDir, 'sessions'), since, (name) => name === 'summary.json');
    for (const candidate of files) {
      try {
        const summary = JSON.parse(await readFile(candidate.full, 'utf8'));
        const id = summary?.info?.id || summary?.info?.session_id;
        if (id) return { vendorConversationId: String(id), filePath: candidate.full };
      } catch { /* a file can be between atomic-write states; poll again */ }
    }
    return null;
  }
  if (captureKind === 'antigravity-conversation-db') {
    const files = await newestFile(path.join(rootDir, 'conversations'), since, (name) => name.toLowerCase().endsWith('.db'));
    if (!files[0]) return null;
    return { vendorConversationId: path.basename(files[0].full, '.db'), filePath: files[0].full };
  }
  return null;
}

function newestOpenCodeSession(dbPath, since, workspaceRoot) {
  const db = openNativeDatabase(dbPath, { readonly: true, fileMustExist: true });
  try {
    const where = ['time_created >= ?'];
    const values = [since];
    if (workspaceRoot) {
      where.push('directory = ?');
      values.push(String(workspaceRoot));
    }
    return db.prepare(`SELECT id, time_created FROM session WHERE ${where.join(' AND ')} ORDER BY time_created DESC LIMIT 1`).get(...values) || null;
  } finally {
    db.close?.();
  }
}

/**
 * Best-effort capture from the selected vendor's measured store after
 * `sinceTimeMs`.
 *
 * This is deliberately a POLL over a bounded window, not a filesystem watcher:
 * the directory frequently does not exist yet at the moment a Session launches
 * (Claude Code creates it lazily on first write), and a watcher on a
 * not-yet-existing path is exactly the kind of "looks like it's working"
 * silent failure this whole gap exists to avoid. Every exit path returns a
 * named reason; there is no branch that returns `ok: true` on a guess.
 *
 * CLI argv and store layouts were measured for #7079. Tests use synthetic
 * layouts and a synthetic OpenCode database; capture never starts a vendor CLI.
 */
export async function captureVendorConversationId({
  agentId = 'claude-code', configDir = null, homeDir = homedir(), env = process.env,
  isolatedConfigDir = null, isolationDecision = null, workspaceRoot = null,
  sinceTimeMs, timeoutMs = 8000, pollIntervalMs = 250,
} = {}) {
  const support = vendorResumeSupportFor(agentId);
  if (!support.supported) return { ok: false, reason: 'vendor-resume-unsupported' };
  // `configDir` is retained as a Claude-only compatibility seam for callers and
  // old fixtures. Every production caller uses the isolation decision below.
  const store = configDir !== null && configDir !== undefined
    ? { ok: true, rootDir: String(configDir).trim(), support }
    : resolveVendorSessionStore({ agentId, homeDir, env, isolatedConfigDir, isolationDecision });
  if (!store.ok) return { ok: false, reason: store.reason };
  if (!store.rootDir) return { ok: false, reason: 'config-dir-required' };
  const since = Number.isFinite(Number(sinceTimeMs)) ? Number(sinceTimeMs) : Date.now();
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  const interval = Math.max(25, Number(pollIntervalMs) || 250);

  // eslint-disable-next-line no-constant-condition
  while (true) {
    let candidate = null;
    try {
      if (support.captureKind === 'opencode-sqlite') {
        const dbPath = path.join(store.rootDir, 'opencode.db');
        // Query the row timestamp rather than the main file mtime. OpenCode uses WAL,
        // so a new committed row can exist while opencode.db itself still looks old.
        const row = newestOpenCodeSession(dbPath, since, workspaceRoot);
        if (row?.id) candidate = { vendorConversationId: String(row.id), filePath: dbPath };
      } else {
        candidate = await captureFromFileStore(support.captureKind, store.rootDir, since);
      }
    } catch { /* absent, locked, or mid-write store; retry inside the bounded poll */ }
    if (candidate) {
      return {
        ok: true,
        vendorConversationId: candidate.vendorConversationId,
        filePath: candidate.filePath,
        mechanism: support.captureMechanism,
        reason: 'vendor-conversation-captured',
      };
    }
    if (Date.now() >= deadline) return { ok: false, reason: 'capture-timeout' };
    await new Promise((resolve) => { setTimeout(resolve, interval); });
  }
}

/**
 * Persist (or overwrite) the captured vendor-conversation mapping for a
 * Session. One row per Session, deliberately — see the table comment in
 * schema.js for why overwriting on a later capture is correct rather than
 * appending a history nobody would read.
 */
export function recordVendorConversationCapture(db, {
  sessionId, agentId, epochId, vendorConversationId = null, captureState, captureMechanism = null,
  captureReason = null, now = new Date(),
} = {}, contentKey) {
  ensureAgentSessionsSchema(db);
  const session = String(sessionId || '');
  if (!session) return { ok: false, reason: 'vendor-conversation-identity-incomplete' };

  const encId = vendorConversationId == null ? null : encryptContent(contentKey, String(vendorConversationId));
  db.prepare(`
    INSERT INTO agent_session_vendor_conversations (
      session_id, agent_id, vendor_conversation_id_enc, capture_state,
      capture_mechanism, capture_reason, last_epoch_id, captured_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      agent_id = excluded.agent_id,
      vendor_conversation_id_enc = COALESCE(excluded.vendor_conversation_id_enc, agent_session_vendor_conversations.vendor_conversation_id_enc),
      capture_state = excluded.capture_state,
      capture_mechanism = excluded.capture_mechanism,
      capture_reason = excluded.capture_reason,
      last_epoch_id = excluded.last_epoch_id,
      captured_at = CASE WHEN excluded.vendor_conversation_id_enc IS NOT NULL THEN excluded.captured_at
                         ELSE agent_session_vendor_conversations.captured_at END,
      updated_at = excluded.updated_at
  `).run(
    session,
    String(agentId || ''),
    encId,
    String(captureState || 'not_captured'),
    captureMechanism == null ? null : String(captureMechanism),
    captureReason == null ? null : String(captureReason),
    epochId == null ? null : String(epochId),
    encId ? iso(now) : null,
    iso(now),
  );
  return { ok: true, reason: 'vendor-conversation-capture-recorded' };
}

/** Read and decrypt the vendor-conversation mapping for a Session, if any. */
export function readVendorConversationCapture(db, sessionId, contentKey) {
  ensureAgentSessionsSchema(db);
  const row = db.prepare('SELECT * FROM agent_session_vendor_conversations WHERE session_id = ?')
    .get(String(sessionId || ''));
  if (!row) return { ok: true, present: false, reason: 'no-vendor-conversation-recorded' };

  let vendorConversationId = null;
  if (row.vendor_conversation_id_enc) {
    const decrypted = decryptContent(contentKey, row.vendor_conversation_id_enc);
    if (!decrypted.ok) {
      return { ok: false, present: true, readable: false, reason: decrypted.reason, row };
    }
    vendorConversationId = decrypted.value;
  }
  return {
    ok: true,
    present: true,
    readable: true,
    vendorConversationId,
    agentId: row.agent_id,
    captureState: row.capture_state,
    captureMechanism: row.capture_mechanism,
    lastEpochId: row.last_epoch_id,
    capturedAt: row.captured_at,
  };
}

export { mintSupervisorInstanceId };

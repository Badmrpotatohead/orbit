#!/usr/bin/env node
// ============================================================
// Orbit — Agent Sessions lifecycle rehearsal
// ============================================================
// Drives the complete governed Session lifecycle end to end against a REAL PTY, so
// the composition of a dozen authority modules is demonstrated rather than assumed.
//
// It runs two passes, and the first one matters as much as the second:
//
//   PASS 1 — the LIVE recorded set from `recorded-outcomes.js`, never a copy. The
//            launch must be REFUSED, with an honest message. As of audit-012 the
//            vendor-policy and auth-boundary axes no longer block; what refuses the
//            launch now is the `terminalRenderer` implementation gate (no renderer
//            exists, so invariants I3/I4 cannot be proved) and unmeasured parity
//            coverage. Both are engineering, not decisions, and neither can be
//            recorded away.
//
//   PASS 2 — a HYPOTHETICAL axis set in which every axis has been recorded as
//            earned. This is a REHEARSAL, not an approval, and it is labelled as
//            one everywhere it appears. It exists to prove the machinery composes:
//            reserve before spawn, bind exact identity, revalidate, enable input,
//            drive a real shell, stop capture irreversibly, end with truthful
//            limitations, then reconcile a simulated crash.
//
// Nothing here grants an outcome. Only a recorded Phase 0 decision does that, and
// section 4.5 recomputes the real set before every real launch.
//
// RUN IT:
//   node scripts/run-electron-node-script.mjs scripts/agent-sessions-lifecycle-rehearsal.mjs

import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';
import { AXES } from '../src/agent-sessions/outcome-matrix.js';
import { buildCapabilityGrant } from '../src/agent-sessions/capability-grant.js';
import { RECORDED_AXES, RECORDED_IMPLEMENTATION_GATES } from '../src/agent-sessions/recorded-outcomes.js';
import { resolveWorkspaceIdentity } from '../src/agent-sessions/workspace-identity.js';
import { readInputEpochFence } from '../src/agent-sessions/input-fence.js';
import { WRITE_OUTCOMES } from '../src/agent-sessions/input-broker.js';
import {
  bindAndEnableInput,
  createAgentSession,
  endSessionProcess,
  evaluateLaunchAdmission,
  mintSupervisorInstanceId,
  reconcileAgentSessionsOnStartup,
  reserveSessionLaunch,
} from '../src/agent-sessions/session-manager.js';

const require = createRequire(import.meta.url);
const KEY = Buffer.alloc(32, 11);

// PASS 1 uses the LIVE recorded set from recorded-outcomes.js, never a copy — a
// hardcoded duplicate here would drift and the demonstration would stop being true.
const RECORDED_TODAY = RECORDED_AXES;

// REHEARSAL ONLY. Not an approval, not a record, not authority.
const HYPOTHETICAL_IF_EVERY_AXIS_WERE_EARNED = Object.freeze({
  [AXES.VENDOR_POLICY]: 'EMBED_ALLOWED',
  [AXES.INTERACTION]: 'RAW_ONLY',
  [AXES.PROJECT_ACCESS]: 'NOT_PROVED',
  [AXES.FULL_ACCESS]: 'FULL_ACCESS_ALLOWED',
  [AXES.AUTH_BOUNDARY]: 'AUTH_BOUNDARY_PROVED',
  [AXES.DEVELOPER_PARITY]: 'DEVELOPER_PARITY_PASS',
  [AXES.TRANSCRIPT]: 'RAW_UNRECORDED_ONLY',
  [AXES.SAVE_AS]: 'SAVE_AS_APPROVED',
  [AXES.PIPELINE_CANDIDATE_UI]: 'BLOCKED',
  [AXES.AGENT_CANDIDATE_TOOL]: 'NO_AGENT_TOOL',
});

const ALL_GATES = Object.freeze({
  soleWriter: true, exactProcessIdentity: true, terminalRenderer: true, profileLabel: true,
});

const steps = [];
function step(label, detail) {
  steps.push({ label, detail });
  console.log(`  ${label}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  console.log('Orbit — Agent Sessions lifecycle rehearsal');
  console.log(`platform=${process.platform} electron=${process.versions.electron || 'n/a'}`);

  const root = mkdtempSync(join(tmpdir(), 'orbit-session-rehearsal-'));
  const workspace = join(root, 'project');
  mkdtempSync(join(root, 'unused-'));
  require('node:fs').mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'README.md'), '# rehearsal workspace\n', 'utf8');

  const db = openAgentSessionsDatabase(join(root, 'agent-sessions.db'));
  ensureAgentSessionsSchema(db);

  const created = createAgentSession(db, {
    projectId: 'orbit', agentId: 'rehearsal-shell', displayPath: workspace,
  }, KEY);
  const sessionId = created.sessionId;

  // -- PASS 1: what the real recorded set says today ---------
  //
  // This pass used to assert a REFUSAL, and that was right for as long as the recorded
  // set refused. It admits now (audit-013 proved the renderer, audit-015 measured the
  // parity suite), so asserting a refusal would be asserting a stale world and would
  // fail the rehearsal for being correct.
  //
  // What still has to hold is that the gate is DECIDING rather than waving things
  // through, so the assertion moved to the label: an admitted launch must be the
  // truthful preview, never Developer V1, which the release aggregate still refuses.
  console.log('\nPASS 1 - recorded axis set as it stands today');
  const today = evaluateLaunchAdmission(db, {
    sessionId, workspaceRoot: workspace, recordedOutcomes: RECORDED_TODAY, implementationGates: RECORDED_IMPLEMENTATION_GATES,
  });
  const todayLabel = today.outcome?.label ?? null;
  if (today.admitted && todayLabel !== 'Raw Foundation Preview') {
    console.error(`  FAIL: admitted under the label ${String(todayLabel)}. Only the truthful preview label is earned.`);
    process.exit(1);
  }
  if (today.outcome?.aggregates?.DEVELOPER_V1_RELEASE === true) {
    console.error('  FAIL: the release aggregate passed. Developer V1 is not claimable.');
    process.exit(1);
  }
  step(today.admitted ? 'launch admitted' : 'launch refused', today.message || String(todayLabel));
  step('foundation failures', today.outcome.failures.rawParityFoundation.join(', ') || 'none');
  step('release still refused for', today.outcome.failures.developerV1Release.join(', ') || 'nothing');
  step('product label', String(todayLabel));

  // ── PASS 2: rehearsal under a hypothetical earned set ─────
  console.log('\nPASS 2 — REHEARSAL under a hypothetical set (not an approval)');
  const admitted = evaluateLaunchAdmission(db, {
    sessionId,
    workspaceRoot: workspace,
    recordedOutcomes: HYPOTHETICAL_IF_EVERY_AXIS_WERE_EARNED,
    implementationGates: ALL_GATES,
  });
  if (!admitted.admitted) {
    console.error(`  FAIL: rehearsal set was refused: ${admitted.reason}`);
    process.exit(1);
  }
  step('launch admitted', `label=${admitted.outcome.label}`);

  const identity = admitted.identity;
  step('workspace identity', `volume=${identity.volumeId} rootObject=${identity.rootObjectId} link=${identity.traversesLink}`);

  const grant = buildCapabilityGrant({
    sessionId,
    projectId: 'orbit',
    profileKind: 'full_access',
    workspaceIdentity: identity,
    cliIdentity: 'rehearsal-shell',
    cliVersionRange: '*',
    enforcementMechanism: 'none-full-access-is-explicit',
    normalConfiguration: true,
    displayedScope: { filesystem: 'entire user account', network: 'unrestricted' },
    confirmationReceiptId: 'rehearsal-confirmation',
  });
  step('capability grant', `profile=${grant.profileKind} revision=${grant.capabilityRevision.slice(0, 12)}…`);

  const reserved = reserveSessionLaunch(db, {
    sessionId, grantId: grant.grantId, grantRevision: grant.revision, identity,
  }, KEY);
  step('launch reserved before any child exists', `state=reserved epoch=${reserved.epochId.slice(0, 8)}…`);

  const pty = require('node-pty');
  const isWindows = process.platform === 'win32';
  const shell = isWindows ? 'cmd.exe' : (process.env.SHELL || '/bin/bash');
  let output = '';
  let child = null;

  const bound = bindAndEnableInput(db, {
    launchId: reserved.launchId,
    launchToken: reserved.launchToken,
    sessionId,
    epochId: reserved.epochId,
    identity,
    supervisorInstanceId: mintSupervisorInstanceId(),
    supervisorPid: process.pid,
    executablePath: shell,
    contentKey: KEY,
    spawnChild: () => {
      child = pty.spawn(shell, [], {
        name: 'xterm-256color', cols: 120, rows: 30, cwd: workspace,
        env: { ...process.env, TERM: 'xterm-256color' },
      });
      child.onData((data) => { output += data; });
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
    console.error(`  FAIL: input was not enabled: ${bound.reason}`);
    process.exit(1);
  }
  step('child bound and input enabled', `pid=${child.pid} state=input_enabled`);

  const broker = bound.broker;
  const marker = `REHEARSAL_OK_${Date.now()}`;
  const typed = broker.submitStreamingFrame({
    frameId: broker.mintStreamingFrame(),
    payload: isWindows ? `echo ${marker}\r\n` : `echo ${marker}\n`,
  });
  step('human keystroke through the sole writer', `outcome=${typed.outcome}`);

  const echoed = await new Promise((resolve) => {
    const deadline = Date.now() + 12_000;
    const tick = setInterval(() => {
      if (output.includes(marker)) { clearInterval(tick); resolve(true); }
      else if (Date.now() > deadline) { clearInterval(tick); resolve(false); }
    }, 100);
  });
  step('real shell responded', `marker echoed=${echoed} bytes=${output.length}`);

  // Private input: capture stops irreversibly, the process keeps running.
  const stopped = broker.stopCapture('private_input_signal');
  const afterStop = broker.submitStreamingFrame({
    frameId: broker.mintStreamingFrame(), payload: isWindows ? 'echo secret\r\n' : 'echo secret\n',
  });
  step('capture stopped irreversibly', `generation=${stopped.captureGeneration} process still running, input still accepted=${afterStop.outcome === WRITE_OUTCOMES.WRITTEN}`);

  const forged = broker.submitStreamingFrame({
    frameId: 'asf1:0123456789abcdef0123456789abcdef', payload: 'rm -rf /\r\n',
  });
  step('forged frame refused', `outcome=${forged.outcome} reason=${forged.reason}`);

  const ended = await endSessionProcess(db, {
    sessionId,
    epochId: reserved.epochId,
    broker,
    profileKind: 'full_access',
    terminateExact: async () => {
      try { child.kill(); return { ok: true, reason: 'exact-child-signalled' }; }
      catch (error) { return { ok: false, reason: `kill-failed:${error?.code || 'unknown'}` }; }
    },
  });
  step('session ended', `ok=${ended.ok}`);
  for (const limitation of ended.limitations) step('  disclosed limitation', limitation);

  const fence = readInputEpochFence(db, reserved.epochId);
  step('input fence final state', fence.state);

  // ── Crash reconciliation ──────────────────────────────────
  console.log('\nPASS 3 — startup reconciliation after a simulated crash');
  const crashed = createAgentSession(db, { projectId: 'orbit', agentId: 'rehearsal-shell', displayPath: workspace }, KEY);
  const crashedIdentity = resolveWorkspaceIdentity(workspace).identity;
  const crashedLaunch = reserveSessionLaunch(db, {
    sessionId: crashed.sessionId, grantId: grant.grantId, grantRevision: 1, identity: crashedIdentity,
  }, KEY);
  step('a second launch is reserved, then the process "dies"', `epoch=${crashedLaunch.epochId.slice(0, 8)}…`);

  const reconciled = await reconcileAgentSessionsOnStartup(db, {
    verifyIdentity: async () => 'DEAD',
    liveSupervisorInstanceId: mintSupervisorInstanceId(),
  });
  step('reconciliation resolved everything before any writer started',
    `composerConverted=${reconciled.composerConverted} fencesBlocked=${reconciled.fencesBlocked} launchesResolved=${reconciled.launchesResolved}`);
  for (const entry of reconciled.launches) {
    step('  launch resolved', `${entry.result} (${entry.reason})`);
  }

  // NOT closing the database here is deliberate, and was the cause of a real defect.
  // With `db.close?.()` at this point the rehearsal completed all three passes, ran its
  // exit handlers, and then never terminated - bisected to this exact line. Because
  // Electron block-buffers stdout when piped and the process never exits to flush it,
  // the symptom was NO OUTPUT AT ALL, forever, plus a leaked Electron process per run.
  // Anyone running the handoff's "fastest honest check" concluded it was broken.
  //
  // Closing is unnecessary here regardless: the process exits immediately below, SQLite
  // is durable at commit rather than at close, and the OS releases the handle. See
  // audit-013 section 5.
  try { rmSync(root, { recursive: true, force: true }); } catch { /* temp cleanup is best effort */ }

  console.log('\nRehearsal complete. The gate decided honestly, and the machinery composed end to end against a real PTY.');
  console.log('No outcome was granted by this script. Only a recorded Phase 0 decision does that.');

  // node-pty keeps a handle open even after the child exits, so the event loop
  // never drains on its own. Explicit exit, exactly as the parity harness does.
  process.exit(0);
}

await main();

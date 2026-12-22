// ============================================================
// Orbit — Agent Sessions capture-gate evidence
// ============================================================
// The evidence the TRANSCRIPT axis is waiting on.
//
// `recorded-outcomes.js` records TRANSCRIPT as RAW_UNRECORDED_ONLY with the note that it
// "cannot be LOCAL_TRANSCRIPT_APPROVED until the amendment's capture gate has been
// exercised against a real Session". This script is that exercise. It does NOT change the
// axis: producing evidence and recording a decision are two different acts, and only the
// second is a product owner's to make.
//
// WHY A SCRIPT AND NOT A TEST. The unit suite proves the capture gate against cmd.exe,
// which is the right instrument for a decision function. The axis is about a REAL Session
// with the REAL agent CLI signed in to the isolated config directory amendment 001
// requires — a thing that costs a model turn, touches the operator's own subscription and
// cannot run unattended. That is a supervised measurement, not a test.
//
// WHAT IT MEASURES, in one governed launch per arm:
//   1. AUTHENTICATED  — recording begins, real agent output is captured as
//                       untrusted_terminal, every event decrypts, a snapshot exists.
//   2. NO PLAINTEXT   — a distinctive string from the session is provably absent from
//                       every column this subsystem owns, via assertNoPlaintextContent.
//   3. UNAUTHENTICATED— an identical launch with no observed credential records NOTHING,
//                       proved only after real bytes have demonstrably arrived, so an
//                       empty store is a decision rather than a race.
//   4. REATTACH       — with the supervisor gone and a valid snapshot, the grade is
//                       RECORDED_RESTART rather than READ_ONLY.
//   5. DELETION       — the transcript can be removed, and says only what it can honestly
//                       claim about erasure.
//
// RUN IT (supervised; spends one small model turn on the operator's own account):
//   ORBIT_CAPTURE_EVIDENCE=1 node scripts/run-electron-node-script.mjs scripts/agent-sessions-capture-gate-evidence.mjs
//
// Output: context/audits/agent-sessions-capture-gate-evidence.json

import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';
import {
  assertNoPlaintextContent,
  deleteTranscript,
  readSessionEvents,
  resolveReattachGrade,
} from '../src/agent-sessions/transcript-store.js';
import {
  endAgentSession,
  getLiveSession,
  startAgentSession,
  _resetRuntimeForTests,
} from '../src/agent-sessions/session-runtime.js';
import { AGENT_SESSION_CONFIG_DIR_NAME } from '../src/agent-sessions/recorded-outcomes.js';

const require = createRequire(import.meta.url);
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const CONTENT_KEY = Buffer.alloc(32, 19);
const REAL_CONFIG_DIR = join(homedir(), '.orbit', AGENT_SESSION_CONFIG_DIR_NAME);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(condition, { timeoutMs = 45_000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let met = false;
    try { met = !!(await condition()); } catch { met = false; }
    if (met) return true;
    if (Date.now() > deadline) return false;
    await delay(200);
  }
}

function freshDb(root) {
  const db = openAgentSessionsDatabase(join(root, 'agent-sessions.db'));
  ensureAgentSessionsSchema(db);
  return db;
}

function workspaceIn(root) {
  const workspace = join(root, 'project');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'README.md'), '# capture gate evidence\n', 'utf8');
  return workspace;
}

function replayBytes(sessionId) {
  const record = getLiveSession(sessionId);
  return record ? (record.replay || []).join('').length : 0;
}

/**
 * One governed launch of the REAL agent CLI.
 *
 * `orbitDir` decides the arm: the runtime derives the isolated config directory from it,
 * so pointing it at the operator's real ~/.orbit gives an authenticated Session, and
 * pointing it at an empty temp directory gives an unauthenticated one — the same code
 * path either way, which is the point.
 */
async function launch({ orbitDir, root, cliPath }) {
  _resetRuntimeForTests();
  const db = freshDb(root);
  const started = startAgentSession(db, {
    projectId: 'orbit',
    projectName: 'Orbit',
    workspaceRoot: workspaceIn(root),
    agentId: 'claude-code',
    agentLabel: 'Claude Code',
    command: cliPath,
    cols: 120,
    rows: 36,
    orbitDir,
    cliVersion: null,
    profileKind: 'full_access',
    confirmationReceiptId: 'capture-gate-evidence',
    contentKey: CONTENT_KEY,
  });
  return { db, started };
}

async function main() {
  const findings = {};
  if (process.env.ORBIT_CAPTURE_EVIDENCE !== '1') {
    console.log('Refusing to run unattended.');
    console.log('This launches the real agent CLI and spends a model turn on your own account.');
    console.log('Re-run with ORBIT_CAPTURE_EVIDENCE=1 with an operator present.');
    process.exit(2);
  }

  // This script's whole purpose is to launch real Sessions, so it opts in to the ship
  // switch explicitly. ORBIT_CAPTURE_EVIDENCE=1 above is the operator's consent to spend
  // a model turn; this is the separate statement that the feature may run at all.
  process.env.ORBIT_AGENT_SESSIONS = '1';

  const cliPath = process.env.ORBIT_AGENT_CLI_PATH
    || join(process.env.USERPROFILE || homedir(), '.local', 'bin', 'claude.exe');
  if (!existsSync(cliPath)) {
    console.log(`Agent CLI not found at ${cliPath}; set ORBIT_AGENT_CLI_PATH.`);
    process.exit(2);
  }
  findings.cliPath = cliPath;
  findings.isolatedConfigDir = REAL_CONFIG_DIR;
  findings.isolatedConfigSignedIn = existsSync(join(REAL_CONFIG_DIR, '.credentials.json'));
  if (!findings.isolatedConfigSignedIn) {
    console.log(`The isolated config dir ${REAL_CONFIG_DIR} is not signed in; the authenticated arm cannot run.`);
    process.exit(2);
  }

  // ── Arm 1: authenticated ────────────────────────────────────
  const authRoot = mkdtempSync(join(tmpdir(), 'orbit-capture-auth-'));
  const auth = await launch({ orbitDir: join(homedir(), '.orbit'), root: authRoot, cliPath });
  if (!auth.started.ok) {
    console.log(`FATAL: authenticated launch refused — ${auth.started.message || auth.started.reason}`);
    process.exit(1);
  }
  const authSession = auth.started.sessionId;

  const captured = await waitUntil(
    () => readSessionEvents(auth.db, authSession, {}, CONTENT_KEY)
      .some((entry) => entry.row.event_kind === 'pty_output'),
    { label: 'first captured pty_output from the real CLI' },
  );

  // Wait for a snapshot from the SHIPPED default interval rather than shortening it.
  // Measuring a configured-fast path would prove the mechanism works and say nothing
  // about whether a real Session ever actually produces one — and a Session that never
  // snapshots can only ever reattach READ_ONLY, which is the outcome this whole axis
  // exists to improve on. The default is 45s, so this deliberately waits longer.
  const snapshotArrived = await waitUntil(
    () => (auth.db.prepare('SELECT COUNT(*) AS n FROM agent_session_snapshots WHERE session_id = ?')
      .get(authSession)?.n ?? 0) > 0,
    { timeoutMs: 90_000, label: 'the first terminal snapshot at the default interval' },
  );

  const events = readSessionEvents(auth.db, authSession, {}, CONTENT_KEY);
  const ptyEvents = events.filter((entry) => entry.row.event_kind === 'pty_output');
  const unreadable = events.filter((entry) => entry.readable !== true);
  const provenances = [...new Set(events.map((entry) => entry.row.provenance))];

  const snapshotCount = auth.db
    .prepare('SELECT COUNT(*) AS n FROM agent_session_snapshots WHERE session_id = ?')
    .get(authSession)?.n ?? 0;

  // A distinctive string the CLI actually printed. If ANY column holds it in the clear,
  // the encryption boundary leaks.
  const probe = 'Claude Code';
  const plaintextHits = assertNoPlaintextContent(auth.db, probe);

  findings.authenticated = {
    launched: true,
    recordingBegan: captured,
    eventCount: events.length,
    ptyOutputEvents: ptyEvents.length,
    provenances,
    unreadableEvents: unreadable.length,
    snapshots: snapshotCount,
    snapshotArrivedAtDefaultInterval: snapshotArrived,
    plaintextProbe: probe,
    plaintextHits,
  };

  // ── Reattach grade with the supervisor gone ─────────────────
  findings.reattach = {
    withSnapshot: resolveReattachGrade({
      supervisorAlive: false, transcriptState: 'recording', hasValidSnapshot: snapshotCount > 0,
    }),
    withoutSnapshot: resolveReattachGrade({
      supervisorAlive: false, transcriptState: 'recording', hasValidSnapshot: false,
    }),
    liveSupervisor: resolveReattachGrade({
      supervisorAlive: true, transcriptState: 'recording', hasValidSnapshot: false,
    }),
  };

  await endAgentSession(auth.db, authSession, { reason: 'evidence-complete' });

  // ── Deletion ────────────────────────────────────────────────
  const deleted = deleteTranscript(auth.db, authSession, { contentKey: CONTENT_KEY });
  const eventsAfterDelete = readSessionEvents(auth.db, authSession, {}, CONTENT_KEY);
  findings.deletion = {
    ok: deleted.ok !== false,
    claim: deleted.claim || deleted.reason || null,
    eventsRemaining: eventsAfterDelete.length,
  };
  auth.db.close?.();
  try { rmSync(authRoot, { recursive: true, force: true }); } catch { /* best effort */ }

  // ── Arm 2: unauthenticated ──────────────────────────────────
  // An empty orbitDir means an empty isolated config dir: no observed credential, which
  // is precisely the state a login prompt appears in.
  const anonRoot = mkdtempSync(join(tmpdir(), 'orbit-capture-anon-'));
  const anonOrbitDir = join(anonRoot, 'orbit-home');
  mkdirSync(anonOrbitDir, { recursive: true });
  const anon = await launch({ orbitDir: anonOrbitDir, root: anonRoot, cliPath });

  let anonFindings = { launched: false };
  if (anon.started.ok) {
    const anonSession = anon.started.sessionId;
    // Prove real bytes arrived BEFORE concluding nothing was stored, so an empty store
    // is a refusal rather than a race we happened to win.
    const sawOutput = await waitUntil(() => replayBytes(anonSession) > 0,
      { label: 'real PTY output on the unauthenticated arm' });
    await delay(6_000);
    const anonEvents = readSessionEvents(anon.db, anonSession, {}, CONTENT_KEY);
    anonFindings = {
      launched: true,
      realOutputArrived: sawOutput,
      replayBytes: replayBytes(anonSession),
      eventCount: anonEvents.length,
      recordedNothing: anonEvents.length === 0,
    };
    await endAgentSession(anon.db, anonSession, { reason: 'evidence-complete' });
  }
  anon.db.close?.();
  findings.unauthenticated = anonFindings;
  try { rmSync(anonRoot, { recursive: true, force: true }); } catch { /* best effort */ }

  // ── Verdict ─────────────────────────────────────────────────
  const a = findings.authenticated;
  const u = findings.unauthenticated;
  const proved = a.recordingBegan
    && a.ptyOutputEvents > 0
    && a.unreadableEvents === 0
    && a.provenances.every((p) => p === 'untrusted_terminal' || p === 'orbit_trusted')
    && a.plaintextHits.length === 0
    && a.snapshots > 0
    && findings.reattach.withSnapshot.grade === 'recorded_restart'
    && findings.reattach.withoutSnapshot.grade === 'read_only'
    && u.launched === true
    && u.realOutputArrived === true
    && u.recordedNothing === true
    && findings.deletion.eventsRemaining === 0;

  findings.verdict = proved ? 'CAPTURE_GATE_EXERCISED_AGAINST_A_REAL_SESSION' : 'NOT_PROVED';
  findings.note = 'Evidence only. The TRANSCRIPT axis is unchanged and remains a recorded decision.';
  findings.generatedAt = new Date().toISOString();

  const outPath = join(repoRoot, 'context', 'audits', 'agent-sessions-capture-gate-evidence.json');
  writeFileSync(outPath, `${JSON.stringify(findings, null, 2)}\n`, 'utf8');

  console.log('Orbit — Agent Sessions capture-gate evidence');
  console.log(`authenticated : recorded=${a.recordingBegan} events=${a.eventCount} pty=${a.ptyOutputEvents} snapshots=${a.snapshots} unreadable=${a.unreadableEvents}`);
  console.log(`              : provenances=${a.provenances.join(',')} plaintextLeaks=${a.plaintextHits.length}`);
  console.log(`unauthenticated: output arrived=${u.realOutputArrived} bytes=${u.replayBytes ?? 0} recorded=${u.eventCount ?? 'n/a'}`);
  console.log(`reattach       : snapshot=${findings.reattach.withSnapshot.grade} none=${findings.reattach.withoutSnapshot.grade} live=${findings.reattach.liveSupervisor.grade}`);
  console.log(`deletion       : remaining=${findings.deletion.eventsRemaining} claim=${findings.deletion.claim}`);
  console.log(`verdict        : ${findings.verdict}`);
  console.log(`report         : ${outPath}`);

  process.exit(proved ? 0 : 1);
}

await main();

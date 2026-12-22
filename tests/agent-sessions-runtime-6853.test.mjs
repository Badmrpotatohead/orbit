// Agent Sessions — surface identity, billing disclosure, and the live runtime.
//
// The billing half pins spec v0.4 §2.2: Apollo chat spends the Sivants account and
// an Agent Session spends the user's own vendor subscription. A user who confuses
// the two makes cost decisions on a false premise, which §2.2 treats as a product
// truthfulness failure, so the distinction has to survive refactoring.
//
// The runtime half pins the one property the renderer must never be able to break:
// it supplies bytes, and nothing else. Frame identity is minted by trusted code.

// The ship switch (src/agent-sessions/availability.js) withholds Agent Sessions from any
// build that has not opted in, and a test process reads as packaged because it sets no
// packaged signal — which is the safe default working as designed. These tests exercise
// the feature deliberately, so they opt in deliberately, exactly as a developer would.
// Setting it here rather than in the runner keeps the opt-in visible at the point of use.
process.env.ORBIT_AGENT_SESSIONS = '1';

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BILLING_SOURCES,
  SURFACE_KINDS,
  describeSurface,
  persistentSessionChrome,
  surfaceComparison,
} from '../src/agent-sessions/session-identity.js';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';
import {
  _resetRuntimeForTests,
  attachViewer,
  endAgentSession,
  inspectLaunchAdmission,
  listAgentSessions,
  startAgentSession,
} from '../src/agent-sessions/session-runtime.js';

function freshDb() {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  return db;
}

// ── Who pays (§2.2) ──────────────────────────────────────────

test('Apollo chat is labelled as running on the Sivants account', () => {
  const apollo = describeSurface({ kind: SURFACE_KINDS.APOLLO_CHAT });
  assert.equal(apollo.billingSource, BILLING_SOURCES.SIVANTS_API);
  assert.match(apollo.badge, /Sivants/i);
  assert.match(apollo.billingLine, /Does not use your Claude plan/i);
  // §2.1: Apollo must never be mistaken for the coding agent.
  assert.match(apollo.impersonationGuard, /does not run your coding agent/i);
});

test('an Agent Session is labelled as running on the user own subscription', () => {
  const session = describeSurface({
    kind: SURFACE_KINDS.AGENT_SESSION,
    billingSource: BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION,
    agentLabel: 'Claude Code',
  });
  assert.equal(session.billingSource, BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION);
  assert.match(session.badge, /Your account/i);
  assert.match(session.billingLine, /your own Claude subscription/i);
  assert.match(session.billingLine, /plan limits/i);
});

test('the conversation surface gets conversation guard copy while PTY keeps terminal copy', () => {
  const conversation = describeSurface({
    kind: SURFACE_KINDS.AGENT_SESSION,
    billingSource: BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION,
    agentLabel: 'Claude Code',
    channelMode: 'structured',
  });
  assert.match(conversation.impersonationGuard, /Orbit lays them out, it doesn't write them/);
  assert.doesNotMatch(conversation.impersonationGuard, /own terminal/);

  const terminal = describeSurface({
    kind: SURFACE_KINDS.AGENT_SESSION,
    billingSource: BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION,
    agentLabel: 'Claude Code',
    channelMode: 'pty',
  });
  assert.match(terminal.impersonationGuard, /own terminal/);
  assert.doesNotMatch(terminal.impersonationGuard, /lays them out/);
});

test('the two surfaces never claim the same funding', () => {
  const apollo = describeSurface({ kind: SURFACE_KINDS.APOLLO_CHAT });
  const session = describeSurface({
    kind: SURFACE_KINDS.AGENT_SESSION, billingSource: BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION,
  });
  assert.notEqual(apollo.billingSource, session.billingSource);
  assert.notEqual(apollo.badge, session.badge);
  assert.notEqual(apollo.badgeTone, session.badgeTone);

  const comparison = surfaceComparison();
  assert.equal(comparison.length, 2);
  assert.match(comparison.find(c => c.kind === SURFACE_KINDS.APOLLO_CHAT).funding, /Sivants pays/);
  assert.match(comparison.find(c => c.kind === SURFACE_KINDS.AGENT_SESSION).funding, /You pay/);
});

test('normal CLI configuration adds the unenumerated-tool billing notice', () => {
  const withTools = describeSurface({
    kind: SURFACE_KINDS.AGENT_SESSION,
    billingSource: BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION,
    normalConfiguration: true,
  });
  assert.equal(withTools.billingNotes.length, 1);
  assert.match(withTools.billingNotes[0], /separate billing Orbit cannot see/i);

  const isolated = describeSurface({
    kind: SURFACE_KINDS.AGENT_SESSION,
    billingSource: BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION,
    normalConfiguration: false,
  });
  assert.equal(isolated.billingNotes.length, 0);
});

test('an unestablished billing source says so rather than guessing', () => {
  const unknown = describeSurface({ kind: SURFACE_KINDS.AGENT_SESSION });
  assert.match(unknown.billingLine, /not established/i);
});

// ── Persistent chrome (§2.2's required list) ─────────────────

test('the persistent chrome shows every disclosure section 2.2 requires', () => {
  const rows = persistentSessionChrome({
    projectName: 'Orbit',
    workspacePath: 'C:/Sivants Projects/Orbit',
    profileKind: 'full_access',
    normalConfiguration: false,
    cliIdentity: 'Claude Code',
    cliVersion: '2.1.226',
    processState: 'running',
    transcriptState: 'unrecorded',
    billingSource: BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION,
  });
  const ids = rows.map(row => row.id);
  for (const required of ['surface', 'workspace', 'profile', 'configuration', 'cli', 'process', 'transcript', 'billing', 'pipeline']) {
    assert.ok(ids.includes(required), `missing required disclosure row: ${required}`);
  }
  assert.equal(rows.find(r => r.id === 'profile').value, 'Full Access');
  assert.equal(rows.find(r => r.id === 'profile').tone, 'warn');
  // Invariant I15's user-facing half must be visible, always.
  assert.match(rows.find(r => r.id === 'pipeline').value, /not Pipeline-verified/i);
  assert.match(rows.find(r => r.id === 'billing').value, /Your Claude subscription/i);
});

test('an unrecorded runner names the missing axes instead of borrowing raw compatibility copy', () => {
  const rows = persistentSessionChrome({
    projectName: 'Orbit', workspacePath: '/tmp/p', profileKind: 'full_access',
    normalConfiguration: false, runnerId: 'unrecorded-runner', cliIdentity: 'Unknown agent', cliVersion: null,
    processState: 'running', transcriptState: 'unrecorded',
    billingSource: BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION,
  });
  assert.match(rows.find(r => r.id === 'cli').value, /Compatibility not recorded/);
  assert.match(rows.find(r => r.id === 'cli').value, /auth boundary and developer parity unproved/);
  assert.doesNotMatch(rows.find(r => r.id === 'cli').value, /Unverified raw compatibility/);
});

test('the CLI pill follows the recorded set for all five Agent Session runners', () => {
  const fixtures = [
    ['claude-code', 'Claude Code', 'conversation'],
    ['codex', 'Codex CLI', 'terminal session'],
    ['antigravity', 'AGY', 'terminal session'],
    ['grok', 'Grok CLI', 'terminal session'],
    ['opencode', 'OpenCode', 'terminal session'],
  ];
  for (const [runnerId, label, channel] of fixtures) {
    const rows = persistentSessionChrome({
      projectName: 'Orbit', workspacePath: '/tmp/p', profileKind: 'full_access',
      normalConfiguration: false, runnerId, cliIdentity: 'stale label', cliVersion: null,
      structuredChannel: channel === 'conversation',
      processState: 'running', transcriptState: 'unrecorded',
      billingSource: BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION,
    });
    assert.equal(rows.find(r => r.id === 'cli').value, `${label} — ${channel}`);
    assert.doesNotMatch(rows.find(r => r.id === 'cli').value, /Unverified/);
  }
});

test('a structured Session keeps billing and model pending until the first reply', () => {
  const rows = persistentSessionChrome({
    projectName: 'Orbit', workspacePath: '/tmp/p', profileKind: 'full_access',
    normalConfiguration: false, cliIdentity: 'Claude Code', cliVersion: '2.1.226',
    processState: 'running', transcriptState: 'unrecorded',
    billingSource: BILLING_SOURCES.UNKNOWN,
    structuredChannel: true,
  });
  assert.equal(rows.find(r => r.id === 'billing').value, 'Waiting for the agent\'s first reply');
  assert.equal(rows.find(r => r.id === 'model').value, 'Waiting for the agent\'s first reply');
  assert.doesNotMatch(rows.find(r => r.id === 'billing').value, /Not established/);
  assert.doesNotMatch(rows.find(r => r.id === 'model').value, /not reported/i);
});

test('a known concurrent Session on the same workspace is disclosed', () => {
  const rows = persistentSessionChrome({
    projectName: 'Orbit', workspacePath: '/tmp/p', profileKind: 'full_access',
    normalConfiguration: false, cliIdentity: 'Claude Code', cliVersion: '1',
    processState: 'running', transcriptState: 'unrecorded',
    billingSource: BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION,
    concurrentSessionsKnown: true,
  });
  const concurrency = rows.find(r => r.id === 'concurrency');
  assert.ok(concurrency, 'concurrent-session disclosure missing');
  assert.match(concurrency.value, /concurrent changes possible/i);
});

// ── The runtime refuses honestly ─────────────────────────────

test('launch admission is refusable and explains itself without starting anything', () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const admission = inspectLaunchAdmission(db, {
    sessionId: 'probe', workspaceRoot: process.cwd(),
  });
  // The recorded set ADMITS a launch as of audit-013 (renderer proof) and audit-015
  // (parity measured). What this test still guards is the shape of the answer: the UI
  // must be able to render either outcome without special-casing, and asking must never
  // start anything. Those were the properties worth testing when it refused, and they
  // are the same properties now that it admits.
  assert.equal(admission.admitted, true);
  assert.equal(admission.label, 'Raw Foundation Preview', 'truthful preview label, never Developer V1');
  assert.equal(typeof admission.message, 'string');
  assert.deepEqual([...admission.blockers], [], 'an admitted launch names no blockers');
  assert.equal(listAgentSessions().length, 0, 'probing admission must start nothing');
  db.close?.();
});

test('a Session actually starts, appears in the live list, and ends cleanly', () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const started = startAgentSession(db, {
    projectId: 'orbit',
    projectName: 'Orbit',
    workspaceRoot: process.cwd(),
    command: 'cmd.exe',
    orbitDir: 'C:/Users/example/.orbit',
    confirmationReceiptId: 'fixture-confirmation',
    contentKey: Buffer.alloc(32, 3),
  });
  // This test used to assert a refusal. It now asserts the thing the whole subsystem
  // exists to do, because the gate that refused it is satisfied by measured evidence
  // rather than by anyone's opinion. If this ever goes back to refusing, the harness
  // verdict changed and that is the thing to investigate — not this assertion.
  assert.equal(started.ok, true, started.message || 'a launch must now succeed');
  assert.equal(started.refused, undefined);
  assert.ok(started.sessionId, 'a started Session must have an id');
  assert.equal(listAgentSessions().length, 1, 'a started Session must be visible to the runtime');

  // Ending is part of the same contract: a Session that cannot be ended cleanly is a
  // leaked process, and the fixture would leak one on every run.
  return endAgentSession(db, started.sessionId, { reason: 'test-teardown' }).then((ended) => {
    assert.equal(ended.ok, true);
    assert.equal(listAgentSessions().length, 0, 'ending must remove it from the live list');
    db.close?.();
  });
});

test('ending a structured Session does not broadcast a channel-fault input block', async () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const started = startAgentSession(db, {
    projectId: 'orbit',
    projectName: 'Orbit',
    workspaceRoot: process.cwd(),
    agentId: 'claude-code',
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    orbitDir: 'C:/Users/example/.orbit',
    confirmationReceiptId: 'fixture-confirmation',
    contentKey: Buffer.alloc(32, 3),
    channelMode: 'structured',
  });
  assert.equal(started.ok, true, started.message || 'structured Session must start');
  const frames = [];
  const socket = {
    readyState: 1,
    send: payload => frames.push(JSON.parse(payload)),
    close: () => {},
    on: () => {},
  };
  assert.equal(attachViewer(started.sessionId, socket).ok, true);
  const ended = await endAgentSession(db, started.sessionId, { reason: 'user-requested' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(ended.ok, true);
  assert.equal(frames.some(frame => frame.type === 'input-blocked'), false);
  db.close?.();
});

test('a launch without an explicit confirmation receipt is refused', () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const started = startAgentSession(db, {
    projectId: 'orbit', projectName: 'Orbit', workspaceRoot: process.cwd(),
    command: 'cmd.exe', orbitDir: 'C:/Users/example/.orbit',
    confirmationReceiptId: null, contentKey: Buffer.alloc(32, 3),
  });
  assert.equal(started.ok, false);
  assert.equal(started.refused, true);
  db.close?.();
});

test('a requested resume that cannot be composed never starts a plain Session', () => {
  _resetRuntimeForTests();
  const db = freshDb();
  const started = startAgentSession(db, {
    projectId: 'orbit', projectName: 'Orbit', workspaceRoot: process.cwd(),
    agentId: 'not-a-real-agent', agentLabel: 'Unknown Agent',
    command: 'this-command-must-never-run.exe', args: ['--plain-launch-marker'],
    orbitDir: 'C:/Users/example/.orbit', confirmationReceiptId: 'fixture-confirmation',
    resumeVendorConversationId: 'vendor-conversation-id', contentKey: Buffer.alloc(32, 3),
  });
  assert.equal(started.ok, false);
  assert.equal(started.refused, true);
  assert.equal(started.reason, 'vendor-resume-unsupported');
  assert.deepEqual(started.resume, {
    requested: true, resumed: false, reason: 'vendor-resume-unsupported',
  });
  assert.equal(listAgentSessions().length, 0, 'a refused resume must not produce a fresh live Session');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_sessions').get().n, 0, 'refusal occurs before a Session row exists');
  db.close?.();
});

// ── The renderer supplies bytes and nothing else ─────────────

test('attaching a viewer to an unknown session reports an error frame, never throws', () => {
  _resetRuntimeForTests();
  const sent = [];
  let closed = false;
  const socket = {
    readyState: 1,
    send: (payload) => sent.push(JSON.parse(payload)),
    close: () => { closed = true; },
    on: () => {},
  };
  const result = attachViewer('no-such-session', socket);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'session-not-found');
  assert.equal(sent[0].type, 'error');
  assert.equal(closed, true);
});

test('the wire protocol gives the renderer no way to name a frame, epoch or lease', async () => {
  // Read the runtime source and assert the input path takes only `frame.data`.
  // This is a structural guard: if someone later threads a client-supplied id into
  // the broker, invariant I6 is broken and this fixture is how it gets caught.
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../src/agent-sessions/session-runtime.js', import.meta.url), 'utf8');
  const inputBlock = source.slice(source.indexOf("frame.type === 'input'"), source.indexOf("frame.type === 'resize'"));
  assert.ok(inputBlock.includes('record.broker.mintStreamingFrame()'),
    'the frame id must be minted by the runtime');
  const forbidden = ['frame.frameId', 'frame.sequence', 'frame.epochId', 'frame.leaseId', 'frame.authorityGeneration'];
  for (const key of forbidden) {
    assert.equal(inputBlock.includes(key), false, `renderer-supplied ${key} reached the broker`);
  }
});

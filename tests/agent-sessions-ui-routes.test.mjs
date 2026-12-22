import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const testOrbitDir = mkdtempSync(join(tmpdir(), 'orbit-agent-session-routes-'));
mkdirSync(testOrbitDir, { recursive: true });
const testProjectsDir = join(testOrbitDir, 'projects');
const testProjectDir = join(testProjectsDir, 'fixture');
mkdirSync(testProjectDir, { recursive: true });
writeFileSync(join(testOrbitDir, 'config.json'), JSON.stringify({
  projectsRoot: testProjectsDir,
  projects: { fixture: { path: testProjectDir, display_name: 'Fixture' } },
}));
process.env.ORBIT_CONFIG_DIR = testOrbitDir;
process.env.ORBIT_AGENT_SESSIONS = '1';
process.env.ORBIT_IS_PACKAGED = '1';

const contentCrypto = await import('../src/agent-sessions/content-crypto.js');
const schema = await import('../src/agent-sessions/schema.js');
const sessionManager = await import('../src/agent-sessions/session-manager.js');
const transcriptStore = await import('../src/agent-sessions/transcript-store.js');
const routes = await import('../src/routes/agent-sessions.js');
const queue = await import('../src/queue.js');
await queue.initQueue();

const key = Buffer.alloc(32, 17);
contentCrypto._setContentKeyForTests(key);

function fakeApp() {
  const handlers = new Map();
  const app = {};
  for (const method of ['get', 'post', 'put', 'delete']) {
    app[method] = (path, guard, handler) => handlers.set(`${method.toUpperCase()} ${path}`, { guard, handler });
  }
  return { app, handlers };
}

function fakeResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
  };
}

async function invoke(entry, { query = {}, params = {}, body = {} } = {}) {
  const res = fakeResponse();
  await entry.handler({ query, params, body }, res);
  return res;
}

const requireLocalhost = function requireLocalhost() {};
const mounted = fakeApp();
routes.mountAgentSessionRoutes({ app: mounted.app, requireLocalhost });

test('every Agent Sessions UI route retains the localhost guard', () => {
  const expected = [
    'GET /api/agent-sessions/setup',
    'GET /api/agent-sessions/preferences',
    'PUT /api/agent-sessions/preferences/recording',
    'GET /api/agent-sessions/agents/:runnerId/permission-config',
    'PUT /api/agent-sessions/agents/:runnerId/permission-config',
    'GET /api/agent-sessions/history',
    'GET /api/agent-sessions/history/:sessionId',
    'PUT /api/agent-sessions/history/:sessionId/title',
    'PUT /api/agent-sessions/history/:sessionId/sidebar',
    'GET /api/agent-sessions/history/:sessionId/search',
    'DELETE /api/agent-sessions/history/:sessionId/transcript',
    'POST /api/agent-sessions/:sessionId/candidates',
    'GET /api/agent-sessions/:sessionId/candidates',
    'GET /api/agent-sessions/:sessionId/candidates/:candidateId',
    'POST /api/agent-sessions/:sessionId/candidates/:candidateId/edit',
    'POST /api/agent-sessions/:sessionId/candidates/:candidateId/discard',
    'POST /api/agent-sessions/:sessionId/candidates/:candidateId/approve',
    'POST /api/agent-sessions/:sessionId/candidates/:candidateId/transfer',
    'POST /api/agent-sessions/:sessionId/candidates/:candidateId/resolve',
  ];
  for (const route of expected) {
    assert.equal(mounted.handlers.get(route)?.guard, requireLocalhost, route);
  }
});

test('candidate real-page proof accepts its smoke-only help arguments', () => {
  const result = spawnSync(process.execPath, ['scripts/agent-sessions-candidate-real-page-proof.mjs', '--help'], {
    cwd: process.cwd(), encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--session-id=<id>/);
  assert.doesNotMatch(result.stdout, /PASS|real page/i,
    'this fixture may only exercise argument handling, never claim UI evidence');
});

test('agent-owned permission-rule routes expose native text and refuse unmeasured runners', async () => {
  const read = await invoke(mounted.handlers.get('GET /api/agent-sessions/agents/:runnerId/permission-config'), {
    params: { runnerId: 'codex' },
  });
  assert.equal(read.statusCode, 200);
  assert.equal(read.body.format, 'toml');
  assert.equal(read.body.section, 'approval_policy, sandbox_mode');

  // #7059 review: WRITING is refused for a runner whose Session is not isolated, because
  // the file this route writes lives in Orbit's isolated configuration directory and a
  // shared Session reads the operator's own home instead. It used to return 200 and change
  // a file nothing would ever open. Reading stays available — Orbit can still show the
  // rules — and the refusal points the user at the file that actually applies.
  const written = await invoke(mounted.handlers.get('PUT /api/agent-sessions/agents/:runnerId/permission-config'), {
    params: { runnerId: 'codex' }, body: { text: 'approval_policy = "on-request"\nsandbox_mode = "workspace-write"\n' },
  });
  assert.equal(written.statusCode, 409);
  assert.match(written.body.error, /your own home directory/i);

  const unavailable = await invoke(mounted.handlers.get('PUT /api/agent-sessions/agents/:runnerId/permission-config'), {
    params: { runnerId: 'grok' }, body: { text: 'anything' },
  });
  assert.equal(unavailable.statusCode, 409);
  // The unmeasured-file-shape refusal is still in place and is asserted where isolation can
  // be pinned deterministically (tests/agent-sessions-agent-permission-config.test.mjs);
  // through this route the runner is shared, so the first gate answers first.
  assert.ok(unavailable.body.error);
});

test('setup exposes only Full Access and isolated configuration with canonical disclosure copy', async () => {
  const res = await invoke(mounted.handlers.get('GET /api/agent-sessions/setup'));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.access.choice, { id: 'full_access', label: 'Full Access' });
  // #7059: the configuration case is measured per agent rather than fixed, so the assertion
  // is that the sheet reports A case with its reason, not that it always reports the
  // isolated one. `id` is 'isolated' or 'shared' depending on where this machine's Claude
  // login actually lives.
  assert.equal(['isolated', 'shared'].includes(res.body.configuration.choice.id), true);
  assert.equal(typeof res.body.configuration.reason === 'string' && res.body.configuration.reason.length > 20, true);
  assert.equal(typeof res.body.configuration.isolated, 'boolean');
  assert.equal(res.body.configuration.isolated, !res.body.configuration.reusesExistingLogin);
  // The headline the user reads must agree with the flag the server computed.
  assert.equal(
    /may need to sign in/i.test(res.body.configuration.headline),
    res.body.configuration.expectSignIn,
    'the launch copy must warn about a sign-in exactly when one is expected',
  );
  // #8056: the Full Access lines, then the vendor-policy lines RECORDED_ACCEPTED_RISKS mandate.
  assert.deepEqual(res.body.access.disclosures, [
    ...(await import('../src/agent-sessions/capability-grant.js')).fullAccessDisclosureLines({ normalConfiguration: false }),
    ...(await import('../src/agent-sessions/recorded-outcomes.js')).LAUNCH_VENDOR_POLICY_DISCLOSURES,
  ]);
  assert.equal(res.body.recording.defaultPreferenceAvailable, true);
  assert.equal(res.body.recording.decidedAtLaunch, true);
  assert.equal(res.body.recording.canRestartDuringSession, false);
  assert.equal(JSON.stringify(res.body).includes('Your normal CLI configuration'), false);
  assert.equal(typeof res.body.configuration.unavailableExplanation === 'string' && res.body.configuration.unavailableExplanation.length > 20, true);
  assert.equal(res.body.provenance.directSession, 'Worked directly in Agent Session — not Pipeline-verified');
});

test('launch authority requires the selected runner, refuses parked runners, and keeps runner recording honest', async () => {
  const before = (await invoke(mounted.handlers.get('GET /api/agent-sessions'))).body.sessions.length;
  const missing = await routes.launchAgentSessionForMobile({
    workspaceRoot: testProjectDir, projectId: 'fixture', confirmationReceiptId: 'fixture',
  });
  assert.equal(missing.statusCode, 400);
  assert.match(missing.body.error, /agentId is required/);

  const codewhale = await routes.launchAgentSessionForMobile({
    workspaceRoot: testProjectDir, projectId: 'fixture', agentId: 'codewhale',
    command: 'must-not-spawn', agentLabel: 'Claude Code', confirmationReceiptId: 'fixture',
  });
  assert.equal(codewhale.statusCode, 409);
  assert.equal(codewhale.body.reason, 'runner-no-longer-supported');
  assert.equal(codewhale.body.message, 'This agent is no longer supported in Orbit.');
  const afterRefusal = (await invoke(mounted.handlers.get('GET /api/agent-sessions'))).body.sessions.length;
  assert.equal(afterRefusal, before,
    'a readiness refusal must happen before a Session row or process exists');

  const previousGrok = process.env.ORBIT_GROK_BIN;
  const previousClaude = process.env.ORBIT_CLAUDE_BIN;
  process.env.ORBIT_GROK_BIN = process.execPath;
  process.env.ORBIT_CLAUDE_BIN = process.execPath;
  try {
    const grok = await routes.launchAgentSessionForMobile({
      workspaceRoot: testProjectDir, projectId: 'fixture', agentId: 'grok',
      agentLabel: 'Claude Code', command: 'must-not-spawn',
      confirmationReceiptId: 'fixture', channelMode: 'pty',
    });
    assert.equal(grok.statusCode, 200, JSON.stringify(grok.body));
    assert.equal(grok.body.agentId, 'grok');
    assert.equal(grok.body.agentLabel, 'Grok CLI');
    assert.equal(grok.body.channelMode, 'pty');
    assert.equal(grok.body.recording.requested, false);
    assert.match(grok.body.surface.subtitle, /Grok CLI/);
    assert.match(grok.body.surface.billingLine, /xAI/);
    await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/end'), {
      params: { sessionId: grok.body.sessionId }, body: { reason: 'fixture-cleanup' },
    });

    const claude = await routes.launchAgentSessionForMobile({
      workspaceRoot: testProjectDir, projectId: 'fixture', agentId: 'claude-code',
      modelId: 'claude-sonnet-5', confirmationReceiptId: 'fixture', channelMode: 'pty',
    });
    assert.equal(claude.statusCode, 200, JSON.stringify(claude.body));
    assert.equal(claude.body.agentId, 'claude-code');
    assert.equal(claude.body.agentLabel, 'Claude Code');
    assert.equal(claude.body.modelId, 'claude-sonnet-5');
    await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/end'), {
      params: { sessionId: claude.body.sessionId }, body: { reason: 'fixture-cleanup' },
    });
  } finally {
    rmSync(join(testOrbitDir, 'agent-sessions-config'), { recursive: true, force: true });
    if (previousGrok === undefined) delete process.env.ORBIT_GROK_BIN;
    else process.env.ORBIT_GROK_BIN = previousGrok;
    if (previousClaude === undefined) delete process.env.ORBIT_CLAUDE_BIN;
    else process.env.ORBIT_CLAUDE_BIN = previousClaude;
  }
});

test('recording preferences are global by default and can be overridden per project', async () => {
  const getPreferences = mounted.handlers.get('GET /api/agent-sessions/preferences');
  const savePreference = mounted.handlers.get('PUT /api/agent-sessions/preferences/recording');
  // Absent config means ON (recorded 2026-09-03, Chris Rupp; reverses #7000/audit-028).
  const absent = await invoke(getPreferences, { query: { projectId: 'fixture' } });
  assert.equal(absent.body.globalDefault, 'on');
  assert.equal(absent.body.launchDisclosure.recorded, false);

  const globalOn = await invoke(savePreference, { body: { scope: 'global', default: 'on' } });
  assert.equal(globalOn.statusCode, 200);
  const never = await invoke(savePreference, { body: { scope: 'project', projectId: 'fixture', mode: 'never' } });
  assert.equal(never.statusCode, 200);
  const projectOff = await invoke(getPreferences, { query: { projectId: 'fixture' } });
  assert.equal(projectOff.body.launchDisclosure.recordingRequested, false);

  const globalOff = await invoke(savePreference, { body: { scope: 'global', default: 'off' } });
  assert.equal(globalOff.statusCode, 200);
  const always = await invoke(savePreference, { body: { scope: 'project', projectId: 'fixture', mode: 'always' } });
  assert.equal(always.statusCode, 200);
  const projectOn = await invoke(getPreferences, { query: { projectId: 'fixture' } });
  assert.equal(projectOn.body.launchDisclosure.recordingRequested, true);
  assert.equal(projectOn.body.launchDisclosure.recorded, false);
  assert.match(projectOn.body.launchDisclosure.captureReason, /^capture-refused-/);
});

test('history, detail, title, search and deletion return safe UI DTOs', async () => {
  const database = schema.openAgentSessionsDatabase(join(testOrbitDir, 'agent-sessions.db'));
  schema.ensureAgentSessionsSchema(database);
  const created = sessionManager.createAgentSession(database, {
    projectId: 'project-1',
    agentId: 'claude-code',
    displayPath: 'C:\\work\\project\u001b[31m',
    cliIdentity: 'Claude Code',
    cliVersion: '2.1.226',
  }, key);
  transcriptStore.setSessionTitle(database, created.sessionId, 'Title\u001b[31m', key);
  database.close();

  const list = await invoke(mounted.handlers.get('GET /api/agent-sessions/history'), {
    query: { projectId: 'project-1' },
  });
  assert.equal(list.statusCode, 200);
  assert.equal(list.body.sessions.length, 1);
  assert.equal(list.body.sessions[0].sessionId, created.sessionId);
  assert.equal(list.body.sessions[0].title.includes('\u001b'), false);
  assert.equal('display_path_enc' in list.body.sessions[0], false);
  assert.equal(typeof list.body.sessions[0].return?.canReturnWithAgentMemory, 'boolean',
    'the list DTO carries the backend-computed Return grade without any vendor id');

  const detail = await invoke(mounted.handlers.get('GET /api/agent-sessions/history/:sessionId'), {
    params: { sessionId: created.sessionId },
  });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.body.session.workspacePath.includes('\u001b'), false);
  assert.equal(detail.body.session.return.grade, 'raw_unrecorded_unavailable');
  assert.equal(detail.body.session.return.canReturnWithAgentMemory, false);
  assert.equal(JSON.stringify(detail.body).includes('vendorConversationId'), false);

  const title = await invoke(mounted.handlers.get('PUT /api/agent-sessions/history/:sessionId/title'), {
    params: { sessionId: created.sessionId },
    body: { title: 'Renamed\u001b[2J' },
  });
  assert.equal(title.statusCode, 200);
  assert.equal(title.body.title.includes('\u001b'), false);

  const sidebar = await invoke(mounted.handlers.get('PUT /api/agent-sessions/history/:sessionId/sidebar'), {
    params: { sessionId: created.sessionId },
    body: { starred: true, group: 'Research', order: -42, archived: true },
  });
  assert.equal(sidebar.statusCode, 200);
  assert.deepEqual(sidebar.body.sidebar, { starred: true, group: 'Research', order: -42, archived: true });
  // A second history read reopens the durable database route rather than reading a
  // renderer cache. Pin, group, order and archive all survive that reload boundary.
  const reloaded = await invoke(mounted.handlers.get('GET /api/agent-sessions/history'), {
    query: { projectId: 'project-1' },
  });
  assert.deepEqual(reloaded.body.sessions[0].sidebar, sidebar.body.sidebar);

  const search = await invoke(mounted.handlers.get('GET /api/agent-sessions/history/:sessionId/search'), {
    params: { sessionId: created.sessionId },
    query: { q: 'anything' },
  });
  assert.deepEqual(search.body.results, []);

  const deleted = await invoke(mounted.handlers.get('DELETE /api/agent-sessions/history/:sessionId/transcript'), {
    params: { sessionId: created.sessionId },
  });
  assert.equal(deleted.statusCode, 200);
  assert.equal(deleted.body.claim, transcriptStore.BEST_EFFORT_DELETION_CLAIM);
});

test('history cannot claim snapshot recovery without returning validated bytes, and settles dead observations immediately', async () => {
  const database = schema.openAgentSessionsDatabase(join(testOrbitDir, 'agent-sessions.db'));
  const runtime = await import('../src/agent-sessions/session-runtime.js');
  const { openInputEpochFence } = await import('../src/agent-sessions/input-fence.js');
  const created = sessionManager.createAgentSession(database, { projectId: 'recovery-fixture', agentId: 'claude-code' }, key);
  const sessionId = created.sessionId;
  const epochId = `epoch:${sessionId}`;
  try {
    database.prepare(`INSERT INTO agent_session_epochs (epoch_id, session_id, grant_id, grant_revision, process_state)
      VALUES (?, ?, 'fixture', 1, 'running')`).run(epochId, sessionId);
    database.prepare(`UPDATE agent_sessions SET transcript_state = 'recording', current_epoch_id = ?, process_state = 'running'
      WHERE session_id = ?`).run(epochId, sessionId);
    openInputEpochFence(database, { epochId, sessionId, supervisorInstanceId: 'fixture' });
    const event = transcriptStore.appendSessionEvent(database, { sessionId, epochId, eventKind: 'pty_output',
      provenance: 'untrusted_terminal', payload: 'saved bytes', captureGeneration: 0 }, key);
    assert.equal(event.ok, true);
    const snapshot = await transcriptStore.captureSnapshot(database, { sessionId, epochId,
      serializeEmulator: () => 'saved screen', sourceSequence: event.sequence,
      terminalSchemaRevision: 'xterm-headless-serialize-v1' }, key);
    assert.equal(snapshot.ok, true);
    const list = await invoke(mounted.handlers.get('GET /api/agent-sessions/history'), { query: { projectId: 'recovery-fixture' } });
    assert.equal(list.body.sessions[0].return.grade, 'read_only');
    assert.equal(list.body.sessions[0].return.recovery, null);
    const detail = await invoke(mounted.handlers.get('GET /api/agent-sessions/history/:sessionId'), { params: { sessionId } });
    assert.equal(detail.body.session.return.grade, 'recorded_restart');
    assert.equal(detail.body.session.return.recovery.content, 'saved screen');
    assert.equal(detail.body.session.return.recovery.readOnly, true);
    database.prepare('UPDATE agent_session_snapshots SET emulator_state_enc = ? WHERE snapshot_id = ?').run('corrupt', snapshot.snapshotId);
    const corrupt = await invoke(mounted.handlers.get('GET /api/agent-sessions/history/:sessionId'), { params: { sessionId } });
    assert.equal(corrupt.body.session.return.grade, 'read_only');
    assert.equal(corrupt.body.session.return.recovery.content, 'saved bytes');
    runtime._injectLiveSessionForTests(sessionId, { db: database, child: null });
    const observed = await invoke(mounted.handlers.get('GET /api/agent-sessions/history'), { query: { projectId: 'recovery-fixture' } });
    assert.equal(observed.body.sessions[0].process.state, 'ended');
    assert.equal(observed.body.sessions[0].process.label, 'Ended');
  } finally { runtime._resetRuntimeForTests(); database.close(); }
});

test('Pipeline candidate routes bind exact preview, dispatch once, and return backend provenance labels', async () => {
  const pipelineCandidate = await import('../src/agent-sessions/pipeline-candidate.js');
  const database = schema.openAgentSessionsDatabase(join(testOrbitDir, 'agent-sessions.db'));
  const createdSession = sessionManager.createAgentSession(database, {
    projectId: 'fixture',
    agentId: 'claude-code',
    displayPath: 'C:\\work\\fixture',
    cliIdentity: 'Claude Code',
  }, key);
  database.close();

  const deferred = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates'), {
    params: { sessionId: createdSession.sessionId },
    body: {
      artifactType: 'selected_transcript',
      content: 'selected canonical event bytes',
      sourceRanges: [{ start: 3, end: 5 }],
      destinationProject: 'fixture',
    },
  });
  assert.equal(deferred.statusCode, 400);
  assert.equal(deferred.body.reason, 'Selected-transcript candidates are deferred; prepare a prompt-only candidate.');
  const afterDeferred = await invoke(mounted.handlers.get('GET /api/agent-sessions/:sessionId/candidates'), {
    params: { sessionId: createdSession.sessionId },
  });
  assert.deepEqual(afterDeferred.body.candidates, []);

  const blank = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates'), {
    params: { sessionId: createdSession.sessionId },
    body: { content: '   ', destinationProject: 'fixture' },
  });
  assert.equal(blank.statusCode, 400);
  assert.equal(blank.body.reason, 'candidate-content-required');

  const created = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates'), {
    params: { sessionId: createdSession.sessionId },
    body: {
      content: '[Fixture] Prompt #next — exact candidate bytes',
      destinationProject: 'fixture',
      destinationConfigRevision: 'fixture-config-v1',
      baseSelectionPolicy: 'dispatch_time_policy',
    },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.body.state, 'draft');
  assert.equal(created.body.binding.executionMode, 'default');
  assert.equal(created.body.executionModeLabel, 'Project default');
  assert.equal(created.body.provenanceLabel, pipelineCandidate.PROVENANCE_LABELS.PREPARED);
  assert.match(created.body.previewDigest, /^[a-f0-9]{64}$/);

  const read = await invoke(mounted.handlers.get('GET /api/agent-sessions/:sessionId/candidates/:candidateId'), {
    params: { sessionId: createdSession.sessionId, candidateId: created.body.candidateId },
  });
  assert.equal(read.body.content, '[Fixture] Prompt #next — exact candidate bytes');
  assert.equal(read.body.previewDigest, created.body.previewDigest);

  const mismatch = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/approve'), {
    params: { sessionId: createdSession.sessionId, candidateId: created.body.candidateId },
    body: { previewDigest: 'not-the-preview' },
  });
  assert.equal(mismatch.statusCode, 409);
  assert.equal(mismatch.body.reason, 'approval-preview-mismatch');

  const approved = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/approve'), {
    params: { sessionId: createdSession.sessionId, candidateId: created.body.candidateId },
    body: { previewDigest: created.body.previewDigest },
  });
  assert.equal(approved.statusCode, 200);
  assert.equal(approved.body.candidate.state, 'approved');
  assert.equal(approved.body.provenanceLabel, pipelineCandidate.PROVENANCE_LABELS.APPROVED);

  const dispatched = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/transfer'), {
    params: { sessionId: createdSession.sessionId, candidateId: created.body.candidateId },
  });
  assert.equal(dispatched.statusCode, 201, JSON.stringify(dispatched.body));
  assert.equal(dispatched.body.candidate.state, 'pipeline_owned');
  assert.equal(dispatched.body.provenanceLabel, pipelineCandidate.PROVENANCE_LABELS.TRANSFERRED);
  assert.ok(Number(dispatched.body.transfer.queueRowId) > 0);

  const secondDispatch = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/transfer'), {
    params: { sessionId: createdSession.sessionId, candidateId: created.body.candidateId },
  });
  assert.equal(secondDispatch.statusCode, 409);
  assert.equal(secondDispatch.body.reason, 'active-approval-required');

  const absentDraft = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates'), {
    params: { sessionId: createdSession.sessionId },
    body: {
      content: '[Fixture] Prompt #next — invalid dependency\ndepends_on: #1 (annotation is forbidden)',
      destinationProject: 'fixture',
      destinationConfigRevision: 'fixture-config-v1',
    },
  });
  const absentApproval = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/approve'), {
    params: { sessionId: createdSession.sessionId, candidateId: absentDraft.body.candidateId },
    body: { previewDigest: absentDraft.body.previewDigest },
  });
  const absentTransfer = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/transfer'), {
    params: { sessionId: createdSession.sessionId, candidateId: absentDraft.body.candidateId },
  });
  assert.equal(absentApproval.statusCode, 200);
  assert.equal(absentTransfer.statusCode, 200);
  assert.equal(absentTransfer.body.ok, true);
  assert.equal(absentTransfer.body.result, 'proved_absent');
  assert.equal(absentTransfer.body.candidate.state, 'draft');
  assert.equal(absentTransfer.body.provenanceLabel, pipelineCandidate.PROVENANCE_LABELS.PREPARED);
});

// audit-045 Finding 1: candidate transfer to an unregistered destination
// succeeded — on 2026-09-09 destination "not-a-project" created queue row
// q11924 and the page rendered "Pipeline item confirmed in not-a-project".
// Prepare must refuse before createCandidate; transfer must fail closed to
// `transfer_error`, never `pipeline_owned`, when the destination is
// unregistered or pathless.
test('prepare refuses an unregistered destination and transfer fails closed for a pathless one', async () => {
  const pipelineCandidate = await import('../src/agent-sessions/pipeline-candidate.js');
  const config = await import('../src/config.js');
  const database = schema.openAgentSessionsDatabase(join(testOrbitDir, 'agent-sessions.db'));
  const createdSession = sessionManager.createAgentSession(database, {
    projectId: 'fixture',
    agentId: 'claude-code',
    displayPath: 'C:\\work\\fixture',
    cliIdentity: 'Claude Code',
  }, key);
  database.close();

  // -- Prepare: an unregistered destination is refused before a candidate exists.
  const beforePrepare = await invoke(mounted.handlers.get('GET /api/agent-sessions/:sessionId/candidates'), {
    params: { sessionId: createdSession.sessionId },
  });
  const refusedPrepare = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates'), {
    params: { sessionId: createdSession.sessionId },
    body: {
      content: '[Fixture] Prompt #next — should never be created',
      destinationProject: 'not-a-project',
    },
  });
  assert.equal(refusedPrepare.statusCode, 400);
  assert.equal(refusedPrepare.body.ok, false);
  assert.equal(refusedPrepare.body.reason, 'destination-project-unknown');
  assert.match(refusedPrepare.body.message, /not-a-project/);
  const afterPrepare = await invoke(mounted.handlers.get('GET /api/agent-sessions/:sessionId/candidates'), {
    params: { sessionId: createdSession.sessionId },
  });
  assert.equal(afterPrepare.body.candidates.length, beforePrepare.body.candidates.length,
    'a refused prepare must create no candidate');

  // -- Transfer: a registered project with no configured path (the operator's
  // "danceos" case) must fail closed rather than dispatch.
  config.mutateConfig((raw) => {
    raw.projects = raw.projects || {};
    raw.projects.danceos = { display_name: 'DanceOS' }; // no `path`
    return raw;
  });
  assert.equal(config.getProject('danceos').path, '');

  const queueCountBefore = Number(queue.getDb().prepare('SELECT COUNT(*) AS n FROM prompts').get().n);

  const prepared = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates'), {
    params: { sessionId: createdSession.sessionId },
    body: {
      content: '[Fixture] Prompt #next — pathless destination',
      destinationProject: 'danceos',
    },
  });
  assert.equal(prepared.statusCode, 201, JSON.stringify(prepared.body));

  const approved = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/approve'), {
    params: { sessionId: createdSession.sessionId, candidateId: prepared.body.candidateId },
    body: { previewDigest: prepared.body.previewDigest },
  });
  assert.equal(approved.statusCode, 200, JSON.stringify(approved.body));

  const transferred = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/transfer'), {
    params: { sessionId: createdSession.sessionId, candidateId: prepared.body.candidateId },
  });
  assert.equal(transferred.statusCode, 409, JSON.stringify(transferred.body));
  assert.equal(transferred.body.ok, false);
  assert.equal(transferred.body.result, pipelineCandidate.TRANSFER_RESULTS.ERROR);
  assert.equal(transferred.body.reason, 'destination-project-no-path');
  assert.equal(transferred.body.candidate.state, 'transfer_error',
    'a pathless destination must never resolve to pipeline_owned');
  assert.notEqual(transferred.body.candidate.state, 'pipeline_owned');

  const queueCountAfter = Number(queue.getDb().prepare('SELECT COUNT(*) AS n FROM prompts').get().n);
  assert.equal(queueCountAfter, queueCountBefore, 'a fail-closed transfer must create no queue row');
});

test('candidates are rediscoverable, editable and discardable through the routes', async () => {
  const pipelineCandidate = await import('../src/agent-sessions/pipeline-candidate.js');
  const database = schema.openAgentSessionsDatabase(join(testOrbitDir, 'agent-sessions.db'));
  const createdSession = sessionManager.createAgentSession(database, {
    projectId: 'fixture',
    agentId: 'claude-code',
    displayPath: 'C:\\work\\fixture',
    cliIdentity: 'Claude Code',
  }, key);
  database.close();

  const created = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates'), {
    params: { sessionId: createdSession.sessionId },
    body: {
      content: 'first candidate bytes',
      destinationProject: 'fixture',
      // The renderer supplies no configuration revision: the server fills it in.
      destinationConfigRevision: 'renderer-should-not-decide-this',
      baseSelectionPolicy: 'dispatch_time_policy',
    },
  });
  assert.equal(created.statusCode, 201);
  assert.match(created.body.binding.destinationConfigRevision, /^cfg:v1:[a-f0-9]{16}$/);
  assert.notEqual(created.body.binding.destinationConfigRevision, 'renderer-should-not-decide-this');
  assert.equal(
    created.body.binding.destinationConfigRevision,
    pipelineCandidate.computeDestinationConfigRevision((await import('../src/config.js')).getProject('fixture')),
  );

  // Disclosed expiry travels on the DTO in plain words.
  assert.ok(created.body.expiresAt);
  assert.match(created.body.expiresAtLabel, /^Kept until /);
  assert.equal(created.body.directEditsDisclosure, pipelineCandidate.DIRECT_EDITS_DISCLOSURE);

  const second = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates'), {
    params: { sessionId: createdSession.sessionId },
    body: { content: 'second candidate bytes', destinationProject: 'fixture' },
  });
  assert.equal(second.statusCode, 201);

  const listed = await invoke(mounted.handlers.get('GET /api/agent-sessions/:sessionId/candidates'), {
    params: { sessionId: createdSession.sessionId },
  });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.body.candidates.length, 2);
  assert.equal(listed.body.current.candidateId, listed.body.candidates[0].candidateId);
  assert.ok(listed.body.candidates.some(row => row.candidateId === created.body.candidateId));
  assert.ok(listed.body.candidates.some(row => row.candidateId === second.body.candidateId));

  // Edit bumps the revision, invalidates approval, and changes the preview digest.
  const approved = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/approve'), {
    params: { sessionId: createdSession.sessionId, candidateId: created.body.candidateId },
    body: { previewDigest: created.body.previewDigest },
  });
  assert.equal(approved.body.candidate.state, 'approved');

  const editedWhileApproved = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/edit'), {
    params: { sessionId: createdSession.sessionId, candidateId: created.body.candidateId },
    body: { content: 'edited bytes' },
  });
  assert.equal(editedWhileApproved.statusCode, 409);
  assert.equal(editedWhileApproved.body.reason, 'candidate-not-editable');
  assert.match(editedWhileApproved.body.message, /Only a draft can be edited/);

  const draftAgain = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/edit'), {
    params: { sessionId: createdSession.sessionId, candidateId: second.body.candidateId },
    body: { content: 'edited second bytes' },
  });
  assert.equal(draftAgain.statusCode, 200);
  assert.equal(draftAgain.body.candidate.state, 'draft');
  assert.equal(draftAgain.body.candidate.revision, 2);
  assert.equal(draftAgain.body.candidate.content, 'edited second bytes');
  assert.notEqual(draftAgain.body.candidate.previewDigest, second.body.previewDigest);

  // The stale digest the UI held before the edit must no longer approve.
  const staleApproval = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/approve'), {
    params: { sessionId: createdSession.sessionId, candidateId: second.body.candidateId },
    body: { previewDigest: second.body.previewDigest },
  });
  assert.equal(staleApproval.statusCode, 409);
  assert.equal(staleApproval.body.reason, 'approval-preview-mismatch');

  const blankEdit = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/edit'), {
    params: { sessionId: createdSession.sessionId, candidateId: second.body.candidateId },
    body: { content: '  ' },
  });
  assert.equal(blankEdit.statusCode, 400);
  assert.equal(blankEdit.body.reason, 'candidate-content-required');

  // Discard: approved is allowed, and the row is gone afterwards.
  const discarded = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/discard'), {
    params: { sessionId: createdSession.sessionId, candidateId: created.body.candidateId },
  });
  assert.equal(discarded.statusCode, 200);
  assert.equal(discarded.body.reason, 'candidate-discarded');
  const gone = await invoke(mounted.handlers.get('GET /api/agent-sessions/:sessionId/candidates/:candidateId'), {
    params: { sessionId: createdSession.sessionId, candidateId: created.body.candidateId },
  });
  assert.equal(gone.statusCode, 404);

  // Discard refuses a transferring candidate, with the reason in plain words.
  const inFlight = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates'), {
    params: { sessionId: createdSession.sessionId },
    body: { content: 'in flight bytes', destinationProject: 'fixture' },
  });
  await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/approve'), {
    params: { sessionId: createdSession.sessionId, candidateId: inFlight.body.candidateId },
    body: { previewDigest: inFlight.body.previewDigest },
  });
  const forced = schema.openAgentSessionsDatabase(join(testOrbitDir, 'agent-sessions.db'));
  forced.prepare("UPDATE agent_session_pipeline_candidates SET state = 'transferring' WHERE candidate_id = ?")
    .run(inFlight.body.candidateId);
  forced.close();
  const refusedDiscard = await invoke(mounted.handlers.get('POST /api/agent-sessions/:sessionId/candidates/:candidateId/discard'), {
    params: { sessionId: createdSession.sessionId, candidateId: inFlight.body.candidateId },
  });
  assert.equal(refusedDiscard.statusCode, 409);
  assert.equal(refusedDiscard.body.reason, 'candidate-transferring');
  assert.match(refusedDiscard.body.message, /still waiting on the Pipeline/);

  // ...and it is still rediscoverable, which is what makes "Resolve this" reachable.
  const afterReload = await invoke(mounted.handlers.get('GET /api/agent-sessions/:sessionId/candidates'), {
    params: { sessionId: createdSession.sessionId },
  });
  assert.ok(afterReload.body.candidates.some(row => row.state === 'transferring'));
});

test('setup publishes the direct-edits disclosure so the renderer never retypes it', async () => {
  const pipelineCandidate = await import('../src/agent-sessions/pipeline-candidate.js');
  const res = await invoke(mounted.handlers.get('GET /api/agent-sessions/setup'));
  assert.equal(res.body.provenance.directEditsDisclosure, pipelineCandidate.DIRECT_EDITS_DISCLOSURE);
});

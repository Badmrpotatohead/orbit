// Agent Sessions — resume through the vendor's own conversation (gap #3).
//
// RAW_UNRECORDED_ONLY (recorded-outcomes.js, never edited here) means Orbit's
// own transcript is not a restart recovery path today. Independent of that
// axis, each supported CLI keeps its OWN conversation state, addressable with
// a vendor-specific invocation. This pins the plumbing: the durable mapping,
// full argv composition, per-runner store capture, and — the part that
// matters most — that every one of these degrades to an HONEST "could not
// resume" rather than a silent fresh launch dressed up as a continued one.
//
// CLI help was measured for #7079. These tests keep capture deterministic by
// exercising synthetic copies of every measured store layout.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ensureAgentSessionsSchema, openAgentSessionsDatabase } from '../src/agent-sessions/schema.js';
import { deleteTranscript } from '../src/agent-sessions/transcript-store.js';
import {
  buildResumeArgs,
  captureVendorConversationId,
  createAgentSession,
  readVendorConversationCapture,
  recordVendorConversationCapture,
  resolveVendorSessionStore,
  vendorResumeSupportFor,
} from '../src/agent-sessions/session-manager.js';

const CONTENT_KEY = Buffer.alloc(32, 7);

function freshDb() {
  const db = openAgentSessionsDatabase(':memory:');
  ensureAgentSessionsSchema(db);
  return db;
}

async function tempConfigDir() {
  return mkdtemp(path.join(tmpdir(), 'orbit-agent-sessions-vendor-resume-'));
}

// ── vendorResumeSupportFor / buildResumeArgs ────────────────────

test('every runner with a CLI-proved resume path is supported and unknown runners still refuse', () => {
  for (const agentId of ['claude-code', 'codex', 'grok', 'antigravity', 'agy', 'opencode']) {
    assert.equal(vendorResumeSupportFor(agentId).supported, true, `${agentId} must be resumable`);
  }
  assert.equal(vendorResumeSupportFor('not-a-real-agent').supported, false);
});

test('buildResumeArgs composes each supported runner argv in full, including subcommand position', () => {
  const cases = [
    ['claude-code', ['--foo', '--resume', 'abc-123']],
    ['codex', ['resume', 'abc-123', '--foo']],
    ['grok', ['--foo', '--resume', 'abc-123']],
    ['antigravity', ['--foo', '--conversation', 'abc-123']],
    ['opencode', ['--session', 'abc-123', '--foo']],
  ];
  for (const [agentId, expected] of cases) {
    const built = buildResumeArgs({ agentId, vendorConversationId: 'abc-123', baseArgs: ['--foo'] });
    assert.equal(built.ok, true, agentId);
    assert.deepEqual(built.args, expected, agentId);
  }
});

test('Grok and OpenCode discard new/fork selectors that would change resume semantics', () => {
  const grok = buildResumeArgs({
    agentId: 'grok', vendorConversationId: 'grok-old',
    baseArgs: ['--session-id', 'new-id', '--fork-session', '--model', 'grok-4'],
  });
  assert.deepEqual(grok.args, ['--model', 'grok-4', '--resume', 'grok-old']);

  const opencode = buildResumeArgs({
    agentId: 'opencode', vendorConversationId: 'oc-old',
    baseArgs: ['--continue', '--session=wrong', '--fork', '--model', 'openai/gpt'],
  });
  assert.deepEqual(opencode.args, ['--session', 'oc-old', '--model', 'openai/gpt']);
});

test('buildResumeArgs refuses honestly for an unsupported agent, without dropping baseArgs', () => {
  const built = buildResumeArgs({ agentId: 'not-a-real-agent', vendorConversationId: 'abc-123', baseArgs: ['--foo'] });
  assert.equal(built.ok, false);
  assert.equal(built.reason, 'vendor-resume-unsupported');
  assert.deepEqual(built.args, ['--foo'], 'a refused resume must still return the ordinary launch args untouched');
});

test('buildResumeArgs refuses honestly when no vendor conversation id is on hand', () => {
  const built = buildResumeArgs({ agentId: 'claude-code', vendorConversationId: null, baseArgs: [] });
  assert.equal(built.ok, false);
  assert.equal(built.reason, 'no-vendor-conversation-id-recorded');
});

// ── captureVendorConversationId — bounded poll over a synthetic fixture ──

test('capture finds the newest matching file created after the launch time', async () => {
  const configDir = await tempConfigDir();
  const projectsDir = path.join(configDir, 'projects', 'some-encoded-path');
  await mkdir(projectsDir, { recursive: true });

  const sinceTimeMs = Date.now();
  await new Promise((resolve) => { setTimeout(resolve, 20); });

  // An OLDER file that predates the launch must never be selected.
  const oldFile = path.join(projectsDir, 'old-conversation.jsonl');
  await writeFile(oldFile, '{}');
  await utimes(oldFile, new Date(sinceTimeMs - 60_000), new Date(sinceTimeMs - 60_000));

  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const newFile = path.join(projectsDir, 'new-conversation-id.jsonl');
  await writeFile(newFile, '{}');

  const result = await captureVendorConversationId({ configDir, sinceTimeMs, timeoutMs: 2000, pollIntervalMs: 30 });
  assert.equal(result.ok, true);
  assert.equal(result.vendorConversationId, 'new-conversation-id');
  assert.equal(result.mechanism, 'newest-jsonl-under-config-dir-projects');
});

test('capture ignores non-.jsonl files entirely', async () => {
  const configDir = await tempConfigDir();
  const projectsDir = path.join(configDir, 'projects', 'p');
  await mkdir(projectsDir, { recursive: true });
  const sinceTimeMs = Date.now();
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  await writeFile(path.join(projectsDir, 'not-a-conversation.txt'), 'hello');
  await writeFile(path.join(projectsDir, 'settings.json'), '{}');

  const result = await captureVendorConversationId({ configDir, sinceTimeMs, timeoutMs: 300, pollIntervalMs: 30 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'capture-timeout');
});

test('capture times out honestly when the projects directory never appears', async () => {
  const configDir = await tempConfigDir(); // no 'projects' subdirectory ever created
  const result = await captureVendorConversationId({ configDir, sinceTimeMs: Date.now(), timeoutMs: 200, pollIntervalMs: 30 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'capture-timeout');
});

test('capture requires a configDir and refuses immediately without one', async () => {
  const result = await captureVendorConversationId({ configDir: '', sinceTimeMs: Date.now() });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'config-dir-required');
});

test('capture locates the measured file-store layout for every non-SQLite runner', async () => {
  const cases = [
    {
      agentId: 'claude-code', id: 'claude-id',
      write: async (root) => {
        const dir = path.join(root, 'projects', 'C--Sivants-Projects');
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, 'claude-id.jsonl'), '{}');
      },
    },
    {
      agentId: 'codex', id: '019f-codex-id',
      write: async (root) => {
        const dir = path.join(root, 'sessions', '2026', '09', '03');
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, 'rollout-fixture.jsonl'), `${JSON.stringify({ type: 'session_meta', payload: { id: '019f-codex-id' } })}\n`);
      },
    },
    {
      agentId: 'grok', id: 'grok-id',
      write: async (root) => {
        const dir = path.join(root, 'sessions', 'encoded-cwd', 'grok-id');
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, 'summary.json'), JSON.stringify({ info: { id: 'grok-id' } }));
      },
    },
    {
      agentId: 'antigravity', id: 'agy-id',
      write: async (root) => {
        const dir = path.join(root, 'conversations');
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, 'agy-id.db'), 'sqlite fixture shell');
      },
    },
  ];

  for (const fixture of cases) {
    const root = await tempConfigDir();
    const sinceTimeMs = Date.now() - 1000;
    await fixture.write(root);
    const result = await captureVendorConversationId({
      agentId: fixture.agentId,
      isolationDecision: { isolate: false, sharedConfigDir: root },
      sinceTimeMs,
      timeoutMs: 500,
      pollIntervalMs: 25,
    });
    assert.equal(result.ok, true, fixture.agentId);
    assert.equal(result.vendorConversationId, fixture.id, fixture.agentId);
    assert.equal(result.mechanism, vendorResumeSupportFor(fixture.agentId).captureMechanism, fixture.agentId);
  }
});

test('OpenCode capture reads the newest workspace row from its SQLite store', async () => {
  const root = await tempConfigDir();
  const dbPath = path.join(root, 'opencode.db');
  const db = openAgentSessionsDatabase(dbPath);
  db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_created INTEGER NOT NULL)');
  const sinceTimeMs = Date.now() - 1000;
  db.prepare('INSERT INTO session (id, directory, time_created) VALUES (?, ?, ?)').run('wrong-workspace', 'C:/elsewhere', sinceTimeMs + 10);
  db.prepare('INSERT INTO session (id, directory, time_created) VALUES (?, ?, ?)').run('ses_open_code', 'C:/workspace', sinceTimeMs + 20);
  db.close();

  const result = await captureVendorConversationId({
    agentId: 'opencode',
    isolationDecision: { isolate: false, sharedConfigDir: root },
    workspaceRoot: 'C:/workspace',
    sinceTimeMs,
    timeoutMs: 500,
    pollIntervalMs: 25,
  });
  assert.equal(result.ok, true);
  assert.equal(result.vendorConversationId, 'ses_open_code');
  assert.equal(result.mechanism, 'newest-opencode-session-row');
});

test('capture consults the isolation decision and never assumes the isolated directory', async () => {
  const sharedRoot = await tempConfigDir();
  const isolatedRoot = await tempConfigDir();
  const sharedDir = path.join(sharedRoot, 'sessions', '2026', '09', '03');
  const isolatedDir = path.join(isolatedRoot, 'sessions', '2026', '09', '03');
  await mkdir(sharedDir, { recursive: true });
  await mkdir(isolatedDir, { recursive: true });
  await writeFile(path.join(sharedDir, 'rollout-shared.jsonl'), `${JSON.stringify({ type: 'session_meta', payload: { id: 'shared-login-id' } })}\n`);
  await writeFile(path.join(isolatedDir, 'rollout-isolated.jsonl'), `${JSON.stringify({ type: 'session_meta', payload: { id: 'wrong-isolated-id' } })}\n`);

  const store = resolveVendorSessionStore({
    agentId: 'codex', isolatedConfigDir: isolatedRoot,
    isolationDecision: { isolate: false, sharedConfigDir: sharedRoot },
  });
  assert.equal(store.rootDir, sharedRoot);

  const result = await captureVendorConversationId({
    agentId: 'codex', isolatedConfigDir: isolatedRoot,
    isolationDecision: { isolate: false, sharedConfigDir: sharedRoot },
    sinceTimeMs: Date.now() - 1000,
    timeoutMs: 500,
    pollIntervalMs: 25,
  });
  assert.equal(result.ok, true);
  assert.equal(result.vendorConversationId, 'shared-login-id');
});

test('the shared-login store root is a per-runner answer from config isolation', () => {
  const homeDir = path.join('C:', 'Users', 'fixture');
  const cases = [
    ['claude-code', ['.claude']],
    ['codex', ['.codex']],
    ['grok', ['.grok']],
    ['antigravity', ['.gemini', 'antigravity-cli']],
    ['opencode', ['.local', 'share', 'opencode']],
  ];
  for (const [agentId, segments] of cases) {
    const store = resolveVendorSessionStore({ agentId, homeDir, env: {} });
    assert.equal(store.ok, true, agentId);
    assert.equal(store.isolationDecision.reusesExistingLogin, true, agentId);
    assert.equal(store.rootDir, path.join(homeDir, ...segments), agentId);
  }
});

// ── recordVendorConversationCapture / readVendorConversationCapture ──────

test('a captured vendor conversation id round-trips through storage encrypted', () => {
  const db = freshDb();
  createAgentSession(db, { projectId: 'p1', agentId: 'claude-code', displayPath: '/tmp/p1' }, CONTENT_KEY);
  const sessionId = db.prepare('SELECT session_id FROM agent_sessions').get().session_id;

  recordVendorConversationCapture(db, {
    sessionId, agentId: 'claude-code', epochId: 'epoch-1',
    vendorConversationId: 'conv-abc-123', captureState: 'captured',
    captureMechanism: 'newest-jsonl-under-config-dir-projects', captureReason: 'vendor-conversation-captured',
  }, CONTENT_KEY);

  // The raw column must never carry the plaintext id.
  const rawRow = db.prepare('SELECT vendor_conversation_id_enc FROM agent_session_vendor_conversations WHERE session_id = ?').get(sessionId);
  assert.equal(String(rawRow.vendor_conversation_id_enc).includes('conv-abc-123'), false);

  const read = readVendorConversationCapture(db, sessionId, CONTENT_KEY);
  assert.equal(read.ok, true);
  assert.equal(read.present, true);
  assert.equal(read.vendorConversationId, 'conv-abc-123');
  assert.equal(read.captureState, 'captured');
  db.close?.();
});

test('a session with no capture attempt yet reads back as absent, not an error', () => {
  const db = freshDb();
  const read = readVendorConversationCapture(db, 'no-such-session', CONTENT_KEY);
  assert.equal(read.ok, true);
  assert.equal(read.present, false);
  db.close?.();
});

test('an unsupported agent records resume_unsupported without a fabricated id', () => {
  const db = freshDb();
  createAgentSession(db, { projectId: 'p1', agentId: 'codex', displayPath: '/tmp/p1' }, CONTENT_KEY);
  const sessionId = db.prepare('SELECT session_id FROM agent_sessions').get().session_id;

  recordVendorConversationCapture(db, {
    sessionId, agentId: 'codex', epochId: 'epoch-1',
    vendorConversationId: null, captureState: 'resume_unsupported', captureReason: 'vendor-resume-unsupported',
  }, CONTENT_KEY);

  const read = readVendorConversationCapture(db, sessionId, CONTENT_KEY);
  assert.equal(read.present, true);
  assert.equal(read.vendorConversationId, null);
  assert.equal(read.captureState, 'resume_unsupported');
  db.close?.();
});

test('recording again overwrites the mapping — one row per Session, not a history', () => {
  const db = freshDb();
  createAgentSession(db, { projectId: 'p1', agentId: 'claude-code', displayPath: '/tmp/p1' }, CONTENT_KEY);
  const sessionId = db.prepare('SELECT session_id FROM agent_sessions').get().session_id;

  recordVendorConversationCapture(db, {
    sessionId, agentId: 'claude-code', epochId: 'epoch-1',
    vendorConversationId: 'conv-first', captureState: 'captured',
  }, CONTENT_KEY);
  recordVendorConversationCapture(db, {
    sessionId, agentId: 'claude-code', epochId: 'epoch-2',
    vendorConversationId: 'conv-second', captureState: 'captured',
  }, CONTENT_KEY);

  const count = db.prepare('SELECT COUNT(*) AS n FROM agent_session_vendor_conversations WHERE session_id = ?').get(sessionId).n;
  assert.equal(count, 1);
  const read = readVendorConversationCapture(db, sessionId, CONTENT_KEY);
  assert.equal(read.vendorConversationId, 'conv-second');
  assert.equal(read.lastEpochId, 'epoch-2');
  db.close?.();
});

test('a capture_failed pass never clobbers a previously captured id', () => {
  const db = freshDb();
  createAgentSession(db, { projectId: 'p1', agentId: 'claude-code', displayPath: '/tmp/p1' }, CONTENT_KEY);
  const sessionId = db.prepare('SELECT session_id FROM agent_sessions').get().session_id;

  recordVendorConversationCapture(db, {
    sessionId, agentId: 'claude-code', epochId: 'epoch-1',
    vendorConversationId: 'conv-keep-me', captureState: 'captured',
  }, CONTENT_KEY);
  // A later relaunch whose capture attempt failed must not erase the id a
  // PRIOR launch already found — losing it would silently disable resume for
  // a Session that actually still has one.
  recordVendorConversationCapture(db, {
    sessionId, agentId: 'claude-code', epochId: 'epoch-2',
    vendorConversationId: null, captureState: 'capture_failed', captureReason: 'capture-timeout',
  }, CONTENT_KEY);

  const read = readVendorConversationCapture(db, sessionId, CONTENT_KEY);
  assert.equal(read.vendorConversationId, 'conv-keep-me');
  assert.equal(read.captureState, 'capture_failed');
  db.close?.();
});

// ── deleteTranscript cleans up the vendor-conversation mapping ──

test('deleting a transcript also removes its vendor-conversation mapping', () => {
  const db = freshDb();
  createAgentSession(db, { projectId: 'p1', agentId: 'claude-code', displayPath: '/tmp/p1' }, CONTENT_KEY);
  const sessionId = db.prepare('SELECT session_id FROM agent_sessions').get().session_id;
  recordVendorConversationCapture(db, {
    sessionId, agentId: 'claude-code', epochId: 'epoch-1',
    vendorConversationId: 'conv-to-delete', captureState: 'captured',
  }, CONTENT_KEY);

  const result = deleteTranscript(db, sessionId, { contentKey: CONTENT_KEY });
  assert.equal(result.ok, true);
  assert.equal(result.deleted.vendorConversation, 1);

  const remaining = db.prepare('SELECT COUNT(*) AS n FROM agent_session_vendor_conversations WHERE session_id = ?').get(sessionId).n;
  assert.equal(remaining, 0);
  db.close?.();
});

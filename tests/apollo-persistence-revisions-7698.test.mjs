// #7698 — Apollo message/artifact saves share one revision queue, and persisted
// message corruption remains explicit through the real GET/PATCH handlers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { getDatabase } from '../src/db-driver.js';
import {
  mountApolloConversationMutationRoutes,
  mountApolloConversationReadRoute,
} from '../src/routes/apollo-conversation-routes.js';

const DASHBOARD_SOURCE = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function functionSource(name) {
  const declaration = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = declaration.exec(DASHBOARD_SOURCE);
  assert.ok(match, `${name} must exist`);
  const start = match.index;
  const paramsStart = DASHBOARD_SOURCE.indexOf('(', start);
  let paramsDepth = 0;
  let paramsEnd = -1;
  for (let i = paramsStart; i < DASHBOARD_SOURCE.length; i += 1) {
    if (DASHBOARD_SOURCE[i] === '(') paramsDepth += 1;
    if (DASHBOARD_SOURCE[i] === ')' && --paramsDepth === 0) { paramsEnd = i; break; }
  }
  let depth = 0;
  const bodyStart = DASHBOARD_SOURCE.indexOf('{', paramsEnd);
  for (let i = bodyStart; i < DASHBOARD_SOURCE.length; i += 1) {
    if (DASHBOARD_SOURCE[i] === '{') depth += 1;
    if (DASHBOARD_SOURCE[i] === '}' && --depth === 0) return DASHBOARD_SOURCE.slice(start, i + 1);
  }
  assert.fail(`could not bound ${name}`);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await new Promise(setImmediate);
}

function jsonResponse(body, { ok = true, status = ok ? 200 : 500 } = {}) {
  return { ok, status, json: async () => body };
}

function createDashboardContext(fetchImpl) {
  const calls = { fallbacks: 0, toasts: [] };
  const context = vm.createContext({
    console,
    Promise,
    encodeURIComponent,
    fetch: fetchImpl,
    _apolloMessages: [],
    _apolloArtifacts: [],
    _apolloArtifactsRestoring: false,
    _apolloArtifactsSaveTimer: null,
    _APOLLO_CHECKLIST_CONV_ID: '__checklist__',
    _apolloConvos: [{ id: 'A', updated_at: 10 }],
    _apolloConvoId: 'A',
    _apolloConvoUpdatedAt: 10,
    _apolloConvoOnboardingSessionId: null,
    _apolloSaveQueue: Promise.resolve(),
    _apolloSaveInFlight: null,
    _apolloConversationSyncIssue: null,
    _apolloContextTokens: 0,
    _apolloContextProject: 'orbit',
    _apolloOnboardingSessionActive: false,
    _apolloOnboardingSessionId: null,
    _apolloFreshOnboardingAwaitingUserTurn: false,
    _apolloPendingNewChatTitle: '',
    _apolloPendingNewChat: false,
    _apolloRenderSidebar() {},
    apolloLoadSidebar() {},
    apolloGetMessageText(message) { return message.content || ''; },
    _apolloWriteLocalHistorySnapshot() { calls.fallbacks += 1; return true; },
    showToast(message, kind) { calls.toasts.push({ message, kind }); },
  });
  for (const name of [
    '_apolloServerSaveableMessages',
    '_apolloApplyConversationCanonicalRow',
    '_apolloConversationExpectedUpdatedAt',
    '_apolloEnqueueConversationSave',
    '_apolloConversationMutationError',
    '_apolloMarkConversationUnsaved',
    '_apolloClearConversationUnsaved',
    '_apolloReadConversationMutationResponse',
    'apolloServerSave',
    '_apolloPersistArtifactsNow',
  ]) vm.runInContext(functionSource(name), context, { filename: `${name}.js` });
  return { context, calls };
}




function createRouteFixture(now = () => 200) {
  const db = getDatabase(':memory:');
  db.exec(`
    CREATE TABLE apollo_conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      project_slug TEXT,
      folder_id TEXT,
      starred INTEGER NOT NULL DEFAULT 0,
      sidebar_group TEXT,
      sidebar_order REAL,
      sidebar_archived INTEGER NOT NULL DEFAULT 0,
      handoff_parent_id TEXT,
      onboarding_session_id TEXT,
      retired_at INTEGER,
      messages TEXT,
      context_tokens INTEGER NOT NULL DEFAULT 0,
      artifacts TEXT DEFAULT '[]'
    )
  `);
  const routes = new Map();
  const capture = method => (path, ...handlers) => routes.set(`${method} ${path}`, handlers.at(-1));
  const app = { get: capture('GET'), patch: capture('PATCH'), post: capture('POST') };
  mountApolloConversationReadRoute({ app, getDb: () => db });
  mountApolloConversationMutationRoutes({
    app,
    json: () => (_req, _res, next) => next(),
    getDb: () => db,
    now,
  });
  return { db, routes };
}

function insertConversation(db, { id, updatedAt = 100, messages = '[]' }) {
  db.prepare(`
    INSERT INTO apollo_conversations
      (id, title, created_at, updated_at, messages, artifacts)
    VALUES (?, 'Conversation', ?, ?, ?, '[]')
  `).run(id, updatedAt - 1, updatedAt, messages);
}

async function invoke(handler, { id, body = {} }) {
  const result = { status: 200, body: null };
  const response = {
    status(code) { result.status = code; return this; },
    json(value) { result.body = value; return this; },
  };
  await handler({ params: { id }, body }, response);
  return result;
}

test('#7698 GET and PATCH expose message corruption without erasing malformed stored bytes', async () => {
  let nextNow = 300;
  const fixture = createRouteFixture(() => nextNow++);
  try {
    insertConversation(fixture.db, { id: 'valid', messages: '[{"role":"user","content":"kept"}]' });
    insertConversation(fixture.db, { id: 'missing', messages: null });
    insertConversation(fixture.db, { id: 'malformed', messages: '{broken' });
    insertConversation(fixture.db, { id: 'non-array', messages: '{"role":"user"}' });
    const getHandler = fixture.routes.get('GET /apollo/conversations/:id');
    const patchHandler = fixture.routes.get('PATCH /apollo/conversations/:id');

    const valid = await invoke(getHandler, { id: 'valid' });
    assert.deepEqual(valid.body.messages, [{ role: 'user', content: 'kept' }]);
    assert.equal(valid.body.storage_corruption, undefined);

    const missing = await invoke(getHandler, { id: 'missing' });
    assert.deepEqual(missing.body.messages, []);
    assert.equal(missing.body.storage_corruption, undefined);

    for (const [id, reason] of [['malformed', 'malformed_json'], ['non-array', 'not_array']]) {
      const corrupt = await invoke(getHandler, { id });
      assert.equal(corrupt.status, 200);
      assert.equal(corrupt.body.messages, null, 'corrupt storage must never masquerade as empty history');
      assert.deepEqual(corrupt.body.storage_corruption, {
        code: 'CORRUPT_CONVERSATION_MESSAGES',
        field: 'messages',
        reason,
      });
    }

    const metadataOnly = await invoke(patchHandler, {
      id: 'malformed',
      body: { title: 'Renamed safely', updated_at: 100 },
    });
    assert.equal(metadataOnly.status, 200);
    assert.equal(metadataOnly.body.messages, null);
    assert.equal(metadataOnly.body.storage_corruption.code, 'CORRUPT_CONVERSATION_MESSAGES');
    assert.deepEqual(
      fixture.db.prepare('SELECT title, messages FROM apollo_conversations WHERE id = ?').get('malformed'),
      { title: 'Renamed safely', messages: '{broken' },
    );

    const invalidReplacement = await invoke(patchHandler, {
      id: 'non-array',
      body: { messages: { role: 'user' }, updated_at: 100 },
    });
    assert.equal(invalidReplacement.status, 400);
    assert.equal(invalidReplacement.body.code, 'INVALID_CONVERSATION_MESSAGES');
    assert.equal(
      fixture.db.prepare('SELECT messages FROM apollo_conversations WHERE id = ?').get('non-array').messages,
      '{"role":"user"}',
    );

    const repaired = await invoke(patchHandler, {
      id: 'non-array',
      body: { messages: [{ role: 'user', content: 'repaired' }], updated_at: 100 },
    });
    assert.equal(repaired.status, 200);
    assert.deepEqual(repaired.body.messages, [{ role: 'user', content: 'repaired' }]);
    assert.equal(repaired.body.storage_corruption, undefined);
  } finally {
    fixture.db.close();
  }
});

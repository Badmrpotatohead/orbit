import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { getDatabase } from '../src/db-driver.js';
import { mountApolloConversationMutationRoutes } from '../src/routes/apollo-conversation-routes.js';

const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function functionSource(name) {
  const declaration = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = declaration.exec(dashboardSource);
  assert.ok(match, `${name} must exist`);
  const start = match.index;
  const paramsStart = dashboardSource.indexOf('(', start);
  let paramsDepth = 0;
  let paramsEnd = -1;
  for (let i = paramsStart; i < dashboardSource.length; i += 1) {
    if (dashboardSource[i] === '(') paramsDepth += 1;
    if (dashboardSource[i] === ')' && --paramsDepth === 0) { paramsEnd = i; break; }
  }
  let depth = 0;
  const bodyStart = dashboardSource.indexOf('{', paramsEnd);
  for (let i = bodyStart; i < dashboardSource.length; i += 1) {
    if (dashboardSource[i] === '{') depth += 1;
    if (dashboardSource[i] === '}' && --depth === 0) return dashboardSource.slice(start, i + 1);
  }
  assert.fail(`could not bound ${name}`);
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function createResponseRecorder() {
  const result = { status: 200, body: null };
  return {
    result,
    response: {
      status(code) { result.status = code; return this; },
      json(body) { result.body = body; return this; },
    },
  };
}

function createRouteFixture(_unused, now = () => 200) {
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
      messages TEXT NOT NULL DEFAULT '[]',
      context_tokens INTEGER NOT NULL DEFAULT 0,
      artifacts TEXT DEFAULT '[]'
    )
  `);
  const routes = new Map();
  const capture = method => (path, ...handlers) => routes.set(`${method} ${path}`, handlers.at(-1));
  const app = { patch: capture('PATCH'), post: capture('POST') };
  mountApolloConversationMutationRoutes({
    app,
    json: () => (_req, _res, next) => next(),
    getDb: () => db,
    now,
  });
  return { db, routes };
}

async function invoke(handler, { id, body }) {
  const { result, response } = createResponseRecorder();
  await handler({ params: { id }, body }, response);
  return result;
}

function insertConversation(db, { id, title = 'New conversation', updatedAt = 100 } = {}) {
  db.prepare(`
    INSERT INTO apollo_conversations
      (id, title, created_at, updated_at, messages, artifacts)
    VALUES (?, ?, ?, ?, '[]', '[]')
  `).run(id, title, updatedAt - 1, updatedAt);
}

test('Prompt #7696 — an auto-title carrying a stale snapshot cannot overwrite a manual rename', async () => {
  const fixture = createRouteFixture(null, () => 200);
  try {
    insertConversation(fixture.db, { id: 'A', updatedAt: 100 });
    const titleHandler = fixture.routes.get('POST /apollo/conversations/:id/title');
    const patchHandler = fixture.routes.get('PATCH /apollo/conversations/:id');

    const renameResult = await invoke(patchHandler, {
      id: 'A',
      body: { title: 'Manual final title', updated_at: 100 },
    });
    assert.equal(renameResult.status, 200);
    assert.equal(renameResult.body.title, 'Manual final title');
    assert.equal(renameResult.body.updated_at, 200);

    const titleResult = await invoke(titleHandler, {
      id: 'A',
      body: { first_message: 'first message', expected_title: 'New conversation', expected_updated_at: 100 },
    });
    assert.equal(titleResult.status, 409);
    assert.equal(titleResult.body.code, 'STALE_TITLE_GENERATION');
    assert.deepEqual(
      fixture.db.prepare('SELECT title, updated_at FROM apollo_conversations WHERE id = ?').get('A'),
      { title: 'Manual final title', updated_at: 200 },
    );
  } finally {
    fixture.db.close();
  }
});

test('Prompt #7696 — PATCH applies CAS, returns the canonical row, and keeps legacy message/artifact saves compatible', async () => {
  let nextNow = 400;
  const fixture = createRouteFixture(null, () => nextNow++);
  try {
    insertConversation(fixture.db, { id: 'A', title: 'Prior title', updatedAt: 300 });
    const patchHandler = fixture.routes.get('PATCH /apollo/conversations/:id');

    const stale = await invoke(patchHandler, {
      id: 'A', body: { title: 'Should not land', updated_at: 299 },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'STALE_CONVERSATION');
    assert.equal(stale.body.title, 'Prior title');
    assert.equal(stale.body.updated_at, 300);

    const legacy = await invoke(patchHandler, {
      id: 'A',
      body: {
        messages: [{ role: 'user', content: 'preserved' }],
        artifacts: [{ id: 'artifact-1', type: 'markdown' }],
      },
    });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.id, 'A');
    assert.deepEqual(legacy.body.messages, [{ role: 'user', content: 'preserved' }]);
    assert.deepEqual(legacy.body.artifacts, [{ id: 'artifact-1', type: 'markdown' }]);
    assert.equal(legacy.body.title, 'Prior title');

    insertConversation(fixture.db, { id: 'B', updatedAt: 350 });
    const titleHandler = fixture.routes.get('POST /apollo/conversations/:id/title');
    const titled = await invoke(titleHandler, {
      id: 'B',
      body: { first_message: 'generate this', expected_title: 'New conversation', expected_updated_at: 350 },
    });
    assert.equal(titled.status, 200);
    assert.equal(titled.body.id, 'B');
    assert.equal(titled.body.title, 'generate this');
    assert.equal(titled.body.updated_at, 401);
    assert.equal(fixture.db.prepare('SELECT title FROM apollo_conversations WHERE id = ?').get('A').title, 'Prior title');

    insertConversation(fixture.db, { id: 'C', title: 'Already named', updatedAt: 500 });
    const ineligible = await invoke(titleHandler, {
      id: 'C',
      body: { first_message: 'do not retitle', expected_title: 'Already named', expected_updated_at: 500 },
    });
    assert.equal(ineligible.status, 409);
    assert.equal(ineligible.body.code, 'STALE_TITLE_GENERATION');
    assert.equal(fixture.db.prepare('SELECT title FROM apollo_conversations WHERE id = ?').get('C').title, 'Already named');
  } finally {
    fixture.db.close();
  }
});

function createDashboardContext(overrides = {}) {
  const context = vm.createContext({
    console,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    _apolloMessages: [],
    _apolloConvos: [],
    _apolloConvoId: null,
    _apolloConvoUpdatedAt: null,
    _apolloConvoOnboardingSessionId: null,
    _apolloSaveQueue: Promise.resolve(),
    _apolloSaveInFlight: null,
    _apolloConversationSyncIssue: null,
    _apolloContextTokens: 0,
    _apolloContextProject: null,
    _apolloOnboardingSessionActive: false,
    _apolloOnboardingSessionId: null,
    _apolloFreshOnboardingAwaitingUserTurn: false,
    _apolloPendingNewChatTitle: '',
    _apolloPendingNewChat: false,
    _apolloArtifacts: [],
    _apolloRenderSidebar() {},
    apolloLoadSidebar() {},
    _apolloSaveHistory() {},
    _apolloWriteLocalHistorySnapshot() {},
    localStorage: { setItem() {} },
    apolloGetMessageText(message) { return message.content || ''; },
    ...overrides,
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
    '_apolloPatchConversationMetadata',
    '_apolloCommitConversationRename',
    'apolloServerSave',
  ]) vm.runInContext(functionSource(name), context);
  return context;
}



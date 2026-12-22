import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { createGitHubConnectionState } from '../src/auth/github-connection-state.js';
import { mountSettingsRoutes } from '../src/routes/settings.js';

function makeApp() {
  const routes = [];
  return {
    get(path, ...handlers) { routes.push({ method: 'GET', path, handlers }); },
    post() {}, patch() {}, put() {}, delete() {},
    findRoute(method, path) { return routes.find((route) => route.method === method && route.path === path); },
  };
}

function makeResponse() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; },
  };
}

async function invoke(app, path) {
  const route = app.findRoute('GET', path);
  assert.ok(route, `expected ${path} route`);
  const response = makeResponse();
  for (const handler of route.handlers) {
    if (handler.length >= 3) await new Promise((resolve) => handler({}, response, resolve));
    else await handler({}, response);
  }
  return response;
}

function mountGithubRoutes(state, token) {
  const app = makeApp();
  mountSettingsRoutes({
    app,
    config: { projects: {}, settings: {} },
    requireLocalhost: (_req, _res, next) => next(),
    conflictState: new Map(),
    broadcastDeployEvent: () => {},
    syncProjectsFromDisk: () => {},
    getRemoteMcpDevBypassStatus: () => false,
    resolveSivantsJwt: () => null,
    resolveCodexBinary: () => null,
    antigravityHealthCheck: async () => true,
    getClaudePath: () => null,
    getClaudeCliFound: () => false,
    normalizePromptReviewSettings: () => ({}),
    normalizePromptReviewModel: (model) => model,
    PROMPT_REVIEW_KEY_SERVICE: 'prompt-review',
    __dirname: join(process.cwd(), 'src'),
    githubTokenReader: () => token,
    githubConnectionStatusReader: state.getStatus,
    githubConnectionObserver: state.observeSavedTokenResponse,
  });
  return app;
}

test('a GitHub 401 marks the saved login for reconnection, and a later success clears it', async () => {
  const secrets = new Map([
    ['github_token', 'test-saved-token'],
    ['github_username', 'octocat'],
    ['github_avatar_url', 'https://avatars.example/octocat.png'],
  ]);
  const state = createGitHubConnectionState({
    getSecretFn: (key) => secrets.get(key) || null,
    setSecretFn: (key, value) => secrets.set(key, value),
    deleteSecretFn: (key) => secrets.delete(key),
  });
  const app = mountGithubRoutes(state, 'test-saved-token');
  const originalFetch = globalThis.fetch;

  try {
    globalThis.fetch = async () => ({ status: 401, ok: false, headers: new Headers(), text: async () => 'Bad credentials' });
    const rejected = await invoke(app, '/api/github/repos');
    assert.equal(rejected.statusCode, 401);
    assert.deepEqual(rejected.payload, {
      error: 'github_reconnect_required',
      message: 'Your GitHub connection expired. Reconnect GitHub in Settings → Integrations.',
    });

    const expired = await invoke(app, '/api/github/connection');
    assert.deepEqual(expired.payload, {
      connected: false,
      needsReconnect: true,
      username: 'octocat',
      avatarUrl: 'https://avatars.example/octocat.png',
    });
    assert.equal(secrets.get('github_token'), 'test-saved-token', 'the saved login is retained for reconnection');

    globalThis.fetch = async () => ({ status: 200, ok: true, headers: new Headers(), json: async () => [] });
    const recovered = await invoke(app, '/api/github/repos');
    assert.equal(recovered.statusCode, 200);
    assert.deepEqual(recovered.payload, { repos: [], truncated: false });
    assert.deepEqual((await invoke(app, '/api/github/connection')).payload, {
      connected: true,
      needsReconnect: false,
      username: 'octocat',
      avatarUrl: 'https://avatars.example/octocat.png',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the Git renderer rejects stale Git refreshes after the Issues sub-tab takes over', () => {
  const dashboard = readFileSync(join(process.cwd(), 'src', 'dashboard.html'), 'utf8');
  assert.match(dashboard, /function _gitPanelIsCurrent[\s\S]*?activeTab === 'git'/);
  assert.match(dashboard, /if \(!_gitPanelIsCurrent\(slug, domId, el\)\) return;/);
  assert.match(dashboard, /if \(!_gitPanelIsCurrent\(slug, domId, el\)\) return null;/);
  assert.match(
    dashboard,
    /await Promise\.all\(\[[\s\S]*?\/log\?limit=\$\{commitLimit\}[\s\S]*?el = document\.getElementById\(`pd-git-\$\{domId\}`\);[\s\S]*?if \(!_gitPanelIsCurrent\(slug, domId, el\)\) return null;/,
    'a refresh must re-resolve the panel its own spinner paint replaced before accepting the new commit log',
  );
  assert.match(dashboard, /Your GitHub connection expired\. Reconnect GitHub in Settings → Integrations\./);
});

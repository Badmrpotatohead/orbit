import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { MemtraceProxy } from '../src/memtrace-proxy.js';
import { resolveCodeSearchScope, REPO_SCOPE_UNRESOLVABLE_CODE, REPO_SCOPE_UNRESOLVABLE_MESSAGE } from '../src/memtrace-search-scope.js';

function installSearchFetch({ results = [], requests = [] } = {}) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    const parsed = new URL(String(url));
    if (parsed.pathname === '/api/search') {
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ status: 'ok', repositories: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

test('orbit_code_search unscoped query searches the whole workspace (no repo_id) instead of erroring', async () => {
  const requests = [];
  const restoreFetch = installSearchFetch({
    requests,
    results: [{ file_path: 'src/server.js', name: 'createApp' }],
  });

  try {
    const proxy = new MemtraceProxy({
      cwd: 'C:\\Sivants Projects\\Orbit',
      endpoint: 'http://127.0.0.1:3030',
      repoId: 'Orbit',
      log: () => {},
    });
    proxy._ready = true;
    proxy._reposLoaded = true;
    proxy._repos = [
      { repo_id: 'Orbit', name: 'Orbit', path: 'C:\\Sivants Projects\\Orbit' },
      { repo_id: 'Reach', name: 'Reach', path: 'C:\\Sivants Projects\\Reach' },
    ];

    const scope = await resolveCodeSearchScope({
      args: { query: 'create app' },
      sessionProjectSlug: null,
      projects: {},
      memtraceProxy: proxy,
    });
    // New contract: unscoped → workspace-wide, never an unresolvable error.
    assert.equal(scope.scopeError, undefined);
    assert.equal(scope.workspaceWide, true);
    assert.equal(scope.scopeSource, 'workspace');
    assert.equal(scope.repoIdForSearch, null);

    const result = await proxy.search({
      query: 'create app',
      repo_id: scope.repoIdForSearch,
      scope_source: scope.scopeSource,
      workspaceWide: scope.workspaceWide,
    });

    // Search actually runs, returns results, and sends NO repo_id (all repos).
    assert.notEqual(result.error, REPO_SCOPE_UNRESOLVABLE_CODE);
    assert.equal(result.scopeSource, 'workspace');
    assert.equal(result.likelySymbols[0].name, 'createApp');
    const searchUrl = new URL(requests.find((url) => url.includes('/api/search')));
    assert.equal(searchUrl.searchParams.get('repo_id'), null);
  } finally {
    restoreFetch();
  }
});

test('orbit_code_search default repo requires explicit opt in', async () => {
  const requests = [];
  const restoreFetch = installSearchFetch({
    requests,
    results: [{ file_path: 'src/server.js', name: 'createApp' }],
  });

  try {
    const proxy = new MemtraceProxy({
      cwd: 'C:\\Sivants Projects\\Orbit',
      endpoint: 'http://127.0.0.1:3030',
      repoId: 'Orbit',
      log: () => {},
    });
    proxy._ready = true;

    const scope = await resolveCodeSearchScope({
      args: { query: 'create app', allow_default_repo: true },
      sessionProjectSlug: null,
      projects: {},
      memtraceProxy: proxy,
    });
    const result = await proxy.search({
      query: 'create app',
      repo_id: scope.repoIdForSearch,
      scope_source: scope.scopeSource,
      allowDefaultRepo: scope.allowDefaultRepo,
    });

    assert.equal(scope.scopeError, undefined);
    assert.equal(result.searchedRepoId, 'Orbit');
    assert.equal(result.scopeSource, 'default_repo');
    assert.equal(result.scopeWarning, undefined);
    assert.equal(result.likelySymbols[0].name, 'createApp');
    assert.equal(new URL(requests.find((url) => url.includes('/api/search'))).searchParams.get('repo_id'), 'Orbit');
  } finally {
    restoreFetch();
  }
});

test('orbit_code_search session project resolves danceos to Reach without warning', async () => {
  const requests = [];
  const restoreFetch = installSearchFetch({
    requests,
    results: [{ file_path: 'src/reach.js', name: 'ReachApp' }],
  });

  try {
    const proxy = new MemtraceProxy({
      cwd: 'C:\\Sivants Projects\\Orbit',
      endpoint: 'http://127.0.0.1:3030',
      repoId: 'Orbit',
      log: () => {},
    });
    proxy._ready = true;
    proxy.resolveRepoIdForProjectPath = async (projectPath) => {
      assert.equal(projectPath, 'C:\\Sivants Projects\\Reach');
      return 'Reach';
    };

    const scope = await resolveCodeSearchScope({
      args: { query: 'reach app', scope: 'project' },
      sessionProjectSlug: 'danceos',
      projects: {
        danceos: { path: 'C:\\Sivants Projects\\Reach', name: 'Reach' },
      },
      memtraceProxy: proxy,
    });
    const result = await proxy.search({
      query: 'reach app',
      repo_id: scope.repoIdForSearch,
      scope_source: scope.scopeSource,
      searched_project_slug: scope.searchedProjectSlug,
      searched_repo_name: scope.searchedRepoName,
    });

    assert.equal(result.searchedRepoId, 'Reach');
    assert.equal(result.searchedProjectSlug, 'danceos');
    assert.equal(result.searchedRepoName, 'Reach');
    assert.equal(result.scopeSource, 'session_project');
    assert.equal(result.scopeWarning, undefined);
    assert.equal(new URL(requests.find((url) => url.includes('/api/search'))).searchParams.get('repo_id'), 'Reach');
  } finally {
    restoreFetch();
  }
});

test('orbit_code_search session project slug resolves when cwd is parent workspace', async () => {
  const requests = [];
  const restoreFetch = installSearchFetch({
    requests,
    results: [{ file_path: 'src/server.js', name: 'OrbitServer' }],
  });

  try {
    const proxy = new MemtraceProxy({
      cwd: 'C:\\Sivants Projects',
      endpoint: 'http://127.0.0.1:3030',
      repoId: 'BLC',
      log: () => {},
    });
    proxy._ready = true;
    proxy._reposLoaded = true;
    proxy._repos = [
      { repo_id: 'BLC', name: 'BLC', path: 'C:\\Sivants Projects\\BLC', file_count: 5000 },
      { repo_id: 'orbit', name: 'Orbit', path: 'C:\\Sivants Projects\\Orbit', file_count: 100 },
    ];
    proxy.resolveRepoIdForProjectPath = async () => null;

    const scope = await resolveCodeSearchScope({
      args: { query: 'orbit server', scope: 'project' },
      sessionProjectSlug: 'orbit',
      projects: {
        orbit: { path: 'C:\\Sivants Projects\\Orbit', name: 'Orbit' },
      },
      memtraceProxy: proxy,
    });
    const result = await proxy.search({
      query: 'orbit server',
      repo_id: scope.repoIdForSearch,
      scope_source: scope.scopeSource,
      searched_project_slug: scope.searchedProjectSlug,
      searched_repo_name: scope.searchedRepoName,
      project_slug: 'orbit',
    });

    assert.equal(scope.repoIdForSearch, 'orbit');
    assert.equal(result.searchedRepoId, 'orbit');
    assert.equal(result.searchedProjectSlug, 'orbit');
    assert.equal(result.scopeSource, 'session_project');
    assert.equal(new URL(requests.find((url) => url.includes('/api/search'))).searchParams.get('repo_id'), 'orbit');
  } finally {
    restoreFetch();
  }
});

test('orbit_code_search in-session default stays workspace-wide (does not auto-pin the session project)', async () => {
  const requests = [];
  const restoreFetch = installSearchFetch({
    requests,
    results: [{ file_path: 'src/reach.js', name: 'ReachApp' }],
  });

  try {
    const proxy = new MemtraceProxy({
      cwd: 'C:\\Sivants Projects',
      endpoint: 'http://127.0.0.1:3030',
      repoId: 'BLC',
      log: () => {},
    });
    proxy._ready = true;
    proxy.resolveRepoIdForProjectPath = async () => {
      throw new Error('session resolver must not run for the workspace-wide default');
    };

    const scope = await resolveCodeSearchScope({
      args: { query: 'reach app' },
      sessionProjectSlug: 'danceos',
      projects: { danceos: { path: 'C:\\Sivants Projects\\Reach', name: 'Reach' } },
      memtraceProxy: proxy,
    });
    assert.equal(scope.workspaceWide, true);
    assert.equal(scope.scopeSource, 'workspace');

    const result = await proxy.search({
      query: 'reach app',
      repo_id: scope.repoIdForSearch,
      scope_source: scope.scopeSource,
      workspaceWide: scope.workspaceWide,
    });
    assert.equal(result.scopeSource, 'workspace');
    assert.equal(new URL(requests.find((url) => url.includes('/api/search'))).searchParams.get('repo_id'), null);
  } finally {
    restoreFetch();
  }
});

test('orbit_code_search scope:project falls through to workspace-wide when the project cannot be resolved', async () => {
  const requests = [];
  const restoreFetch = installSearchFetch({
    requests,
    results: [{ file_path: 'src/x.js', name: 'X' }],
  });

  try {
    const proxy = new MemtraceProxy({
      cwd: 'C:\\Sivants Projects',
      endpoint: 'http://127.0.0.1:3030',
      log: () => {},
    });
    proxy._ready = true;
    proxy.resolveRepoIdForProjectPath = async () => null;
    proxy.resolveRepoIdForProjectSlug = () => null;

    const scope = await resolveCodeSearchScope({
      args: { query: 'x symbol', scope: 'project' },
      sessionProjectSlug: 'unmapped',
      projects: { unmapped: { path: 'C:\\Sivants Projects\\Unmapped', name: 'Unmapped' } },
      memtraceProxy: proxy,
    });
    // Unresolvable project scope must NOT error and must NOT pin a wrong repo.
    assert.equal(scope.scopeError, undefined);
    assert.equal(scope.workspaceWide, true);
    assert.equal(scope.scopeSource, 'workspace');
    assert.equal(scope.repoIdForSearch, null);
  } finally {
    restoreFetch();
  }
});

test('orbit_code_search explicit repo_id wins over session and default scope', async () => {
  const requests = [];
  const restoreFetch = installSearchFetch({
    requests,
    results: [{ file_path: 'src/target.js', name: 'TargetSymbol' }],
  });

  try {
    const proxy = new MemtraceProxy({
      cwd: 'C:\\Sivants Projects\\Orbit',
      endpoint: 'http://127.0.0.1:3030',
      repoId: 'Orbit',
      log: () => {},
    });
    proxy._ready = true;
    proxy.resolveRepoIdForProjectPath = async () => {
      throw new Error('session resolver should not run for explicit repo_id');
    };

    const scope = await resolveCodeSearchScope({
      args: { query: 'target symbol', repo_id: 'ExplicitRepo' },
      sessionProjectSlug: 'danceos',
      projects: {
        danceos: { path: 'C:\\Sivants Projects\\Reach', name: 'Reach' },
      },
      memtraceProxy: proxy,
    });
    const result = await proxy.search({
      query: 'target symbol',
      repo_id: scope.repoIdForSearch,
      scope_source: scope.scopeSource,
    });

    assert.equal(result.searchedRepoId, 'ExplicitRepo');
    assert.equal(result.scopeSource, 'explicit_repo_id');
    assert.equal(result.scopeWarning, undefined);
    assert.equal(new URL(requests.find((url) => url.includes('/api/search'))).searchParams.get('repo_id'), 'ExplicitRepo');
  } finally {
    restoreFetch();
  }
});

test('orbit_code_search surfaces Community matches separately from file and symbol hits', async () => {
  const requests = [];
  const restoreFetch = installSearchFetch({
    requests,
    results: [
      { kind: 'Community', file_path: 'community:21150', name: 'Cluster 21150', score: 0.91 },
      { kind: 'Function', file_path: 'src/memtrace-proxy.js', name: 'MemtraceProxy.search', score: 0.88 },
    ],
  });

  try {
    const proxy = new MemtraceProxy({
      cwd: 'C:\\Sivants Projects\\Orbit',
      endpoint: 'http://127.0.0.1:3030',
      repoId: 'Orbit',
      log: () => {},
    });
    proxy._ready = true;

    const result = await proxy.search({
      query: 'memtrace proxy search',
      repo_id: 'Orbit',
      scope_source: 'explicit_repo_id',
    });

    const searchUrl = new URL(requests.find((url) => url.includes('/api/search')));
    assert.equal(searchUrl.searchParams.get('repo_id'), 'Orbit');
    assert.deepEqual(result.likelyFiles, ['src/memtrace-proxy.js']);
    assert.equal(result.likelySymbols.length, 1);
    assert.equal(result.likelySymbols[0].name, 'MemtraceProxy.search');
    // likelySymbols[].file is absolute, resolved against the proxy cwd with the
    // host's separator; likelyFiles above stays repo-relative.
    assert.equal(result.likelySymbols[0].file, path.resolve(proxy.cwd, 'src/memtrace-proxy.js'));
    assert.deepEqual(result.communityMatches, [
      {
        id: '',
        kind: 'Community',
        name: 'Cluster 21150',
        file_path: 'community:21150',
        score: 0.91,
        indexIdentity: { repositoryId: 'Orbit', revision: null, branch: null },
      },
    ]);
    assert.equal(result.likelyFiles.some((file) => file.startsWith('community:')), false);
    assert.equal(result.likelySymbols.some((symbol) => symbol.file.includes('community:')), false);
  } finally {
    restoreFetch();
  }
});

test('MemtraceProxy does not select the first populated repo for unresolved scope', async () => {
  const proxy = new MemtraceProxy({
    cwd: 'C:\\Sivants Projects',
    endpoint: 'http://127.0.0.1:3030',
    log: () => {},
  });
  const repos = [
    { repo_id: 'BLC', name: 'BLC', path: 'C:\\Sivants Projects\\BLC', file_count: 5000 },
    { repo_id: 'orbit', name: 'Orbit', path: 'C:\\Sivants Projects\\Orbit', file_count: 100 },
  ];

  assert.equal(proxy._resolveRepoIdFromRepos(repos, { allowDefaultRepo: false }), null);
  assert.equal(proxy._resolveRepoIdFromRepos(repos, { allowDefaultRepo: false, projectSlug: 'orbit' }), 'orbit');
});

test('orbit_code_search absolute file_path resolves containing repo and is forwarded', async () => {
  const requests = [];
  const restoreFetch = installSearchFetch({
    requests,
    results: [{ file_path: 'src/file.js', name: 'FileScopedSymbol' }],
  });

  try {
    const proxy = new MemtraceProxy({
      cwd: 'C:\\Sivants Projects\\Orbit',
      endpoint: 'http://127.0.0.1:3030',
      repoId: 'Orbit',
      log: () => {},
    });
    proxy._ready = false;
    proxy._reposLoaded = true;
    proxy._repos = [
      { repo_id: 'Orbit', path: 'C:\\Sivants Projects\\Orbit' },
      { repo_id: 'Reach', path: 'C:\\Sivants Projects\\Reach' },
    ];

    const filePath = 'C:\\Sivants Projects\\Reach\\src\\file.js';
    const scope = await resolveCodeSearchScope({
      args: { query: 'file scoped', file_path: filePath },
      sessionProjectSlug: null,
      projects: {},
      memtraceProxy: proxy,
    });
    proxy._ready = true;
    const result = await proxy.search({
      query: 'file scoped',
      repo_id: scope.repoIdForSearch,
      file_path: filePath,
      scope_source: scope.scopeSource,
    });

    const searchUrl = new URL(requests.find((url) => url.includes('/api/search')));
    assert.equal(result.searchedRepoId, 'Reach');
    assert.equal(result.scopeSource, 'explicit_file_path');
    assert.equal(result.scopeWarning, undefined);
    assert.equal(searchUrl.searchParams.get('repo_id'), 'Reach');
    assert.equal(searchUrl.searchParams.get('file_path'), filePath);
  } finally {
    restoreFetch();
  }
});

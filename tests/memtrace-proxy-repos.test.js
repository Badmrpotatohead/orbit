import test from 'node:test';
import assert from 'node:assert/strict';

import { MemtraceProxy } from '../src/memtrace-proxy.js';

test('MemtraceProxy treats 200 repo discovery response as success', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return new Response(JSON.stringify({
      repositories: [
        { repo_id: 'orbit', path: 'C:\\Sivants Projects\\Orbit' },
      ],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const proxy = new MemtraceProxy({
      cwd: 'C:\\Sivants Projects\\Orbit',
      endpoint: 'http://127.0.0.1:3030',
      reposRetryBaseMs: 1,
      reposRetryMaxMs: 1,
      log: () => {},
    });

    const repos = await proxy._getRepos({ timeoutMs: 1000 });
    assert.equal(requests.length, 1);
    assert.equal(repos.length, 1);
    assert.equal(repos[0].repo_id, 'orbit');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('MemtraceProxy HTTP repo fallback uses configured API origin', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return new Response(JSON.stringify([
      { repo_id: 'orbit', path: 'C:\\Sivants Projects\\Orbit' },
    ]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const proxy = new MemtraceProxy({
      cwd: 'C:\\Sivants Projects\\Orbit',
      endpoint: 'http://127.0.0.1:4040/mcp-v2',
      log: () => {},
    });

    const repos = await proxy.getReposViaHttpFallback({ timeoutMs: 1000 });
    assert.deepEqual(requests, ['http://127.0.0.1:4040/api/repos']);
    assert.equal(repos.length, 1);
    assert.equal(repos[0].repo_id, 'orbit');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('MemtraceProxy refreshRepos hydrates cached repo state on demand', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return new Response(JSON.stringify({
      repos: [
        { repo_id: 'orbit', path: 'C:\\Sivants Projects\\Orbit' },
        { repo_id: 'book', path: 'C:\\Sivants Projects\\Book' },
      ],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const proxy = new MemtraceProxy({
      cwd: 'C:\\Sivants Projects\\Orbit',
      endpoint: 'http://127.0.0.1:3030',
      log: () => {},
    });
    proxy._ready = true;

    const repos = await proxy.refreshRepos({ timeoutMs: 1000 });
    const state = proxy.getRepositories();

    assert.deepEqual(requests, ['http://127.0.0.1:3030/api/repos']);
    assert.equal(repos.length, 2);
    assert.equal(state.repoCount, 2);
    assert.equal(state.reposLoaded, true);
    assert.equal(state.reposLoading, false);
    assert.equal(state.repos[0].repo_id, 'orbit');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

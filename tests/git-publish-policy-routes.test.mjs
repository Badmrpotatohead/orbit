// Routes for the git publish policy: the per-node matrix and the write endpoint.
//
// Why this exists: normalizeGitPublishPolicy falls back to COMMIT_ONLY when a project has
// no gitPublish block, so every project silently never auto-pushed. The policy lives in
// per-node config.json and travels by no other route, which made the drift invisible until
// two nodes diverged. These routes surface it; these tests pin the surfacing.
//
// mountGitRoutes takes everything it needs as factory params, so the matrix endpoint is
// fully injectable — no server boot, no real config, no relay.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { readFileSync } from 'node:fs';
import { mountGitRoutes } from '../src/routes/git.js';

const CONFIG = {
  projects: {
    // explicit push-upstream
    blc: { path: '/tmp/blc', display_name: 'BLC', gitPublish: { mode: 'push-upstream' } },
    // explicit commit-only
    book: { path: '/tmp/book', display_name: 'Book', gitPublish: { mode: 'commit-only' } },
    // NO gitPublish block — must report the effective default, not a blank
    crew: { path: '/tmp/crew', display_name: 'Crew' },
  },
};

// One peer that announces (blc disagrees with us), one that predates the announcement.
const RELAY = {
  nodes: [
    {
      nodeName: 'windows-box',
      online: true,
      projects: [
        { slug: 'blc', gitPublish: { mode: 'commit-only' } },
        { slug: 'book', gitPublish: { mode: 'commit-only' } },
      ],
    },
    { nodeName: 'stale-box', online: true, projects: [{ slug: 'blc' }] },
  ],
};

function appWithGitRoutes({ config = CONFIG, relay = RELAY, resolveMetadata = async () => ({ ok: true, remote: 'origin', branch: 'main' }), safeFinalizeGitPush = async () => ({ ok: true, skipped: false, statusMessage: 'pushed' }) } = {}) {
  const app = express();
  mountGitRoutes({
    app,
    runGit: async () => ({ code: 0, stdout: '', stderr: '' }),
    _gitProjectPath: (slug) => config.projects?.[slug]?.path || null,
    getProjectDisplayName: (slug) => config.projects?.[slug]?.display_name || slug,
    requireLocalhost: (_req, _res, next) => next(),
    validateGitBranchName: async () => ({ ok: true }),
    validateGitFilePath: (p) => p,
    safeFinalizeGitPush,
    conflictState: new Map(),
    refreshConflictState: async () => ({}),
    config,
    _queuePausedReasons: new Map(),
    setQueuePauseState: () => ({ changed: false }),
    broadcastDeployEvent: () => {},
    reconcileStaleStashPauseWithLiveGit: async () => {},
    getRelayStatus: () => relay,
    getLocalNodeName: () => 'mac-mini',
    resolveProjectGitPublishMetadataForRoute: resolveMetadata,
    patchProjectForRoute: () => {},
  });
  return app;
}

async function call(app, method, path, body) {
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

describe('GET /api/git/publish-matrix', () => {
  test('reports the EFFECTIVE policy for a project with no gitPublish block', async () => {
    const { status, body } = await call(appWithGitRoutes(), 'GET', '/api/git/publish-matrix');
    assert.equal(status, 200);
    const crew = body.projects.find(p => p.slug === 'crew');
    assert.equal(
      crew.modes['mac-mini'], 'commit-only',
      'an unset project must render as commit-only, not blank — the blank is what hid this for weeks',
    );
  });

  test('flags a project whose policy differs between nodes', async () => {
    const { body } = await call(appWithGitRoutes(), 'GET', '/api/git/publish-matrix');
    const blc = body.projects.find(p => p.slug === 'blc');
    assert.equal(blc.modes['mac-mini'], 'push-upstream');
    assert.equal(blc.modes['windows-box'], 'commit-only');
    assert.equal(blc.divergent, true);
  });

  test('agreement across nodes is not flagged', async () => {
    const { body } = await call(appWithGitRoutes(), 'GET', '/api/git/publish-matrix');
    assert.equal(body.projects.find(p => p.slug === 'book').divergent, false);
  });

  test('a node that has not announced reports unknown, and unknown is NOT divergence', async () => {
    const relay = { nodes: [{ nodeName: 'stale-box', online: true, projects: [{ slug: 'book' }] }] };
    const { body } = await call(appWithGitRoutes({ relay }), 'GET', '/api/git/publish-matrix');
    const book = body.projects.find(p => p.slug === 'book');
    assert.equal(book.modes['stale-box'], 'unknown', 'never guess a policy we were not told');
    assert.equal(
      book.divergent, false,
      'a node running an older build is not evidence of drift — only two KNOWN policies disagreeing is',
    );
  });

  test('divergent projects sort first and are counted', async () => {
    const { body } = await call(appWithGitRoutes(), 'GET', '/api/git/publish-matrix');
    assert.equal(body.projects[0].slug, 'blc', 'the disagreement is what the operator needs to see first');
    assert.equal(body.divergentCount, 1);
    assert.equal(body.localNode, 'mac-mini');
  });

  test('a project absent from a peer is marked absent, not unknown', async () => {
    const { body } = await call(appWithGitRoutes(), 'GET', '/api/git/publish-matrix');
    // 'crew' exists only locally; windows-box never lists it.
    assert.equal(body.projects.find(p => p.slug === 'crew').modes['windows-box'], 'absent');
  });
});

test('subtask push refusal is surfaced by the Git push route', async () => {
  const { status, body } = await call(
    appWithGitRoutes({
      safeFinalizeGitPush: async () => ({
        ok: false,
        skipped: false,
        code: 'COORDINATOR_SUBTASK_PUSH_REFUSED',
        statusMessage: 'Coordinator subtasks do not push to the canonical branch; the coordinator merge is the integration path.',
      }),
    }),
    'POST',
    '/git/blc/push',
  );
  assert.equal(status, 409);
  assert.equal(body.code, 'COORDINATOR_SUBTASK_PUSH_REFUSED');
  assert.match(body.error, /coordinator merge is the integration path/);
});

describe('POST /git/:project/publish-policy', () => {
  test('rejects a mode outside the enum before touching config', async () => {
    const { status, body } = await call(appWithGitRoutes(), 'POST', '/git/blc/publish-policy', { mode: 'yolo' });
    assert.equal(status, 400);
    assert.match(body.error, /mode must be one of/);
  });

  test('rejects an unknown project', async () => {
    const { status } = await call(appWithGitRoutes(), 'POST', '/git/nope/publish-policy', { mode: 'push-upstream' });
    assert.equal(status, 404);
  });

  test('rejects a missing mode', async () => {
    const { status } = await call(appWithGitRoutes(), 'POST', '/git/blc/publish-policy', {});
    assert.equal(status, 400);
  });

  test('switching to push-upstream resolves and persists a missing remote and branch', async () => {
    const config = structuredClone(CONFIG);
    config.projects.blc.gitPublish = { mode: 'commit-only' };
    const { status, body } = await call(appWithGitRoutes({ config, resolveMetadata: async () => ({ ok: true, remote: 'upstream', branch: 'master' }) }), 'POST', '/git/blc/publish-policy', { mode: 'push-upstream' });
    assert.equal(status, 200);
    assert.equal(body.policy.mode, 'push-upstream');
    assert.equal(config.projects.blc.gitPublish.remote, 'upstream');
    assert.equal(config.projects.blc.gitPublish.branch, 'master');
  });

  test('accepts explicit publish target fields without replacing them from repository metadata', async () => {
    const config = structuredClone(CONFIG);
    let inspections = 0;
    const { status } = await call(appWithGitRoutes({ config, resolveMetadata: async () => { inspections += 1; return { ok: true, remote: 'origin', branch: 'main' }; } }), 'POST', '/git/blc/publish-policy', { mode: 'push-upstream', remote: 'fork', branch: 'release' });
    assert.equal(status, 200);
    assert.equal(inspections, 0);
    assert.equal(config.projects.blc.gitPublish.remote, 'fork');
    assert.equal(config.projects.blc.gitPublish.branch, 'release');
  });
});

test('project settings exposes and saves every publish-policy field through the policy endpoint', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /id="psm-git-publish-mode"/);
  assert.match(dashboard, /id="psm-git-publish-remote"/);
  assert.match(dashboard, /id="psm-git-publish-branch"/);
  assert.match(dashboard, /publish-policy/, 'settings must persist mode, remote, and branch through the Git policy route');
});

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import express from 'express';
import {
  BOARD_ACCEPTANCE_HEADER,
  BoardHumanAcceptance,
} from '../src/boards/human-acceptance.js';
import { boardMcpIdentityHeaders } from '../src/mcp-board-tools.js';
import { registerBoardsRoutes } from '../src/routes/boards.js';

const scratchRoots = [];

afterEach(async () => {
  while (scratchRoots.length) await rm(scratchRoots.pop(), { recursive: true, force: true });
});

async function startServer({ humanAcceptance = new BoardHumanAcceptance() } = {}) {
  const root = await mkdtemp(join(process.cwd(), '.orbit', 'tmp', 'boards-7692-'));
  scratchRoots.push(root);
  await mkdir(root, { recursive: true });
  const app = express();
  app.use((req, _res, next) => {
    if (req.headers.authorization === 'Bearer mobile-token') {
      req.tokenEntry = { id: 'mobile-token-id', label: 'Mobile operator', scope: 'full' };
    }
    next();
  });
  app.use(express.json({ limit: '2mb' }));
  registerBoardsRoutes(app, (_req, _res, next) => next(), {
    boardsDir: join(root, 'boards'),
    config: { projects: { orbit: { path: process.cwd(), defaultBranch: 'master' } } },
    runGit: async (_root, args) => {
      if (args[0] === 'merge-base') return { status: 0, stdout: '', stderr: '' };
      return { status: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
    },
    humanAcceptance,
  });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    stop: () => new Promise(resolve => server.close(resolve)),
  };
}

async function json(response) {
  return response.json().catch(() => null);
}

async function mint(base, method, path, headers = {}) {
  const response = await fetch(`${base}/boards/acceptance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ method, path }),
  });
  return { response, data: await json(response) };
}

async function accepted(base, method, path, { headers = {}, body, acceptancePath = path } = {}) {
  const issued = await mint(base, method, acceptancePath, headers);
  assert.equal(issued.response.status, 200, JSON.stringify(issued.data));
  const requestHeaders = { ...headers, [BOARD_ACCEPTANCE_HEADER]: issued.data.acceptance };
  let requestBody;
  if (body instanceof FormData) {
    requestBody = body;
  } else if (body !== undefined) {
    requestHeaders['content-type'] = 'application/json';
    requestBody = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, { method, headers: requestHeaders, ...(requestBody === undefined ? {} : { body: requestBody }) });
  return { response, data: await json(response) };
}

test('human acceptance is one-use, exact, expiring, and never inferred from browser or actor headers', async (t) => {
  let clock = 10_000;
  const contract = new BoardHumanAcceptance({ now: () => clock, acceptanceTtlMs: 50 });
  const service = await startServer({ humanAcceptance: contract });
  t.after(service.stop);

  const primed = await fetch(`${service.base}/boards`, {
    headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'x-orbit-actor': 'operator' },
  });
  const cookie = primed.headers.get('set-cookie').split(';', 1)[0];
  assert.equal(primed.headers.get('x-orbit-board-actor'), 'worker');

  const forged = await fetch(`${service.base}/boards`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'x-orbit-actor': 'operator',
    },
    body: JSON.stringify({ title: 'Forged', html: '<p data-board-item="forged">Forged</p>' }),
  });
  assert.equal(forged.status, 403);
  assert.equal(forged.headers.get('x-orbit-board-acceptance'), 'missing');

  const malformed = await fetch(`${service.base}/boards`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', [BOARD_ACCEPTANCE_HEADER]: 'not-a-token' },
    body: JSON.stringify({ title: 'Malformed', html: '<p data-board-item="malformed">Malformed</p>' }),
  });
  assert.equal(malformed.status, 403);
  assert.equal(malformed.headers.get('x-orbit-board-acceptance'), 'malformed');

  const invalid = await fetch(`${service.base}/boards`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', [BOARD_ACCEPTANCE_HEADER]: 'A'.repeat(43) },
    body: JSON.stringify({ title: 'Invalid', html: '<p data-board-item="invalid">Invalid</p>' }),
  });
  assert.equal(invalid.status, 403);
  assert.equal(invalid.headers.get('x-orbit-board-acceptance'), 'invalid');

  const expiredProof = await mint(service.base, 'POST', '/boards', { cookie });
  clock += 51;
  const expired = await fetch(`${service.base}/boards`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', [BOARD_ACCEPTANCE_HEADER]: expiredProof.data.acceptance },
    body: JSON.stringify({ title: 'Expired', html: '<p data-board-item="expired">Expired</p>' }),
  });
  assert.equal(expired.status, 403);
  assert.equal(expired.headers.get('x-orbit-board-acceptance'), 'expired');

  const mismatchProof = await mint(service.base, 'POST', '/boards', { cookie });
  const mismatch = await fetch(`${service.base}/boards/reindex`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', [BOARD_ACCEPTANCE_HEADER]: mismatchProof.data.acceptance },
    body: '{}',
  });
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.headers.get('x-orbit-board-acceptance'), 'mismatched');

  const unverifiableProof = await mint(service.base, 'POST', '/boards', { cookie });
  const unverifiable = await fetch(`${service.base}/boards`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [BOARD_ACCEPTANCE_HEADER]: unverifiableProof.data.acceptance },
    body: JSON.stringify({ title: 'Unverifiable', html: '<p data-board-item="unverifiable">Unverifiable</p>' }),
  });
  assert.equal(unverifiable.status, 403);
  assert.equal(unverifiable.headers.get('x-orbit-board-acceptance'), 'unverifiable');

  const validProof = await mint(service.base, 'POST', '/boards', { cookie });
  const created = await fetch(`${service.base}/boards`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', [BOARD_ACCEPTANCE_HEADER]: validProof.data.acceptance },
    body: JSON.stringify({ title: 'Accepted', project: 'orbit', html: '<p data-board-item="accepted">Accepted</p>' }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('x-orbit-board-actor'), 'human');
  assert.equal(created.headers.get('x-orbit-board-classification-basis'), 'board-human-acceptance:dashboard-session');

  const replay = await fetch(`${service.base}/boards`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', [BOARD_ACCEPTANCE_HEADER]: validProof.data.acceptance },
    body: JSON.stringify({ title: 'Replay', html: '<p data-board-item="replay">Replay</p>' }),
  });
  assert.equal(replay.status, 403);
  assert.equal(replay.headers.get('x-orbit-board-acceptance'), 'invalid');
});

test('dashboard, popout, and authenticated mobile/web sessions can perform every protected Board mutation', async (t) => {
  const service = await startServer();
  t.after(service.stop);

  const dashboard = await fetch(`${service.base}/boards`);
  const cookie = dashboard.headers.get('set-cookie').split(';', 1)[0];
  const dashboardHeaders = { cookie };
  const document = '<article><p data-board-item="first">First</p><p data-board-item="second">Second</p></article>';

  let result = await accepted(service.base, 'POST', '/boards', {
    headers: dashboardHeaders,
    body: { title: 'Human mutation matrix', project: 'orbit', html: document },
  });
  assert.equal(result.response.status, 201);
  const boardId = result.data.meta.id;

  for (const [method, path, body] of [
    ['POST', '/boards/reindex', {}],
    ['PUT', `/boards/${boardId}/document`, { html: document }],
    ['PATCH', `/boards/${boardId}/meta`, { title: 'Human mutation matrix updated' }],
    ['POST', `/boards/${boardId}/activate`, {}],
    ['POST', `/boards/${boardId}/items/first/claim`, { human: 'Dashboard review' }],
    ['POST', `/boards/${boardId}/items/second/status`, { status: 'active' }],
    ['POST', `/boards/${boardId}/items/first/verify`, { assertion: 'Reviewed in the item popout.', evidence: { human: 'Popout review' } }],
    ['POST', `/boards/${boardId}/items/second/migrate`, { to: 'renamed-second' }],
  ]) {
    result = await accepted(service.base, method, path, { headers: dashboardHeaders, body });
    assert.ok(result.response.ok, `${method} ${path}: ${JSON.stringify(result.data)}`);
    assert.equal(result.response.headers.get('x-orbit-board-actor'), 'human');
  }

  const asset = new FormData();
  asset.append('file', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])]), 'proof.png');
  result = await accepted(service.base, 'POST', `/boards/${boardId}/assets`, { headers: dashboardHeaders, body: asset });
  assert.equal(result.response.status, 201);

  result = await accepted(service.base, 'DELETE', `/boards/${boardId}`, { headers: dashboardHeaders });
  assert.equal(result.response.status, 200);
  result = await accepted(service.base, 'POST', `/boards/${boardId}/restore`, { headers: dashboardHeaders, body: {} });
  assert.equal(result.response.status, 200);

  const mobileHeaders = { authorization: 'Bearer mobile-token' };
  result = await accepted(service.base, 'PATCH', `/boards/${boardId}/meta`, {
    headers: mobileHeaders,
    body: { title: 'Mobile/web accepted edit' },
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.response.headers.get('x-orbit-board-classification-basis'), 'board-human-acceptance:authenticated-token');

  result = await accepted(service.base, 'DELETE', `/boards/${boardId}`, { headers: dashboardHeaders });
  assert.equal(result.response.status, 200);
  result = await accepted(service.base, 'DELETE', `/boards/${boardId}/purge`, { headers: dashboardHeaders });
  assert.equal(result.response.status, 200);
});

test('worker and author automation keep their capabilities and attribution without gaining human powers', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  // #7868 (6a78176df) replaced the `authority` option with `queueRowId`: a queued
  // run is a worker, a direct MCP session is an author.
  const author = boardMcpIdentityHeaders({ mcpSessionId: 'author-7692' });
  const worker = boardMcpIdentityHeaders({ mcpSessionId: 'worker-7692', queueRowId: 'q-7692' });

  const created = await fetch(`${service.base}/boards`, {
    method: 'POST',
    headers: { ...author, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Automation preserved', project: 'orbit', html: '<p data-board-item="one">One</p>' }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('x-orbit-board-actor'), 'author');
  const boardId = (await created.json()).meta.id;

  const claimed = await fetch(`${service.base}/boards/${boardId}/items/one/claim`, {
    method: 'POST',
    headers: { ...worker, 'content-type': 'application/json' },
    body: JSON.stringify({ commit: 'abcdef1' }),
  });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.headers.get('x-orbit-board-actor'), 'worker');

  // The worker's claim is recorded against the worker, and none of the author-only
  // document powers are reachable with the worker's headers.
  const ledger = await (await fetch(`${service.base}/boards/${boardId}`, { headers: worker })).json();
  assert.equal(ledger.ledger.items.one.status, 'claimed');
  const workerJson = { ...worker, 'content-type': 'application/json' };
  const html = '<p data-board-item="one">One</p>';
  for (const [method, path, body, code] of [
    ['POST', '/boards', { title: 'Worker board', project: 'orbit', html }, 'board_document_worker_forbidden'],
    ['PUT', `/boards/${boardId}/document`, { html }, 'board_document_worker_forbidden'],
    ['PATCH', `/boards/${boardId}/meta`, { title: 'Renamed' }, 'board_worker_meta_forbidden'],
    ['POST', `/boards/${boardId}/items/one/status`, { status: 'active' }, 'board_worker_status_forbidden'],
    ['DELETE', `/boards/${boardId}`, undefined, 'board_worker_delete_forbidden'],
  ]) {
    const refused = await fetch(`${service.base}${path}`, {
      method, headers: workerJson, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(refused.status, 403, `${method} ${path}`);
    assert.equal((await refused.json()).code, code, `${method} ${path}`);
  }

  const primed = await fetch(`${service.base}/boards`);
  const cookie = primed.headers.get('set-cookie').split(';', 1)[0];
  const proof = await mint(service.base, 'POST', `/boards/${boardId}/items/one/verify`, { cookie });
  const denied = await fetch(`${service.base}/boards/${boardId}/items/one/verify`, {
    method: 'POST',
    headers: { ...worker, cookie, 'content-type': 'application/json', [BOARD_ACCEPTANCE_HEADER]: proof.data.acceptance },
    body: JSON.stringify({ assertion: 'worker attempted human verification', evidence: { human: 'forged' } }),
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('x-orbit-board-actor'), 'worker');
  assert.equal(denied.headers.get('x-orbit-board-acceptance'), 'automation');
});

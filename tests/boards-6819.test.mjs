import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import express from 'express';
import {
  BOARD_MCP_TOOL_DEFINITIONS,
  boardMcpIdentityHeaders,
  executeBoardMcpTool,
} from '../src/mcp-board-tools.js';
import { filterToolsForAgent } from '../src/mcp-agent-tool-profile.js';
import { classifyBoardActor, registerBoardsRoutes } from '../src/routes/boards.js';

const scratchRoots = [];
const FULL_COMMIT = 'a'.repeat(40);

afterEach(async () => {
  while (scratchRoots.length) await rm(scratchRoots.pop(), { recursive: true, force: true });
});

async function startBoardServer() {
  const root = await mkdtemp(join(process.cwd(), '.orbit', 'tmp', 'boards-6819-'));
  scratchRoots.push(root);
  await mkdir(root, { recursive: true });
  const app = express();
  app.use(express.json());
  registerBoardsRoutes(app, (_req, _res, next) => next(), {
    boardsDir: join(root, 'boards'),
    config: { projects: { orbit: { path: process.cwd(), defaultBranch: 'master' } } },
    runGit: async (_root, args) => {
      if (args[0] === 'merge-base') return { status: 0, stdout: '', stderr: '' };
      return { status: 0, stdout: `${FULL_COMMIT}\n`, stderr: '' };
    },
  });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { port, stop: () => new Promise(resolve => server.close(resolve)) };
}

function body(result) {
  return JSON.parse(result.content[0].text);
}

test('Board MCP attribution distinguishes queue workers, project-scoped authors, and humans while MCP remains automation', () => {
  const queuedHeaders = boardMcpIdentityHeaders({ mcpSessionId: 'queued-run', queueRowId: '6819' });
  const queued = classifyBoardActor({ headers: queuedHeaders });
  assert.equal(queued.role, 'worker');
  assert.equal(queued.identity.id, 'mcp:queued-run');
  assert.equal(queuedHeaders['x-orbit-queue-row-id'], '6819');

  const directHeaders = boardMcpIdentityHeaders({ mcpSessionId: 'apollo-direct' });
  const author = classifyBoardActor({ headers: directHeaders });
  assert.equal(author.role, 'author');
  assert.equal(author.identity.id, 'mcp:apollo-direct');

  const browserOnly = classifyBoardActor({ headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'x-orbit-session-id': 'browser-1' } });
  assert.equal(browserOnly.role, 'worker');
  const human = classifyBoardActor({
    headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' },
    humanAcceptance: {
      valid: true,
      status: 'accepted',
      basis: 'board-human-acceptance:dashboard-session',
      identity: { kind: 'human', id: 'browser-session-1', label: 'Human operator' },
    },
  });
  assert.equal(human.role, 'human');
  assert.equal(human.classification_basis, 'board-human-acceptance:dashboard-session');
  assert.equal(queuedHeaders['x-orbit-surface'], 'automation');
  assert.equal(directHeaders['x-orbit-surface'], 'automation');
});

test('all ten Board tools relay through routes and route authority refuses worker organization and verification', async (t) => {
  const service = await startBoardServer();
  t.after(service.stop);
  const author = (name, args) => executeBoardMcpTool(name, args, { port: service.port, mcpSessionId: 'author-6819' });
  const worker = (name, args) => executeBoardMcpTool(name, args, { port: service.port, mcpSessionId: 'run-6819', queueRowId: '6819' });

  const created = await author('orbit_board_write', {
    title: 'MCP Board', project: 'orbit',
    html: '<article><h1>MCP Board</h1><p data-board-item="tool-one">One</p><p data-board-item="tool-two">Two</p></article>',
  });
  assert.equal(created.isError, undefined);
  assert.equal(body(created).meta.project, 'orbit');
  const boardId = body(created).meta.id;

  const listed = await author('orbit_board_list', { project: 'orbit' });
  assert.equal(listed.isError, undefined);
  assert.equal(body(listed).some(board => board.id === boardId), true);
  assert.deepEqual(body(listed).find(board => board.id === boardId).item_counts, {
    open: 2, active: 0, blocked: 0, dropped: 0, claimed: 0, shipped: 0,
  });

  for (const [name, args] of [
    ['orbit_board_activate', { board_id: boardId }],
    ['orbit_board_update', { board_id: boardId, title: 'Worker rename' }],
    ['orbit_board_delete', { board_id: boardId }],
  ]) {
    const denied = await worker(name, args);
    assert.equal(denied.isError, true, `${name} must reject a queued worker`);
  }

  const updated = await author('orbit_board_update', { board_id: boardId, title: 'Organized MCP Board', project: 'orbit' });
  assert.equal(updated.isError, undefined);
  assert.equal(body(updated).title, 'Organized MCP Board');
  const activated = await author('orbit_board_activate', { board_id: boardId });
  assert.equal(activated.isError, undefined);
  assert.equal(body(activated).active, true);

  const read = await author('orbit_board_read', { board_id: boardId, text: true });
  assert.equal(read.isError, undefined);
  assert.match(body(read).markdown, /## Document/);
  assert.match(body(read).markdown, /tool-one: open/);

  const claimed = await worker('orbit_board_claim', { board_id: boardId, slug: 'tool-one', commit: 'abcdef1', note: 'implemented by queued run' });
  assert.equal(claimed.isError, undefined);
  assert.equal(body(claimed).status, 'claimed');

  const status = await author('orbit_board_status', { board_id: boardId, slug: 'tool-two', status: 'blocked', reason: 'waiting for review' });
  assert.equal(status.isError, undefined);
  assert.equal(body(status).status, 'blocked');

  const refused = await worker('orbit_board_verify', { board_id: boardId, slug: 'tool-one', assertion: 'I implemented it.' });
  assert.equal(refused.isError, true);
  assert.match(body(refused).error, /orbit_board_claim instead/);

  const verified = await author('orbit_board_verify', { board_id: boardId, slug: 'tool-one', assertion: 'I independently reviewed the reachable commit and it satisfies this item.' });
  assert.equal(verified.isError, undefined);
  assert.equal(body(verified).status, 'shipped');

  const asset = await author('orbit_board_attach_asset', { board_id: boardId, data_base64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64'), label: 'proof.png' });
  assert.equal(asset.isError, undefined);
  assert.equal(body(asset).mime, 'image/png');

  const replaced = await author('orbit_board_write', { board_id: boardId, html: '<article><p data-board-item="tool-one">One</p><p data-board-item="tool-two">Two</p></article>' });
  assert.equal(replaced.isError, undefined);

  const summarized = body(await author('orbit_board_list', { project: 'orbit' })).find(board => board.id === boardId);
  assert.deepEqual(summarized.item_counts, {
    open: 0, active: 0, blocked: 1, dropped: 0, claimed: 0, shipped: 1,
  });
  assert.equal(summarized.active, true);
  assert.ok(summarized.updated_at);

  const deleted = await author('orbit_board_delete', { board_id: boardId });
  assert.equal(deleted.isError, undefined);
  assert.equal(body(deleted).ok, true);
});

test('Board route write matrix is enforced by routes for worker, author, and human identities', async (t) => {
  const service = await startBoardServer();
  t.after(service.stop);
  const base = `http://localhost:${service.port}`;
  const call = async (method, path, headers, payload) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...headers, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    return { status: response.status, data: await response.json() };
  };
  const browserSession = await fetch(`${base}/boards`);
  const humanCookie = browserSession.headers.get('set-cookie').split(';', 1)[0];
  const humanCall = async (method, path, payload) => {
    const acceptanceResponse = await fetch(`${base}/boards/acceptance`, {
      method: 'POST',
      headers: { cookie: humanCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ method, path }),
    });
    const acceptance = await acceptanceResponse.json();
    return call(method, path, {
      cookie: humanCookie,
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'x-orbit-board-acceptance': acceptance.acceptance,
    }, payload);
  };
  const worker = boardMcpIdentityHeaders({ mcpSessionId: 'queue-6819', queueRowId: '6819' });
  const author = boardMcpIdentityHeaders({ mcpSessionId: 'author-6819' });
  const document = '<article><p data-board-item="first">First</p><p data-board-item="second">Second</p></article>';

  assert.equal((await call('POST', '/boards', worker, { title: 'Worker denied', project: 'orbit', html: document })).status, 403);
  assert.equal((await humanCall('POST', '/boards', { title: 'Human allowed', project: 'orbit', html: document })).status, 201);
  const created = await call('POST', '/boards', author, { title: 'Author allowed', project: 'orbit', html: document });
  assert.equal(created.status, 201);
  const boardId = created.data.meta.id;

  assert.equal((await call('PUT', `/boards/${boardId}/document`, worker, { html: document })).status, 403);
  assert.equal((await call('PATCH', `/boards/${boardId}/meta`, worker, { title: 'No' })).status, 403);
  assert.equal((await call('POST', `/boards/${boardId}/activate`, worker, {})).status, 403);
  assert.equal((await call('POST', `/boards/${boardId}/items/first/claim`, worker, { commit: 'abcdef1' })).status, 200);
  assert.equal((await call('POST', `/boards/${boardId}/items/second/status`, worker, { status: 'blocked', reason: 'blocked' })).status, 200);
  assert.equal((await call('POST', `/boards/${boardId}/items/second/status`, worker, { status: 'active' })).status, 403);
  const workerVerify = await call('POST', `/boards/${boardId}/items/first/verify`, worker, { assertion: 'self verify' });
  assert.equal(workerVerify.status, 403);
  assert.match(workerVerify.data.error, /orbit_board_claim instead/);
  assert.equal((await call('POST', `/boards/${boardId}/items/second/migrate`, worker, { to: 'third' })).status, 403);
  assert.equal((await call('POST', `/boards/${boardId}/assets`, worker, {})).status, 403);
  assert.equal((await call('DELETE', `/boards/${boardId}`, worker)).status, 403);

  assert.equal((await call('PUT', `/boards/${boardId}/document`, author, { html: document })).status, 200);
  assert.equal((await call('PATCH', `/boards/${boardId}/meta`, author, { title: 'Author updated' })).status, 200);
  assert.equal((await call('POST', `/boards/${boardId}/activate`, author, {})).status, 200);
  assert.equal((await call('POST', `/boards/${boardId}/items/first/verify`, author, { assertion: 'independent review' })).status, 200);
  assert.equal((await humanCall('POST', `/boards/${boardId}/items/second/migrate`, { to: 'third' })).status, 200);
  assert.equal((await humanCall('POST', '/boards/reindex', {})).status, 200);
  assert.equal((await humanCall('DELETE', `/boards/${boardId}`)).status, 200);
  const archived = await call('GET', '/boards/archive', { cookie: humanCookie });
  assert.equal(archived.status, 200);
  assert.equal(archived.data.some(board => board.id === boardId && board.archived === true), true);
  assert.equal((await call('POST', `/boards/${boardId}/restore`, worker, {})).status, 403);
  const restored = await humanCall('POST', `/boards/${boardId}/restore`, {});
  assert.equal(restored.status, 200);
  assert.equal(restored.data.project, 'orbit');
  assert.equal(restored.data.active, false);
});

test('Board tool descriptions state authority and verification alternative', () => {
  assert.equal(BOARD_MCP_TOOL_DEFINITIONS.length, 10);
  const verify = BOARD_MCP_TOOL_DEFINITIONS.find(tool => tool.name === 'orbit_board_verify');
  assert.match(verify.description, /orbit_board_claim/);
  assert.match(BOARD_MCP_TOOL_DEFINITIONS.find(tool => tool.name === 'orbit_board_read').description, /text=true/);
  assert.match(BOARD_MCP_TOOL_DEFINITIONS.find(tool => tool.name === 'orbit_board_write').description, /Omit board_id and include project/);
  for (const name of ['orbit_board_activate', 'orbit_board_update', 'orbit_board_delete']) {
    assert.match(BOARD_MCP_TOOL_DEFINITIONS.find(tool => tool.name === name).description, /workers cannot organize/i);
  }
  const directTools = filterToolsForAgent(BOARD_MCP_TOOL_DEFINITIONS).map(tool => tool.name);
  for (const tool of BOARD_MCP_TOOL_DEFINITIONS) assert.ok(directTools.includes(tool.name));
});

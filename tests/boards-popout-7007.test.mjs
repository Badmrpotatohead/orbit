import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import express from 'express';
import { registerBoardsRoutes } from '../src/routes/boards.js';

const scratchRoots = [];

afterEach(async () => {
  while (scratchRoots.length) await rm(scratchRoots.pop(), { recursive: true, force: true });
});

async function startBoardServer() {
  const root = await mkdtemp(join(process.cwd(), '.orbit', 'tmp', 'boards-popout-7007-'));
  scratchRoots.push(root);
  await mkdir(root, { recursive: true });
  const app = express();
  app.use(express.json());
  let guardCalls = 0;
  registerBoardsRoutes(app, (_req, _res, next) => { guardCalls += 1; next(); }, {
    boardsDir: join(root, 'boards'),
    config: { projects: { orbit: { path: process.cwd(), defaultBranch: 'master' } } },
  });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    guardCalls: () => guardCalls,
    stop: () => new Promise(resolve => server.close(resolve)),
  };
}

test('Board item pop-out renders the painted card in the same constrained frame with a standalone inspector', async (t) => {
  const service = await startBoardServer();
  t.after(service.stop);
  const create = await fetch(`${service.base}/boards`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-orbit-surface': 'automation', 'x-orbit-role': 'author', 'x-orbit-session-id': 'author-7007' },
    body: JSON.stringify({
      title: 'Pop-out Board',
      html: '<article data-board-item="focus-item"><h2>Focus item</h2><p>Card body</p></article><article data-board-item="other-item">Other</article>',
    }),
  });
  assert.equal(create.status, 201);
  const board = await create.json();

  const card = await fetch(`${service.base}/boards/${board.meta.id}/items/focus-item/render`);
  const cardHtml = await card.text();
  assert.equal(card.status, 200);
  assert.match(card.headers.get('content-security-policy') || '', /default-src 'none'/);
  assert.equal(card.headers.get('x-orbit-board-iframe-sandbox'), 'sandbox');
  assert.match(cardHtml, /data-board-item="focus-item"/);
  assert.match(cardHtml, /orbit-board-state-chip/);
  assert.doesNotMatch(cardHtml, /other-item/);

  const itemPage = await fetch(`${service.base}/boards/${board.meta.id}/items/focus-item`);
  const itemHtml = await itemPage.text();
  assert.equal(itemPage.status, 200);
  assert.match(itemHtml, /<title>focus-item  Pop-out Board<\/title>/);
  assert.match(itemHtml, /sandbox="allow-same-origin"/);
  assert.match(itemHtml, new RegExp(`/boards/${board.meta.id}/items/focus-item/render`));
  for (const section of ['Status', 'Evidence', 'Verification', 'Change status', 'History', 'Reason for blocked or dropped']) assert.match(itemHtml, new RegExp(section));
  assert.match(itemHtml, /\+\(verify\?'verify':'status'\)/);
  assert.match(itemHtml, /method:'POST'/);
  assert.match(itemHtml, /acceptedFetch\(endpoint/);
  assert.match(itemHtml, /X-Orbit-Board-Acceptance/);
  assert.match(itemHtml, /setInterval\(\(\)=>void refresh\(\),boardPopout\.refreshMs\)/);

  const boardPage = await fetch(`${service.base}/boards/${board.meta.id}/page`);
  const boardHtml = await boardPage.text();
  assert.equal(boardPage.status, 200);
  assert.match(boardHtml, new RegExp(`/boards/${board.meta.id}/render`));
  // The board page's item list scrolls to and opens the card in place; it never navigates to the item page.
  assert.match(boardHtml, /data-rail-slug="focus-item"/);
  assert.doesNotMatch(boardHtml, new RegExp(`href="/boards/${board.meta.id}/items/focus-item"`));
  assert.match(boardHtml, /other-item/);
  assert.ok(service.guardCalls() >= 4, 'standalone routes retain the protected route guard');
});

test('Board pop-out pages return plain 404 messages for missing boards and items', async (t) => {
  const service = await startBoardServer();
  t.after(service.stop);
  let response = await fetch(`${service.base}/boards/missing/items/missing`);
  assert.equal(response.status, 404);
  assert.equal(await response.text(), 'Board not found');

  const create = await fetch(`${service.base}/boards`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-orbit-surface': 'automation', 'x-orbit-role': 'author', 'x-orbit-session-id': 'author-7007-2' },
    body: JSON.stringify({ title: 'Known Board', html: '<article data-board-item="known">Known</article>' }),
  });
  const board = await create.json();
  response = await fetch(`${service.base}/boards/${board.meta.id}/items/missing`);
  assert.equal(response.status, 404);
  assert.equal(await response.text(), 'Board item not found');
});

test('Boards panel opens board panes through Electron while retaining modifier standalone pages', async () => {
  const panelSource = await (await import('node:fs/promises')).readFile(join(process.cwd(), 'src', 'modules', 'boards-panel.js'), 'utf8');
  const checklistSource = await (await import('node:fs/promises')).readFile(join(process.cwd(), 'src', 'modules', 'boards-checklist.js'), 'utf8');
  assert.match(panelSource, /data-boards-action="popout-board"[\s\S]*open_in_new/);
  assert.match(checklistSource, /menuButton\('open-window', '', 'Open in its own window'\)/);
  assert.match(panelSource, /window\.orbit\.boards\.open\(boardId, \{ standalone \}\)/);
  assert.match(panelSource, /function platformModifier\(event\)/);
  assert.match(panelSource, /if \(standalone\) return window\.open\(`\/boards\/\$\{encodeURIComponent\(boardId\)\}\/page`, '_blank', 'noopener'\)/);
  assert.match(checklistSource, /global\.open\(`\/boards\/\$\{encodeURIComponent\(boardId\)\}\/items\/\$\{encodeURIComponent\(slug\)\}`, '_blank', 'noopener'\)/);
  assert.match(panelSource, /checklist\.openItemWindow\(panelState\.selectedId, action\.slug\)/);
  assert.doesNotMatch(panelSource, /open\([^)]*dashboard/i);
});

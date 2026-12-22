import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import express from 'express';
import { extractRouteAuthInventory } from './helpers/route-auth-inventory-extract.mjs';
import { extractRenderedBoardItem, registerBoardsRoutes } from '../src/routes/boards.js';

const scratchRoots = [];

afterEach(async () => {
  while (scratchRoots.length) await rm(scratchRoots.pop(), { recursive: true, force: true });
});

async function startBoardServer() {
  const root = await mkdtemp(join(process.cwd(), '.orbit', 'tmp', 'boards-popout-7020-'));
  scratchRoots.push(root);
  await mkdir(root, { recursive: true });
  const app = express();
  app.use(express.json());
  registerBoardsRoutes(app, (_req, _res, next) => next(), {
    boardsDir: join(root, 'boards'),
    config: { projects: { orbit: { path: process.cwd(), defaultBranch: 'master' } } },
    runGit: async () => ({ status: 0, stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '' }),
  });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise(resolve => server.close(resolve)) };
}

const authorHeaders = {
  'content-type': 'application/json',
  'x-orbit-surface': 'automation',
  'x-orbit-role': 'author',
  'x-orbit-session-id': 'popout-author-7020',
};

test('#7020 item and board pop-out routes preserve the rendered-card isolation contract', async (t) => {
  const service = await startBoardServer();
  t.after(service.stop);
  const created = await fetch(`${service.base}/boards`, {
    method: 'POST', headers: authorHeaders, body: JSON.stringify({
      title: 'Pop-out Board', project: 'orbit',
      html: '<style>.card{border:2px solid green}</style><article class="card" data-board-item="first"><section><article>Nested content</article></section>First card</article><article data-board-item="second">Second card</article>',
    }),
  });
  assert.equal(created.status, 201);
  const board = await created.json();
  const id = board.meta.id;

  const itemPage = await fetch(`${service.base}/boards/${id}/items/first`);
  assert.equal(itemPage.status, 200);
  assert.match(itemPage.headers.get('content-security-policy'), /script-src 'unsafe-inline'/);
  const itemHtml = await itemPage.text();
  assert.match(itemHtml, /<title>first  Pop-out Board<\/title>/);
  assert.match(itemHtml, /data-board-card/);
  assert.match(itemHtml, /aria-label="Board item inspector"/);
  assert.match(itemHtml, /Reason for blocked or dropped/);
  assert.match(itemHtml, /\+\(verify\?'verify':'status'\)/);
  assert.match(itemHtml, /method:'POST'/);
  assert.match(itemHtml, /acceptedFetch\(endpoint/);
  assert.match(itemHtml, /X-Orbit-Board-Acceptance/);
  assert.match(itemHtml, /"refreshMs":15000/);
  assert.match(itemHtml, /sandbox="allow-same-origin"/);
  assert.match(itemHtml, /default-src &#39;none&#39;/);

  const card = await fetch(`${service.base}/boards/${id}/items/first/render`);
  assert.equal(card.status, 200);
  assert.match(card.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(card.headers.get('content-security-policy'), /connect-src 'none'/);
  assert.equal(card.headers.get('x-orbit-board-iframe-sandbox'), 'sandbox');
  const cardHtml = await card.text();
  assert.match(cardHtml, /data-board-item="first"/);
  assert.match(cardHtml, /Nested content/);
  assert.doesNotMatch(cardHtml, /data-board-item="second"/);
  assert.match(cardHtml, /orbit-board-state-chip/);

  const boardPage = await fetch(`${service.base}/boards/${id}/page`);
  assert.equal(boardPage.status, 200);
  const boardHtml = await boardPage.text();
  assert.match(boardHtml, /aria-label="Board items"/);
  assert.match(boardHtml, /data-rail-slug="first"/);
  assert.doesNotMatch(boardHtml, new RegExp(`href="/boards/${id}/items/first"`));
  assert.match(boardHtml, /sandbox="allow-same-origin"/);
  assert.match(boardHtml, /default-src &#39;none&#39;/);
  assert.match(boardHtml, /(?=.*html,body\{height:100%\})(?=.*body\{[^}]*display:flex;flex-direction:column)(?=.*main\{[^}]*flex:1;[^}]*min-height:0;[^}]*width:100%;[^}]*max-width:none)(?=.*\.board-popout-grid\{[^}]*flex:1;min-height:0)(?=.*\.board-popout-frame\{[^}]*height:100%;min-height:0)(?=.*overflow:auto)(?![\s\S]*min-height:540px)/s);

  const missingBoard = await fetch(`${service.base}/boards/no-such-board/items/first`);
  assert.equal(missingBoard.status, 404);
  assert.equal(await missingBoard.text(), 'Board not found');
  const missingItem = await fetch(`${service.base}/boards/${id}/items/no-such-item`);
  assert.equal(missingItem.status, 404);
  assert.equal(await missingItem.text(), 'Board item not found');
});

test('#7020 item extraction keeps the matching rendered element and its document styles', () => {
  const card = extractRenderedBoardItem('<style>.card{color:green}</style><article data-board-item="one"><article>Nested</article>One</article><article data-board-item="two">Two</article>', 'one');
  assert.match(card, /^<style>/);
  assert.match(card, /<article data-board-item="one"><article>Nested<\/article>One<\/article>$/);
  assert.doesNotMatch(card, /data-board-item="two"/);
  assert.equal(extractRenderedBoardItem('<article data-board-item="one">One</article>', 'missing'), null);
});

test('#7020 registers protected pop-out routes and renderer buttons without dashboard state', async () => {
  const routes = extractRouteAuthInventory(process.cwd());
  for (const path of ['/boards/:id/items/:slug/render', '/boards/:id/items/:slug', '/boards/:id/page', '/boards/window']) {
    const route = routes.find(entry => entry.method === 'GET' && entry.path === path && entry.file === 'src/routes/boards.js');
    assert.ok(route, `missing ${path}`);
    assert.deepEqual(route.guards, ['...protectedRoute']);
  }
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(join(process.cwd(), 'src', 'modules', 'boards-panel.js'), 'utf8');
  const checklist = await readFile(join(process.cwd(), 'src', 'modules', 'boards-checklist.js'), 'utf8');
  assert.match(source, /data-boards-action="popout-board"[\s\S]*open_in_new/);
  assert.match(checklist, /menuButton\('open-window', '', 'Open in its own window'\)/);
  assert.match(source, /openBoardInBoardsWindow\(panelState\.selectedId, event\)/);
  assert.match(source, /window\.orbit\.boards\.open\(boardId, \{ standalone \}\)/);
  assert.match(checklist, /global\.open\(`\/boards\/\$\{encodeURIComponent\(boardId\)\}\/items\/\$\{encodeURIComponent\(slug\)\}`, '_blank', 'noopener'\)/);
});

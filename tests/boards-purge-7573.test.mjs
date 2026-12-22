import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import express from 'express';
import { BoardStore } from '../src/boards/store.js';
import { registerBoardsRoutes } from '../src/routes/boards.js';

// jsdom 29 declares Node ^20.19 || ^22.13 || >=24 and reaches an ESM-only
// transitive dependency (exodus/bytes via html-encoding-sniffer) through
// require(), which Electron 33's bundled Node 20.18 cannot load. Load it only
// outside the Electron test runner and skip the one DOM test there, exactly as
// tests/settings-controls-7451.test.mjs does.
const isElectron = Boolean(process.versions.electron);
let JSDOM = null;
if (!isElectron) ({ JSDOM } = await import('jsdom'));

const scratchRoots = [];
// 0x89 P N G \r \n 0x1a \n plus the IHDR length prefix: enough for sniffMimeType.
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const BOARD_HTML = [
  '<article data-board-item="first-card">First card</article>',
  '<article data-board-item="second-card">Second card</article>',
].join('');
const author = { role: 'author', identity: { kind: 'author', id: 'board-author-7573', label: 'Board author' } };
const worker = { role: 'worker', identity: { kind: 'worker', id: 'board-worker-7573', label: 'Board worker' } };

afterEach(async () => {
  while (scratchRoots.length) await rm(scratchRoots.pop(), { recursive: true, force: true });
});

async function scratchDir() {
  const base = join(process.cwd(), '.orbit', 'tmp');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'boards-purge-7573-'));
  scratchRoots.push(root);
  return root;
}

async function makeStore(root) {
  let suffix = 0;
  const boardsDir = join(root, 'boards');
  const store = new BoardStore({
    boardsDir,
    randomSuffix: () => String(++suffix).padStart(8, '0'),
  });
  return { boardsDir, trashDir: join(boardsDir, '_trash'), store };
}

async function stagedPurgeDirs(trashDir) {
  try {
    return (await readdir(trashDir)).filter(name => name.startsWith('_purge-'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function archivedBoard(store, { title, withAsset = false } = {}) {
  const created = await store.create({ title, html: BOARD_HTML }, author);
  const id = created.meta.id;
  const asset = withAsset ? await store.attachAsset(id, { buffer: PNG_BYTES }, author) : null;
  await store.softDelete(id, author);
  return { id, asset };
}

function rejectsWith(code, status) {
  return error => {
    assert.equal(error.code, code);
    if (status != null) assert.equal(error.status, status);
    return true;
  };
}

test('purge destroys an archived board and every child record in one atomic cascade', async () => {
  const { boardsDir, trashDir, store } = await makeStore(await scratchDir());
  const created = await store.create({ title: 'Purge candidate', html: BOARD_HTML }, author);
  const id = created.meta.id;
  const asset = await store.attachAsset(id, { buffer: PNG_BYTES }, author);
  await store.softDelete(id, author);

  // Precondition: the whole tree — document, ledger, meta, assets — is archived.
  for (const relative of ['meta.json', 'ledger.json', 'board.html', join('assets', asset.filename)]) {
    assert.equal(existsSync(join(trashDir, id, relative)), true, `${relative} should be archived`);
  }
  assert.deepEqual((await store.listArchived()).map(board => board.id), [id]);

  const result = await store.purge(id, author);
  assert.equal(result.ok, true);
  assert.equal(result.id, id);
  assert.equal(result.title, 'Purge candidate');
  assert.match(result.purged_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  // Hard delete: no archive directory and no live directory survives.
  assert.equal(existsSync(join(trashDir, id)), false);
  assert.equal(existsSync(join(boardsDir, id)), false);
  assert.deepEqual((await store.listArchived()).map(board => board.id), []);
  assert.deepEqual((await store.list()).map(board => board.id), []);

  // The read path and the undo path both report it gone, not half-gone.
  await assert.rejects(() => store.get(id), rejectsWith('board_not_found', 404));
  await assert.rejects(() => store.restore(id, author), rejectsWith('board_archive_not_found', 404));
  assert.deepEqual(await stagedPurgeDirs(trashDir), []);
});

test('purge refuses a live board and leaves its tree untouched', async () => {
  const { boardsDir, trashDir, store } = await makeStore(await scratchDir());
  const created = await store.create({ title: 'Still live', html: BOARD_HTML }, author);
  const id = created.meta.id;
  const asset = await store.attachAsset(id, { buffer: PNG_BYTES }, author);

  await assert.rejects(() => store.purge(id, author), error => {
    assert.equal(error.code, 'board_not_archived');
    assert.equal(error.status, 409);
    assert.match(error.message, /not archived/i);
    return true;
  });

  // The destructive path can never be reached without passing through Archive first.
  assert.equal(existsSync(join(boardsDir, id, 'meta.json')), true);
  assert.equal(existsSync(join(boardsDir, id, 'board.html')), true);
  assert.equal(existsSync(join(boardsDir, id, 'assets', asset.filename)), true);
  assert.equal(existsSync(join(trashDir, id)), false);
  assert.deepEqual(await stagedPurgeDirs(trashDir), []);
  assert.deepEqual(Object.keys((await store.get(id)).ledger.items).sort(), ['first-card', 'second-card']);
  assert.deepEqual((await store.list()).map(board => board.id), [id]);
});

test('purge reports a missing archive and rejects malformed board ids', async () => {
  const { store } = await makeStore(await scratchDir());
  await assert.rejects(() => store.purge('no-such-board', author), rejectsWith('board_archive_not_found', 404));
  await assert.rejects(() => store.purge('Not A Board', author), rejectsWith('invalid_board_id'));
  await assert.rejects(() => store.purge('', author), rejectsWith('invalid_board_id'));
});

test('purge refuses a worker actor before touching the archived tree', async () => {
  const { trashDir, store } = await makeStore(await scratchDir());
  const { id, asset } = await archivedBoard(store, { title: 'Worker target', withAsset: true });

  await assert.rejects(() => store.purge(id, worker), rejectsWith('board_worker_purge_forbidden', 403));

  assert.equal(existsSync(join(trashDir, id, 'meta.json')), true);
  assert.equal(existsSync(join(trashDir, id, 'assets', asset.filename)), true);
  assert.deepEqual((await store.listArchived()).map(board => board.id), [id]);
});

test('a staged purge tree is invisible to every reader and reclaimed on the next archive read', async () => {
  const { trashDir, store } = await makeStore(await scratchDir());
  const survivor = await archivedBoard(store, { title: 'Survivor' });
  const stagedId = '_purge-reclaimable-board-deadbeef';
  const staged = join(trashDir, stagedId);
  await mkdir(staged, { recursive: true });
  await writeFile(join(staged, 'meta.json'), JSON.stringify({ id: 'reclaimable-board', title: 'Half-deleted' }));
  await writeFile(join(staged, 'ledger.json'), JSON.stringify({ version: 1, items: {}, history: [] }));

  assert.deepEqual(await stagedPurgeDirs(trashDir), [stagedId]);

  const archived = await store.listArchived();
  assert.deepEqual(archived.map(board => board.id), [survivor.id]);
  assert.equal(archived.some(board => board.id.startsWith('_purge')), false);
  assert.equal((await store.list()).some(board => board.id.startsWith('_purge')), false);

  // The same read reclaimed it, so no reader can ever observe a staged tree twice.
  assert.equal(existsSync(staged), false);
  assert.deepEqual(await stagedPurgeDirs(trashDir), []);
});

test('DELETE /boards/:id/purge enforces archive state and authority over HTTP', async () => {
  const root = await scratchDir();
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  registerBoardsRoutes(app, (_req, _res, next) => next(), { boardsDir: join(root, 'boards') });
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const authorHeaders = {
      'content-type': 'application/json',
      'x-orbit-surface': 'rest',
      'x-orbit-role': 'author',
      'x-orbit-session-id': 'purge-author-1',
      'x-orbit-actor': 'Planner',
    };
    const workerHeaders = {
      'content-type': 'application/json',
      'x-orbit-surface': 'rest',
      'x-orbit-managed': 'true',
      'x-orbit-session-id': 'purge-worker-1',
      'x-orbit-queue-row-id': '7573',
    };

    let response = await fetch(`${base}/boards`, {
      method: 'POST', headers: authorHeaders,
      body: JSON.stringify({ title: 'Route purge board', html: BOARD_HTML }),
    });
    assert.equal(response.status, 201);
    const board = await response.json();

    // A live board cannot be purged, and the refusal is the server's, not the UI's.
    response = await fetch(`${base}/boards/${board.meta.id}/purge`, { method: 'DELETE', headers: authorHeaders });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'board_not_archived');
    assert.equal(response.headers.get('x-orbit-board-actor'), 'author');

    // "Move to Archive" keeps its own meaning; purge is a separate endpoint.
    response = await fetch(`${base}/boards/${board.meta.id}`, { method: 'DELETE', headers: authorHeaders });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);

    response = await fetch(`${base}/boards/${board.meta.id}/purge`, { method: 'DELETE', headers: workerHeaders });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'board_worker_purge_forbidden');
    assert.equal(response.headers.get('x-orbit-board-actor'), 'worker');

    response = await fetch(`${base}/boards/archive`);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).map(entry => entry.id), [board.meta.id]);

    response = await fetch(`${base}/boards/${board.meta.id}/purge`, { method: 'DELETE', headers: authorHeaders });
    assert.equal(response.status, 200);
    const purged = await response.json();
    assert.equal(purged.ok, true);
    assert.equal(purged.id, board.meta.id);
    assert.equal(purged.title, 'Route purge board');

    response = await fetch(`${base}/boards/archive`);
    assert.deepEqual(await response.json(), []);
    response = await fetch(`${base}/boards/${board.meta.id}`);
    assert.equal(response.status, 404);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('the Delete Permanently control exists only in the archive row and never deletes on its own', async () => {
  const source = await readFile(join(process.cwd(), 'src', 'modules', 'boards-panel.js'), 'utf8');

  const indexRow = source.slice(source.indexOf('function boardIndexRowHtml'), source.indexOf('function archiveRowHtml'));
  assert.match(indexRow, /data-boards-action="index-delete"/);
  assert.doesNotMatch(indexRow, /purge/i);

  const archiveRow = source.slice(source.indexOf('function archiveRowHtml'), source.indexOf('function indexHtml'));
  assert.match(archiveRow, /data-boards-action="restore"/);
  assert.match(archiveRow, /class="boards-button danger" data-boards-action="purge"/);
  assert.match(archiveRow, />Delete Permanently</);

  // The click path opens a modal. It contains no request() at all, so the button
  // cannot reach the API before a confirmation, and it has no window.confirm fallback.
  const confirmPath = source.slice(source.indexOf('function purgeBoard'), source.indexOf('async function purgeArchivedBoard'));
  assert.match(confirmPath, /window\.confirmModal\(/);
  assert.match(confirmPath, /typeof window\.confirmModal !== 'function'/);
  assert.doesNotMatch(confirmPath, /request\(/);
  assert.doesNotMatch(confirmPath, /window\.confirm\(/);

  assert.equal(source.match(/Delete Permanently/g).length, 1);
  assert.equal(source.match(/purgeArchivedBoard/g).length, 2);
  assert.match(source, /if \(action === 'purge'\) return purgeBoard\(button\.dataset\.boardId\);/);
});

test('the panel confirms before deleting, then removes only the board the backend deleted', { skip: isElectron }, async () => {
  const source = await readFile(join(process.cwd(), 'src', 'modules', 'boards-panel.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><body><div id="root" class="boards-panel"></div></body>', {
    runScripts: 'outside-only', url: 'http://localhost/',
  });
  const archived = [
    { id: 'archived-board', title: 'Stale board', project: 'orbit', deleted_at: '2026-09-01T01:00:00.000Z', item_counts: {} },
    { id: 'doomed-board', title: 'Doomed board', project: 'orbit', deleted_at: '2026-09-02T01:00:00.000Z', item_counts: {} },
  ];
  const requests = [];
  const modals = [];
  const toasts = [];
  const confirms = [];
  let purgeFails = false;
  const response = data => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => data, text: async () => JSON.stringify(data) });
  const errorResponse = (message, code) => ({ ok: false, status: 500, headers: { get: () => 'application/json' }, json: async () => ({ error: message, code }), text: async () => JSON.stringify({ error: message, code }) });
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); await new Promise(resolve => setTimeout(resolve, 0)); };
  const lastToast = () => toasts[toasts.length - 1];

  dom.window.confirmModal = (title, message, confirmLabel, onConfirm) => { modals.push({ title, message, confirmLabel, onConfirm }); };
  dom.window.confirm = message => { confirms.push(message); return false; };
  dom.window.showToast = (message, type) => { toasts.push({ message, type }); };
  dom.window.fetch = async (url, options = {}) => {
    const path = String(url);
    const method = options.method || 'GET';
    requests.push(`${method} ${path}`);
    if (path === '/boards') return response([]);
    if (path === '/boards/archive') return response(archived.map(entry => ({ ...entry })));
    if (method === 'DELETE' && path.endsWith('/purge')) {
      if (purgeFails) return errorResponse('Board could not be deleted.', 'board_purge_failed');
      const id = path.split('/')[2];
      const index = archived.findIndex(entry => entry.id === id);
      if (index >= 0) archived.splice(index, 1);
      return response({ ok: true, id });
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  };

  dom.window.eval(source);
  const root = dom.window.document.getElementById('root');
  dom.window.boardsPanel.init(root);
  await settle();

  const archivedIds = () => [...root.querySelectorAll('.boards-archive-row [data-boards-action="restore"]')].map(button => button.dataset.boardId);
  const archiveCount = () => [...root.querySelectorAll('.boards-archive-section .boards-index-heading span')].pop().textContent;
  const purgeButton = id => root.querySelector(`.boards-archive-row [data-boards-action="purge"][data-board-id="${id}"]`);

  assert.deepEqual(archivedIds(), ['archived-board', 'doomed-board']);
  assert.equal(archiveCount(), '2');

  // The new control sits next to Restore and carries the destructive styling.
  const restoreButton = root.querySelector('.boards-archive-row [data-boards-action="restore"][data-board-id="archived-board"]');
  assert.equal(restoreButton.nextElementSibling, purgeButton('archived-board'));
  assert.equal(purgeButton('archived-board').classList.contains('danger'), true);
  assert.match(purgeButton('archived-board').textContent, /Delete Permanently/);

  // Confirmation is required first: the click must not reach the API.
  requests.length = 0;
  purgeButton('archived-board').click();
  await settle();
  assert.equal(modals.length, 1);
  assert.match(modals[0].title, /permanent/i);
  assert.match(modals[0].message, /Stale board/);
  assert.match(modals[0].message, /cannot be undone/);
  assert.equal(modals[0].confirmLabel, 'Delete');
  assert.deepEqual(requests, []);
  assert.deepEqual(archivedIds(), ['archived-board', 'doomed-board']);
  assert.equal(archiveCount(), '2');
  assert.deepEqual(confirms, []);

  // Only the modal's own Delete reaches the API, and the row goes with it.
  modals[0].onConfirm();
  await settle();
  assert.deepEqual(requests, ['DELETE /boards/archived-board/purge']);
  assert.deepEqual(archivedIds(), ['doomed-board']);
  assert.equal(archiveCount(), '1');
  assert.equal(lastToast().type, 'success');
  assert.match(lastToast().message, /permanently deleted/i);

  // A backend failure leaves the board exactly where it was.
  requests.length = 0;
  purgeFails = true;
  purgeButton('doomed-board').click();
  await settle();
  assert.equal(modals.length, 2);
  assert.deepEqual(requests, []);
  modals[1].onConfirm();
  await settle();
  assert.deepEqual(requests, ['DELETE /boards/doomed-board/purge']);
  assert.deepEqual(archivedIds(), ['doomed-board']);
  assert.equal(archiveCount(), '1');
  assert.equal(lastToast().type, 'error');
  assert.match(lastToast().message, /could not be deleted/i);
});

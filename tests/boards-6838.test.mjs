import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import express from 'express';
import jsdom from 'jsdom';
import { sanitizeBoardHtml } from '../src/boards/sanitizer.js';
import { BoardStore } from '../src/boards/store.js';
import { classifyBoardActor, registerBoardsRoutes } from '../src/routes/boards.js';

const scratchRoots = [];
const FULL_COMMIT = 'a'.repeat(40);
const DEFAULT_TIP = 'b'.repeat(40);
const { JSDOM } = jsdom;

afterEach(async () => {
  while (scratchRoots.length) {
    const target = scratchRoots.pop();
    await rm(target, { recursive: true, force: true });
  }
});

async function scratchDir() {
  const base = join(process.cwd(), '.orbit', 'tmp');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'boards-6838-'));
  scratchRoots.push(root);
  return root;
}

function actor(role, id, basis = 'no-browser-metadata') {
  return {
    role,
    identity: { kind: role, id, label: `${role} ${id}` },
    classification_basis: basis,
  };
}

async function resolvedGit(_root, args) {
  if (args[0] === 'symbolic-ref') return { status: 0, stdout: 'origin/master\n', stderr: '' };
  if (args[0] === 'merge-base') return { status: 0, stdout: '', stderr: '' };
  if (args[0] === 'rev-parse' && String(args[2] || args[1]).includes('origin/master')) {
    return { status: 0, stdout: `${DEFAULT_TIP}\n`, stderr: '' };
  }
  if (args[0] === 'rev-parse' && String(args[1]).includes('master')) return { status: 0, stdout: `${DEFAULT_TIP}\n`, stderr: '' };
  if (args[0] === 'rev-parse') return { status: 0, stdout: `${FULL_COMMIT}\n`, stderr: '' };
  return { status: 1, stdout: '', stderr: 'unexpected git call' };
}

async function makeStore(options = {}) {
  const root = await scratchDir();
  const boardsDir = join(root, 'boards');
  const store = new BoardStore({
    boardsDir,
    resolveProject: project => project === 'orbit' ? { path: process.cwd(), defaultBranch: 'master' } : null,
    resolvePrompt: (_project, number) => number === '#42' ? { id: 42, status: 'completed' } : { id: 43, status: 'partial' },
    runGit: resolvedGit,
    randomSuffix: (() => { let value = 0; return () => (++value).toString(16).padStart(8, '0'); })(),
    ...options,
  });
  return { root, boardsDir, store };
}

test('surface classification requires explicit human acceptance and never trusts browser metadata or localhost alone', () => {
  const unknownLocalCaller = classifyBoardActor({ headers: {}, remoteAddress: '127.0.0.1' });
  assert.equal(unknownLocalCaller.role, 'worker');
  // #8168 (c309e0061) stopped reading browser metadata: every request is
  // 'unverified-request-metadata'. Only the role matters, and it stays worker.
  assert.equal(unknownLocalCaller.classification_basis, 'unverified-request-metadata');

  const browserOnly = classifyBoardActor({
    headers: {
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'x-orbit-session-id': 'browser-session-1',
    },
  });
  assert.equal(browserOnly.role, 'worker');
  assert.equal(browserOnly.classification_basis, 'unverified-request-metadata');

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
  assert.equal(human.identity.id, 'browser-session-1');
  assert.equal(human.classification_basis, 'board-human-acceptance:dashboard-session');

  const stampedWorker = classifyBoardActor({
    headers: { 'x-orbit-role': 'author', 'x-orbit-session-id': 'run-1' },
    env: { ORBIT_MANAGED: 'true', ORBIT_QUEUE_ROW_ID: '99' },
  });
  assert.equal(stampedWorker.role, 'worker');
});

test('resolved evidence remains claimed, self-verification fails, and another author can ship', async () => {
  const { store } = await makeStore();
  const creator = actor('author', 'author-session-1');
  const board = await store.create({
    title: 'Authority', project: 'orbit', html: '<article data-board-item="authority">Authority</article>',
  }, creator);

  const claimed = await store.claim(board.meta.id, 'authority', { commit: 'abc1234', note: 'implemented' }, creator);
  assert.equal(claimed.status, 'claimed');
  assert.equal(claimed.evidence_status, 'resolved');
  assert.equal(claimed.verification, null);

  await assert.rejects(
    store.verify(board.meta.id, 'authority', { assertion: 'This commit satisfies the authority item.' }, creator),
    error => error.code === 'board_verification_not_independent'
      && /Another session or Chris/.test(error.message),
  );

  const shipped = await store.verify(
    board.meta.id,
    'authority',
    { assertion: 'I reviewed the commit and it enforces this board item.' },
    actor('author', 'author-session-2'),
  );
  assert.equal(shipped.status, 'shipped');
  assert.equal(shipped.verification.identity.id, 'author-session-2');
});

test('a worker cannot reach shipped through verify or a status string', async () => {
  const { store } = await makeStore();
  const board = await store.create({
    title: 'Worker safety', project: 'orbit', html: '<div data-board-item="safe-worker">Safe worker</div>',
  }, actor('author', 'planner'));
  const worker = actor('worker', 'queue-session-10');
  await store.claim(board.meta.id, 'safe-worker', { commit: 'abc1234' }, worker);
  await assert.rejects(
    store.setStatus(board.meta.id, 'safe-worker', { status: 'shipped' }, worker),
    error => error.code === 'board_shipped_requires_verification',
  );
  await assert.rejects(
    store.verify(board.meta.id, 'safe-worker', { assertion: 'I say this is done.' }, worker),
    error => error.code === 'board_worker_verify_forbidden',
  );
  assert.equal((await store.get(board.meta.id)).ledger.items['safe-worker'].status, 'claimed');
});

test('unresolvable evidence is recorded without rejecting a claim, while a human may verify with attribution basis', async () => {
  const { store } = await makeStore({
    runGit: async () => ({ status: 1, stdout: '', stderr: 'missing' }),
  });
  const board = await store.create({
    title: 'Loud downgrade', project: 'orbit', html: '<div data-board-item="loud-downgrade">Loud downgrade</div>',
  }, actor('author', 'planner'));
  const claimed = await store.claim(board.meta.id, 'loud-downgrade', { commit: 'deadbee' }, actor('worker', 'run-2'));
  assert.equal(claimed.status, 'claimed');
  assert.equal(claimed.evidence_status, 'unresolved');
  assert.match(claimed.evidence_reason, /does not exist|could not be resolved|could not be checked/);

  const human = actor('human', 'browser-2', 'browser-fetch-metadata:same-origin');
  const shipped = await store.verify(board.meta.id, 'loud-downgrade', {
    assertion: 'I inspected the implementation directly and it satisfies this item.',
  }, human);
  assert.equal(shipped.status, 'shipped');
  assert.equal(shipped.verification.classification_basis, 'browser-fetch-metadata:same-origin');
});

test('prompt evidence resolves only for a completed shipped queue row', async () => {
  const { store } = await makeStore();
  const board = await store.create({
    title: 'Prompt evidence', project: 'orbit', html: '<div data-board-item="prompt-proof">Prompt proof</div>',
  }, actor('author', 'planner'));
  const resolved = await store.claim(board.meta.id, 'prompt-proof', { prompt: '#42' }, actor('worker', 'run-42'));
  assert.equal(resolved.evidence_status, 'resolved');
  assert.equal(resolved.status, 'claimed');
  const unresolved = await store.claim(board.meta.id, 'prompt-proof', { prompt: '#43' }, actor('worker', 'run-43'));
  assert.equal(unresolved.evidence_status, 'unresolved');
  assert.match(unresolved.evidence_reason, /not terminal and shipped/);
});

test('a commit that exists only off the default branch stays unresolved', async () => {
  const { store } = await makeStore({
    runGit: async (_root, args) => {
      if (args[0] === 'merge-base') return { status: 1, stdout: '', stderr: 'not ancestor' };
      if (args[0] === 'symbolic-ref') return { status: 0, stdout: 'origin/master\n', stderr: '' };
      if (args[0] === 'rev-parse' && String(args[1]).includes('origin/master')) return { status: 0, stdout: `${DEFAULT_TIP}\n`, stderr: '' };
      return { status: 0, stdout: `${FULL_COMMIT}\n`, stderr: '' };
    },
  });
  const board = await store.create({
    title: 'Default branch proof', project: 'orbit', html: '<div data-board-item="default-branch">Default branch</div>',
  }, actor('author', 'planner'));
  const claimed = await store.claim(board.meta.id, 'default-branch', { commit: 'abc1234' }, actor('worker', 'side-branch-run'));
  assert.equal(claimed.status, 'claimed');
  assert.equal(claimed.evidence_status, 'unresolved');
  assert.match(claimed.evidence_reason, /not reachable.*default branch master/);
});

test('duplicate and invalid slugs are rejected, removals orphan state, and migrations are explicit', async () => {
  const { store } = await makeStore();
  const planner = actor('author', 'planner');
  await assert.rejects(
    store.create({ title: 'Duplicate', html: '<div data-board-item="same"></div><p data-board-item="same"></p>' }, planner),
    error => error.code === 'duplicate_board_item_slug' && /same/.test(error.message),
  );
  await assert.rejects(
    store.create({ title: 'Invalid', html: '<div data-board-item="Not Valid"></div>' }, planner),
    error => error.code === 'invalid_board_item_slug' && /Not Valid/.test(error.message),
  );

  const board = await store.create({
    title: 'Orphans', html: '<div data-board-item="old-slug">Old</div><div data-board-item="kept">Kept</div>',
  }, planner);
  await store.claim(board.meta.id, 'old-slug', { note: 'history stays' }, actor('worker', 'run-orphan'));
  await store.replaceDocument(board.meta.id, '<div data-board-item="new-slug">New</div><div data-board-item="kept">Kept</div>', planner);
  const rewritten = await store.get(board.meta.id);
  assert.equal(rewritten.ledger.items['old-slug'].orphaned, true);
  assert.equal(rewritten.ledger.items['old-slug'].status, 'claimed');
  assert.equal(rewritten.ledger.items['new-slug'].status, 'open');
  assert.equal(rewritten.ledger.items['new-slug'].claim_history.length, 0);

  await assert.rejects(
    store.migrate(board.meta.id, 'old-slug', { to: 'new-slug' }, planner),
    error => error.code === 'board_migration_target_has_state',
  );

  const migrationBoard = await store.create({ title: 'Migration', html: '<div data-board-item="before">Before</div>' }, planner);
  await store.claim(migrationBoard.meta.id, 'before', { note: 'preserve me' }, actor('worker', 'run-migrate'));
  await store.migrate(migrationBoard.meta.id, 'before', { to: 'after' }, planner);
  await store.replaceDocument(migrationBoard.meta.id, '<div data-board-item="after">After</div>', planner);
  const migrated = await store.get(migrationBoard.meta.id);
  assert.equal(migrated.ledger.items.before, undefined);
  assert.equal(migrated.ledger.items.after.status, 'claimed');
});

test('activation is serialized, corruption is repaired by activated_at, and index loss never hides a board', async () => {
  const { boardsDir, store } = await makeStore();
  const planner = actor('author', 'planner');
  const first = await store.create({ title: 'First', project: 'orbit', html: '' }, planner);
  const second = await store.create({ title: 'Second', project: 'orbit', html: '' }, planner);
  await Promise.all([store.activate(first.meta.id, planner), store.activate(second.meta.id, planner)]);
  let listed = await store.list({ project: 'orbit' });
  assert.equal(listed.filter(board => board.active).length, 1);

  const firstMetaPath = join(boardsDir, first.meta.id, 'meta.json');
  const secondMetaPath = join(boardsDir, second.meta.id, 'meta.json');
  const firstMeta = JSON.parse(await readFile(firstMetaPath, 'utf8'));
  const secondMeta = JSON.parse(await readFile(secondMetaPath, 'utf8'));
  firstMeta.active = true;
  firstMeta.activated_at = '2026-01-01T00:00:00.000Z';
  secondMeta.active = true;
  secondMeta.activated_at = '2026-02-01T00:00:00.000Z';
  await writeFile(firstMetaPath, JSON.stringify(firstMeta));
  await writeFile(secondMetaPath, JSON.stringify(secondMeta));
  listed = await store.list({ project: 'orbit' });
  assert.equal(listed.find(board => board.id === second.meta.id).active, true);
  assert.equal(listed.find(board => board.id === first.meta.id).active, false);

  await rm(join(boardsDir, 'index.json'));
  assert.equal((await store.get(first.meta.id)).meta.id, first.meta.id);
  await store.reindex();
  assert.equal(JSON.parse(await readFile(join(boardsDir, 'index.json'), 'utf8')).boards.length, 2);
});

test('a board with a readable ledger and missing meta is surfaced as recoverable', async () => {
  const { boardsDir, store } = await makeStore();
  const board = await store.create({ title: 'Recoverable', html: '<div data-board-item="recoverable">Recoverable</div>' }, actor('author', 'planner'));
  await rm(join(boardsDir, board.meta.id, 'meta.json'));
  const listed = await store.list();
  const recovered = listed.find(entry => entry.id === board.meta.id);
  assert.equal(recovered.recovered, true);
  const read = await store.get(board.meta.id);
  assert.equal(read.meta.recovered, true);
  assert.equal(read.ledger.items.recoverable.status, 'open');
});

test('ledger replacement remains parseable under repeated writes', async () => {
  const { boardsDir, store } = await makeStore();
  const board = await store.create({ title: 'Atomic', html: '<div data-board-item="atomic-item">Atomic</div>' }, actor('author', 'planner'));
  const ledgerPath = join(boardsDir, board.meta.id, 'ledger.json');
  let finished = false;
  const parseFailures = [];
  const observer = (async () => {
    while (!finished) {
      try { JSON.parse(await readFile(ledgerPath, 'utf8')); } catch (error) { parseFailures.push(error); }
      await new Promise(resolve => setImmediate(resolve));
    }
  })();
  await Promise.all(Array.from({ length: 30 }, (_value, index) => store.claim(
    board.meta.id,
    'atomic-item',
    { note: `claim-${index}` },
    actor('worker', `worker-${index}`),
  )));
  finished = true;
  await observer;
  assert.deepEqual(parseFailures, []);
  assert.equal(JSON.parse(await readFile(ledgerPath, 'utf8')).items['atomic-item'].claim_history.length, 30);
});

test('assets use sniffed content hashes and soft-deleted boards disappear from every normal read', async () => {
  const { boardsDir, store } = await makeStore({ maxAssetBytes: 16, maxBoardAssetBytes: 20 });
  const planner = actor('author', 'planner');
  const board = await store.create({ title: 'Assets', html: '' }, planner);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const asset = await store.attachAsset(board.meta.id, { buffer: png, label: '../../user-name.png' }, planner);
  assert.match(asset.filename, /^[0-9a-f]{64}\.png$/);
  assert.equal(asset.label, '../../user-name.png');
  assert.equal((await readFile(join(boardsDir, board.meta.id, 'assets', asset.filename))).length, png.length);
  await assert.rejects(
    store.attachAsset(board.meta.id, { buffer: Buffer.from('<svg></svg>'), label: 'bad.svg' }, planner),
    error => error.code === 'board_asset_type_forbidden',
  );
  await store.softDelete(board.meta.id, planner);
  assert.equal((await store.list()).some(entry => entry.id === board.meta.id), false);
  await assert.rejects(store.get(board.meta.id), error => error.code === 'board_not_found');
  assert.equal(JSON.parse(await readFile(join(boardsDir, 'index.json'), 'utf8')).boards.length, 0);
});

test('sanitizer preserves the Pipeline Repair Board styling while eliminating script, SVG, and CSS network paths', async () => {
  const referencePath = join(process.cwd(), 'tests', 'fixtures', 'orbit-pipeline-repair-board.html');
  const reference = await readFile(referencePath, 'utf8');
  const preserved = sanitizeBoardHtml(reference, { boardId: 'pipeline-repair-a1b2' });
  assert.equal(preserved.ok, true);
  assert.match(preserved.html, /class="board-shell"/);
  assert.match(preserved.html, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(preserved.html, /font-family: "Geist"/);
  assert.match(preserved.html, /background: linear-gradient/);
  assert.match(preserved.html, /Make shipped mean shipped/);
  assert.ok(preserved.html.length > 3000, `expected styled artifact, got ${preserved.html.length} characters`);

  const requests = [];
  const networkServer = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(204);
    res.end();
  });
  await new Promise(resolve => networkServer.listen(0, '127.0.0.1', resolve));
  const networkOrigin = `http://127.0.0.1:${networkServer.address().port}`;
  const hostile = `
    <style>
      @import "${networkOrigin}/a.css";
      @\\69mport "${networkOrigin}/escaped-import.css";
      @font-face { font-family: Bad; src: url(${networkOrigin}/font.woff2); }
      .one { background: url("${networkOrigin}/a.png"); color: #123456; }
      .two { background-image: image-set(url(${networkOrigin}/2.png) 1x); padding: 12px; }
    </style>
    <script>fetch('${networkOrigin}/script')</script>
    <svg><image href="${networkOrigin}/vector.png" /></svg>
    <img src="data:image/svg+xml,%3Csvg%3E" onerror="fetch('https://evil.invalid/error')">
    <a href="${networkOrigin}/click">external</a>
    <div style="cursor:url(${networkOrigin}/cursor), auto; color: red" onclick="fetch('${networkOrigin}/click-handler')">safe text</div>
  `;
  const sanitized = sanitizeBoardHtml(hostile, { boardId: 'network-board-a1b2' });
  assert.equal(sanitized.ok, true);
  assert.doesNotMatch(sanitized.html, /<script|<svg|onerror=|onclick=|@import|@font-face|image-set|url\(\s*["']?https?:/i);
  assert.match(sanitized.html, /orbit-board-removed-image/);
  assert.match(sanitized.html, new RegExp(`orbit-board-removed-url">${networkOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\/click`));
  assert.match(sanitized.html, /color: #123456/);
  assert.match(sanitized.html, /padding: 12px/);

  try {
    new JSDOM(sanitized.html, {
      resources: 'usable',
      runScripts: 'dangerously',
      url: 'http://127.0.0.1/boards/network-board-a1b2/render',
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(requests, []);
  } finally {
    await new Promise(resolve => networkServer.close(resolve));
  }

  const localCss = sanitizeBoardHtml('<style>.hero{background:url(assets/abc.png)}</style>', { boardId: 'network-board-a1b2' });
  assert.match(localCss.html, /url\("\/boards\/network-board-a1b2\/assets\/abc\.png"\)/);
});

test('parse failures render escaped raw source in a visible card', () => {
  const raw = '<div><img src=x onerror="alert(1)"';
  const result = sanitizeBoardHtml(raw, { boardId: 'parse-board-a1b2' });
  assert.equal(result.ok, false);
  assert.match(result.html, /orbit-board-parse-error/);
  assert.match(result.html, /&lt;div&gt;&lt;img src=x onerror=&quot;alert\(1\)&quot;/);
  assert.doesNotMatch(result.html, /<img\b/i);
});

test('REST routes classify every surface and keep claim, status, and verify authority separate', async () => {
  const root = await scratchDir();
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  let localhostChecks = 0;
  const requireLocalhost = (_req, _res, next) => { localhostChecks += 1; next(); };
  registerBoardsRoutes(app, requireLocalhost, {
    boardsDir: join(root, 'boards'),
    config: { projects: { orbit: { path: process.cwd(), defaultBranch: 'master' } } },
    getPromptRow: (_project, number) => number === '#42' ? { id: 42, status: 'completed' } : null,
    runGit: resolvedGit,
  });
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const address = server.address();
    const base = `http://127.0.0.1:${address.port}`;
    const authorHeaders = {
      'content-type': 'application/json',
      'x-orbit-surface': 'rest',
      'x-orbit-role': 'author',
      'x-orbit-session-id': 'rest-author-1',
      'x-orbit-actor': 'Planner',
    };
    let response = await fetch(`${base}/boards`, {
      method: 'POST', headers: authorHeaders,
      body: JSON.stringify({ title: 'REST Board', project: 'orbit', html: '<div data-board-item="rest-item">REST item</div><div data-board-item="second-item">Second</div>' }),
    });
    assert.equal(response.status, 201);
    const board = await response.json();
    assert.equal(response.headers.get('x-orbit-board-actor'), 'author');

    const workerHeaders = {
      'content-type': 'application/json',
      'x-orbit-surface': 'rest',
      'x-orbit-managed': 'true',
      'x-orbit-session-id': 'rest-worker-1',
      'x-orbit-queue-row-id': '123',
    };
    response = await fetch(`${base}/boards/${board.meta.id}/items/rest-item/claim`, {
      method: 'POST', headers: workerHeaders, body: JSON.stringify({ commit: 'abc1234' }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, 'claimed');
    assert.equal(response.headers.get('x-orbit-board-actor'), 'worker');

    response = await fetch(`${base}/boards/${board.meta.id}/items/rest-item/status`, {
      method: 'POST', headers: workerHeaders, body: JSON.stringify({ status: 'shipped' }),
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'board_shipped_requires_verification');

    response = await fetch(`${base}/boards/${board.meta.id}/items/rest-item/verify`, {
      method: 'POST', headers: workerHeaders, body: JSON.stringify({ assertion: 'self approved' }),
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'board_worker_verify_forbidden');

    response = await fetch(`${base}/boards/${board.meta.id}/items/rest-item/verify`, {
      method: 'POST',
      headers: { ...authorHeaders, 'x-orbit-session-id': 'rest-author-2' },
      body: JSON.stringify({ assertion: 'I independently reviewed this item and its commit.' }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, 'shipped');

    response = await fetch(`${base}/boards/${board.meta.id}/render`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal(response.headers.get('x-orbit-board-iframe-sandbox'), 'sandbox');
    assert.match(await response.text(), /Verified/);
    assert.ok(localhostChecks >= 6);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

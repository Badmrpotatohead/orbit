import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import express from 'express';
import { JSDOM } from 'jsdom';
import { BoardStore } from '../src/boards/store.js';
import { buildBoardOutline } from '../src/boards/outline.js';
import { boardMcpIdentityHeaders } from '../src/mcp-board-tools.js';
import { registerBoardsRoutes } from '../src/routes/boards.js';
import { boardsWindowHtml } from '../src/routes/boards-window.js';

const author = { role: 'author', identity: { kind: 'author', id: 'author-8467', label: 'Board author' } };
const human = {
  role: 'human',
  identity: { kind: 'human', id: 'human-8467', label: 'Chris' },
  classification_basis: 'browser-fetch-metadata:same-origin',
};

const scratchRoots = [];
afterEach(async () => {
  while (scratchRoots.length) await rm(scratchRoots.pop(), { recursive: true, force: true });
});

async function scratch(prefix) {
  await mkdir(join(process.cwd(), '.orbit', 'tmp'), { recursive: true });
  const root = await mkdtemp(join(process.cwd(), '.orbit', 'tmp', prefix));
  scratchRoots.push(root);
  return root;
}

// ── A 67-item board shaped like the Just Peasants "V1 Release" board ────────
// Six h2 sections, an opening summary paragraph, one h3 heading per item (so
// the title would print twice in a naive renderer), and the status mix the
// user saw: 42 verified, 24 that still need something, 1 dropped.
const SECTION_TITLES = ['Core loop', 'Economy and trade', 'Villages', 'Art and audio', 'Store and release', 'Launch'];
function fixtureHtml() {
  let n = 0;
  const parts = ['<h1>V1 Release</h1><p>Everything that has to be true before Just Peasants ships.</p>'];
  for (const [sectionIndex, title] of SECTION_TITLES.entries()) {
    parts.push(`<h2>${title}</h2>`);
    const count = sectionIndex < 5 ? 11 : 12;
    for (let i = 0; i < count; i += 1) {
      n += 1;
      const heading = n === 50 ? '[Chris] Decide the launch price' : n === 51 ? '[Chris] Approve the store art' : `Item ${n} title`;
      parts.push(`<article data-board-item="item-${n}"><h3>${heading}</h3><p>Body of item ${n}.</p></article>`);
    }
  }
  return parts.join('\n');
}

async function seedFixture(store) {
  const created = await store.create({ title: 'V1 Release', project: 'orbit', html: fixtureHtml() }, author);
  const id = created.meta.id;
  for (let n = 1; n <= 42; n += 1) {
    await store.verify(id, `item-${n}`, { assertion: 'Checked by hand.', evidence: { human: 'Direct review' } }, human);
  }
  for (let n = 43; n <= 52; n += 1) await store.claim(id, `item-${n}`, { note: 'Agent finished this.' }, author);
  for (let n = 53; n <= 55; n += 1) await store.setStatus(id, `item-${n}`, { status: 'active' }, author);
  for (let n = 56; n <= 58; n += 1) await store.setStatus(id, `item-${n}`, { status: 'blocked', reason: 'Waiting on art' }, author);
  await store.setStatus(id, 'item-67', { status: 'dropped', reason: 'Cut from V1' }, author);
  return id;
}

async function startServer() {
  const root = await scratch('boards-8467-');
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  const store = registerBoardsRoutes(app, (_req, _res, next) => next(), {
    boardsDir: join(root, 'boards'),
    config: { projects: { orbit: { path: process.cwd(), defaultBranch: 'master' } } },
    runGit: async () => ({ status: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' }),
  });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { store, base: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise(resolve => server.close(resolve)) };
}

// A fetch that behaves like the dashboard's browser session: it keeps the
// Board session cookie the server hands out, which is what makes a minted
// acceptance belong to the same session as the request that spends it.
function browserFetch(base) {
  let cookie = '';
  return async (url, options = {}) => {
    const response = await fetch(`${base}${url}`, { ...options, headers: { ...(options.headers || {}), ...(cookie ? { cookie } : {}) } });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0];
    return response;
  };
}

const settle = async (ms = 0) => { await new Promise(resolve => setTimeout(resolve, ms)); };
async function until(predicate, label, attempts = 200) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await settle(10);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

async function openWindow(base, boardId, { theme = 'light', storage = {} } = {}) {
  const html = boardsWindowHtml(boardId, ['orbit']);
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: `${base}/boards/window`, pretendToBeVisual: true });
  const { window } = dom;
  window.CSS = { escape: value => String(value).replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`) };
  window.localStorage.setItem('orbit-theme', theme);
  for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, value);
  const jar = browserFetch(base);
  window.fetch = (url, options) => jar(url, options);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
  assert.equal(scripts.length, 2, 'the window has a theme script and one application script');
  window.eval(scripts[0]);
  window.eval(await readFile(join(process.cwd(), 'src', 'modules', 'boards-checklist.js'), 'utf8'));
  window.eval(scripts[1]);
  return { dom, window, document: window.document, close: () => window.close() };
}

// ── 1. Rail contrast, every state, both themes ────────────────────────────
function cssBlock(css, opening) {
  const start = css.indexOf(opening);
  assert.ok(start >= 0, `missing ${opening}`);
  let depth = 0;
  for (let i = css.indexOf('{', start); i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    if (css[i] === '}') { depth -= 1; if (depth === 0) return css.slice(css.indexOf('{', start) + 1, i); }
  }
  return assert.fail(`unterminated ${opening}`);
}
const customProperties = block => Object.fromEntries([...block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)].map(match => [match[1], match[2].trim()]));
function luminance(hex) {
  const channels = [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16) / 255)
    .map(value => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

test('every checklist rail state keeps its label at 4.5:1 or better against the rail, in both themes', async () => {
  const tokens = await readFile(join(process.cwd(), 'src', 'theme-tokens.css'), 'utf8');
  const panelCss = await readFile(join(process.cwd(), 'src', 'boards-panel.css'), 'utf8');
  const light = customProperties(cssBlock(tokens, '\n:root {'));
  const dark = { ...light, ...customProperties(cssBlock(tokens, '\n:root.dark {')) };
  const railTokens = customProperties(cssBlock(panelCss, '\n:root {'));
  const resolve = (name, theme, seen = new Set()) => {
    assert.ok(!seen.has(name), `token cycle at ${name}`);
    seen.add(name);
    const raw = railTokens[name] ?? theme[name];
    assert.ok(raw, `${name} is not defined`);
    const alias = /^var\((--[a-z0-9-]+)\)$/.exec(raw);
    if (alias) return resolve(alias[1], theme, seen);
    assert.match(raw, /^#[0-9a-f]{6}$/i, `${name} must resolve to a hex colour, got ${raw}`);
    return raw;
  };
  const states = ['blocked', 'needs-verification', 'active', 'open', 'verified', 'dropped'];
  for (const [themeName, theme] of [['light', light], ['dark', dark]]) {
    const background = resolve('--bc-rail-bg', theme);
    for (const state of states) {
      const ratio = contrast(resolve(`--bc-name-${state}`, theme), background);
      assert.ok(ratio >= 4.5, `${state} label is ${ratio.toFixed(2)}:1 in the ${themeName} theme`);
    }
  }
  // The tokens only help if every row state actually uses its own token, and a
  // dropped row is struck through rather than faded (opacity defeats contrast).
  for (const state of states) {
    assert.match(panelCss, new RegExp(`\\.bc-row-${state} \\.bc-title\\s*\\{[^}]*color:\\s*var\\(--bc-name-${state}\\)`), `${state} row must use --bc-name-${state}`);
  }
  assert.doesNotMatch(cssBlock(panelCss, '.bc-row-dropped .bc-title'), /opacity/);
  const window = boardsWindowHtml('x', []);
  assert.doesNotMatch(window, /rail-name|rail-row/, 'the old unstyled rail rows are gone');
  const windowStyle = /<style>([\s\S]*?)<\/style>/.exec(window)[1];
  assert.doesNotMatch(windowStyle, /#[0-9a-f]{3,8}\b|rgba?\(/i, 'the window styles carry no raw colour literals');
});

test('checklist rows keep the chip and Confirm next to the title, and the list reads at a fixed width', async () => {
  const css = await readFile(join(process.cwd(), 'src', 'boards-panel.css'), 'utf8');
  // The title is sized by its text (never flex: 1), so the chip and Confirm follow it instead of sitting at the far edge.
  const title = cssBlock(css, '.bc-title {');
  assert.match(title, /flex:\s*0 1 auto/);
  assert.doesNotMatch(title, /flex:\s*1\b/);
  assert.match(cssBlock(css, '.bc-checklist {'), /max-width:\s*860px[^;]*;[^}]*margin:\s*0 auto/);
  assert.match(cssBlock(css, '.bc-row-main {'), /display:\s*flex/);
  // The rail and its compact variant no longer exist anywhere.
  assert.doesNotMatch(css, /board-pane-rail|bc-compact/);
  assert.doesNotMatch(boardsWindowHtml('x', []), /board-pane-rail|mode-document|data-pane-mode="document"/);
});

// ── 2. Outline: sections, numbering, order, status independence ────────────
test('numbers follow section and display order only, and the title is printed once with the slug kept out of sight', async () => {
  const root = await scratch('boards-8467-render-');
  const store = new BoardStore({ boardsDir: join(root, 'boards') });
  const id = await seedFixture(store);
  const board = await store.get(id);
  const outline = buildBoardOutline(board.html, board.ledger);
  assert.equal(outline.summary, 'Everything that has to be true before Just Peasants ships.');
  assert.deepEqual(outline.sections.map(section => section.title), SECTION_TITLES);
  assert.equal(outline.items['item-1'].number, '1.1');
  assert.equal(outline.items['item-11'].number, '1.11');
  assert.equal(outline.items['item-12'].number, '2.1');
  assert.equal(outline.items['item-67'].number, '6.12');
  assert.equal(Object.keys(outline.items).length, 67);
  assert.equal(outline.items['item-50'].confirm_label, 'Confirm');
  assert.equal(outline.items['item-49'].confirm_label, 'Verify');

  // Status changes must never renumber.
  const before = Object.fromEntries(Object.values(outline.items).map(entry => [entry.slug, entry.number]));
  await store.verify(id, 'item-60', { assertion: 'Checked.', evidence: { human: 'Direct review' } }, human);
  await store.setStatus(id, 'item-1', { status: 'blocked', reason: 'Regressed' }, author);
  await store.setStatus(id, 'item-2', { status: 'dropped', reason: 'Cut' }, author);
  const after = await store.get(id);
  const afterOutline = buildBoardOutline(after.html, after.ledger);
  assert.deepEqual(Object.fromEntries(Object.values(afterOutline.items).map(entry => [entry.slug, entry.number])), before);

  // The card header carries the number and the title once; the body no longer repeats it.
  const rendered = (await store.render(id)).html;
  const card = /<article data-board-item="item-5"[\s\S]*?<\/article>/.exec(rendered)[0];
  const visibleText = card.replace(/<[^>]+>/g, ' ');
  assert.equal(visibleText.match(/Item 5 title/g).length, 1, 'the title is visible exactly once on its card');
  assert.match(card, /orbit-board-card-number">1\.5</);
  assert.match(card, /orbit-board-card-title">Item 5 title</);
  assert.doesNotMatch(card, /<h3>/);
  assert.match(card, /Body of item 5\./);
  assert.doesNotMatch(card, /<code class="orbit-board-card-slug"/);
  assert.match(card, /<summary class="orbit-board-card-header" title="item-5">/, 'the slug stays available as a tooltip');
  assert.ok(!visibleText.includes('item-5'), 'the slug is not printed in the visible card text');
});

test('an item whose first heading is an h2 does not become a section, and an h2-less board is one numbered section', () => {
  const ledger = { items: { a: { slug: 'a', status: 'open' }, b: { slug: 'b', status: 'open' } } };
  const withSections = buildBoardOutline('<p>Intro.</p><h2>Part one</h2><article data-board-item="a"><h2>Item A</h2></article><h2>Part two</h2><article data-board-item="b"><h2>Item B</h2></article>', ledger);
  assert.deepEqual(withSections.sections.map(section => section.title), ['Part one', 'Part two']);
  assert.deepEqual([withSections.items.a.number, withSections.items.b.number], ['1.1', '2.1']);
  const flat = buildBoardOutline('<article data-board-item="a"><h2>Item A</h2></article><article data-board-item="b"><h2>Item B</h2></article>', ledger);
  assert.deepEqual(flat.sections.map(section => section.number), [1]);
  assert.deepEqual([flat.items.a.number, flat.items.b.number], ['1.1', '1.2']);
});

// ── 3. Reorder: ledger display order, source HTML untouched, history kept ──
test('reordering persists as ledger display order without rewriting board.html or losing item history', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  const jar = browserFetch(service.base);
  const read = async () => (await jar(`/boards/${id}`)).json();
  const first = await read();
  const originalHtml = first.html;
  const historyBefore = first.ledger.items['item-3'].history.length;

  async function accepted(path, body) {
    const minted = await (await jar('/boards/acceptance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'POST', path }) })).json();
    return jar(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-orbit-board-acceptance': minted.acceptance }, body: JSON.stringify(body) });
  }

  // Move item-3 ahead of item-1 inside its section.
  const sameSection = await accepted(`/boards/${id}/items/item-3/move`, { section: 'core-loop', before: 'item-1' });
  assert.equal(sameSection.status, 200, JSON.stringify(await sameSection.clone().json()));
  let board = await read();
  assert.equal(board.html, originalHtml, 'the document source is untouched');
  assert.deepEqual(board.outline.sections[0].items.slice(0, 3), ['item-3', 'item-1', 'item-2']);
  assert.equal(board.outline.items['item-3'].number, '1.1');
  assert.equal(board.outline.items['item-1'].number, '1.2');
  assert.equal(board.ledger.items['item-3'].status, 'shipped', 'status survives a move');
  assert.equal(board.ledger.items['item-3'].history.length, historyBefore + 1);
  assert.equal(board.ledger.items['item-3'].history.at(-1).action, 'item-moved');

  // Move item-1 into another section.
  const crossSection = await accepted(`/boards/${id}/items/item-1/move`, { section: 'villages' });
  assert.equal(crossSection.status, 200);
  board = await read();
  assert.equal(board.html, originalHtml);
  assert.equal(board.outline.items['item-1'].section, 'villages');
  assert.equal(board.outline.items['item-1'].number, `3.${board.outline.sections.find(section => section.key === 'villages').items.length}`);
  assert.equal(board.outline.sections[0].items.includes('item-1'), false);
  assert.match(await (await jar(`/boards/${id}/render`)).text(), /data-board-number="3\.12"/);

  // Persisted across a fresh store reading the same directory.
  const reread = await service.store.get(id);
  assert.equal(buildBoardOutline(reread.html, reread.ledger).items['item-1'].section, 'villages');

  // Unknown targets are refused and change nothing.
  const bad = await accepted(`/boards/${id}/items/item-1/move`, { section: 'no-such-section' });
  assert.equal(bad.status, 400);
});

// ── 4. Authority: nothing new lets an agent verify or move ─────────────────
test('an MCP or worker attempt to verify, ship or reorder is refused, with or without an acceptance', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const created = await service.store.create({ title: 'Authority', html: '<article data-board-item="one"><h2>One</h2></article><article data-board-item="two"><h2>Two</h2></article>' }, author);
  const id = created.meta.id;
  const mcp = { ...boardMcpIdentityHeaders({ mcpSessionId: 'direct-8467' }), 'content-type': 'application/json' };
  const queued = { ...boardMcpIdentityHeaders({ mcpSessionId: 'worker-8467', queueRowId: '8467' }), 'content-type': 'application/json' };
  const post = (path, body, headers = mcp) => fetch(`${service.base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });

  const verify = await post(`/boards/${id}/items/one/verify`, { assertion: 'Looks done.', evidence: { human: 'Forged' } });
  assert.ok([401, 403, 409].includes(verify.status), `verify answered ${verify.status}`);
  const queuedVerify = await post(`/boards/${id}/items/one/verify`, { assertion: 'Looks done.' }, queued);
  assert.ok([401, 403, 409].includes(queuedVerify.status), `queued verify answered ${queuedVerify.status}`);
  const ship = await post(`/boards/${id}/items/one/status`, { status: 'shipped' });
  assert.ok([400, 403].includes(ship.status), `shipped answered ${ship.status}`);
  const move = await post(`/boards/${id}/items/one/move`, { section: 'lead', before: 'two' });
  assert.equal(move.status, 403);
  const workerMove = await post(`/boards/${id}/items/one/move`, { section: 'lead' }, queued);
  assert.equal(workerMove.status, 403);
  const minted = await fetch(`${service.base}/boards/acceptance`, { method: 'POST', headers: { ...mcp }, body: JSON.stringify({ method: 'POST', path: `/boards/${id}/items/one/verify` }) });
  assert.ok([401, 403].includes(minted.status), 'automation cannot mint a human acceptance');
  const mintedMove = await fetch(`${service.base}/boards/acceptance`, { method: 'POST', headers: { ...mcp }, body: JSON.stringify({ method: 'POST', path: `/boards/${id}/items/one/move` }) });
  assert.ok([401, 403].includes(mintedMove.status), 'automation cannot mint a human acceptance for a move either');

  const ledger = (await service.store.get(id)).ledger;
  assert.equal(ledger.items.one.status, 'open');
  assert.equal(ledger.layout, undefined, 'a refused move leaves no layout behind');
  await assert.rejects(service.store.moveItem(id, 'one', { section: 'lead' }, author), /Only a person can reorder/);
  await assert.rejects(service.store.setStatus(id, 'one', { status: 'shipped' }, human), /verify endpoint/);
});

// ── 5. The window: checklist first, done collapsed, check-off, detail, move ─
test('the window opens on Cards, switches to the numbered checklist, collapses Done, and checks off through the human surface', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  const view = await openWindow(service.base, id);
  t.after(view.close);
  const { document } = view;
  await until(() => document.querySelector('.board-pane-frame'), 'the board document to render');

  // Default view is Cards: the document at full width, with no checklist and no rail beside it.
  assert.equal(document.querySelector('.board-pane-body').classList.contains('mode-cards'), true);
  assert.equal(document.querySelector('.bc-row'), null);
  assert.equal(document.querySelector('.board-pane-rail'), null);
  assert.equal(document.querySelector('[data-pane-mode="cards"]').getAttribute('aria-pressed'), 'true');
  assert.equal(document.querySelector('[data-pane-mode="document"]'), null);
  document.querySelector('[data-pane-mode="checklist"]').click();
  await until(() => document.querySelectorAll('.bc-row').length > 0, 'the checklist to render');
  assert.equal(document.querySelector('.board-pane-body').classList.contains('mode-checklist'), true);
  assert.equal(document.querySelector('.board-pane-frame'), null);
  assert.equal(document.querySelector('[data-pane-mode="checklist"]').getAttribute('aria-pressed'), 'true');
  assert.match(document.querySelector('.bc-summary').textContent, /before Just Peasants ships/);
  assert.equal(document.querySelectorAll('.bc-section').length, 6);
  assert.deepEqual([...document.querySelectorAll('.bc-section-num')].map(node => node.textContent), ['1', '2', '3', '4', '5', '6']);

  // Verified and dropped items are one line per section, not full rows.
  assert.equal(document.querySelectorAll('.bc-row').length, 67 - 42 - 1, 'only the 24 items that still need something are rows');
  const toggles = [...document.querySelectorAll('.bc-done-toggle')];
  assert.equal(toggles.reduce((total, toggle) => total + Number(/\((\d+)\)/.exec(toggle.textContent)[1]), 0), 43);
  assert.match(toggles[0].textContent, /Done \(11\)/);
  assert.equal(document.querySelector('.bc-row-verified'), null);
  assert.equal(document.querySelectorAll('.bc-title').length, 24);
  // Within a section the items that need the user come first: needs-verification, then open.
  const lastSection = [...document.querySelectorAll('[data-bc-section-key="launch"] .bc-row')].map(row => row.className.match(/bc-row-([a-z-]+)/)[1]);
  assert.deepEqual(lastSection, [...lastSection].sort((a, b) => ['blocked', 'needs-verification', 'active', 'open'].indexOf(a) - ['blocked', 'needs-verification', 'active', 'open'].indexOf(b)));

  // Expanding Done shows the verified rows, still numbered.
  toggles[0].click();
  await until(() => document.querySelector('.bc-list-done'), 'the Done list to expand');
  assert.equal(document.querySelectorAll('.bc-list-done .bc-row-verified').length, 11);
  assert.equal(document.querySelector('.bc-list-done .bc-num').textContent, '1.1');

  // The row menu is real markup (never a stringified function result) and offers the same actions as the controls.
  assert.doesNotMatch(document.body.innerHTML, /\[object Promise\]|undefined/);
  const menuOf = slug => [...document.querySelectorAll(`.bc-row[data-bc-slug="${slug}"] .bc-menu-item`)].map(node => node.textContent.trim());
  assert.deepEqual(menuOf('item-50').slice(0, 1), ['Confirm']);
  assert.ok(menuOf('item-49').includes('Verify'));
  assert.ok(menuOf('item-60').includes('In progress') && menuOf('item-60').includes('Blocked…') && menuOf('item-60').includes('Dropped…'));
  assert.ok(menuOf('item-60').some(label => /^Move to 5\. Store and release/.test(label)), 'a move-to-section entry names the other section');
  assert.ok(menuOf('item-60').includes('Move up') && menuOf('item-60').includes('Move down'));

  // [Chris] decisions read "Confirm" and are the same verify action.
  const chrisRow = document.querySelector('.bc-row[data-bc-slug="item-50"]');
  assert.equal(chrisRow.querySelector('.bc-verify').textContent, 'Confirm');
  assert.equal(document.querySelector('.bc-row[data-bc-slug="item-49"] .bc-verify').textContent, 'Verify');

  // Check off an open item from the window rail rows: it goes through acceptance and becomes a person's verification.
  const openRow = document.querySelector('.bc-row-open');
  const slug = openRow.dataset.bcSlug;
  const number = openRow.querySelector('.bc-num').textContent;
  openRow.querySelector('.bc-check').click();
  await until(() => !document.querySelector(`.bc-row-open[data-bc-slug="${slug}"]`), 'the item to leave the open list');
  const verified = (await service.store.get(id)).ledger.items[slug];
  assert.equal(verified.status, 'shipped');
  assert.equal(verified.verification.identity.kind, 'human');
  assert.match(verified.verification.classification_basis, /board-human-acceptance/);
  assert.equal(document.querySelectorAll('.bc-list:not(.bc-list-done) .bc-row').length, 23);
  // Its number did not move.
  const afterCheck = await service.store.get(id);
  const sectionKey = buildBoardOutline(afterCheck.html, afterCheck.ledger).items[slug].section;
  const doneToggle = document.querySelector(`.bc-done-toggle[data-bc-section-key="${sectionKey}"]`);
  if (doneToggle.getAttribute('aria-expanded') !== 'true') doneToggle.click();
  await until(() => document.querySelector(`.bc-row[data-bc-slug="${slug}"] .bc-num`), 'the verified item inside Done');
  assert.equal(document.querySelector(`.bc-row[data-bc-slug="${slug}"] .bc-num`).textContent, number);

  // Confirm a [Chris] item.
  document.querySelector('.bc-row[data-bc-slug="item-50"] .bc-verify').click();
  await until(() => !document.querySelector('.bc-row[data-bc-slug="item-50"]'), 'item-50 to be confirmed');
  assert.equal((await service.store.get(id)).ledger.items['item-50'].verification.identity.kind, 'human');

  // Status menu: Blocked needs a reason; Dropped is refused without one.
  const target = document.querySelector('.bc-row-open [data-bc-act="status"][data-bc-status="blocked"]');
  const blockSlug = target.dataset.bcSlug;
  target.click();
  await until(() => document.querySelector('.bc-reason'), 'the reason prompt');
  document.querySelector('.bc-reason-input').value = 'Waiting on the publisher';
  document.querySelector('.bc-reason').dispatchEvent(new view.window.Event('submit', { cancelable: true, bubbles: true }));
  await until(() => document.querySelector(`.bc-row-blocked[data-bc-slug="${blockSlug}"]`), 'the item to become blocked');
  assert.equal((await service.store.get(id)).ledger.items[blockSlug].reason, 'Waiting on the publisher');

  // A row expands in place under itself: the list stays, the write-up and controls appear, and a second click closes it.
  const rowsBefore = document.querySelectorAll('.bc-row').length;
  document.querySelector('.bc-row[data-bc-slug="item-44"] .bc-title').click();
  await until(() => document.querySelector('.bc-expand'), 'the row to expand');
  assert.equal(document.querySelectorAll('.bc-row').length, rowsBefore, 'the list is still there');
  assert.equal(document.querySelector('.bc-detail'), null, 'no detail page replaces the list');
  assert.ok(document.querySelector('.bc-row[data-bc-slug="item-44"] .bc-expand'), 'the write-up sits inside the row it belongs to');
  assert.match(document.querySelector('.bc-expand .bc-detail-frame').getAttribute('src'), /\/items\/item-44\/render\?bare=1/);
  assert.ok(document.querySelector('.bc-expand [data-bc-act="status"][data-bc-status="blocked"]'));
  assert.match(document.querySelector('.bc-expand').textContent, /Evidence/);
  assert.match(document.querySelector('.bc-expand').textContent, /History/);
  assert.equal(document.querySelector('.bc-row[data-bc-slug="item-44"] .bc-title').getAttribute('aria-expanded'), 'true');
  document.querySelector('.bc-row[data-bc-slug="item-44"] .bc-title').click();
  await until(() => !document.querySelector('.bc-expand'), 'the row to collapse');

  // Drag a row onto another to reorder it through the move route.
  const rows = [...document.querySelectorAll('[data-bc-section-key="launch"] .bc-row')];
  assert.ok(rows.length >= 2);
  const moved = rows[rows.length - 1].dataset.bcSlug;
  const anchor = rows[0].dataset.bcSlug;
  const fire = (node, type) => { const event = new view.window.Event(type, { bubbles: true, cancelable: true }); node.dispatchEvent(event); return event; };
  fire(document.querySelector(`.bc-row[data-bc-slug="${moved}"]`), 'dragstart');
  fire(document.querySelector(`.bc-row[data-bc-slug="${anchor}"]`), 'dragover');
  fire(document.querySelector(`.bc-row[data-bc-slug="${anchor}"]`), 'drop');
  for (let i = 0; i < 200; i += 1) {
    if ((await service.store.get(id)).ledger.layout) break;
    await settle(10);
  }
  const reordered = await service.store.get(id);
  const order = buildBoardOutline(reordered.html, reordered.ledger).sections.find(section => section.key === 'launch').items;
  assert.ok(order.indexOf(moved) < order.indexOf(anchor), 'the dragged item now sits before its drop target');
});

test('Cards keep the same numbers and check items off from the card header', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  const view = await openWindow(service.base, id);
  t.after(view.close);
  const { document } = view;
  await until(() => document.querySelector('.board-pane-frame'), 'the document frame');

  // jsdom does not load iframe sources, so the served document is written into the frame and its
  // load event is raised, which is when the window binds its card handler to the new Document.
  // The window rebuilds a pane's iframe whenever the board's data changes, so this is repeated
  // after each action, the way a real frame would reload.
  async function loadFrame() {
    const frame = document.querySelector('.board-pane-frame');
    const html = await (await fetch(`${service.base}/boards/${id}/render`)).text();
    const target = frame.contentDocument;
    target.open();
    target.write(`<!doctype html><html><body>${html}</body></html>`);
    target.close();
    frame.dispatchEvent(new view.window.Event('load'));
    return target;
  }
  let doc = await loadFrame();
  assert.ok(doc.querySelector('.orbit-board-check'), 'the rendered document is inside the frame');
  assert.equal(doc.querySelector('[data-board-item="item-53"] .orbit-board-card-number').textContent, '5.9');
  assert.equal(doc.querySelectorAll('[data-board-item] .orbit-board-card-title').length, 67);
  assert.equal(doc.querySelector('[data-board-item="item-50"] .orbit-board-verify').textContent, 'Confirm');
  assert.equal(doc.querySelector('[data-board-item="item-49"] .orbit-board-verify').textContent, 'Verify');
  assert.equal(doc.querySelector('[data-board-item="item-1"] .orbit-board-check').checked, true);

  // Tick the card's checkbox: same verify route, a person's verification.
  doc.querySelector('[data-board-item="item-53"] .orbit-board-check').click();
  for (let i = 0; i < 200; i += 1) {
    if ((await service.store.get(id)).ledger.items['item-53'].status === 'shipped') break;
    await settle(10);
  }
  const shipped = (await service.store.get(id)).ledger.items['item-53'];
  assert.equal(shipped.status, 'shipped');
  assert.equal(shipped.verification.identity.kind, 'human');

  // The card's menu sets a status through the same path; blocked asks for a reason first.
  doc = await loadFrame();
  doc.querySelector('[data-board-item="item-54"] [data-board-act="status"][data-status="dropped"]').click();
  await until(() => document.querySelector('.bc-reason'), 'the reason prompt from a card');
  document.querySelector('.bc-reason-input').value = 'Cut from V1';
  document.querySelector('.bc-reason').dispatchEvent(new view.window.Event('submit', { cancelable: true, bubbles: true }));
  for (let i = 0; i < 200; i += 1) {
    if ((await service.store.get(id)).ledger.items['item-54'].status === 'dropped') break;
    await settle(10);
  }
  assert.equal((await service.store.get(id)).ledger.items['item-54'].status, 'dropped');
});

test('the window follows the saved light or dark theme and renders the same checklist in both', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  for (const theme of ['light', 'dark']) {
    const view = await openWindow(service.base, id, { theme });
    t.after(view.close);
    await until(() => view.document.querySelector('[data-pane-mode="checklist"]'), `the ${theme} window`);
    view.document.querySelector('[data-pane-mode="checklist"]').click();
    await until(() => view.document.querySelectorAll('.bc-row').length > 0, `the ${theme} checklist`);
    assert.equal(view.document.documentElement.classList.contains(theme), true, `${theme} class applied`);
    assert.equal(view.document.documentElement.classList.contains(theme === 'dark' ? 'light' : 'dark'), false);
    assert.equal(view.document.querySelectorAll('.bc-row').length, 24);
    view.close();
  }
});

// ── 6. The side panel ──────────────────────────────────────────────────────
test('the side panel opens a board on Cards, toggles to the numbered checklist, expands rows in place, and acts through the same path', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  const panelSource = await readFile(join(process.cwd(), 'src', 'modules', 'boards-panel.js'), 'utf8');
  const checklistSource = await readFile(join(process.cwd(), 'src', 'modules', 'boards-checklist.js'), 'utf8');
  for (const theme of ['light', 'dark']) {
    const dom = new JSDOM('<!doctype html><html class="' + theme + '"><body><div id="root" class="boards-panel"></div></body></html>', { runScripts: 'outside-only', url: `${service.base}/` });
    t.after(() => dom.window.close());
    const { window } = dom;
    const jar = browserFetch(service.base);
    window.fetch = (url, options) => jar(url, options);
    window.getActiveProjectForHighlight = () => 'orbit';
    window.eval(checklistSource);
    window.eval(panelSource);
    const root = window.document.getElementById('root');
    window.boardsPanel.init(root);
    await until(() => root.querySelector('[data-boards-action="open-board"]'), 'the board index');
    root.querySelector('[data-boards-action="open-board"]').click();
    await until(() => root.querySelector('.bc-row'), `the ${theme} checklist`);

    const main = root.querySelector('[data-boards-region="main"]');
    assert.equal(main.classList.contains('boards-mode-cards'), true, 'Cards is the default view');
    assert.equal(main.classList.contains('boards-mode-checklist'), false);
    assert.equal(root.querySelector('[data-boards-action="view"][data-mode="cards"]').getAttribute('aria-pressed'), 'true');
    assert.equal(root.querySelector('[data-boards-action="view"][data-mode="document"]'), null);
    root.querySelector('[data-boards-action="view"][data-mode="checklist"]').click();
    assert.equal(main.classList.contains('boards-mode-checklist'), true);
    assert.equal(root.querySelectorAll('.bc-row').length, theme === 'light' ? 24 : 23, 'the light pass checks one item off, so the dark pass starts one row shorter');
    assert.equal(root.querySelectorAll('.bc-done-toggle').length, theme === 'light' ? 5 : 6, 'every section with a finished item has a Done line; the store section only after the light pass checks one off');
    assert.match(root.querySelector('.bc-summary').textContent, /Just Peasants/);
    assert.equal(root.querySelector('.bc-row .bc-num').textContent.includes('.'), true);
    assert.equal(root.querySelector('[data-boards-action="view"][data-mode="checklist"]').getAttribute('aria-pressed'), 'true');

    root.querySelector('[data-boards-action="view"][data-mode="cards"]').click();
    assert.equal(main.classList.contains('boards-mode-cards'), true);
    root.querySelector('[data-boards-action="view"][data-mode="checklist"]').click();

    // Clicking an item expands it in place, under its row, with the same controls. No inspector or page replaces the list.
    root.querySelector('.bc-row[data-bc-slug="item-44"] .bc-title').click();
    assert.ok(root.querySelector('.bc-row[data-bc-slug="item-44"] .bc-expand'));
    assert.equal(root.querySelector('[aria-label="Board item inspector"]'), null);
    assert.ok(root.querySelectorAll('.bc-row').length > 20, 'the list is still showing');
    assert.equal(root.querySelector('.bc-row[data-bc-slug="item-44"] .bc-expand [data-bc-act="check"]').textContent, 'Verify');
    root.querySelector('.bc-row[data-bc-slug="item-44"] .bc-title').click();
    assert.equal(root.querySelector('.bc-expand'), null, 'a second click closes it');

    if (theme === 'light') {
      root.querySelector('.bc-row[data-bc-slug="item-45"] .bc-check').click();
      for (let i = 0; i < 200; i += 1) {
        if ((await service.store.get(id)).ledger.items['item-45'].status === 'shipped') break;
        await settle(10);
      }
      assert.equal((await service.store.get(id)).ledger.items['item-45'].verification.identity.kind, 'human');
      await until(() => !root.querySelector('.bc-row[data-bc-slug="item-45"]'), 'the verified row to fold into Done');
    }
    // [Chris] decisions read Confirm in the panel too.
    assert.equal(root.querySelector('.bc-row[data-bc-slug="item-50"] .bc-verify').textContent, 'Confirm');
    window.close();
  }
});

// ── 7. Wiring ──────────────────────────────────────────────────────────────
test('the dashboard loads the checklist module before the panel, and the move route is a human-acceptance target', async () => {
  const dashboard = await readFile(join(process.cwd(), 'src', 'dashboard.html'), 'utf8');
  assert.ok(dashboard.indexOf('modules/boards-checklist.js') > 0);
  assert.ok(dashboard.indexOf('modules/boards-checklist.js') < dashboard.indexOf('modules/boards-panel.js'));
  const acceptance = await readFile(join(process.cwd(), 'src', 'boards', 'human-acceptance.js'), 'utf8');
  assert.match(acceptance, /claim\|status\|verify\|migrate\|move/);
  const checklist = await readFile(join(process.cwd(), 'src', 'modules', 'boards-checklist.js'), 'utf8');
  assert.doesNotMatch(checklist, /x-orbit-(?:surface|role|actor|managed)/i, 'the client never claims an actor');
  assert.match(checklist, /\/boards\/acceptance/);
});

// ── 8. Cards by default, folding in place (#8487) ──────────────────────────
// jsdom does not load iframe sources, so the served document is written into the
// pane's frame and its load event is raised, which is when the window binds its
// card handlers to the new Document.
async function writeFrame(view, base, id) {
  const frame = view.document.querySelector('.board-pane-frame');
  const html = await (await fetch(`${base}/boards/${id}/render`)).text();
  const doc = frame.contentDocument;
  doc.open();
  doc.write(`<!doctype html><html><body>${html}</body></html>`);
  doc.close();
  frame.dispatchEvent(new view.window.Event('load'));
  return { frame, doc };
}
const uiKey = id => `orbit-boards-ui:${id}`;
const storedUi = (view, id) => JSON.parse(view.window.localStorage.getItem(uiKey(id)) || '{}');
const openCards = doc => [...doc.querySelectorAll('details.orbit-board-card')].filter(card => card.open).map(card => card.closest('[data-board-item]').getAttribute('data-board-item'));

test('cards start open only when waiting for the author or blocked; every other status starts collapsed', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  const view = await openWindow(service.base, id);
  t.after(view.close);
  await until(() => view.document.querySelector('.board-pane-frame'), 'the board document');
  const { doc } = await writeFrame(view, service.base, id);
  const ledger = (await service.store.get(id)).ledger.items;
  const cards = [...doc.querySelectorAll('details.orbit-board-card')];
  assert.equal(cards.length, 67);
  for (const card of cards) {
    const slug = card.closest('[data-board-item]').getAttribute('data-board-item');
    const status = ledger[slug].status;
    const expected = status === 'claimed' || status === 'blocked';
    assert.equal(card.open, expected, `${slug} (${status}) starts ${expected ? 'open' : 'collapsed'}`);
  }
  assert.equal(openCards(doc).length, 13, '10 waiting for the author and 3 blocked');
  assert.equal(doc.querySelector('[data-board-item="item-1"] details').open, false, 'a verified card starts collapsed');
  assert.equal(doc.querySelector('[data-board-item="item-43"] details').open, true, 'a card waiting for the OK starts open');
  // Applying the defaults is not a choice: nothing is remembered until the author folds a card.
  await settle(30);
  assert.deepEqual(storedUi(view, id).cardOpen ?? {}, {});
});

test('every card is a details element with the controls in its summary; the iframe stays scriptless', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  const rendered = await service.store.render(id);
  assert.doesNotMatch(rendered.html, /<script/i);
  assert.equal(rendered.network_isolation.scripts_allowed, false);
  assert.doesNotMatch(rendered.iframe_sandbox, /allow-scripts/);
  const dom = new JSDOM(rendered.html);
  const card = dom.window.document.querySelector('[data-board-item="item-50"] > details.orbit-board-card');
  assert.ok(card, 'the card is a details element');
  const summary = card.querySelector(':scope > summary.orbit-board-card-header');
  assert.ok(summary, 'its first child is the summary');
  for (const selector of ['.orbit-board-caret', '.orbit-board-card-title', '.orbit-board-state-chip', '.orbit-board-verify', '.orbit-board-menu']) assert.ok(summary.querySelector(selector), `${selector} lives in the header`);
  assert.ok(card.querySelector(':scope > .orbit-board-card-body'), 'the body is the part that folds');
  assert.equal(summary.querySelector('.orbit-board-verify').textContent, 'Confirm');
  assert.equal(summary.querySelector('.orbit-board-menu [data-board-act="open-window"]').textContent, 'Open in its own window');
  assert.match(await readFile(join(process.cwd(), 'src', 'modules', 'boards-panel.js'), 'utf8'), /sandbox="allow-same-origin"/);
  assert.match(boardsWindowHtml('x', []), /sandbox="allow-same-origin"/);
});

test('the author\'s open and closed choices are remembered per board and survive a refresh', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  const view = await openWindow(service.base, id);
  t.after(view.close);
  await until(() => view.document.querySelector('.board-pane-frame'), 'the board document');
  let { doc } = await writeFrame(view, service.base, id);

  // Fold a card that starts open, and open one that starts collapsed, with the header the way a person would.
  doc.querySelector('[data-board-item="item-43"] .orbit-board-card-title').click();
  doc.querySelector('[data-board-item="item-1"] .orbit-board-card-title').click();
  await until(() => storedUi(view, id).cardOpen?.['item-43'] === false && storedUi(view, id).cardOpen?.['item-1'] === true, 'both choices to be remembered');
  assert.deepEqual(storedUi(view, id).cardOpen, { 'item-43': false, 'item-1': true }, 'only the cards the author touched are remembered');

  // A refresh: a new window over the same saved state, and the same board again.
  const saved = view.window.localStorage.getItem(uiKey(id));
  const refreshed = await openWindow(service.base, id, { storage: { [uiKey(id)]: saved } });
  t.after(refreshed.close);
  await until(() => refreshed.document.querySelector('.board-pane-frame'), 'the refreshed board document');
  ({ doc } = await writeFrame(refreshed, service.base, id));
  assert.equal(doc.querySelector('[data-board-item="item-43"] details').open, false, 'the card they closed stays closed');
  assert.equal(doc.querySelector('[data-board-item="item-1"] details').open, true, 'the card they opened stays open');
  assert.equal(doc.querySelector('[data-board-item="item-44"] details').open, true, 'an untouched card still follows its status');
  assert.equal(doc.querySelector('[data-board-item="item-2"] details').open, false);

  // The choice is per board: another board does not inherit it.
  assert.equal(refreshed.window.localStorage.getItem(uiKey('some-other-board')), null);
  assert.equal(refreshed.window.boardsChecklist.loadUi('some-other-board').mode, 'cards');
  assert.equal(Object.keys(refreshed.window.boardsChecklist.loadUi('some-other-board').cardOpen).length, 0);
});

test('Expand all and Collapse all fold every card and the choice is remembered', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  const view = await openWindow(service.base, id);
  t.after(view.close);
  await until(() => view.document.querySelector('.board-pane-frame'), 'the board document');
  const { doc } = await writeFrame(view, service.base, id);
  assert.ok(view.document.querySelector('[data-pane-fold="open"]') && view.document.querySelector('[data-pane-fold="close"]'), 'both controls are in the board header');
  view.document.querySelector('[data-pane-fold="close"]').click();
  assert.equal(openCards(doc).length, 0);
  view.document.querySelector('[data-pane-fold="open"]').click();
  assert.equal(openCards(doc).length, 67);
  view.document.querySelector('[data-pane-fold="close"]').click();
  await until(() => Object.keys(storedUi(view, id).cardOpen || {}).length === 67, 'every card to be remembered');
  assert.ok(Object.values(storedUi(view, id).cardOpen).every(open => open === false));
  // Checklist view has no cards, so the controls go away with them.
  view.document.querySelector('[data-pane-mode="checklist"]').click();
  await until(() => view.document.querySelector('.bc-row'), 'the checklist');
  assert.equal(view.document.querySelector('[data-pane-fold]'), null);
  assert.equal(storedUi(view, id).mode, 'checklist', 'the view choice is remembered too');
});

test('clicking Confirm, the checkbox or the menu in a card header never folds the card', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  const view = await openWindow(service.base, id);
  t.after(view.close);
  await until(() => view.document.querySelector('.board-pane-frame'), 'the board document');
  const { doc } = await writeFrame(view, service.base, id);
  const card = slug => doc.querySelector(`[data-board-item="${slug}"] details.orbit-board-card`);

  // The header itself folds the card; this is the control.
  card('item-43').querySelector('.orbit-board-card-title').click();
  await settle(20);
  assert.equal(card('item-43').open, false, 'a click on the header folds the card');
  card('item-43').querySelector('.orbit-board-card-title').click();
  await settle(20);
  assert.equal(card('item-43').open, true);

  // The menu button opens the menu, not the fold; the padding of the open menu does neither.
  const menu = card('item-43').querySelector('.orbit-board-menu');
  menu.querySelector(':scope > summary').click();
  await settle(20);
  assert.equal(menu.open, true, 'the menu opened');
  assert.equal(card('item-43').open, true, 'the card did not fold');
  menu.querySelector('.orbit-board-menu-list').click();
  await settle(20);
  assert.equal(card('item-43').open, true, 'the menu padding did not fold the card');

  // Confirm and the checkbox are verify actions; the card stays exactly as it was while the action runs.
  card('item-44').querySelector('.orbit-board-verify').click();
  await settle(5);
  assert.equal(card('item-44').open, true, 'Confirm did not fold the card');
  card('item-45').querySelector('.orbit-board-check').click();
  await settle(5);
  assert.equal(card('item-45').open, true, 'the checkbox did not fold the card');
  for (let i = 0; i < 200; i += 1) {
    const ledger = (await service.store.get(id)).ledger.items;
    if (ledger['item-44'].status === 'shipped' && ledger['item-45'].status === 'shipped') break;
    await settle(10);
  }
  const ledger = (await service.store.get(id)).ledger.items;
  assert.equal(ledger['item-44'].status, 'shipped');
  assert.equal(ledger['item-45'].status, 'shipped');
  assert.deepEqual(storedUi(view, id).cardOpen, { 'item-43': true }, 'only the header clicks were ever a choice (fold, then reopen)');
});

test('the author marker is display only: cards, rows and menus say You, and the stored title and slug are untouched', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  const stored = await service.store.get(id);
  const outline = buildBoardOutline(stored.html, stored.ledger);
  assert.equal(outline.items['item-50'].title, '[Chris] Decide the launch price', 'the stored title keeps its marker');
  assert.equal(outline.items['item-50'].display_title, 'Decide the launch price');
  assert.equal(outline.items['item-50'].mine, true);
  assert.equal(outline.items['item-49'].mine, false);
  assert.equal(outline.items['item-49'].display_title, 'Item 49 title');
  assert.match(stored.html, /\[Chris\] Decide the launch price/, 'board.html is not rewritten');
  assert.ok(stored.ledger.items['item-50'], 'the slug is unchanged');

  const rendered = (await service.store.render(id)).html;
  const card = /<article data-board-item="item-50"[\s\S]*?<\/article>/.exec(rendered)[0];
  assert.match(card, /orbit-board-card-title">Decide the launch price<span class="orbit-board-you">You<\/span>/);
  assert.doesNotMatch(card, /\[Chris\]/);
  assert.doesNotMatch(/<article data-board-item="item-49"[\s\S]*?<\/article>/.exec(rendered)[0], /orbit-board-you/);

  const view = await openWindow(service.base, id);
  t.after(view.close);
  await until(() => view.document.querySelector('.board-pane-frame'), 'the board document');
  view.document.querySelector('[data-pane-mode="checklist"]').click();
  await until(() => view.document.querySelector('.bc-row[data-bc-slug="item-50"]'), 'the checklist');
  const row = view.document.querySelector('.bc-row[data-bc-slug="item-50"]');
  assert.equal(row.querySelector('.bc-title-text').textContent, 'Decide the launch price');
  assert.equal(row.querySelector('.bc-you').textContent, 'You');
  assert.doesNotMatch(row.textContent, /\[Chris\]/);
  assert.equal(row.querySelector('.bc-verify').textContent, 'Confirm', 'Confirm still follows the marker');
  assert.equal(view.document.querySelector('.bc-row[data-bc-slug="item-49"] .bc-you'), null);
  assert.equal((await service.store.get(id)).ledger.items['item-50'].slug, 'item-50');
});

test('section headings say what is left, with the same copy in the document and the checklist', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  const stored = await service.store.get(id);
  const outline = buildBoardOutline(stored.html, stored.ledger);
  assert.deepEqual(outline.sections.map(section => section.count_copy), [
    'All 11 done',
    'All 11 done',
    'All 11 done',
    '2 waiting for your OK · 9 done',
    '8 waiting for your OK · 3 to do',
    '11 to do · 1 done',
  ]);
  assert.deepEqual(outline.sections[4].counts, { waiting: 8, todo: 3, done: 0 });
  const rendered = (await service.store.render(id)).html;
  for (const section of outline.sections) {
    assert.match(rendered, new RegExp(`<span class="orbit-board-section-count" data-board-section-count="${section.key}">${section.count_copy}</span></h2>`));
  }
  assert.equal(stored.html.includes('orbit-board-section-count'), false, 'the stored document is not rewritten');

  const view = await openWindow(service.base, id);
  t.after(view.close);
  await until(() => view.document.querySelector('.board-pane-frame'), 'the board document');
  view.document.querySelector('[data-pane-mode="checklist"]').click();
  await until(() => view.document.querySelector('.bc-section-count'), 'the checklist');
  assert.deepEqual([...view.document.querySelectorAll('.bc-section-count')].map(node => node.textContent), outline.sections.map(section => section.count_copy));
});

test('a row expands in place from a click on its own space; Confirm and the checkbox do not expand it', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  const view = await openWindow(service.base, id);
  t.after(view.close);
  await until(() => view.document.querySelector('.board-pane-frame'), 'the board document');
  view.document.querySelector('[data-pane-mode="checklist"]').click();
  await until(() => view.document.querySelector('.bc-row'), 'the checklist');
  view.document.querySelector('.bc-row[data-bc-slug="item-44"] .bc-row-main').click();
  await until(() => view.document.querySelector('.bc-row[data-bc-slug="item-44"] .bc-expand'), 'the row to expand');
  assert.deepEqual(storedUi(view, id).expanded, ['item-44'], 'the expanded rows are remembered');
  // Clicking inside the expanded content is not a toggle.
  view.document.querySelector('.bc-row[data-bc-slug="item-44"] .bc-expand .bc-detail-section').click();
  await settle(20);
  assert.ok(view.document.querySelector('.bc-row[data-bc-slug="item-44"] .bc-expand'));
  // Confirm acts and leaves the other row collapsed.
  view.document.querySelector('.bc-row[data-bc-slug="item-45"] .bc-verify').click();
  await until(() => !view.document.querySelector('.bc-row[data-bc-slug="item-45"]'), 'item-45 to be verified');
  assert.equal(view.document.querySelector('.bc-row[data-bc-slug="item-46"] .bc-expand'), null);
  assert.equal(view.document.querySelectorAll('.bc-expand').length, 1);
});

test('"Open in its own window" in the menu is the only route to an item\'s own page', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  const view = await openWindow(service.base, id);
  t.after(view.close);
  const opened = [];
  view.window.orbit = { boards: { open: (...args) => { opened.push(args); } } };
  const before = JSON.stringify((await service.store.get(id)).ledger.items);
  await until(() => view.document.querySelector('.board-pane-frame'), 'the board document');

  // Cards: nothing but the menu item reaches it, and the menu item reaches it without changing anything.
  const { doc } = await writeFrame(view, service.base, id);
  doc.querySelector('[data-board-item="item-44"] .orbit-board-card-title').click();
  doc.querySelector('[data-board-item="item-44"] .orbit-board-card-body').click();
  await settle(20);
  assert.deepEqual(opened, [], 'clicking a card never opens its page');
  doc.querySelector('[data-board-item="item-44"] [data-board-act="open-window"]').click();
  await settle(20);
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [[id, { standalone: true, slug: 'item-44' }]]);

  // Checklist: same.
  view.document.querySelector('[data-pane-mode="checklist"]').click();
  await until(() => view.document.querySelector('.bc-row'), 'the checklist');
  view.document.querySelector('.bc-row[data-bc-slug="item-46"] .bc-title').click();
  view.document.querySelector('.bc-row[data-bc-slug="item-46"] .bc-row-main').click();
  await settle(20);
  assert.equal(opened.length, 1, 'clicking a row never opens its page');
  assert.equal(view.document.querySelectorAll('a[href]').length, 0, 'the lists carry no links to an item page');
  assert.equal(view.document.querySelector('[data-bc-act="open-window"][data-bc-slug="item-46"]').textContent.trim(), 'Open in its own window');
  view.document.querySelector('[data-bc-act="open-window"][data-bc-slug="item-46"]').click();
  await settle(20);
  assert.deepEqual(JSON.parse(JSON.stringify(opened.at(-1))), [id, { standalone: true, slug: 'item-46' }]);
  assert.equal(JSON.stringify((await service.store.get(id)).ledger.items), before, 'opening an item changed nothing');
});

test('the panel opens a board on Cards and remembers its view per board', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  const panelSource = await readFile(join(process.cwd(), 'src', 'modules', 'boards-panel.js'), 'utf8');
  const checklistSource = await readFile(join(process.cwd(), 'src', 'modules', 'boards-checklist.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><html class="light"><body><div id="root" class="boards-panel"></div></body></html>', { runScripts: 'outside-only', url: `${service.base}/` });
  t.after(() => dom.window.close());
  const { window } = dom;
  const jar = browserFetch(service.base);
  window.fetch = (url, options) => jar(url, options);
  window.getActiveProjectForHighlight = () => 'orbit';
  window.eval(checklistSource);
  window.eval(panelSource);
  const root = window.document.getElementById('root');
  window.boardsPanel.init(root);
  await until(() => root.querySelector('[data-boards-action="open-board"]'), 'the board index');
  root.querySelector('[data-boards-action="open-board"]').click();
  await until(() => root.querySelector('#boards-frame'), 'the board');
  const main = root.querySelector('[data-boards-region="main"]');
  assert.equal(main.classList.contains('boards-mode-cards'), true);
  assert.equal(root.querySelector('.boards-card-folds').hidden, false, 'Expand all and Collapse all are in the header');
  root.querySelector('[data-boards-action="view"][data-mode="checklist"]').click();
  assert.equal(root.querySelector('.boards-card-folds').hidden, true);
  // Leave the board and come back: it reopens in the view they chose.
  root.querySelector('[data-boards-action="back-index"]').click();
  root.querySelector('[data-boards-action="open-board"]').click();
  await until(() => root.querySelector('#boards-frame'), 'the board again');
  assert.equal(root.querySelector('[data-boards-region="main"]').classList.contains('boards-mode-checklist'), true, 'the choice was remembered');
  assert.equal(JSON.parse(window.localStorage.getItem(uiKey(id))).mode, 'checklist');
  window.close();
});

test('an item shown on its own (in a row, or on its own page) is always open and the bare view hides the repeated header', async (t) => {
  const service = await startServer();
  t.after(service.stop);
  const id = await seedFixture(service.store);
  // item-1 is verified, so on the board it starts collapsed; shown on its own it must not be.
  const board = await (await fetch(`${service.base}/boards/${id}/render`)).text();
  assert.match(/<article data-board-item="item-1"[\s\S]*?<\/article>/.exec(board)[0], /<details class="orbit-board-card" data-board-default-open="false">/);
  const single = await (await fetch(`${service.base}/boards/${id}/items/item-1/render`)).text();
  assert.match(single, /<details open class="orbit-board-card"/);
  const bare = await (await fetch(`${service.base}/boards/${id}/items/item-1/render?bare=1`)).text();
  assert.match(bare, /<details open class="orbit-board-card"/);
  // The card's own stylesheet comes later in the document, so the hide rule has to win on weight.
  assert.match(bare, /\.orbit-board-card>\.orbit-board-card-header\{display:none!important\}/);
  assert.match(bare, /Body of item 1\./);
});

import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { BoardStore } from '../src/boards/store.js';

const author = {
  role: 'author',
  identity: { kind: 'author', id: 'board-author-6820', label: 'Board author' },
};
const human = {
  role: 'human',
  identity: { kind: 'human', id: 'human-6820', label: 'Chris' },
  classification_basis: 'browser-fetch-metadata:same-origin',
};

test('Pipeline Repair Board survives the complete sanitized ledger render path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-boards-reference-'));
  try {
    const html = await readFile(join(process.cwd(), 'tests', 'fixtures', 'orbit-pipeline-repair-board.html'), 'utf8');
    const store = new BoardStore({ boardsDir: join(root, 'boards') });
    const created = await store.create({ title: 'Orbit Pipeline Repair Board', project: 'orbit', html }, author);
    const rendered = await store.render(created.meta.id);
    assert.match(rendered.html, /class="board-shell"/);
    assert.match(rendered.html, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
    assert.match(rendered.html, /background: linear-gradient/);
    assert.match(rendered.html, /data-board-item="authority-ledger"[^>]*data-board-status="open"/);
    assert.match(rendered.html, /orbit-board-card-title">1\. Authority ledger/);
    assert.match(rendered.html, /orbit-board-state-chip/);
    assert.equal(rendered.iframe_sandbox, 'sandbox');
    assert.match(rendered.csp, /default-src 'none'/);
    assert.match(rendered.csp, /connect-src 'none'/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ledger paint is loud for unverified work and distinguishes person from agent assurance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-boards-panel-'));
  try {
    const store = new BoardStore({ boardsDir: join(root, 'boards') });
    const created = await store.create({
      title: 'Panel states',
      html: [
        '<article data-board-item="needs-review">Needs review</article>',
        '<article data-board-item="missing-proof">Missing proof</article>',
        '<article data-board-item="person-checked">Person checked</article>',
        '<article data-board-item="agent-checked">Agent checked</article>',
      ].join(''),
    }, author);

    await store.claim(created.meta.id, 'needs-review', { note: 'work report' }, author);
    await store.claim(created.meta.id, 'missing-proof', { commit: '2ac8bde75' }, author);
    await store.verify(created.meta.id, 'person-checked', {
      assertion: 'Reviewed in the Boards panel.',
      evidence: { human: 'Direct review' },
    }, human);
    await store.claim(created.meta.id, 'agent-checked', { note: 'work report' }, author);
    await store.verify(created.meta.id, 'agent-checked', {
      assertion: 'Independently reviewed.',
      evidence: { human: 'Direct review supplied for test setup' },
    }, {
      role: 'human',
      identity: { kind: 'author', id: 'agent-verifier-6820', label: 'Independent agent' },
      classification_basis: 'browser-fetch-metadata:same-origin',
    });

    const rendered = await store.render(created.meta.id);
    assert.match(rendered.html, />Needs verification<\/span>/);
    assert.match(rendered.html, /An agent reported this as finished\. Nobody has confirmed it yet\./);
    assert.match(rendered.html, />Couldn&#39;t verify yet<\/span>/);
    assert.match(rendered.html, /Commit 2ac8bde75 was provided, but Orbit couldn&#39;t find it on the project&#39;s main branch\./);
    assert.match(rendered.html, /orbit-board-item-verified-human/);
    assert.match(rendered.html, /orbit-board-item-verified-agent/);
    assert.match(rendered.html, /☑/);
    assert.match(rendered.html, /orbit-board-card-footer/);
    assert.doesNotMatch((await store.get(created.meta.id)).html, /orbit-board-state-chip/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Boards panel uses a scriptless iframe and direct ledger endpoints', async () => {
  const dashboard = await readFile(join(process.cwd(), 'src', 'dashboard.html'), 'utf8');
  const panelSource = await readFile(join(process.cwd(), 'src', 'modules', 'boards-panel.js'), 'utf8');
  assert.match(dashboard, /id="rp-btn-boards"[^>]*title="Boards"/);
  assert.match(dashboard, /modules\/boards-panel\.js/);
  assert.match(dashboard, /boards-panel\.css/);
  assert.match(panelSource, /sandbox="allow-same-origin"/);
  assert.doesNotMatch(panelSource, /allow-scripts/);
  // A click on a card folds it in place (a details element); nothing opens a separate item view.
  assert.match(panelSource, /bindCards\(frame, panelState\.ui/);
  assert.doesNotMatch(panelSource, /inspectorSlug|renderInspector|inspectorHtml/);
  assert.match(panelSource, /default-src 'none'/);
  assert.match(panelSource, /connect-src 'none'/);
  assert.match(panelSource, /method: 'PUT', body: JSON\.stringify\(\{ html \}\)/);
  assert.doesNotMatch(panelSource, /function render\(\)[\s\S]{0,250}panelState\.root\.innerHTML/);
});

test('panel opens on a cross-project index and item selection preserves the iframe document and scroll', async () => {
  const source = await readFile(join(process.cwd(), 'src', 'modules', 'boards-panel.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><body><div id="root" class="boards-panel"></div></body>', {
    runScripts: 'outside-only',
    url: 'http://localhost/',
  });
  const requests = [];
  const summaries = [
    { id: 'orbit-board', title: 'Orbit board', project: null, active: true, updated_at: '2026-08-31T12:00:00.000Z', item_counts: { open: 2 } },
    { id: 'cadenze-board', title: 'Provato Studio Production Build', project: 'cadenze', active: true, updated_at: '2026-08-31T11:00:00.000Z', item_counts: { claimed: 1 } },
  ];
  const board = {
    meta: { id: 'orbit-board', title: 'Orbit board', project: null, active: true, updated_at: '2026-08-31T12:00:00.000Z' },
    html: '<article data-board-item="first">First</article><article data-board-item="second">Second</article>',
    ledger: {
      history: [
        { action: 'item-claimed', at: '2026-08-31T10:00:00.000Z', identity: { label: 'Build agent' }, details: { slug: 'first' } },
        { action: 'item-verified', at: '2026-08-31T11:00:00.000Z', identity: { label: 'Reviewer' }, details: { slug: 'first' } },
      ],
      items: {
        first: { slug: 'first', status: 'open', document_order: 0, history: [] },
        second: { slug: 'second', status: 'open', document_order: 1, history: [] },
      },
    },
  };
  const response = data => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => data,
    text: async () => JSON.stringify(data),
  });
  dom.window.getActiveProjectForHighlight = () => 'orbit';
  dom.window.fetch = async (url) => {
    requests.push(String(url));
    if (url === '/boards') return response(summaries);
    if (url === '/boards/archive') return response([{ ...summaries[1], id: 'archived-board', title: 'Archived board', archived: true, active: false, deleted_at: '2026-08-30T12:00:00.000Z' }]);
    if (url === '/boards/orbit-board') return response(board);
    throw new Error(`Unexpected request: ${url}`);
  };
  // The panel renders its checklist through the shared module, exactly as the dashboard loads it.
  dom.window.eval(await readFile(join(process.cwd(), 'src', 'modules', 'boards-checklist.js'), 'utf8'));
  dom.window.eval(source);
  const root = dom.window.document.getElementById('root');
  dom.window.boardsPanel.init(root);
  const settle = async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  await settle();

  assert.match(root.textContent, /Orbit board/);
  assert.match(root.textContent, /Provato Studio Production Build/);
  assert.match(root.textContent, /Archive/);
  assert.match(root.textContent, /Archived board/);

  root.querySelector('[data-board-id="orbit-board"] [data-boards-action="open-board"]').click();
  await settle();
  const frame = root.querySelector('#boards-frame');
  assert.ok(frame);
  frame.contentDocument.open();
  frame.contentDocument.write('<!doctype html><html><body><article data-board-item="first">First</article></body></html>');
  frame.contentDocument.close();
  frame.contentDocument.documentElement.scrollTop = 73;
  const detailRequestsBefore = requests.length;
  root.querySelector('[data-slug="second"]').click();
  const frameAfter = root.querySelector('#boards-frame');
  assert.equal(frameAfter, frame);
  assert.equal(frameAfter.contentDocument.documentElement.scrollTop, 73);
  assert.equal(requests.length, detailRequestsBefore);
  assert.equal(requests.filter(url => /\/render(?:\?|$)/.test(url)).length, 0);
  // Clicking an item expands it in place: the same list, the same iframe, no new page.
  assert.ok(root.querySelector('[data-bc-expand="second"]'), 'the row expanded under itself');
  assert.equal(root.querySelector('[aria-label="Board item inspector"]'), null);
  assert.equal(root.querySelector('.bc-row[data-bc-slug="first"] [data-bc-expand]'), null, 'other rows stay collapsed');

  root.querySelector('[data-boards-action="history"]').click();
  assert.match(root.textContent, /Agent report received/);
  assert.match(root.textContent, /Verification recorded/);
  assert.ok(root.textContent.indexOf('Agent report received') < root.textContent.indexOf('Verification recorded'));

  root.querySelector('[data-scope="smart"]').click();
  assert.match(root.textContent, /1 board hidden by the smart filter/);
  assert.doesNotMatch(root.textContent, /Provato Studio Production Build/);
  root.querySelector('[data-boards-action="clear-filter"]').click();
  assert.match(root.textContent, /Provato Studio Production Build/);
});

test('panel vocabulary and counts follow the Boards specification', async () => {
  const source = await readFile(join(process.cwd(), 'src', 'modules', 'boards-panel.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
  dom.window.eval(source);
  const { itemView, countsCopy } = dom.window.boardsPanel;
  assert.deepEqual({ ...itemView({ status: 'shipped', verification: { identity: { kind: 'human' } } }) }, {
    label: 'Verified', className: 'verified-person',
  });
  assert.equal(itemView({ status: 'claimed', evidence_status: 'resolved' }).label, 'Needs verification');
  assert.equal(itemView({ status: 'claimed', evidence_status: 'unresolved' }).label, "Couldn't verify yet");
  assert.equal(countsCopy([
    ...Array.from({ length: 11 }, () => ({ status: 'shipped' })),
    ...Array.from({ length: 4 }, () => ({ status: 'claimed' })),
    ...Array.from({ length: 4 }, () => ({ status: 'open' })),
  ]), '11 verified - 4 need verification - 4 open');
});

test('index board controls are sibling buttons, refresh both lists, and never open the board', async () => {
  const source = await readFile(join(process.cwd(), 'src', 'modules', 'boards-panel.js'), 'utf8');
  const dom = new JSDOM('<!doctype html><body><div id="root" class="boards-panel"></div></body>', {
    runScripts: 'outside-only', url: 'http://localhost/',
  });
  const activeBoard = { id: 'active-board', title: 'Active board', project: 'orbit', active: true, updated_at: '2026-09-01T00:00:00.000Z', item_counts: {} };
  const candidate = { id: 'candidate-board', title: 'Candidate board', project: 'orbit', active: false, updated_at: '2026-09-01T00:00:00.000Z', item_counts: {} };
  const boards = [activeBoard, candidate];
  const archived = [];
  const requests = [];
  const response = data => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => data, text: async () => JSON.stringify(data) });
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); await new Promise(resolve => setTimeout(resolve, 0)); };
  const boardDetail = id => ({ meta: { ...boards.find(board => board.id === id) || archived.find(board => board.id === id) }, html: '', ledger: { items: {}, history: [] } });
  const confirms = [];
  dom.window.confirm = message => { confirms.push(message); return true; };
  dom.window.fetch = async (url, options = {}) => {
    const path = String(url);
    requests.push(`${options.method || 'GET'} ${path}`);
    if (path === '/boards/acceptance') {
      const target = JSON.parse(options.body);
      return response({ acceptance: `accepted-${target.method}-${target.path}` });
    }
    if (options.method && options.method !== 'GET') {
      assert.match(options.headers['X-Orbit-Board-Acceptance'], /^accepted-/);
    }
    if (path === '/boards') return response(boards);
    if (path === '/boards/archive') return response(archived);
    if (path === '/boards/candidate-board' && options.method === 'DELETE') {
      boards.splice(boards.indexOf(candidate), 1);
      archived.push({ ...candidate, archived: true, deleted_at: '2026-09-01T01:00:00.000Z' });
      return response({ ok: true });
    }
    if (path === '/boards/candidate-board' || path === '/boards/active-board') return response(boardDetail(path.split('/').pop()));
    if (path === '/boards/candidate-board/activate') {
      activeBoard.active = false;
      candidate.active = true;
      return response({ ok: true });
    }
    if (path === '/boards/candidate-board/meta') {
      const payload = JSON.parse(options.body);
      candidate.title = payload.title;
      candidate.project = payload.project;
      return response({ ok: true });
    }
    if (path === '/boards/candidate-board/restore') {
      boards.push({ ...archived.pop(), archived: false, active: false });
      return response({ ok: true });
    }
    throw new Error(`Unexpected request: ${options.method || 'GET'} ${path}`);
  };
  dom.window.eval(source);
  const root = dom.window.document.getElementById('root');
  dom.window.boardsPanel.init(root);
  await settle();

  const candidateRow = root.querySelector('.boards-index-row[data-board-id="candidate-board"]');
  assert.ok(candidateRow);
  assert.equal(candidateRow.querySelectorAll(':scope > button').length, 1);
  assert.equal(candidateRow.querySelector('[data-boards-action="open-board"]').parentElement, candidateRow);
  assert.equal(candidateRow.querySelector('[data-boards-action="index-activate"]').parentElement, candidateRow.querySelector('.boards-index-actions'));
  assert.ok([...candidateRow.querySelectorAll('button')].every(button => button.type === 'button'));
  assert.equal(root.querySelector('[data-board-id="active-board"] [data-boards-action="index-activate"]').disabled, true);

  requests.length = 0;
  candidateRow.querySelector('[data-boards-action="index-activate"]').click();
  await settle();
  assert.equal(root.querySelector('#boards-frame'), null);
  assert.match(root.textContent, /Active board/);
  assert.deepEqual(requests, ['POST /boards/acceptance', 'POST /boards/candidate-board/activate', 'GET /boards', 'GET /boards/archive']);

  requests.length = 0;
  root.querySelector('[data-board-id="candidate-board"] [data-boards-action="index-organize"]').click();
  await settle();
  assert.equal(root.querySelector('#boards-frame'), null);
  assert.ok(root.querySelector('#boards-meta-title'));
  root.querySelector('#boards-meta-title').value = 'Renamed board';
  root.querySelector('#boards-meta-project').value = 'cadenze';
  root.querySelector('[data-boards-action="save-organize"]').click();
  await settle();
  assert.match(root.textContent, /Renamed board/);
  assert.ok(requests.includes('PATCH /boards/candidate-board/meta'));
  assert.ok(requests.includes('GET /boards'));
  assert.ok(requests.includes('GET /boards/archive'));

  requests.length = 0;
  root.querySelector('[data-board-id="candidate-board"] [data-boards-action="index-delete"]').click();
  await settle();
  assert.equal(root.querySelector('#boards-frame'), null);
  assert.match(root.textContent, /Archive/);
  assert.match(root.textContent, /Renamed board/);
  assert.deepEqual(confirms, ['Move this board to Archive? You can restore it later from Archive.']);
  assert.deepEqual(requests, ['POST /boards/acceptance', 'DELETE /boards/candidate-board', 'GET /boards', 'GET /boards/archive']);

  requests.length = 0;
  root.querySelector('[data-boards-action="restore"][data-board-id="candidate-board"]').click();
  await settle();
  assert.match(root.textContent, /Renamed board/);
  assert.deepEqual(requests, ['POST /boards/acceptance', 'POST /boards/candidate-board/restore', 'GET /boards', 'GET /boards/archive']);
});

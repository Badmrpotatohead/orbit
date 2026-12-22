// Run diaries are one workspace with a run-tab strip (#7673).
//
// Before this, /projects/:slug/diary rendered one diaryWrapperHtml per run. The
// injected "Back to diaries" toolbar link navigated the INNER agent-diary frame
// into another wrapper, and every further click nested another wrapper, header,
// iframe and feedback composer inside the existing frame.
//
// These tests pin the replacement contract:
//   - one wrapper / one composer / one agent frame at every depth,
//   - tabs switch the active run without adding another wrapper,
//   - feedback, export, URL and liveness all retarget the selected run,
//   - diary links inside framed content can only navigate the top-level document,
//   - share sessions keep their single-run, composer-free view.

import assert from 'node:assert/strict';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import express from 'express';
import { JSDOM, VirtualConsole } from 'jsdom';
import { formatRunDiaryFeedback, mountRunDiaryRoutes } from '../src/routes/run-diary.js';
import { createDiaryShareStore } from '../src/diary-share-store.js';

const fixtureRoot = resolve('tests/.tmp-run-diary-tabs');
const shareStorePath = join(fixtureRoot, 'diary-shares.json');

const RUN_A = 'diaries/run-a.html';
const RUN_B = 'diaries/run-b.html';
const RUN_C = 'diaries/run-c.html';

function createFixture() {
  rmSync(fixtureRoot, { recursive: true, force: true });
  const diaries = join(fixtureRoot, 'diaries');
  mkdirSync(diaries, { recursive: true });
  writeFileSync(join(diaries, 'run-a.html'), '<!doctype html><html><body><h2>2026-07-11T09:00:00Z — Run A</h2><p>Alpha entry.</p><a href="/projects/demo/diary?file=diaries%2Frun-c.html">Go to C</a><a href="https://example.com/report">External</a></body></html>');
  writeFileSync(join(diaries, 'run-b.html'), '<!doctype html><html><body><h2>2026-07-11T08:00:00Z — Run B</h2><p>Bravo entry.</p></body></html>');
  writeFileSync(join(diaries, 'run-c.html'), '<!doctype html><html><body><h2>2026-07-11T07:00:00Z — Run C</h2><p>Charlie entry.</p></body></html>');
  writeFileSync(join(diaries, 'feedback.md'), [
    '# Feedback channel — run run-a',
    '',
    formatRunDiaryFeedback({ text: 'A-only directive.', kind: 'directive', author: 'chris', timestamp: '2026-07-11T09:10:00Z' }),
    '# Feedback channel — run run-b',
    '',
    formatRunDiaryFeedback({ text: 'B-only directive.', kind: 'directive', author: 'chris', timestamp: '2026-07-11T08:10:00Z' }),
    '# Feedback channel — run run-c',
    '',
    formatRunDiaryFeedback({ text: 'C-only directive.', kind: 'directive', author: 'chris', timestamp: '2026-07-11T07:10:00Z' }),
  ].join('\n'));
  const now = Date.now();
  utimesSync(join(diaries, 'run-a.html'), new Date(now - 60_000), new Date(now - 60_000));
  utimesSync(join(diaries, 'run-b.html'), new Date(now - 120_000), new Date(now - 120_000));
  utimesSync(join(diaries, 'run-c.html'), new Date(now - 180_000), new Date(now - 180_000));
}

// run-b is genuinely live so the tab strip must surface a real per-run status.
const runStatus = (_slug, run) => (run?.runId === 'run-b' ? { status: 'running', live: true } : { status: 'completed', live: false });

async function withApp(projects, callback, options = {}) {
  const app = express();
  app.use(express.json());
  if (options.shareStore) {
    mountRunDiaryRoutes({
      app,
      getProjects: () => projects,
      getRunStatus: runStatus,
      requireReadAccess: options.requireReadAccess,
      shareStore: options.shareStore,
      shareBaseUrl: () => 'https://demo.orbit.example',
    });
  } else {
    mountRunDiaryRoutes({ app, getProjects: () => projects, getRunStatus: runStatus });
  }
  const server = createServer(app);
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  try {
    await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolveClose, reject) => server.close((error) => (error ? reject(error) : resolveClose())));
  }
}

function project() {
  return { demo: { path: fixtureRoot, diaryPath: 'diaries' } };
}

function quietConsole() {
  return new VirtualConsole();
}

// Mirrors the wrapper's own selectors so the assertions read as the contract.
function workspaceCounts(document) {
  return {
    wrappers: document.querySelectorAll('[data-diary-workspace]').length,
    composers: document.querySelectorAll('#feedback-form').length,
    frames: document.querySelectorAll('#agent-diary').length,
    iframes: document.querySelectorAll('iframe').length,
  };
}

async function flush(dom) {
  await new Promise((resolveTick) => dom.window.setTimeout(resolveTick, 0));
  await new Promise((resolveTick) => dom.window.setTimeout(resolveTick, 0));
}

test('route renders one tab strip for every run with the selected run distinct', async () => {
  createFixture();
  await withApp(project(), async (base) => {
    const response = await fetch(`${base}/projects/demo/diary?file=${encodeURIComponent(RUN_A)}`);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /id="orbit-diary-tabs" role="tablist" aria-label="Run diaries"/);
    assert.match(html, /role="tabpanel"[^>]*data-diary-workspace="1"/);

    const dom = new JSDOM(html, { url: `${base}/projects/demo/diary?file=${encodeURIComponent(RUN_A)}` });
    const { document } = dom.window;
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
    assert.equal(tabs.length, 3);
    assert.deepEqual(tabs.map((tab) => tab.getAttribute('data-query-file')), [RUN_A, RUN_B, RUN_C]);
    const active = tabs.filter((tab) => tab.getAttribute('aria-selected') === 'true');
    assert.equal(active.length, 1);
    assert.equal(active[0].getAttribute('data-query-file'), RUN_A);
    assert.equal(active[0].tabIndex, 0);
    assert.ok(tabs.filter((tab) => tab !== active[0]).every((tab) => tab.tabIndex === -1));
    assert.equal(document.getElementById('orbit-diary-panel').getAttribute('aria-labelledby'), active[0].id);
    assert.match(tabs[1].querySelector('.diary-tab-status').textContent, /Running/);
    assert.match(tabs[2].querySelector('.diary-tab-status').textContent, /Completed/);
    assert.equal(workspaceCounts(document).frames, 1);
    assert.equal(workspaceCounts(document).composers, 1);
    dom.window.close();
  });
});

test('a single-file diary and a share session render no tab strip', async () => {
  createFixture();
  writeFileSync(join(fixtureRoot, 'single.html'), '<!doctype html><html><body>Single run.</body></html>');
  await withApp({ demo: { path: fixtureRoot, diaryPath: 'single.html' } }, async (base) => {
    const html = await (await fetch(`${base}/projects/demo/diary`)).text();
    const dom = new JSDOM(html);
    assert.equal(dom.window.document.getElementById('orbit-diary-tabs'), null);
    assert.equal(dom.window.document.querySelectorAll('[role="tab"]').length, 0);
    assert.match(html, /id="feedback-form"/);
    dom.window.close();
  });
});

test('agent diary frames render no composer and force diary links to the top level', async () => {
  createFixture();
  await withApp(project(), async (base) => {
    const agent = await fetch(`${base}/projects/demo/diary/agent?file=${encodeURIComponent(RUN_A)}`);
    const html = await agent.text();
    assert.equal(agent.status, 200);

    const dom = new JSDOM(html, { url: `${base}/projects/demo/diary/agent?file=${encodeURIComponent(RUN_A)}` });
    const { document } = dom.window;
    assert.equal(document.querySelector('#feedback-form'), null);
    assert.equal(document.querySelector('iframe'), null);
    const back = Array.from(document.querySelectorAll('a')).find((anchor) => anchor.textContent.trim() === 'Back to diaries');
    assert.equal(back.getAttribute('target'), '_top');
    const savePdf = Array.from(document.querySelectorAll('a')).find((anchor) => anchor.textContent.trim() === 'Save PDF');
    assert.equal(savePdf.getAttribute('target'), '_blank');
    const innerDiaryLink = Array.from(document.querySelectorAll('a')).find((anchor) => anchor.textContent.trim() === 'Go to C');
    assert.equal(innerDiaryLink.getAttribute('target'), '_top');
    const external = Array.from(document.querySelectorAll('a')).find((anchor) => anchor.textContent.trim() === 'External');
    assert.equal(external.getAttribute('target'), null);
    // The client guard is what stops dynamically inserted diary links too.
    assert.match(html, /closest\('a\[href\]'\)/);
    dom.window.close();
  });
});

test('clicking a diary link inside the agent frame is intercepted instead of navigating the frame', async () => {
  createFixture();
  await withApp(project(), async (base) => {
    const html = await (await fetch(`${base}/projects/demo/diary/agent?file=${encodeURIComponent(RUN_A)}`)).text();
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      url: `${base}/projects/demo/diary/agent?file=${encodeURIComponent(RUN_A)}`,
      virtualConsole: quietConsole(),
    });
    const { document, MouseEvent } = dom.window;
    const back = Array.from(document.querySelectorAll('a')).find((anchor) => anchor.textContent.trim() === 'Back to diaries');
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    back.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true, 'a framed diary link must never navigate the agent frame itself');
    dom.window.close();
  });
});

test('switching A to B to C keeps one workspace and retargets feedback, export, URL and frame', async () => {
  createFixture();
  await withApp(project(), async (base) => {
    const url = `${base}/projects/demo/diary?file=${encodeURIComponent(RUN_A)}`;
    const html = await (await fetch(url)).text();
    const calls = [];
    const exports = [];
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      url,
      virtualConsole: quietConsole(),
      beforeParse(window) {
        window.fetch = (input, init = {}) => {
          calls.push({ url: String(input), method: init.method || 'GET' });
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ entries: [] }) });
        };
        window.orbit = { diary: { exportPdf: async (params) => { exports.push(params); return { filePath: 'out.pdf' }; } } };
      },
    });
    const { document } = dom.window;
    const frame = document.getElementById('agent-diary');
    const tabB = document.querySelector(`[role="tab"][data-query-file="${RUN_B}"]`);
    const tabC = document.querySelector(`[role="tab"][data-query-file="${RUN_C}"]`);

    tabB.click();
    await flush(dom);
    assert.equal(workspaceCounts(document).wrappers, 1);
    assert.equal(workspaceCounts(document).composers, 1);
    assert.equal(workspaceCounts(document).frames, 1);
    assert.equal(tabB.getAttribute('aria-selected'), 'true');
    assert.equal(frame.getAttribute('src'), `/projects/demo/diary/agent?file=${encodeURIComponent(RUN_B)}`);
    assert.equal(calls.at(-1).url, `/projects/demo/diary/feedback?file=${encodeURIComponent(RUN_B)}`);

    tabC.click();
    await flush(dom);
    assert.equal(workspaceCounts(document).wrappers, 1);
    assert.equal(workspaceCounts(document).composers, 1);
    assert.equal(workspaceCounts(document).frames, 1);
    assert.equal(workspaceCounts(document).iframes, 1);

    const activeTabs = Array.from(document.querySelectorAll('[role="tab"]')).filter((tab) => tab.getAttribute('aria-selected') === 'true');
    assert.deepEqual(activeTabs.map((tab) => tab.getAttribute('data-query-file')), [RUN_C]);
    assert.equal(document.getElementById('orbit-diary-panel').getAttribute('aria-labelledby'), activeTabs[0].id);
    assert.equal(frame.getAttribute('src'), `/projects/demo/diary/agent?file=${encodeURIComponent(RUN_C)}`);
    assert.equal(document.getElementById('diary-run-label').textContent, 'run-c.html');
    assert.match(document.getElementById('diary-run-updated').getAttribute('datetime'), /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(dom.window.location.search, `?file=${encodeURIComponent(RUN_C)}`);
    assert.equal(calls.at(-1).method, 'GET');
    assert.equal(calls.at(-1).url, `/projects/demo/diary/feedback?file=${encodeURIComponent(RUN_C)}`);

    document.getElementById('feedback-text').value = 'C-only note';
    document.getElementById('feedback-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await flush(dom);
    const submitted = calls.filter((call) => call.method === 'POST');
    assert.equal(submitted.length, 1, 'the composer owns exactly one submit');
    assert.equal(submitted[0].url, `/projects/demo/diary/feedback?file=${encodeURIComponent(RUN_C)}`);

    document.getElementById('export-pdf').click();
    await flush(dom);
    assert.equal(exports.at(-1).selectedFile, RUN_C);
    assert.equal(exports.at(-1).diaryFileBase, 'run-c');

    // The agent document for C streams C, never a previously selected run.
    const agentC = await (await fetch(`${base}/projects/demo/diary/agent?file=${encodeURIComponent(RUN_C)}`)).text();
    assert.match(agentC, /"streamUrl":"\/projects\/demo\/diary\/stream\?file=diaries%2Frun-c\.html"/);
    assert.match(agentC, /"runId":"run-c"/);
    dom.window.close();
  });
});

test('repeated switching never grows iframe depth or composer count', async () => {
  createFixture();
  await withApp(project(), async (base) => {
    const url = `${base}/projects/demo/diary?file=${encodeURIComponent(RUN_A)}`;
    const html = await (await fetch(url)).text();
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      url,
      virtualConsole: quietConsole(),
      beforeParse(window) {
        window.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ entries: [] }) });
      },
    });
    const { document } = dom.window;
    const order = [RUN_B, RUN_C, RUN_A, RUN_C, RUN_B, RUN_C];
    for (const queryFile of order) {
      document.querySelector(`[role="tab"][data-query-file="${queryFile}"]`).click();
      await flush(dom);
      assert.deepEqual(workspaceCounts(document), { wrappers: 1, composers: 1, frames: 1, iframes: 1 });
    }
    assert.equal(document.getElementById('agent-diary').getAttribute('src'), `/projects/demo/diary/agent?file=${encodeURIComponent(RUN_C)}`);
    dom.window.close();
  });
});

test('keyboard focus and selection stay accessible across tabs', async () => {
  createFixture();
  await withApp(project(), async (base) => {
    const url = `${base}/projects/demo/diary?file=${encodeURIComponent(RUN_A)}`;
    const html = await (await fetch(url)).text();
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      url,
      virtualConsole: quietConsole(),
      beforeParse(window) {
        window.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ entries: [] }) });
      },
    });
    const { document, KeyboardEvent } = dom.window;
    const tabsRoot = document.getElementById('orbit-diary-tabs');
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
    tabs[0].focus();
    assert.equal(document.activeElement, tabs[0]);

    const press = (key) => tabsRoot.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

    press('ArrowRight');
    await flush(dom);
    assert.equal(document.activeElement, tabs[1]);
    assert.equal(tabs[1].getAttribute('aria-selected'), 'true');
    assert.equal(document.getElementById('agent-diary').getAttribute('src'), `/projects/demo/diary/agent?file=${encodeURIComponent(RUN_B)}`);

    press('End');
    await flush(dom);
    assert.equal(document.activeElement, tabs[2]);
    assert.equal(tabs[2].getAttribute('aria-selected'), 'true');

    press('Home');
    await flush(dom);
    assert.equal(document.activeElement, tabs[0]);
    assert.equal(tabs[0].getAttribute('aria-selected'), 'true');

    press('ArrowLeft');
    await flush(dom);
    assert.equal(document.activeElement, tabs[2], 'ArrowLeft wraps to the last tab');
    dom.window.close();
  });
});

test('liveness status from a replaced frame never leaks into the selected run', async () => {
  createFixture();
  await withApp(project(), async (base) => {
    const url = `${base}/projects/demo/diary?file=${encodeURIComponent(RUN_A)}`;
    const html = await (await fetch(url)).text();
    const calls = [];
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      url,
      virtualConsole: quietConsole(),
      beforeParse(window) {
        window.fetch = (input) => {
          calls.push(String(input));
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ entries: [] }) });
        };
      },
    });
    const { document, MessageEvent } = dom.window;
    const frame = document.getElementById('agent-diary');
    document.querySelector(`[role="tab"][data-query-file="${RUN_C}"]`).click();
    await flush(dom);
    const baseline = calls.length;

    const post = (run, status) => dom.window.dispatchEvent(new MessageEvent('message', {
      origin: dom.window.location.origin,
      source: frame.contentWindow,
      data: { type: 'orbit-diary:status', payload: { status, running: false, run } },
    }));

    post('run-b', 'changed');
    await flush(dom);
    assert.equal(calls.length, baseline, 'run-b status must not drive run-c feedback or liveness');

    post('run-c', 'changed');
    await flush(dom);
    assert.equal(calls.at(-1), `/projects/demo/diary/feedback?file=${encodeURIComponent(RUN_C)}`);
    dom.window.close();
  });
});

test('inline scripts in the wrapper and agent documents parse cleanly', async () => {
  createFixture();
  await withApp(project(), async (base) => {
    const docs = await Promise.all([
      fetch(`${base}/projects/demo/diary?file=${encodeURIComponent(RUN_A)}`).then((res) => res.text()),
      fetch(`${base}/projects/demo/diary/agent?file=${encodeURIComponent(RUN_A)}`).then((res) => res.text()),
    ]);
    for (const html of docs) {
      const dom = new JSDOM(html);
      const scripts = Array.from(dom.window.document.querySelectorAll('script:not([src])'));
      assert.ok(scripts.length > 0, 'documents must carry their inline behavior');
      for (const script of scripts) {
        assert.doesNotThrow(() => new vm.Script(script.textContent), 'inline script must parse');
      }
      dom.window.close();
    }
  });
});

test('legacy diaries keep their label in the tab strip', async () => {
  createFixture();
  writeFileSync(join(fixtureRoot, 'legacy.html'), '<!doctype html><html><body>Run #1 history.</body></html>');
  const projects = { demo: { path: fixtureRoot, diaryPath: 'diaries', diaryLegacyPaths: ['legacy.html'] } };
  await withApp(projects, async (base) => {
    const html = await (await fetch(`${base}/projects/demo/diary?file=legacy.html`)).text();
    assert.match(html, /data-query-file="legacy\.html"/);
    assert.match(html, /Run #1 history/);
    assert.match(html, /aria-selected="true"[^>]*data-query-file="legacy\.html"|data-query-file="legacy\.html"[^>]*aria-selected="true"/);
  });
});

// ── Share sessions stay single-run and composer-free ─────────────────────────

function shareAwareAuth(store) {
  return (req, res, next) => {
    if (req.headers['x-test-auth'] === 'full') { req.diaryFullAuth = true; return next(); }
    const raw = req.headers.cookie || '';
    const sessions = [];
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx < 0) continue;
      const name = part.slice(0, idx).trim();
      let value = part.slice(idx + 1).trim();
      try { value = decodeURIComponent(value); } catch { /* keep raw */ }
      if (!name.startsWith('orbit-dshare-')) continue;
      const rec = store.get(value);
      if (rec && rec.slug === req.params.slug && store.isValid(rec)) sessions.push({ tokenId: rec.tokenId, runId: rec.runId });
    }
    if (sessions.length) { req.diaryShareSessions = sessions; return next(); }
    res.status(401).type('text').send('login');
  };
}

function shareCookieHeader(setCookie) {
  const first = String(setCookie || '').split(/,(?=[^;]+=)/).find((cookie) => cookie.trim().startsWith('orbit-dshare-'));
  return first ? first.split(';')[0].trim() : null;
}

test('a read-only share exposes only its authorized run and renders no composer or tabs', async () => {
  createFixture();
  const store = createDiaryShareStore({ filePath: shareStorePath });
  await withApp(project(), async (base) => {
    const mint = await (await fetch(`${base}/projects/demo/diary/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-auth': 'full' },
      body: JSON.stringify({ runId: 'run-a' }),
    })).json();
    const consume = await fetch(`${base}/projects/demo/diary/s/${mint.tokenId}`, { redirect: 'manual' });
    const cookie = shareCookieHeader(consume.headers.get('set-cookie'));

    const response = await fetch(`${base}${consume.headers.get('location')}`, { headers: { cookie } });
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /view this diary run until you revoke it/);
    const dom = new JSDOM(html);
    assert.equal(dom.window.document.getElementById('feedback-form'), null);
    assert.equal(dom.window.document.getElementById('orbit-diary-tabs'), null);
    assert.equal(dom.window.document.querySelectorAll('[role="tab"]').length, 0);
    dom.window.close();
    assert.doesNotMatch(html, /run-b\.html/);
    assert.doesNotMatch(html, /run-c\.html/);
    assert.match(html, /diary\/agent\?file=diaries%2Frun-a\.html"/);

    // Even a hand-crafted ?file cannot move the share off its token's run.
    const forced = await fetch(`${base}/projects/demo/diary?file=${encodeURIComponent(RUN_C)}`, { headers: { cookie } });
    const forcedHtml = await forced.text();
    assert.equal(forced.status, 200);
    assert.doesNotMatch(forcedHtml, /run-c\.html/);
    const forcedDom = new JSDOM(forcedHtml);
    assert.equal(forcedDom.window.document.getElementById('orbit-diary-tabs'), null);
    assert.equal(forcedDom.window.document.getElementById('feedback-form'), null);
    forcedDom.window.close();
  }, { shareStore: store, requireReadAccess: shareAwareAuth(store) });
});

test.after(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

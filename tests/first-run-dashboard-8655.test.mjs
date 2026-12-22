// #8655 — the first-run dashboard shell stays calm, small and attributable to
// the current setup session. Existing profiles retain the ordinary dashboard.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const moduleSource = readFileSync(new URL('../src/modules/first-run-dashboard.js', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function decision(show, status = null, reason = show ? 'first-sign-in' : 'already-finished') {
  return { show, status, reason, projectCount: show ? 0 : 1 };
}

function fixture(initialDecision) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <div id="coord-mode-switcher"><button id="coord-mode-btn-mc">Mission Control</button><button id="coord-mode-btn-sessions">Sessions</button><button id="coord-mode-btn-ledger">Ledger</button></div>
    <button id="apollo-pill-btn">Apollo</button><button id="needs-you-nav">Needs You</button><span id="notification-unread-badge">3</span>
    <main class="canvas-zone"><div class="canvas-watermark">watermark</div></main>
  </body></html>`, { runScripts: 'outside-only', url: 'http://127.0.0.1:4853/' });
  const { window } = dom;
  let current = initialDecision;
  let ready = true;
  let opens = 0;
  window.__ORBIT_FIRST_RUN_DASHBOARD_NO_AUTO_INIT__ = true;
  window.state = { serverState: 'online', statuses: [{ slug: 'my-app', name: 'My App' }] };
  window.orbitFirstRunSetup = {
    _state: { selectedProject: 'my-app' },
    maybeAutoOpen: async () => { opens += 1; return true; },
  };
  window.fetch = async (url) => {
    if (!ready) throw new Error('server starting');
    if (url === '/api/onboarding/install-qubic') return { ok: true, json: async () => ({ success: true }) };
    return { ok: true, json: async () => ({ decision: current }) };
  };
  window.eval(moduleSource);
  return {
    dom, window,
    api: window[window.Symbol.for('orbit.first-run-dashboard')],
    opens: () => opens,
    setDecision(value) { current = value; },
    setReady(value) { ready = value; },
  };
}

test('active first run limits chrome to Mission Control and Ledger and opens setup directly', async () => {
  const f = fixture(decision(true, null));
  await f.api.init();
  assert.equal(f.api.isActive(), true);
  assert.ok(f.window.document.body.classList.contains('orbit-first-run-setup-active'));
  assert.equal(f.opens(), 1);
  const css = f.window.document.getElementById('first-run-dashboard-style').textContent;
  assert.match(css, /:not\(#coord-mode-btn-mc\):not\(#coord-mode-btn-ledger\)/);
  assert.match(css, /#apollo-pill-btn/);
  assert.match(css, /#needs-you-nav/);
  assert.match(css, /#notification-unread-badge/);
  assert.match(css, /#orbit-stale-data-indicator/);
  assert.match(css, /#server-reconnecting-overlay/);
  f.api._stop();
  f.dom.window.close();
});

test('a first-run server outage gets one calm Starting Orbit state', async () => {
  const f = fixture(decision(true, 'started', 'in-progress'));
  await f.api.init();
  f.setReady(false);
  await f.api.readDecision();
  const starting = f.window.document.getElementById('first-run-dashboard-starting');
  assert.ok(starting);
  assert.match(starting.textContent, /Starting Orbit…/);
  assert.doesNotMatch(starting.innerHTML, /spinner|progress_activity|animation/i);
  f.api._stop();
  f.dom.window.close();
});

test('Done restores the normal shell and replaces the watermark with one project next step', async () => {
  const f = fixture(decision(true, 'started', 'in-progress'));
  await f.api.init();
  f.setDecision(decision(false, 'finished'));
  await f.api.readDecision();
  await new Promise(setImmediate);
  assert.equal(f.api.isActive(), false);
  assert.ok(!f.window.document.body.classList.contains('orbit-first-run-setup-active'));
  const card = f.window.document.getElementById('first-run-mission-next-step');
  assert.ok(card);
  assert.match(card.textContent, /Play a round of Qubic/);
  assert.ok(card.querySelector('iframe[src="/qubic-preview"]'));
  assert.equal(f.window.orbitFirstRunSetup._state.selectedProject, 'my-app');
  assert.ok(f.window.document.body.classList.contains('orbit-first-run-next-step'));
  f.api._stop();
  f.dom.window.close();
});

test('an existing finished profile receives no first-run shell changes', async () => {
  const f = fixture(decision(false, 'finished'));
  await f.api.init();
  assert.equal(f.api.isActive(), false);
  assert.equal(f.opens(), 0);
  assert.ok(!f.window.document.body.classList.contains('orbit-first-run-setup-active'));
  assert.equal(f.window.document.getElementById('first-run-mission-next-step'), null);
  f.api._stop();
  f.dom.window.close();
});

test('first-run images use the packaged onboarding asset and signed-in credits cannot say Sign in', () => {
  assert.equal((dashboardSource.match(/src="\/assets\/onboarding\/orbit-icon-512\.png"/g) || []).length, 3);
  assert.doesNotMatch(dashboardSource, /src="\/icons\/sidebar-icon\.png"/);
  assert.match(dashboardSource, /classList\.contains\('orbit-first-run-setup-active'\)[\s\S]+badge\.textContent = 'Signed in'/);
  assert.match(dashboardSource, /<script src="modules\/first-run-setup\.js"><\/script>\s*<script src="modules\/first-run-dashboard\.js"><\/script>/);
});

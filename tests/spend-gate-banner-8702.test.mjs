import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function spendGateSource(source) {
  const start = source.indexOf('(function initSpendGateBanner() {');
  assert.notEqual(start, -1, 'spend-gate banner initializer should exist');
  const end = source.indexOf('\n\nvar _creditsPacksCache', start);
  assert.notEqual(end, -1, 'spend-gate banner initializer should have a stable boundary');
  return source.slice(start, end);
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

function makeHarness(initialState) {
  const dom = new JSDOM(
    '<!doctype html><body><button id="top-row-control">Top row</button><div id="orbit-app-grid"></div></body>',
    { runScripts: 'outside-only', url: 'http://localhost' },
  );
  const { window } = dom;
  let state = initialState;
  const polls = [];
  window.fetch = async () => ({ ok: true, json: async () => state });
  window.setInterval = (callback) => { polls.push(callback); return polls.length; };
  window.clearInterval = () => {};
  window.eval(spendGateSource(dashboard));
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));

  return {
    dom,
    window,
    polls,
    setState(next) { state = next; },
  };
}

function creditsState() {
  return {
    enabled: true,
    state: 'credits',
    todaySpendUsd: 5.78,
    softCapUsd: 5,
    hardCeilingUsd: 20,
    timezone: 'America/New_York',
    overrideActive: false,
  };
}

function blockedState() {
  return {
    enabled: true,
    state: 'blocked',
    todaySpendUsd: 20,
    softCapUsd: 5,
    hardCeilingUsd: 20,
    timezone: 'America/New_York',
    overrideActive: false,
  };
}

test('spend-gate banner stays in normal flow and keeps the top row reachable', async () => {
  for (const viewport of [420, 1440]) {
    const harness = makeHarness(creditsState());
    harness.window.innerWidth = viewport;
    await flush();
    const banner = harness.window.document.getElementById('spend-gate-banner');
    const shell = harness.window.document.getElementById('orbit-app-grid');
    const topRow = harness.window.document.getElementById('top-row-control');
    let topRowClicks = 0;
    topRow.addEventListener('click', () => { topRowClicks += 1; });
    assert.equal(banner.style.position, 'static');
    assert.equal(banner.nextElementSibling, shell);
    assert.equal(banner.style.display, 'block');
    assert.ok(banner.contains(topRow) === false);
    topRow.click();
    assert.equal(topRowClicks, 1);
    harness.dom.window.close();
  }
});

test('credits dismissal persists across polls for the gate day and state', async () => {
  const harness = makeHarness(creditsState());
  await flush();
  const banner = harness.window.document.getElementById('spend-gate-banner');
  const dismiss = banner.querySelector('#spend-gate-dismiss');
  assert.ok(dismiss, 'credits notice should expose a close control');
  assert.equal(dismiss.getAttribute('aria-label'), 'Dismiss credits notice');
  harness.window._spendGateDismissCredits();
  assert.equal(banner.style.display, 'none');

  await harness.polls[0]();
  await harness.polls[0]();
  assert.equal(banner.style.display, 'none');
  assert.equal(harness.window.localStorage.length, 1);
  assert.match(harness.window.localStorage.key(0), /^orbit\.spend-gate\.dismissed\.\d{4}-\d{2}-\d{2}\.credits$/);
  harness.dom.window.close();
});

test('blocked state remains visible and has no dismiss control', async () => {
  const harness = makeHarness(creditsState());
  await flush();
  harness.window._spendGateDismissCredits();
  harness.setState(blockedState());
  await harness.polls[0]();
  const banner = harness.window.document.getElementById('spend-gate-banner');
  assert.equal(banner.style.display, 'block');
  assert.equal(banner.querySelector('#spend-gate-dismiss'), null);
  assert.ok(banner.querySelector('#spend-gate-raise'));
  harness.dom.window.close();
});

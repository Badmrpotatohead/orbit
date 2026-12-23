import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const asyncStart = source.indexOf(`async function ${name}(`);
  const start = asyncStart !== -1 ? asyncStart : source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} missing`);
  let depth = 0;
  for (let i = source.indexOf(') {', start) + 2; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') { depth -= 1; if (depth === 0) return source.slice(start, i + 1); }
  }
  throw new Error(`${name} unterminated`);
}

const FUNCTIONS = ['_billingRender', '_billingShowError', '_billingClearError', '_billingBusy', 'permitHostedFeature', 'billingSubscribe', 'billingManagePortal'];

// Renders the real _billingRender markup and the real handlers against a DOM, with the
// row helpers reduced to plain markup so only the billing logic is under test.
function panel(account, orbit, creditState = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="c"></div></body>', { runScripts: 'outside-only' });
  const { window } = dom;
  window.orbit = orbit;
  window.eval(`
    var _st2Row = (title, detail, action) => '<div class="st2-row"><b>' + title + '</b><span>' + detail + '</span>' + action + '</div>';
    var _st2RowGroup = (rows) => '<div class="st2-group">' + rows.join('') + '</div>';
    var visibleOrbitTrial = (a) => a.trial;
    var isOrbitAlphaAccount = () => false;
    var _billingVerifyV2 = () => {};
    var _creditsUnavailableCopy = () => 'Unavailable';
    var _settingsSetSubTab = () => {};
    var userSafeErrorMessage = (e) => e && e.message;
    ${FUNCTIONS.map((name) => extractFunction(dashboard, name)).join('\n')}
    window._billingRender = _billingRender;
    window.billingSubscribe = billingSubscribe;
    window.billingManagePortal = billingManagePortal;
  `);
  window._billingRender(window.document.getElementById('c'), account, creditState);
  return window;
}

const visible = (window) => {
  const el = window.document.getElementById('billing-sub-error');
  return { display: window.getComputedStyle(el).display, text: el.textContent };
};

const failing = {
  credits: { subscribe: async () => ({ ok: false, error: 'Checkout is down' }), openCheckout() {} },
  billing: { portal: async () => ({ ok: false, error: 'Portal is down' }) },
  shell: { openExternal() {} },
};

const STATES = [
  { name: 'lifetime Pro', account: { loggedIn: true, tier: 'pro' }, btn: 'billing-manage-btn', label: 'Manage Subscription', run: 'billingManagePortal', error: 'Portal is down' },
  { name: 'active trial', account: { loggedIn: true, tier: 'free', trial: { active: true, days_remaining: 5 } }, btn: 'billing-subscribe-btn', label: 'Subscribe — $9.99/mo', run: 'billingSubscribe', error: 'Checkout is down' },
  { name: 'grace', account: { loggedIn: true, tier: 'free', apollo_access: { reason: 'grace', days_remaining: 3 } }, btn: 'billing-resubscribe-btn', label: 'Resubscribe', run: 'billingSubscribe', error: 'Checkout is down' },
  { name: 'trial expired', account: { loggedIn: true, tier: 'free', trial: { expired: true } }, btn: 'billing-subscribe-btn', label: 'Subscribe — $9.99/mo', run: 'billingSubscribe', error: 'Checkout is down' },
  { name: 'free tier', account: { loggedIn: true, tier: 'free' }, btn: 'billing-subscribe-btn', label: 'Subscribe — $9.99/mo', run: 'billingSubscribe', error: 'Checkout is down' },
];

for (const state of STATES) {
  test(`${state.name}: a failed call shows a visible error and restores "${state.label}"`, async () => {
    const window = panel(state.account, failing);
    assert.equal(visible(window).display, 'none', 'error slot starts hidden');
    const btn = window.document.getElementById(state.btn);
    assert.ok(btn, `${state.btn} rendered`);
    await window[state.run]();
    assert.deepEqual(visible(window), { display: 'block', text: state.error });
    assert.equal(btn.disabled, false);
    assert.equal(btn.textContent.trim(), state.label);
  });
}

test('a thrown error is shown too, and the next attempt hides the old message while it runs', async () => {
  let release;
  const orbit = {
    ...failing,
    billing: { portal: () => new Promise((resolve, reject) => { release = reject; }) },
  };
  const window = panel(STATES[0].account, orbit);
  window.document.getElementById('billing-sub-error').style.display = 'block';
  const pending = window.billingManagePortal();
  assert.equal(visible(window).display, 'none', 'stale message cleared while the retry runs');
  assert.equal(window.document.getElementById('billing-manage-btn').disabled, true);
  release(new Error('Network unreachable'));
  await pending;
  assert.deepEqual(visible(window), { display: 'block', text: 'Network unreachable' });
  assert.equal(window.document.getElementById('billing-manage-btn').textContent.trim(), 'Manage Subscription');
});

test('a successful call leaves no error showing and opens the returned url', async () => {
  const opened = [];
  const window = panel(STATES[0].account, {
    ...failing,
    billing: { portal: async () => ({ ok: true, url: 'https://billing.example.test/p' }) },
    shell: { openExternal: (url) => opened.push(url) },
  });
  await window.billingManagePortal();
  assert.deepEqual(opened, ['https://billing.example.test/p']);
  assert.equal(visible(window).display, 'none');
  assert.equal(window.document.getElementById('billing-manage-btn').disabled, false);
});

test('the error slot is styled from tokens only, so it reads in the light and dark themes', () => {
  const slot = dashboard.match(/<div id="billing-sub-error"[^>]*>/)[0];
  assert.match(slot, /color:var\(--color-red\)/);
  assert.doesNotMatch(slot, /#[0-9a-fA-F]{3,8}\b|rgba?\(/);
  assert.doesNotMatch(dashboard, /billing-sub-error'\)[^\n]*classList/);
});

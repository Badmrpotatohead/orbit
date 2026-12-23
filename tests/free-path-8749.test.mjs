// #8749 — a new user is told what stays free, and a user whose trial ended is
// told what still works before being offered a subscription. Every account state
// is rendered with the real dashboard functions and the real settings row markup.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const dashboard = read('src/dashboard.html');
const settings = read('src/modules/settings.js');

function fn(source, name) {
  const asyncStart = source.indexOf(`\nasync function ${name}(`);
  const start = asyncStart !== -1 ? asyncStart : source.indexOf(`\nfunction ${name}(`);
  assert.notEqual(start, -1, `${name} missing`);
  return source.slice(start, source.indexOf('\n}', start) + 2);
}

const DASHBOARD_FUNCTIONS = [
  'isOrbitProAccount', 'isOrbitAlphaAccount', 'visibleOrbitTrial',
  'updateSidebarTrialBanner', 'updateTrialBanner', 'updateBottomTrialIndicator',
  '_billingRender', '_billingShowError', '_billingClearError', '_billingBusy',
  'permitHostedFeature', 'billingSubscribe', 'billingManagePortal', 'openSettings',
];

function page(account, { orbit = {}, purchaseAccess = { allowed: true } } = {}) {
  const dom = new JSDOM(`<!doctype html><body><div id="c"></div>
    <div id="sidebar-trial-banner"></div><span id="titlebar-trial-pill"></span><div id="bottom-trial-indicator"></div></body>`,
  { runScripts: 'dangerously' });
  const { window } = dom;
  window.orbit = orbit;
  window.eval(`
    var _sivantsAccount = ${JSON.stringify(account)};
    var opened = [];
    var _settingsSubTab = 'general';
    var _accountSettingsSubTab = 'sivants';
    var _settingsSetSubTab = (id) => { _settingsSubTab = id; };
    var openSidebarDrawer = (name) => opened.push(name);
    var toggleSidebarDrawer = (name) => opened.push(name);
    var _billingVerifyV2 = () => {};
    var _creditsUnavailableCopy = () => 'Unavailable';
    var userSafeErrorMessage = (e) => e && e.message;
    var _st2Icon = () => '';
    ${['_settingsEsc', '_st2SectionLabel', '_st2RowGroup', '_st2Row'].map((name) => fn(settings, name)).join('\n')}
    ${DASHBOARD_FUNCTIONS.map((name) => fn(dashboard, name)).join('\n')}
  `);
  window._billingRender(window.document.getElementById('c'), account, {}, purchaseAccess);
  window.updateSidebarTrialBanner();
  window.updateTrialBanner();
  window.updateBottomTrialIndicator();
  const text = (id) => window.document.getElementById(id).textContent.replace(/\s+/g, ' ').trim();
  const row = window.document.querySelector('.st2-row');
  return {
    window,
    row: {
      title: row.querySelector('.sr-field-title').textContent,
      helper: row.querySelector('.sr-helper').textContent,
      text: row.textContent,
      buttons: [...row.querySelectorAll('button')].map((b) => ({ id: b.id, label: b.textContent.trim(), run: b.getAttribute('onclick') })),
    },
    sidebar: text('sidebar-trial-banner'),
    pill: text('titlebar-trial-pill'),
    bottom: text('bottom-trial-indicator'),
    all: window.document.body.textContent,
  };
}

const activeTrial = { active: true, expired: false, days_remaining: 9 };
const endedTrial = { active: false, expired: true, days_remaining: 0 };
const noTrial = { active: false, expired: false, days_remaining: null };
const ACCOUNTS = {
  active: { loggedIn: true, tier: 'free', comp_tier: null, trial: activeTrial },
  ended: { loggedIn: true, tier: 'free', comp_tier: null, trial: endedTrial },
  free: { loggedIn: true, tier: 'free', comp_tier: null, trial: noTrial },
  pro: { loggedIn: true, tier: 'pro', comp_tier: null, trial: noTrial },
  comp: { loggedIn: true, tier: 'free', comp_tier: 'pro', trial: endedTrial },
  alpha: { loggedIn: true, tier: 'free', comp_tier: 'alpha', trial: endedTrial },
  alphaActive: { loggedIn: true, tier: 'free', comp_tier: 'alpha', trial: activeTrial },
};
const SUBSCRIBE = { id: 'billing-subscribe-btn', label: 'Subscribe — $9.99/mo', run: 'billingSubscribe()' };
const AUTO_BILLING = /you'll be billed|will be (billed|charged)|then \$9\.99|after it ends, you/i;

test('active trial: no card, nothing charged, ends on the free plan, and Subscribe opens checkout', () => {
  const { row, pill, sidebar, bottom } = page(ACCOUNTS.active);
  assert.equal(row.title, 'Free trial — 9 days remaining');
  assert.equal(row.helper, 'Full Pro access during your trial. No card needed and nothing is charged when it ends. You move to the free plan unless you subscribe.');
  assert.deepEqual(row.buttons, [SUBSCRIBE]);
  assert.equal(pill, 'Trial: 9d left · Billing');
  assert.match(sidebar, /9d left/);
  assert.match(bottom, /TRIAL · 9d left/);
});

test('ended trial: says everything here still works before offering a key or a subscription', () => {
  const { row, pill, sidebar, bottom, all } = page(ACCOUNTS.ended);
  assert.equal(row.title, "You're on the free plan");
  assert.equal(row.helper, "Your trial has ended. Everything on this machine still works with your own agent logins. Add your own AI key to keep independent checks, or subscribe for checks on Sivants's account, more machines, the relay and the tunnel.");
  assert.deepEqual(row.buttons, [
    { id: 'billing-add-key-btn', label: 'Add your own key', run: "openSettings('vault')" },
    SUBSCRIBE,
  ]);
  assert.equal(pill, 'Free plan · See plans');
  assert.equal(sidebar, "Free plan What's included");
  assert.equal(bottom, 'FREE PLAN');
  assert.doesNotMatch(all, /⚠|expired/i);
});

test('ended-trial indicators are neutral: no warning icon, red or amber', () => {
  const { window } = page(ACCOUNTS.ended);
  for (const id of ['sidebar-trial-banner', 'titlebar-trial-pill', 'bottom-trial-indicator']) {
    const markup = window.document.getElementById(id).outerHTML;
    assert.doesNotMatch(markup, /--color-red|rgba?\(|#[0-9a-f]{6}|--theme-longtail/i, id);
    assert.match(markup, /--theme-color-on-surface-variant/, id);
  }
});

test('free account: leads with what works free and never promises a trial', () => {
  const { row, pill, sidebar, bottom } = page(ACCOUNTS.free);
  assert.equal(row.title, "You're on the free plan");
  assert.match(row.helper, /^Everything on this machine works with your own agent logins/);
  assert.deepEqual(row.buttons, [SUBSCRIBE]);
  assert.doesNotMatch(row.text, /trial|14 days/i);
  assert.equal(pill + sidebar + bottom, '');
});

test('Pro, comp and alpha accounts see their own row and no trial or free-plan surfaces', () => {
  const pro = page(ACCOUNTS.pro);
  assert.deepEqual(pro.row.buttons, [{ id: 'billing-manage-btn', label: 'Manage Subscription', run: 'billingManagePortal()' }]);
  const comp = page(ACCOUNTS.comp);
  assert.equal(comp.row.title, 'Pro (Comp)');
  assert.deepEqual(comp.row.buttons, []);
  for (const name of ['alpha', 'alphaActive']) {
    const alpha = page(ACCOUNTS[name], { purchaseAccess: { message: 'Pro purchases are paused during the alpha.' } });
    assert.equal(alpha.row.title, 'Alpha — free while Orbit is in alpha');
    assert.deepEqual(alpha.row.buttons, []);
    assert.doesNotMatch(alpha.all, /trial has ended|days? remaining|free plan|subscribe/i);
    assert.equal(alpha.pill + alpha.sidebar + alpha.bottom, '');
  }
  for (const state of [pro, comp]) assert.equal(state.pill + state.sidebar + state.bottom, '');
});

test('no account state claims automatic billing or labels paid checkout as a trial', () => {
  for (const [name, account] of Object.entries(ACCOUNTS)) {
    const { all } = page(account);
    assert.doesNotMatch(all, AUTO_BILLING, name);
    assert.doesNotMatch(all, /Start Free Trial/i, name);
  }
  assert.doesNotMatch(dashboard, /Start Free Trial|you'll be billed/i);
});

test('when checkout is unavailable the free copy stays, with the reason and no Subscribe button', () => {
  const purchaseAccess = { message: 'Pro purchases are paused during the alpha.' };
  const ended = page(ACCOUNTS.ended, { purchaseAccess });
  assert.equal(ended.row.title, "You're on the free plan");
  assert.deepEqual(ended.row.buttons.map((b) => b.id), ['billing-add-key-btn']);
  assert.match(ended.row.text, /purchases are paused/);
  for (const name of ['active', 'free']) {
    const state = page(ACCOUNTS[name], { purchaseAccess });
    assert.deepEqual(state.row.buttons, []);
    assert.match(state.row.text, /purchases are paused/);
  }
});

test('every trial indicator button opens Account → Billing, and the key button opens the Vault', () => {
  for (const name of ['active', 'ended']) {
    const { window } = page(ACCOUNTS[name]);
    for (const id of ['sidebar-trial-banner', 'titlebar-trial-pill']) {
      window.eval("opened.length = 0; _settingsSubTab = 'general'; _accountSettingsSubTab = 'sivants';");
      window.document.querySelector(`#${id} button`).click();
      assert.deepEqual([...window.opened], ['settings'], `${name} ${id}`);
      assert.equal(window._settingsSubTab, 'account');
      assert.equal(window._accountSettingsSubTab, 'billing');
    }
  }
  const { window } = page(ACCOUNTS.ended);
  window.document.getElementById('billing-add-key-btn').click();
  assert.deepEqual([...window.opened], ['vault']);
  assert.match(dashboard, /<div id="vault-drawer"/);
});

test('active trial: Subscribe is busy through the access check, opens one checkout, then restores', async () => {
  let allow;
  let checkouts = 0;
  const urls = [];
  const { window } = page(ACCOUNTS.active, { orbit: {
    sivants: { requestHostedFeature: () => new Promise((resolve) => { allow = resolve; }) },
    credits: { subscribe: async () => { checkouts += 1; return { ok: true, url: 'https://checkout.example.test/' }; }, openCheckout: (url) => urls.push(url) },
  } });
  const button = window.document.getElementById('billing-subscribe-btn');
  const first = window.billingSubscribe();
  assert.equal(button.disabled, true);
  assert.match(button.textContent, /Opening…/);
  await window.billingSubscribe();
  allow(true);
  await first;
  assert.equal(checkouts, 1);
  assert.deepEqual(urls, ['https://checkout.example.test/']);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, SUBSCRIBE.label);
});

test('active trial: a refused or failed access check restores the button, and a failure is shown', async () => {
  const subscribe = () => assert.fail('checkout must not start');
  const refused = page(ACCOUNTS.active, { orbit: { sivants: { requestHostedFeature: async () => false }, credits: { subscribe } } }).window;
  await refused.billingSubscribe();
  assert.equal(refused.document.getElementById('billing-subscribe-btn').disabled, false);
  assert.equal(refused.document.getElementById('billing-sub-error').style.display, 'none');

  const failed = page(ACCOUNTS.active, { orbit: { sivants: { requestHostedFeature: async () => { throw new Error('Network unreachable'); } }, credits: { subscribe } } }).window;
  await failed.billingSubscribe();
  const error = failed.document.getElementById('billing-sub-error');
  assert.equal(error.style.display, 'block');
  assert.equal(error.textContent, 'Network unreachable');
  assert.equal(failed.document.getElementById('billing-subscribe-btn').disabled, false);
});

test('first-run setup shows the free note without adding a control or a required step', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only', url: 'http://localhost/' });
  const { window } = dom;
  const status = {
    server: ['server', 'mcp-endpoint', 'config'].map((id) => ({ id, status: 'ok' })),
    agents: [], projects: [], decision: { show: true },
  };
  window.fetch = async () => ({ ok: true, json: async () => status });
  window.eval(read('src/modules/first-run-setup.js'));
  await window.orbitFirstRunSetup.open({ status });
  const panel = window.document.getElementById('first-run-setup-panel');
  const note = panel.querySelector('.frs-free-note');
  assert.equal(note.querySelector('h3').textContent, 'How Orbit stays free');
  assert.equal(note.querySelector('p').textContent, 'Orbit runs your agents on the subscriptions you already have. Add your own AI key if you want independent checks. Pro is optional.');
  assert.equal(note.querySelectorAll('button,a,input,[data-frs-action]').length, 0);
  assert.equal(panel.querySelectorAll('.frs-step').length, 4);
  assert.match(panel.querySelector('.frs-footer').textContent, /1 of 4 ready/);
  assert.ok(panel.querySelector('[data-frs-action="skip"]'));
  assert.doesNotMatch(note.textContent, /trial|alpha/i);
  window.orbitFirstRunSetup.close?.();
  window.close();
});

test('docs and shipped references agree on price and on how the trial ends', () => {
  const plans = read('landing/orbit-docs/src/content/docs/start/plans.md');
  const free = plans.indexOf('## Using Orbit for free');
  const after = plans.indexOf('## What happens after 14 days');
  assert.ok(free > 0 && after > free);
  assert.equal(plans.indexOf('## '), free, 'the page opens with the free section');
  assert.match(plans, /alpha account[\s\S]*no trial is running/);
  for (const path of [
    'landing/orbit-docs/src/content/docs/start/plans.md',
    'defaults/core/orbit-free-vs-subscription.md',
    'defaults/core/orbit-reference.md',
    'src/server.js',
    'src/glossary/data/glossary.json',
  ]) {
    const text = read(path);
    assert.doesNotMatch(text, /\$14\.99|after a 14-day free trial|14-day free trial and then costs/, path);
    assert.match(text, /nothing is charged when (it|they) ends?/, path);
  }
});

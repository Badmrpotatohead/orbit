import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { ORBIT_TOS_VERSION, isTermsVersionOutdated, needsTermsAcceptance } from '../src/modules/terms-version.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const dashboardCss = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const preload = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
const termsModule = readFileSync(new URL('../src/modules/terms-version.js', import.meta.url), 'utf8');

function eventTarget(target) {
  const listeners = new Map();
  target.addEventListener = (type, listener) => {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(listener);
  };
  target.removeEventListener = (type, listener) => {
    listeners.set(type, (listeners.get(type) || []).filter(candidate => candidate !== listener));
  };
  target.dispatchEvent = (event) => {
    if (!event.target) event.target = target;
    for (const listener of [...(listeners.get(event.type) || [])]) listener.call(target, event);
    return !event.defaultPrevented;
  };
  return target;
}

class FakeElement {
  constructor(document, tagName, id = '') {
    eventTarget(this);
    this.ownerDocument = document;
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.style = {};
    this.dataset = {};
    this.hidden = false;
    this.disabled = false;
    this.isConnected = true;
    this.textContent = '';
    if (id) document.elements.set(id, this);
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'class') this.className = String(value);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  contains(candidate) {
    for (let current = candidate; current; current = current.parentNode) {
      if (current === this) return true;
    }
    return false;
  }

  closest(selector) {
    if (selector !== '[hidden]') return null;
    for (let current = this; current; current = current.parentNode) {
      if (current.hidden || current.hasAttribute('hidden')) return current;
    }
    return null;
  }

  descendants() {
    return this.children.flatMap(child => [child, ...child.descendants()]);
  }

  querySelectorAll() {
    return this.descendants().filter(element => {
      if (element.tagName === 'A') return element.hasAttribute('href');
      if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(element.tagName)) return !element.disabled;
      return element.hasAttribute('tabindex') && element.getAttribute('tabindex') !== '-1';
    });
  }

  querySelector(selector) {
    if (selector === 'a') return this.descendants().find(element => element.tagName === 'A') || null;
    if (selector.startsWith('.')) {
      const className = selector.slice(1);
      return this.descendants().find(element => String(element.className || '').split(/\s+/).includes(className)) || null;
    }
    return null;
  }

  focus() {
    if (this.disabled) return;
    this.ownerDocument.activeElement = this;
    this.ownerDocument.dispatchEvent({ type: 'focusin', target: this });
  }

  click() {
    this.dispatchEvent({ type: 'click', target: this, defaultPrevented: false });
  }
}

function createTermsDom() {
  const document = eventTarget({
    elements: new Map(),
    readyState: 'complete',
    getElementById(id) { return this.elements.get(id) || null; },
    createElement(tagName) { return new FakeElement(this, tagName); },
  });
  document.body = new FakeElement(document, 'body');
  document.activeElement = document.body;

  const element = (tag, id, parent = document.body, attributes = {}) => {
    const value = new FakeElement(document, tag, id);
    for (const [name, attributeValue] of Object.entries(attributes)) value.setAttribute(name, attributeValue);
    parent.appendChild(value);
    return value;
  };
  const opener = element('button', 'opener');
  const behind = element('div', 'behind');
  element('button', 'behind-button', behind);
  const card = element('div', 'terms-reacceptance-card', document.body, { role: 'dialog', 'aria-modal': 'true' });
  element('div', '', card, { class: 'terms-reacceptance-backdrop', 'aria-hidden': 'true' });
  const dialog = element('section', '', card, { class: 'terms-reacceptance-dialog', tabindex: '-1' });
  element('a', '', dialog, { href: 'https://orbitdev.app/terms' });
  element('a', '', dialog, { href: 'https://orbitdev.app/privacy' });
  element('button', 'terms-reacceptance-signout', dialog);
  element('button', 'terms-reacceptance-accept', dialog);
  element('p', 'terms-reacceptance-status', dialog);

  const window = eventTarget({ document });
  window.window = window;
  window.globalThis = window;
  window.KeyboardEvent = class KeyboardEvent {
    constructor(type, options = {}) {
      this.type = type;
      this.key = options.key || '';
      this.shiftKey = options.shiftKey === true;
      this.cancelable = options.cancelable === true;
      this.defaultPrevented = false;
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    stopImmediatePropagation() {}
  };
  window.eval = source => vm.runInNewContext(source, window);
  return { window, document, opener, behind, card, dialog };
}

test('terms version is shared and account comparison distinguishes current, old, and missing versions', () => {
  assert.match(termsModule, /export const ORBIT_TOS_VERSION = '[^']+';/);
  assert.ok(ORBIT_TOS_VERSION);
  assert.equal(isTermsVersionOutdated(ORBIT_TOS_VERSION), false);
  assert.equal(isTermsVersionOutdated('2026-01-01'), true);
  assert.equal(isTermsVersionOutdated(null), true);
  assert.equal(needsTermsAcceptance({ loggedIn: true, terms_version: '2026-01-01' }), true);
  assert.equal(needsTermsAcceptance({ loggedIn: true, terms_version: ORBIT_TOS_VERSION }), false);
  assert.equal(needsTermsAcceptance({ loggedIn: false, terms_version: '2026-01-01' }), false);
});

test('first-launch OAuth passes the consented version through every provider while account data chooses the path', () => {
  assert.match(dashboard, /firstLaunchChoose\(path, \{ provider, termsVersion: globalThis\.ORBIT_TOS_VERSION \}\)/);
  assert.match(dashboard, /choosePath\?\.\(path, \{ provider, termsVersion \}\)/);
  assert.match(main, /startOAuth\(\{ firstLaunch: true, provider, termsVersion \}\)/);
  assert.match(main, /params\.set\('terms_version', ORBIT_TOS_VERSION\)/);
  assert.ok(dashboard.includes("firstLaunchSignIn('local')"));
  assert.doesNotMatch(dashboard.slice(0, dashboard.indexOf('Invite Codes (#1312)')), /firstLaunchSignIn\('(first_time|returning)'\)/);
  assert.match(dashboard, /const provider = id === 'flo-btn-github' \? 'github' : 'google'/);
});

test('dashboard and main contain no duplicated literal terms date', () => {
  assert.equal((dashboard.match(/2026-07-12/g) || []).length, 0);
  assert.equal((main.match(/2026-07-12/g) || []).length, 0);
  assert.match(dashboard, /import \{ ORBIT_TOS_VERSION \} from '\/modules\/terms-version\.js'/);
  assert.match(main, /from '\.\.\/src\/modules\/terms-version\.js'/);
});

test('older account terms render a blocking modal and successful accept clears it', () => {
  assert.match(main, /termsReacceptRequired: isTermsVersionOutdated\(normalized\.terms_version\)/);
  assert.match(main, /fetch\(`\$\{SIVANTS_API\}\/auth\/terms\/accept`/);
  assert.match(main, /body: JSON\.stringify\(\{ terms_version: ORBIT_TOS_VERSION \}\)/);
  assert.match(dashboard, /id="terms-reacceptance-card"/);
  assert.match(dashboard, /account\?\.termsReacceptRequired === true/);
  assert.match(dashboard, /acceptTerms\?\.\(\)/);
  assert.match(dashboard, /termsReacceptRequired: false/);
  assert.doesNotMatch(dashboard, /terms-reacceptance-dismiss/);
  assert.match(preload, /acceptTerms:\s*\(\)\s*=> ipcRenderer\.invoke\('sivants:acceptTerms'\)/);
  assert.match(dashboard, /if \(required && !_termsRendererInteractive\)/);
  assert.match(dashboard, /_scheduleTermsRendererInteractiveProbe\(\);/);
});

test('terms re-acceptance is a blocking top-layer modal with an escape path and focus discipline', () => {
  assert.match(dashboard, /id="terms-reacceptance-card" role="dialog" aria-modal="true"/);
  assert.match(dashboard, /class="terms-reacceptance-backdrop" aria-hidden="true"/);
  assert.match(dashboard, /id="terms-reacceptance-signout"[^>]*onclick="sivantsLogout\(\)"/);
  assert.match(dashboard, /id="terms-reacceptance-status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(dashboard, /function _termsReacceptanceHandleKeydown\(event\)/);
  assert.match(dashboard, /event\.key === 'Escape'[\s\S]*?event\.preventDefault\(\);[\s\S]*?event\.stopImmediatePropagation\(\);/);
  assert.match(dashboard, /window\.addEventListener\('keydown', _termsReacceptanceHandleKeydown, true\)/);
  assert.match(dashboard, /document\.addEventListener\('focusin', _termsReacceptanceHandleFocusIn, true\)/);
  assert.match(dashboard, /_termsReacceptancePreviousFocus/);
  assert.match(dashboard, /element\.setAttribute\('inert', ''\)/);
  assert.match(dashboardCss, /--z-terms-reacceptance:\s*2147483002/);
  assert.match(dashboardCss, /Terms re-acceptance: 2147483002/);
  assert.match(dashboardCss, /@media \(max-width:560px\)/);
});

test('terms modal traps keyboard focus, inerts the app, and restores the opener', () => {
  const dom = createTermsDom();
  const { window } = dom;
  const { document } = window;
  const sourceStart = dashboard.indexOf('  var _termsReacceptanceOpen');
  const sourceEnd = dashboard.indexOf('\n\n  window.acceptUpdatedTerms', sourceStart);
  assert.ok(sourceStart >= 0 && sourceEnd > sourceStart, 'terms modal helpers should be extractable');
  window.eval(dashboard.slice(sourceStart, sourceEnd));

  const opener = document.getElementById('opener');
  const modal = document.getElementById('terms-reacceptance-card');
  const behind = document.getElementById('behind');
  const first = modal.querySelector('a');
  const accept = document.getElementById('terms-reacceptance-accept');
  opener.focus();
  window._markTermsRendererInteractive();
  window._renderTermsReacceptanceCard({ loggedIn: true, termsReacceptRequired: true });

  assert.equal(document.activeElement, accept);
  assert.equal(behind.hasAttribute('inert'), true);
  const escape = new window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
  window.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(modal.style.display, 'flex');

  accept.focus();
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', cancelable: true }));
  assert.equal(document.activeElement, first);
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, cancelable: true }));
  assert.equal(document.activeElement, accept);

  document.getElementById('behind-button').focus();
  assert.equal(document.activeElement, accept);
  window._renderTermsReacceptanceCard({ loggedIn: true, termsReacceptRequired: false });
  assert.equal(behind.hasAttribute('inert'), false);
  assert.equal(document.activeElement, opener);
});

test('startup holds the blocking modal until paint and DOM input dispatch complete', () => {
  const dom = createTermsDom();
  const { window } = dom;
  const frames = [];
  const acknowledgements = [];
  window.requestAnimationFrame = callback => { frames.push(callback); return frames.length; };
  window.orbit = { lifecycle: { reportDashboardInteractive: details => acknowledgements.push(details) } };
  const sourceStart = dashboard.indexOf('  var _termsReacceptanceOpen');
  const sourceEnd = dashboard.indexOf('\n\n  window.acceptUpdatedTerms', sourceStart);
  window.eval(dashboard.slice(sourceStart, sourceEnd));

  const account = { loggedIn: true, termsReacceptRequired: true };
  const modal = window.document.getElementById('terms-reacceptance-card');
  window._renderTermsReacceptanceCard(account);
  assert.equal(modal.style.display, 'none', 'heavy startup work must leave the modal deferred');

  window._scheduleTermsRendererInteractiveProbe();
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(modal.style.display, 'none', 'one frame is not enough to prove paint');
  frames.shift()();

  assert.equal(modal.style.display, 'flex');
  assert.equal(acknowledgements.length, 1);
  assert.equal(acknowledgements[0].initialPaint, true);
  assert.equal(acknowledgements[0].inputDispatched, true);
  assert.equal(window.document.activeElement, window.document.getElementById('terms-reacceptance-accept'));
});

test('acceptance persists and failures remain inside the blocking dialog', async () => {
  const dom = createTermsDom();
  const { window } = dom;
  const settingsWrites = [];
  window.ORBIT_TOS_VERSION = ORBIT_TOS_VERSION;
  window.userSafeErrorMessage = error => error?.message || String(error);
  window.fetch = async (url, options) => {
    settingsWrites.push({ url, options });
    return { ok: true };
  };
  window.orbit = {
    lifecycle: { reportDashboardInteractive() {} },
    sivants: { acceptTerms: async () => ({ ok: true, terms_accepted_at: 'accepted-at' }) },
  };
  window._sivantsAccount = { loggedIn: true, termsReacceptRequired: true };
  const sourceStart = dashboard.indexOf('  var _termsReacceptanceOpen');
  const sourceEnd = dashboard.indexOf('\n\n  window.firstLaunchSignIn', sourceStart);
  window.eval(dashboard.slice(sourceStart, sourceEnd));
  window._markTermsRendererInteractive();
  window._renderTermsReacceptanceCard(window._sivantsAccount);
  await window.acceptUpdatedTerms();

  assert.equal(window.document.getElementById('terms-reacceptance-card').style.display, 'none');
  assert.equal(window._sivantsAccount.termsReacceptRequired, false);
  assert.equal(settingsWrites.length, 1);
  assert.equal(JSON.parse(settingsWrites[0].options.body).tosVersion, ORBIT_TOS_VERSION);

  window._sivantsAccount = { loggedIn: true, termsReacceptRequired: true };
  window.orbit.sivants.acceptTerms = async () => ({ ok: false, error: 'Acceptance service unavailable.' });
  window.document.getElementById('terms-reacceptance-accept').disabled = false;
  window._renderTermsReacceptanceCard(window._sivantsAccount);
  await window.acceptUpdatedTerms();

  const status = window.document.getElementById('terms-reacceptance-status');
  const accept = window.document.getElementById('terms-reacceptance-accept');
  assert.equal(status.textContent, 'Acceptance service unavailable.');
  assert.equal(status.style.display, 'block');
  assert.equal(accept.disabled, false);
  assert.equal(window.document.getElementById('terms-reacceptance-card').style.display, 'flex');
});

test('the modal sign-out control invokes the account logout path', async () => {
  const calls = [];
  const context = {
    confirm: () => true,
    localStorage: { removeItem: key => calls.push(['removeItem', key]) },
    showToast: (message, type) => calls.push(['toast', message, type]),
    sivantsPanelRender: () => calls.push('render'),
    _sivantsStopNodesPolling: () => calls.push('stop-polling'),
    _sivantsAccount: { loggedIn: true },
    _sivantsApiKeys: ['key'],
    _sivantsRelayStatus: { connected: true },
    _sivantsAccountNodes: [{ id: 'node' }],
    _sivantsProvisioningError: { message: 'old' },
  };
  context.window = {
    orbit: {
      isElectron: true,
      sivants: { logout: async () => calls.push('logout') },
    },
  };
  const sourceStart = dashboard.indexOf('async function sivantsLogout()');
  const sourceEnd = dashboard.indexOf('\n\nfunction _renderMcpUrlRow', sourceStart);
  vm.runInNewContext(dashboard.slice(sourceStart, sourceEnd), context);
  await context.sivantsLogout();

  assert.equal(calls.includes('logout'), true);
  assert.equal(calls.includes('render'), true);
  assert.equal(calls.includes('stop-polling'), true);
  assert.equal(context._sivantsAccount.loggedIn, false);
  assert.equal(context._sivantsApiKeys.length, 0);
  assert.equal(context._sivantsAccountNodes.length, 0);
  assert.equal(context._sivantsProvisioningError, null);
});

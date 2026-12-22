import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const dashboardPath = new URL('../src/dashboard.html', import.meta.url);
const modalsPath = new URL('../src/modules/modals.js', import.meta.url);

async function loadAuthFailureHarness({ local }) {
  const dashboard = await readFile(dashboardPath, 'utf8');
  const start = dashboard.indexOf('var _origFetch = window.fetch.bind(window);');
  const end = dashboard.indexOf('// [moved to src/modules/modals.js]', start);
  assert.ok(start >= 0 && end > start, 'global auth wrapper must remain extractable');

  let loginCalls = 0;
  const toasts = [];
  const context = {
    window: {
      location: local
        ? { origin: 'http://127.0.0.1:4853', href: 'http://127.0.0.1:4853/', hostname: '127.0.0.1' }
        : { origin: 'https://remote.example', href: 'https://remote.example/', hostname: 'remote.example' },
      fetch: async () => ({ status: 401 }),
    },
    document: { body: { classList: { contains: () => false } } },
    Headers,
    URL,
    Date,
    console: { warn() {}, info() {} },
    authHeaders: headers => headers,
    _isSameOriginDashboardRequest: () => true,
    _retryableLocalRequest: () => false,
    _retryUrlVia127: () => null,
    showToast: message => toasts.push(message),
    showLoginScreen: () => { loginCalls += 1; },
  };
  vm.runInNewContext(dashboard.slice(start, end), context);
  await context.window.fetch('/api/projects');
  return { loginCalls, toasts };
}

test('a transient local 401 cannot replace the desktop with the remote token gate', async () => {
  const result = await loadAuthFailureHarness({ local: true });
  assert.equal(result.loginCalls, 0);
  assert.match(result.toasts[0], /desktop session will remain open/i);
  assert.doesNotMatch(result.toasts[0], /check your token/i);
});

test('a genuine remote 401 still opens the token gate', async () => {
  const result = await loadAuthFailureHarness({ local: false });
  assert.equal(result.loginCalls, 1);
  assert.match(result.toasts[0], /check your token/i);
});

async function loadShowLoginHarness({ local }) {
  const modals = await readFile(modalsPath, 'utf8');
  const start = modals.indexOf('var _localAutoAuthInterval = null;');
  const end = modals.indexOf('// ── New prompt modal', start);
  assert.ok(start >= 0 && end > start, 'login modal implementation must remain extractable');

  const login = { style: { display: 'none' } };
  const shell = { style: { display: '' } };
  const titlebar = { style: { display: '' } };
  const input = { value: '' };
  const elements = new Map([
    ['login-screen', login],
    ['login-token-input', input],
    ['electron-titlebar', titlebar],
  ]);
  const context = {
    window: { location: { hostname: local ? '127.0.0.1' : 'remote.example' } },
    document: {
      body: { classList: { contains: () => false } },
      getElementById: id => elements.get(id) || null,
      querySelector: selector => selector === '.has-shell' ? shell : null,
    },
    setInterval: () => 1,
    clearInterval() {},
    getStoredToken: () => null,
    _isLocalAuthBypassSession: () => local,
  };
  vm.createContext(context);
  vm.runInContext(modals.slice(start, end), context);
  context.showLoginScreen();
  return { login, shell, titlebar };
}

test('the login surface itself refuses Electron and loopback sessions', async () => {
  const result = await loadShowLoginHarness({ local: true });
  assert.equal(result.login.style.display, 'none');
  assert.equal(result.shell.style.display, '');
  assert.equal(result.titlebar.style.display, '');
});

test('the login surface remains available to genuine remote clients', async () => {
  const result = await loadShowLoginHarness({ local: false });
  assert.equal(result.login.style.display, 'flex');
  assert.equal(result.shell.style.display, 'none');
  assert.equal(result.titlebar.style.display, 'none');
});

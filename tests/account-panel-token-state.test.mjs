import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const main = await readFile(new URL('../electron/main.js', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} missing`);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') { depth -= 1; if (depth === 0) return source.slice(start, i + 1); }
  }
  throw new Error(`${name} unterminated`);
}

function sandbox(getAccountResult) {
  const context = {
    _sivantsAccount: { loggedIn: true, email: 'someone@example.test' },
    _sivantsSignedOutNotice: '',
    _sivantsRecheckInflight: null,
    _sivantsRecheckAt: 0,
    renders: 0,
    toasts: [],
    console: { warn() {} },
    Date,
    window: { orbit: { sivants: { getAccount: async () => getAccountResult } } },
    showToast(message, kind) { context.toasts.push({ message, kind }); },
    sivantsPanelRender() { context.renders += 1; },
  };
  vm.createContext(context);
  vm.runInContext(extractFunction(dashboard, '_sivantsRecheckSignedIn'), context);
  return context;
}

test('a vanished vault token flips the signed-in panel to the sign-in prompt', async () => {
  const context = sandbox({ loggedIn: false, tokenMissing: true });
  await vm.runInContext('_sivantsRecheckSignedIn("relay-not-logged-in")', context);
  assert.equal(context._sivantsAccount.loggedIn, false);
  assert.match(context._sivantsSignedOutNotice, /Sign in again/);
  assert.equal(context.toasts.length, 1);
  assert.equal(context.renders, 1);
  // A second relay status push right away does not hammer the vault.
  assert.equal(vm.runInContext('_sivantsRecheckSignedIn("relay-not-logged-in")', context), null);
});

test('a still-valid session stays signed in and clears any old notice', async () => {
  const context = sandbox({ loggedIn: true, email: 'someone@example.test' });
  context._sivantsSignedOutNotice = 'stale';
  await vm.runInContext('_sivantsRecheckSignedIn("vault-changed")', context);
  assert.equal(context._sivantsAccount.loggedIn, true);
  assert.equal(context._sivantsSignedOutNotice, '');
  assert.equal(context.toasts.length, 0);
});

test('the panel re-checks on the relay "Not logged in" status and on Sivants token vault changes', () => {
  assert.match(dashboard, /data\?\.lastError === 'Not logged in' && _sivantsAccount\?\.loggedIn\) _sivantsRecheckSignedIn\('relay-not-logged-in'\)/);
  assert.match(dashboard, /evt\?\.service === 'sivants-jwt'\) _sivantsRecheckSignedIn\('vault-changed'\)/);
  assert.match(dashboard, /data-sivants-signed-out-notice/);
});

test('the account IPC reads the vault token before trusting its cache', () => {
  const start = main.indexOf("ipcMain.handle('sivants:getAccount'");
  const body = main.slice(start, main.indexOf("ipcMain.handle('sivants:acceptTerms'", start));
  const tokenRead = body.indexOf("_getSivantsVaultKey('sivants-jwt')");
  const cacheUse = body.indexOf('return _getAccountCache;');
  assert.ok(tokenRead > 0 && cacheUse > tokenRead, 'token must be read before the cached account is returned');
  assert.match(body, /_getAccountCacheToken === jwt/);
  assert.match(body, /tokenMissing: true/);
});

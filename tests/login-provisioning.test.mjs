import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const mainSource = readFileSync(join(__dirname, '..', 'electron', 'main.js'), 'utf8');

function extractIpcHandler(channel) {
  const marker = `ipcMain.handle('${channel}',`;
  const start = mainSource.indexOf(marker);
  assert.notEqual(start, -1, `missing ${channel} IPC handler`);

  const asyncStart = mainSource.indexOf('async', start);
  assert.notEqual(asyncStart, -1, `missing async handler for ${channel}`);

  let depth = 0;
  let inString = null;
  let escaped = false;

  for (let i = asyncStart; i < mainSource.length; i += 1) {
    const ch = mainSource[i];
    const prev = mainSource[i - 1];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === inString && !(inString === '`' && prev === '$')) {
        inString = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      inString = ch;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return mainSource.slice(asyncStart, i + 1);
      }
    }
  }

  throw new Error(`could not extract ${channel} IPC handler`);
}

function makeHandler(channel, overrides = {}) {
  const calls = [];
  const sivantsConfig = {};
  const handlerSource = extractIpcHandler(channel);
  assert.doesNotMatch(handlerSource, /_provisionTunnel\(data\.token\)\.catch\(\(\)\s*=>\s*\{\}\)/);

  const deps = {
    SIVANTS_API: 'https://api.sivants.test',
    fetch: async () => ({
      ok: true,
      json: async () => ({
        token: `${channel}-token`,
        email: 'user@example.test',
        accountId: 'acct-1',
        id: 'acct-1',
        name: 'User Example',
      }),
    }),
    _setSivantsVaultKey: async (...args) => calls.push(['vault', ...args]),
    _loadSivantsConfig: async () => sivantsConfig,
    _normalizeSivantsAccount: (account = {}, fallback = {}) => {
      const email = account.email || fallback.email || '';
      return {
        email,
        accountId: account.accountId || account.id || fallback.accountId || '',
        name: account.name || fallback.name || email.split('@')[0],
        tier: account.tier || 'Free',
        is_admin: account.is_admin ?? false,
      };
    },
    _saveSivantsConfig: async (cfg) => calls.push(['saveConfig', { ...cfg }]),
    _provisionNodeApiKey: async (...args) => calls.push(['nodeApiKey', ...args]),
    _provisionTunnel: async (...args) => calls.push(['tunnel', ...args]),
    _clearSivantsProvisioningError: async () => calls.push(['clearProvisioningError']),
    _restartServerRelay: async (...args) => calls.push(['relay', ...args]),
    orbitStartupLog: (message) => calls.push(['log', message]),
    ...overrides,
  };

  const factory = new Function(
    'SIVANTS_API',
    'fetch',
    '_setSivantsVaultKey',
    '_loadSivantsConfig',
    '_normalizeSivantsAccount',
    '_saveSivantsConfig',
    '_provisionNodeApiKey',
    '_provisionTunnel',
    '_clearSivantsProvisioningError',
    '_restartServerRelay',
    'orbitStartupLog',
    `return (${handlerSource});`,
  );

  const handler = factory(
    deps.SIVANTS_API,
    deps.fetch,
    deps._setSivantsVaultKey,
    deps._loadSivantsConfig,
    deps._normalizeSivantsAccount,
    deps._saveSivantsConfig,
    deps._provisionNodeApiKey,
    deps._provisionTunnel,
    deps._clearSivantsProvisioningError,
    deps._restartServerRelay,
    deps.orbitStartupLog,
  );

  return { handler, calls };
}

function provisioningCalls(calls) {
  return calls.filter(([name]) => ['nodeApiKey', 'tunnel', 'clearProvisioningError', 'relay'].includes(name));
}

for (const channel of ['sivants:login', 'sivants:register']) {
  test(`${channel} awaits node API key, tunnel, then relay provisioning`, async () => {
    const { handler, calls } = makeHandler(channel);

    const result = channel === 'sivants:register'
      ? await handler({}, 'user@example.test', 'password', 'User Example')
      : await handler({}, 'user@example.test', 'password');

    assert.equal(result.ok, true);
    assert.deepEqual(provisioningCalls(calls).map(([name]) => name), ['nodeApiKey', 'tunnel', 'clearProvisioningError', 'relay']);

    const tunnelCall = provisioningCalls(calls).find(([name]) => name === 'tunnel');
    assert.equal(tunnelCall[3]?.failClosed, false);
  });

  test(`${channel} surfaces tunnel provisioning failure without throwing`, async () => {
    const { handler, calls } = makeHandler(channel, {
      _provisionTunnel: async (...args) => {
        calls.push(['tunnel', ...args]);
        throw new Error('tunnel failed');
      },
    });

    const result = channel === 'sivants:register'
      ? await handler({}, 'user@example.test', 'password', 'User Example')
      : await handler({}, 'user@example.test', 'password');

    assert.equal(result.ok, true);
    assert.equal(result.relayProvisioned, false);
    assert.equal(result.reason, 'Relay provisioning failed. Check the server log.');
    assert.deepEqual(provisioningCalls(calls).map(([name]) => name), ['nodeApiKey', 'tunnel']);

    const tunnelCall = provisioningCalls(calls).find(([name]) => name === 'tunnel');
    assert.equal(tunnelCall[3]?.failClosed, false);
  });
}

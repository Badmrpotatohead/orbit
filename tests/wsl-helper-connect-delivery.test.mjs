// Orbit — WSL helper connect delivery + detached provisioning contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  deliverHelperBundle,
  readHelperNodeId,
  writeOperatorBundleFile,
} from '../src/wsl-helper-connect-delivery.js';
import { buildHelperConnectBundle } from '../src/wsl-helper-connect.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NODE_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function bundle() {
  return buildHelperConnectBundle({
    nodeId: NODE_ID,
    accountId: 'acct_1',
    tunnel: { subdomain: 's', url: 'https://s.example', status: 'active' },
    apiKey: 'k-not-real',
    tunnelSecret: 't-not-real',
    oauthJwtSecret: 'o-not-real',
  });
}

test('the node id is read without root when the file is readable', async () => {
  const calls = [];
  const result = await readHelperNodeId('Ubuntu-24.04', {
    run: async (args) => { calls.push(args); return { status: 0, stdout: `${NODE_ID}\n`, stderr: '' }; },
  });
  assert.deepEqual(result, { ok: true, nodeId: NODE_ID });
  assert.equal(calls.length, 1, 'a readable file must not escalate to sudo');
  assert.ok(calls[0].includes('/usr/lib/orbit-node/node_id'), 'the published copy is read first');
});

test('a helper without the published copy falls back to the state file, then sudo', async () => {
  const calls = [];
  const result = await readHelperNodeId('Ubuntu-24.04', {
    run: async (args) => {
      calls.push(args);
      const readable = args.includes('/var/lib/orbit-node/.orbit/node_id') && !args.includes('sudo');
      return readable ? { status: 0, stdout: `${NODE_ID}\n`, stderr: '' } : { status: 1, stdout: '', stderr: 'No such file' };
    },
  });
  assert.deepEqual(result, { ok: true, nodeId: NODE_ID });
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('/usr/lib/orbit-node/node_id'));
  assert.ok(calls[1].includes('/var/lib/orbit-node/.orbit/node_id'));
  assert.ok(!calls[1].includes('sudo'));
});

test('a root-only node id yields the operator command instead of a guess', async () => {
  const result = await readHelperNodeId('Ubuntu-24.04', {
    run: async () => ({ status: 1, stdout: '', stderr: 'Permission denied' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'helper_node_id_requires_root');
  assert.equal(result.command, 'wsl.exe -d Ubuntu-24.04 -- sudo cat /var/lib/orbit-node/.orbit/node_id');
});

test('the bundle travels on stdin, never in argv', async () => {
  const seen = [];
  const value = bundle();
  const result = await deliverHelperBundle('Ubuntu-24.04', value, {
    agentSessions: true,
    run: async (args, options) => { seen.push({ args, options }); return { status: 0, stdout: '{"applied":true}', stderr: '' }; },
  });
  assert.equal(result.ok, true);
  assert.equal(result.delivery, 'sudo_nopasswd');
  const call = seen[0];
  assert.equal(JSON.stringify(call.args).includes(value.apiKey), false, 'the API key must not appear in argv');
  assert.ok(call.args.includes('ORBIT_HELPER_AGENT_SESSIONS=1'));
  assert.ok(call.args.join(' ').endsWith('orbit-node-admin.sh connect -'));
  assert.equal(JSON.parse(call.options.input).apiKey, value.apiKey);
});

test('a password prompt falls back to a 0600 file and one command', async () => {
  const value = bundle();
  const result = await deliverHelperBundle('Ubuntu-24.04', value, {
    run: async () => ({ status: 1, stdout: '', stderr: 'sudo: a password is required' }),
  });
  assert.equal(result.code, 'operator_command_required');
  assert.equal(result.expiresAt, value.expiresAt);
  assert.match(result.command, /^sudo bash -c '.*orbit-node-admin\.sh connect - < \/mnt\/[a-z]\//);
  assert.equal(existsSync(result.windowsPath), true);
  result.cleanup();
  assert.equal(existsSync(result.windowsPath), false, 'the fallback file must be removable');
});

test('a helper refusal is surfaced, not papered over with a command', async () => {
  const result = await deliverHelperBundle('Ubuntu-24.04', bundle(), {
    run: async () => ({ status: 3, stdout: '', stderr: 'helper_node_mismatch: issued for a different node.' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'helper_refused');
  assert.equal(result.command, undefined);
});

test('the fallback file is written private and expires on its own', async () => {
  const file = writeOperatorBundleFile('{"a":1}\n', { ttlMs: 5 });
  assert.equal(readFileSync(file.windowsPath, 'utf8'), '{"a":1}\n');
  await new Promise((done) => setTimeout(done, 40));
  assert.equal(existsSync(file.windowsPath), false, 'the bundle must not outlive its window');
  file.cleanup();
});

// The desktop must provision FOR the helper using the one existing
// implementation, in a mode that writes nothing into this machine's state.
test('detached provisioning is parameterised, not duplicated', () => {
  const main = readFileSync(resolve(ROOT, 'electron/main.js'), 'utf8');
  assert.equal((main.match(/^async function _provisionTunnel\(/gm) || []).length, 1);
  assert.equal((main.match(/^async function _provisionFreshNodeKey\(/gm) || []).length, 1);
  assert.ok(main.includes('const detached = options.detached === true;'));

  const tunnel = main.slice(
    main.indexOf('async function _provisionTunnel('),
    main.indexOf('// ── OAuth localhost callback handler'),
  );
  // Every local write in the tunnel path is gated on !detached.
  assert.ok(tunnel.includes('if (!detached) {\n      cfg.tunnel = tunnelRecord;\n      saveConfig(cfg);'));
  assert.ok(tunnel.includes("if (!detached) await _setSivantsVaultKey('oauth-jwt-secret'"));
  assert.ok(tunnel.includes("if (!detached) await _setSivantsVaultKey('TUNNEL_SECRET'"));
  // A detached run may never inherit this machine's node id.
  assert.ok(tunnel.includes('resolvedNodeId = detached\n      ? String(nodeId || \'\').trim()'));

  const key = main.slice(
    main.indexOf('async function _provisionFreshNodeKey('),
    main.indexOf("ipcMain.handle('sivants:startGoogleSignIn'"),
  );
  assert.ok(key.includes("if (!detached) {\n      await _setSivantsVaultKey('sivants-api-key', data.key);"));
  assert.ok(key.includes('a detached API key requires an explicit node id'));

  // The connect handler passes an explicit helper node id to both.
  const handler = main.slice(
    main.indexOf("ipcMain.handle('sivants:connectHelper'"),
    main.indexOf("ipcMain.handle('sivants:disconnectHelper'"),
  );
  assert.ok(handler.includes('_provisionTunnel(jwt, { nodeId, newAccountId: accountId }, { failClosed: true, detached: true })'));
  assert.ok(handler.includes('_provisionFreshNodeKey(jwt, nodeId, { failClosed: true, detached: true'));
  assert.ok(handler.includes('NODE_LIMIT_REACHED'), 'the existing node-limit message must still surface');
  // Only the redacted form may reach a log.
  assert.ok(handler.includes('redactHelperConnectBundle(bundle)'));
  assert.equal(/orbitStartupLog\([^\n]*bundle\.apiKey/.test(handler), false);
});

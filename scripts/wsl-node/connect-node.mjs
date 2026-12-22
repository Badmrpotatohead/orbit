#!/usr/bin/env node
// Orbit — helper-side connect/disconnect prep.
//
// Runs as the `orbit-node` service user under the INSTALLED Electron runtime,
// launched by `orbit-node-admin.sh connect|disconnect`. It imports the
// installed app's own vault/config modules — the same pattern the Phase 9B
// certification prep uses — so nothing here re-implements Orbit's storage.
//
// The bundle arrives in ORBIT_CONNECT_BUNDLE (process environment, readable
// only by this user and root). It is validated against THIS node's own
// /var/lib/orbit-node/.orbit/node_id before a single write happens, and only
// the redacted form is ever printed.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const VERSION_ROOT = process.env.ORBIT_CONNECT_APP_ROOT || '/opt/orbit-node/current';
const NODE_ID_FILE = '/var/lib/orbit-node/.orbit/node_id';

assert.equal(process.platform, 'linux');
assert.notEqual(process.getuid?.(), 0, 'connect prep must not run as root');
assert.ok(existsSync(`${VERSION_ROOT}/app/src/config.js`), 'installed Orbit app not found');

const installed = (relative) => pathToFileURL(`${VERSION_ROOT}/app/${relative}`).href;
const {
  assertBundleMatchesNode,
  parseHelperNodeId,
  redactHelperConnectBundle,
} = await import(installed('src/wsl-helper-connect.js'));

const localNodeId = parseHelperNodeId(readFileSync(NODE_ID_FILE, 'utf8'));

let bundle;
try {
  bundle = JSON.parse(String(process.env.ORBIT_CONNECT_BUNDLE || ''));
} catch {
  process.stderr.write('connect bundle is not valid JSON\n');
  process.exit(2);
}

const config = await import(installed('src/config.js'));
const vault = await import(installed('src/vault.js'));
const vaultKey = await import(installed('src/vault-key.js'));
await vaultKey.primeMasterPasswordCache();

// The account this node already belongs to, when it belongs to one. A bundle
// for a different account is refused rather than silently re-homing the node.
const existingAccountId = (() => {
  try {
    return String(config.loadConfig()?.sivants?.accountId || '').trim() || null;
  } catch {
    return null;
  }
})();

try {
  assertBundleMatchesNode(bundle, { nodeId: localNodeId, accountId: existingAccountId });
} catch (error) {
  process.stderr.write(`${error.code || 'bundle_rejected'}: ${error.message}\n`);
  process.exit(3);
}

if (!vault.isVaultInitialized()) {
  const { randomBytes } = await import('node:crypto');
  await vault.initVault(randomBytes(48).toString('base64url'));
}

if (bundle.action === 'connect') {
  await vault.setSecret('sivants-api-key', bundle.apiKey, 'Sivants relay key provisioned by the Orbit desktop');
  await vault.setSecret('TUNNEL_SECRET', bundle.tunnelSecret, 'Sivants tunnel secret');
  await vault.setSecret('oauth-jwt-secret', bundle.oauthJwtSecret, 'Sivants OAuth JWT secret');
  await vault.setSecret('sivants-node-id', localNodeId, 'Stable node identity');
  await vault.setSecret('sivants-node-key-provisioned-for', localNodeId, 'Node the current key was cut against');
  config.mutateConfig((draft) => {
    draft.sivants = {
      ...(draft.sivants || {}),
      loggedIn: true,
      relayEnabled: true,
      accountId: bundle.accountId,
      nodeName: bundle.nodeLabel,
    };
    draft.tunnel = { ...bundle.tunnel };
    draft.settings = { ...(draft.settings || {}), nodeName: bundle.nodeLabel };
  });
} else {
  for (const key of ['sivants-api-key', 'TUNNEL_SECRET', 'oauth-jwt-secret', 'sivants-node-key-provisioned-for']) {
    try { await vault.deleteSecret(key); } catch { /* absent is the desired end state */ }
  }
  config.mutateConfig((draft) => {
    draft.sivants = {
      ...(draft.sivants || {}),
      loggedIn: false,
      relayEnabled: false,
      accountId: null,
    };
    draft.tunnel = { mode: draft.tunnel?.mode || 'sivants', subdomain: null, url: null, status: 'unprovisioned' };
  });
}

process.stdout.write(`${JSON.stringify({
  applied: true,
  nodeId: localNodeId,
  bundle: redactHelperConnectBundle(bundle),
})}\n`);

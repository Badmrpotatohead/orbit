// src/plugins/plugin-host-root.js
// Where Orbit's own node_modules live (#6503).
//
// First-party plugins are seeded into ~/.orbit/plugins/<id>, which is outside
// the application tree, so Node's upward node_modules walk starting at a plugin
// file can never reach Orbit's dependencies. A plugin that needs a host-provided
// native module — notably the better-sqlite3 build compiled against the running
// Electron ABI — has no way to find it on its own.
//
// The loader publishes this root into the environment (ORBIT_HOST_ROOT) at
// import time so plugin code, which is CommonJS and cannot import this ESM
// module, can read it synchronously. An operator-supplied ORBIT_HOST_ROOT wins,
// which keeps the value overridable and makes publishing idempotent.

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_PLUGINS_DIR = dirname(fileURLToPath(import.meta.url));
// Dev and tests run from the repo checkout: src/plugins/ -> src/ -> repo root.
const REPO_ROOT = resolve(join(SRC_PLUGINS_DIR, '..', '..'));

/**
 * Absolute path of the directory whose node_modules holds Orbit's dependencies.
 * Packaged builds unpack src/ and the declared native modules side by side in
 * resources/app.asar.unpacked (see asarUnpack in package.json), so that is the
 * packaged answer; the repo root is the dev answer.
 */
export function resolveOrbitHostRoot() {
  const candidates = [];
  if (process.env.ORBIT_HOST_ROOT) candidates.push(process.env.ORBIT_HOST_ROOT);
  if (process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'app.asar.unpacked'));
    candidates.push(join(process.resourcesPath, 'app.asar'));
  }
  candidates.push(REPO_ROOT);

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (existsSync(join(candidate, 'node_modules'))) return resolve(candidate);
    } catch { /* unreadable candidate — try the next one */ }
  }
  return REPO_ROOT;
}

/**
 * Resolve the host root and expose it as ORBIT_HOST_ROOT for plugin processes
 * and CommonJS plugin modules. Returns the published value.
 */
export function publishOrbitHostRoot() {
  const root = resolveOrbitHostRoot();
  process.env.ORBIT_HOST_ROOT = root;
  return root;
}

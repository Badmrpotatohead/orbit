#!/usr/bin/env node
// Installs the correct better-sqlite3 prebuilt binary for the bundled Electron version.
// Run after any npm install, or via postinstall.
// Avoids the need for Visual Studio Build Tools.

const fs = require('fs');
const { execSync, spawnSync } = require('../src/managed-child-process.cjs');
const path = require('path');

const electronPkg = path.join(__dirname, '..', 'node_modules', 'electron', 'package.json');
const electronVersion = require(electronPkg).version;
const bs3Dir = path.join(__dirname, '..', 'node_modules', 'better-sqlite3');
const bs3Binary = path.join(bs3Dir, 'build', 'Release', 'better_sqlite3.node');

// ── ABI verification (#2170) ───────────────────────────────────────────────
// Confirm the freshly built better_sqlite3.node actually loads under the
// Electron ABI. Lightweight path: spawn the bundled Electron binary as plain
// Node (ELECTRON_RUN_AS_NODE=1 — no window, no display, safe in a headless
// queue-runner context) and require better-sqlite3 inside it. A successful
// require under Electron-Node proves the binary matches Electron's ABI.
// Booting full Electron is deliberately avoided.
function verifyAbi({ afterFetch = false } = {}) {
  let electronExe = null;
  try {
    // The `electron` package's main export is the path to the binary.
    electronExe = require('electron');
  } catch {
    electronExe = null;
  }

  if (!electronExe || typeof electronExe !== 'string') {
    console.error('[fix-better-sqlite3] ABI verification FAILED — could not resolve the Electron binary.');
    return false;
  }

  if (!fs.existsSync(bs3Binary)) {
    console.error('[fix-better-sqlite3] ABI verification FAILED — better_sqlite3.node is absent.');
    return false;
  }

  const checkCode =
    'const D = require(' + JSON.stringify(bs3Dir) + ');' +
    'const db = new D(":memory:"); db.pragma("user_version"); db.close();' +
    'process.stdout.write(String(process.versions.modules));';
  const res = spawnSync(electronExe, ['-e', checkCode], {
    env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  const abi = (res.stdout || '').trim();
  if (res.status === 0 && /^\d+$/.test(abi)) {
    console.log(`[fix-better-sqlite3] ABI verification OK — better_sqlite3.node loads under Electron-Node (NODE_MODULE_VERSION ${abi}).`);
    return true;
  }

  console.error(
    `[fix-better-sqlite3] ABI verification FAILED — the ${afterFetch ? 'freshly built ' : ''}better_sqlite3.node does not load under Electron-Node.`
  );
  if (res.stderr) console.error(String(res.stderr).trim());
  if (res.error) console.error(String(res.error.message || res.error));
  return false;
}

if (verifyAbi()) {
  console.log('[fix-better-sqlite3] Existing better_sqlite3.node is already correct; skipping prebuilt fetch.');
} else {
  console.log(`[fix-better-sqlite3] Installing prebuilt for Electron ${electronVersion}...`);

  try {
    execSync(
      `npx prebuild-install --runtime electron --target ${electronVersion} --dist-url https://electronjs.org/headers --force`,
      {
        cwd: bs3Dir,
        stdio: 'inherit',
        shell: true,
      }
    );
    console.log('[fix-better-sqlite3] Done.');
  } catch (err) {
    const failureText = [err && err.message, err && err.stdout, err && err.stderr]
      .filter(Boolean)
      .map(String)
      .join('\n');
    if ((err && err.code === 'EBUSY') || /\bEBUSY\b/i.test(failureText)) {
      console.error(
        '[fix-better-sqlite3] Failed: EBUSY — better_sqlite3.node is loaded by a running process and cannot be replaced while that process lives.'
      );
    } else {
      console.error('[fix-better-sqlite3] Failed to fetch the better-sqlite3 prebuilt:', failureText || 'unknown error');
    }
    process.exit(1);
  }

  if (!verifyAbi({ afterFetch: true })) {
    process.exit(1);
  }
}

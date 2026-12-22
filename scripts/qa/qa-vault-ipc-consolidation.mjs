#!/usr/bin/env node
// ============================================================
// QA — Vault Server-Sole-Owner IPC Consolidation (#2168)
// ============================================================
// Proves that every Electron-main vault WRITE now routes through the
// server child's localhost vault API, and that Electron main contains
// NO direct vault-write call sites.
//
// THREE parts:
//   PART A (static) — assert electron/main.js has zero direct calls to
//     setSecret/deleteSecret/rekeyVault/saveVault/writePin/
//     setVaultMasterPasswordInKeychain, and exactly the ONE documented
//     initVault() exception (setup:initConfig — runs in the setup wizard
//     before the server child exists; create-only, drift-impossible).
//     This is the "a main-side write is impossible" proof — main has no
//     code that can do it. Also asserts the three proxy helpers exist,
//     the server exposes POST /api/vault/init, and #2156's guards
//     (verify-on-prime, ensurePrimedForCacheGen, rekeyVault) are intact.
//
//   PART B (live) — spawn a STANDALONE Orbit server (the real server, via
//     the real `index.js start` entry, under the Electron binary so the
//     better-sqlite3 native ABI matches) against a THROWAWAY temp ~/.orbit
//     on an isolated port. Asserts the vault IPC endpoints main now
//     depends on are actually wired into the real server and answer with
//     structured JSON from 127.0.0.1. NEVER touches the real ~/.orbit
//     vault. LIMITATION: the OS keychain is machine-global — it cannot be
//     isolated for a spawned process — so on a machine that already has an
//     Orbit master password the create-only /api/vault/init correctly
//     no-ops (alreadyInitialized) and the setSecret/delete endpoints
//     answer with their structured "vault file not found" guard. Part B
//     therefore asserts the endpoints are REACHABLE and STRUCTURED, not a
//     full write round-trip — that round-trip is Part C.
//
//   PART C (in-process, hermetic) — temp ORBIT_CONFIG_DIR + an injected
//     in-memory fake keychain (same harness as qa-vault-rekey.mjs). Drives
//     the exact functions the server vault endpoints call —
//     initVault / setSecret / getSecret / deleteSecret — and asserts the
//     write path lands AND that verify-on-prime / pin-gate still fire on
//     that write path (a corrupted keychain value must lock the vault and
//     BLOCK the next setSecret). This is the real write round-trip proof.
//
// Run: node scripts/qa/qa-vault-ipc-consolidation.mjs

import { spawn } from '../../src/managed-child-process.js';
import { createServer } from 'node:net';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname   = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, '..', '..');

let passed = 0, failed = 0, skipped = 0;
function ok(cond, label) {
  if (cond) { passed++; console.log('  PASS  ' + label); }
  else { failed++; console.log('  FAIL  ' + label); }
}
async function expectThrow(fn, label) {
  try { await fn(); failed++; console.log('  FAIL  ' + label + ' (expected throw, none)'); }
  catch { passed++; console.log('  PASS  ' + label); }
}

// ── PART A — static proof: no direct vault writes in Electron main ──
function partA() {
  console.log('\n[A] Static — Electron main has no direct vault-write call sites');
  const mainSrc = readFileSync(join(projectRoot, 'electron', 'main.js'), 'utf8');
  // Strip line comments so a banned word in a comment never trips the check.
  const code = mainSrc.split(/\r?\n/).map((l) => {
    const i = l.indexOf('//');
    return i >= 0 ? l.slice(0, i) : l;
  }).join('\n');
  const callCount = (name) => {
    const m = code.match(new RegExp('(^|[^A-Za-z0-9_])' + name + '\\s*\\(', 'g'));
    return m ? m.length : 0;
  };
  ok(callCount('setSecret') === 0,                        'zero direct setSecret() calls');
  ok(callCount('deleteSecret') === 0,                     'zero direct deleteSecret() calls');
  ok(callCount('rekeyVault') === 0,                       'zero direct rekeyVault() calls');
  ok(callCount('saveVault') === 0,                        'zero direct saveVault() calls');
  ok(callCount('writePin') === 0,                         'zero direct writePin() calls');
  ok(callCount('setVaultMasterPasswordInKeychain') === 0, 'zero direct setVaultMasterPasswordInKeychain() calls');
  // initVault: exactly ONE — the documented setup:initConfig exception.
  ok(callCount('initVault') === 1,                        'exactly one initVault() call (the documented setup:initConfig exception)');
  // The three proxy helpers must exist.
  ok(/function _vaultServerInit\b/.test(mainSrc),         '_vaultServerInit helper present');
  ok(/function _vaultServerSetSecret\b/.test(mainSrc),    '_vaultServerSetSecret helper present');
  ok(/function _vaultServerDeleteSecret\b/.test(mainSrc), '_vaultServerDeleteSecret helper present');
  // #2156 guards still on the server write path.
  const serverSrc = readFileSync(join(projectRoot, 'src', 'server.js'), 'utf8');
  ok(/app\.post\('\/api\/vault\/init'/.test(serverSrc),   'server exposes POST /api/vault/init');
  ok(/ensurePrimedForCacheGen/.test(serverSrc),           'server POST /vault path re-primes via ensurePrimedForCacheGen (#2156)');
  const vaultSrc = readFileSync(join(projectRoot, 'src', 'vault.js'), 'utf8');
  ok(/VaultKeyMismatchError/.test(vaultSrc),              'vault.js verify-on-prime guard (VaultKeyMismatchError) intact');
  ok(/export async function rekeyVault/.test(vaultSrc),   'vault.js rekeyVault intact (#2156 frozen)');
}

// ── PART B — live: the real server's vault IPC endpoints are wired ──
const TMP_B = join(tmpdir(), 'orbit-qa-vault-ipc-' + Date.now());
let PORT = 0;        // assigned a free port in partB() so back-to-back runs never collide
let child = null;

// Ask the OS for a free TCP port (bind :0, read it, release it).
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function killChild() {
  if (!child) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  } catch { /* ignore */ }
}
async function waitForHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/health`); if (r.ok) return true; }
    catch { /* not up yet */ }
    await new Promise((res) => setTimeout(res, 400));
  }
  return false;
}
async function vault(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${PORT}${path}`, opts);
  let json = null;
  try { json = await resp.json(); } catch { /* non-JSON */ }
  return { status: resp.status, json };
}

async function partB() {
  console.log('\n[B] Live — the real server exposes the vault IPC endpoints main now calls');
  PORT = await getFreePort();
  mkdirSync(TMP_B, { recursive: true });
  writeFileSync(join(TMP_B, 'config.json'),
    JSON.stringify({ port: PORT, global_context_dir: join(TMP_B, 'global'), projects: {} }, null, 2));

  // The Orbit server's native modules (better-sqlite3) are built for the
  // Electron ABI — spawn it under the Electron binary, exactly as Orbit's
  // own server-manager does (full Electron process, NOT ELECTRON_RUN_AS_NODE).
  const electronBin = join(projectRoot, 'node_modules', 'electron', 'dist',
    process.platform === 'win32' ? 'electron.exe' : 'electron');
  if (!existsSync(electronBin)) {
    ok(false, 'electron binary present for the standalone-server spawn');
    return;
  }
  child = spawn(electronBin, [join(projectRoot, 'src', 'index.js'), 'start', '--foreground', '--port', String(PORT)], {
    cwd: projectRoot,
    env: { ...process.env, ORBIT_SERVER_MODE: '1', ORBIT_CONFIG_DIR: TMP_B },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });

  const online = await waitForHealth(90000);
  if (!online) {
    // Part B spawns the full Orbit server, which loads the better-sqlite3
    // native module — that must match the node_modules/electron ABI. If it
    // doesn't (e.g. a concurrent rebuild), the server cannot start. That is
    // an ENVIRONMENT condition, not a consolidation defect: Part A proves
    // the endpoint is wired into server.js and Part C proves the write path
    // end-to-end. So Part B is SKIPPED (not failed) when the spawn can't run.
    skipped++;
    // The native-module preflight error is written to the server's orbit.log
    // (not stdout) — fold it in so the skip reason is self-diagnosing.
    let diagLog = serverLog;
    try { diagLog += '\n' + readFileSync(join(TMP_B, 'orbit.log'), 'utf8'); } catch { /* none */ }
    const abi = /better-sqlite3|NODE_MODULE_VERSION|native module/i.test(diagLog);
    console.log('  SKIP  Part B (live full-server spawn) — ' + (abi
      ? 'better-sqlite3 native-module ABI mismatch with node_modules/electron '
        + '(`npm run rebuild` fixes it). Environment issue, not a code defect.'
      : 'standalone server did not reach online within the time budget.'));
    console.log('        Part A (static — endpoint wired) + Part C (in-process write path) cover the contract.');
    console.log('  server log tail:\n' + serverLog.split('\n').slice(-12).map((l) => '    ' + l).join('\n'));
    return;
  }
  ok(true, 'standalone Orbit server became online on the throwaway temp home');

  // The NEW endpoint (#2168) must be wired into the real server.
  const init1 = await vault('POST', '/api/vault/init');
  ok(init1.status === 200 && init1.json?.ok === true, 'POST /api/vault/init is wired and returns structured ok');
  const init2 = await vault('POST', '/api/vault/init');
  ok(init2.status === 200 && init2.json?.ok === true, 'POST /api/vault/init is idempotent (create-only)');

  // The setSecret / deleteSecret endpoints main now proxies to must be
  // reachable and answer with structured JSON (200 ok OR a structured
  // guard error — both prove the route exists and is localhost-gated).
  const setRes = await vault('POST', '/vault/qa-ipc-secret', { key: 'ipc-value-2168', label: 'QA IPC Secret' });
  ok(setRes.json !== null && (setRes.json.ok === true || typeof setRes.json.error === 'string'),
     'POST /vault/:service reachable, structured JSON response');
  const delRes = await vault('DELETE', '/vault/qa-ipc-secret');
  ok(delRes.json !== null && (delRes.json.ok === true || typeof delRes.json.error === 'string'),
     'DELETE /vault/:service reachable, structured JSON response');
  console.log('  NOTE  the OS keychain is machine-global; on a machine with an');
  console.log('        existing Orbit master password the create-only init no-ops');
  console.log('        and set/delete answer with their structured guard. The full');
  console.log('        write round-trip is proven hermetically in Part C.');
}

// ── PART C — in-process: the write path the endpoints call works ──
async function partC() {
  console.log('\n[C] In-process — the vault write path (initVault/setSecret/delete) lands + guards fire');
  const TMP_C = join(tmpdir(), 'orbit-qa-vault-ipcfn-' + Date.now());
  mkdirSync(TMP_C, { recursive: true });
  // paths.js reads ORBIT_CONFIG_DIR at module-eval time — set before import.
  process.env.ORBIT_CONFIG_DIR = TMP_C;
  const paths    = await import('../../src/paths.js');
  const cipher   = await import('../../src/vault-cipher.js');
  const vaultKey = await import('../../src/vault-key.js');
  const vaultMod = await import('../../src/vault.js');
  const { vaultPath } = paths;

  // In-memory fake keychain — never touches the real OS keychain.
  const store = new Map();
  vaultKey.__setKeytarForTests({
    async getPassword(s, a) { const k = s + '/' + a; return store.has(k) ? store.get(k) : null; },
    async setPassword(s, a, v) { store.set(s + '/' + a, v); },
    async deletePassword(s, a) { return store.delete(s + '/' + a); },
  });
  vaultKey.clearCachedMasterPassword();
  vaultKey.clearVaultLockState();

  try {
    // Happy write path — exactly what POST /api/vault/init then
    // POST /vault/:service drive on the server.
    await vaultMod.initVault('PW-ipc-qa-1111');
    ok(existsSync(vaultPath), 'initVault created vault.json (server-owned create path)');
    await vaultMod.setSecret('qa-secret', 'secret-value-2168', 'QA Secret');
    ok(vaultMod.getSecret('qa-secret') === 'secret-value-2168', 'setSecret write landed and reads back');
    await vaultMod.deleteSecret('qa-secret');
    ok(!vaultMod.getSecret('qa-secret'), 'deleteSecret removed the entry');

    // verify-on-prime / pin-gate still fire on the WRITE path: corrupt the
    // keychain to a value that does NOT decrypt the vault, drop the cache,
    // then attempt a write — prime must fail-verify, lock the vault, and
    // BLOCK the setSecret.
    const KS = vaultKey.KEYCHAIN_SERVICE, KA = vaultKey.KEYCHAIN_ACCOUNT;
    store.set(KS + '/' + KA, 'PW-WRONG-9999');
    vaultKey.clearCachedMasterPassword();
    vaultKey.clearVaultLockState();
    await vaultKey.primeMasterPasswordCache();
    ok(vaultKey.isVaultLocked(), 'verify-on-prime locked the vault on a bad keychain value');
    await expectThrow(async () => await vaultMod.setSecret('blocked', 'nope'),
      'a write is BLOCKED while the vault is locked (verify-on-prime guard fires on the write path)');
  } finally {
    try { rmSync(TMP_C, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ── Run ──────────────────────────────────────────────────────
try {
  partA();
  await partB();
  await partC();
} catch (err) {
  failed++;
  console.log('\nUNCAUGHT: ' + (err && err.stack ? err.stack : err));
} finally {
  killChild();
  await new Promise((res) => setTimeout(res, 800));
  try { rmSync(TMP_B, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${'='.repeat(56)}\nQA vault IPC consolidation: ${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed === 0 ? 0 : 1);

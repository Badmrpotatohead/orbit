#!/usr/bin/env node
// Bake the single shared Memtrace OEM license key into the build.
//
// Key precedence:
//   1. env MEMTRACE_OEM_LICENSE_KEY (explicit override / CI)
//   2. Orbit vault service "memtrace:oem_license_key"
//   3. Keyless build (warn, no hard-fail)
//
// The vault read is wrapped in try/catch because keytar (used internally) is
// built against Electron's ABI and may fail to load under plain `node`.
// A keytar load failure degrades to env-only / keyless — never hard-fails.
//
// The baked file (resources/memtrace/memtrace-oem-key.json) is GITIGNORED and
// bundled via electron-builder `extraResources`. At first run Orbit seeds the
// key into the vault (see electron/main.js _seedMemtraceLicenseKeyFromBakedFile).
//
// Dispatch sets ORBIT_RELEASE_BUILD=1. Release builds must not contain the
// baked key: this script removes a stale file and exits without writing one.
//
// The key literal is NEVER logged or committed to git.

import { existsSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'fs';
import { homedir }                                      from 'os';
import { join, dirname, resolve }                       from 'path';
import { fileURLToPath, pathToFileURL }                 from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_DIR   = join(__dirname, '..', 'resources', 'memtrace');
const OUT_FILE  = join(OUT_DIR, 'memtrace-oem-key.json');

export async function bakeMemtraceLicense({
  releaseBuild = process.env.ORBIT_RELEASE_BUILD === '1',
  outDir = OUT_DIR,
  outFile = join(outDir, 'memtrace-oem-key.json'),
  env = process.env,
  log = console,
  readVaultKey = null,
} = {}) {
  // Always ensure the output dir exists so electron-builder's extraResources
  // `from: resources/memtrace` entry resolves even on a keyless build.
  mkdirSync(outDir, { recursive: true });

  if (releaseBuild) {
    if (existsSync(outFile)) {
      rmSync(outFile, { force: true });
      log.log(`[bake-memtrace-license] ORBIT_RELEASE_BUILD=1; removed stale baked OEM key at ${outFile}`);
    } else {
      log.log('[bake-memtrace-license] ORBIT_RELEASE_BUILD=1; skipping baked OEM key.');
    }
    return { baked: false, releaseBuild: true, outFile };
  }

  // --- 1. env override (CI / explicit) ---
  let key = String(env.MEMTRACE_OEM_LICENSE_KEY || '').trim();

  // --- 1b. Local key file (recommended for local install builds) ---
  // Drop the OEM key — one line, nothing else — into
  //   ~/.apple-notary/memtrace-oem-license.key
  // or, for backwards compatibility:
  //   ~/.orbit/memtrace-oem-license.key
  // to bake licensed installers with no env setup and without an unlockable vault
  // (the vault's master key is only reachable inside the running app, so a build
  // process cannot read it). The file lives OUTSIDE the repo, so it can never be
  // committed.
  if (!key) {
    try {
      const orbitDir = env.ORBIT_CONFIG_DIR || join(homedir(), '.orbit');
      const keyFiles = [
        join(homedir(), '.apple-notary', 'memtrace-oem-license.key'),
        join(orbitDir, 'memtrace-oem-license.key'),
      ];
      const keyFile = keyFiles.find((candidate) => existsSync(candidate));
      if (keyFile) {
        // Strip ALL whitespace and control chars — recovers the key when a paste
        // picked up wrapping/formatting (spaces, newlines, tabs, form-feeds). A
        // real key contains none of these, so this never removes a valid char.
        key = readFileSync(keyFile, 'utf8').replace(/\s+/g, '');
        if (key) log.log('[bake-memtrace-license] key sourced from local key file.');
      }
    } catch { /* ignore and fall through */ }
  }

  // --- 2. Orbit vault fallback ---
  if (!key) {
    try {
      if (typeof readVaultKey === 'function') {
        const vaultKey = readVaultKey();
        if (vaultKey) {
          key = String(vaultKey).trim();
          if (key) log.log('[bake-memtrace-license] key sourced from Orbit vault.');
        }
      } else {
        // Dynamically import vault so a keytar ABI mismatch doesn't crash the
        // entire script — the import will throw and we degrade gracefully.
        const vaultPath = join(__dirname, '..', 'src', 'vault.js');
        // ESM import() needs a file:// URL, not a raw Windows absolute path —
        // `C:\...` throws "Received protocol 'c:'" on the Windows ESM loader.
        const { getSecret } = await import(pathToFileURL(vaultPath).href);
        const vaultKey = getSecret('memtrace:oem_license_key');
        if (vaultKey) {
          key = String(vaultKey).trim();
          log.log('[bake-memtrace-license] key sourced from Orbit vault.');
        }
      }
    } catch (err) {
      // keytar native module failed to load (plain node ABI mismatch) or vault
      // is uninitialised — warn and fall through to keyless.
      log.warn('[bake-memtrace-license] vault read skipped (keytar/vault unavailable):', err.message);
    }
  }

  // --- 3. keyless ---
  if (!key) {
    log.warn('[bake-memtrace-license] No key found (env unset, vault unavailable or empty) — building KEYLESS. Memtrace will run unlicensed until a key is supplied.');
    try { if (existsSync(outFile)) rmSync(outFile); } catch { /* best effort */ }
    return { baked: false, releaseBuild: false, outFile };
  }

  writeFileSync(outFile, JSON.stringify({ MEMTRACE_LICENSE_KEY: key }), 'utf8');
  log.log(`[bake-memtrace-license] wrote baked shared OEM key to ${outFile}`);
  return { baked: true, releaseBuild: false, outFile };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await bakeMemtraceLicense();

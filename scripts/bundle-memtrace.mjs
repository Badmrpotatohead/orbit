#!/usr/bin/env node
// Stage the Memtrace npm package into resources/memtrace/package so packaged
// Orbit builds can provision Memtrace offline on first run.

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { execSync } from '../src/managed-child-process.js';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The pin itself lives in src/memtrace-pin.js (single source of truth, shared with the
// electron/main.js background-install fallback). Re-exported so existing importers keep working.
import {
  MEMTRACE_BUNDLE_VERSION, MEMTRACE_BUNDLE_PACKAGE, MEMTRACE_BUNDLE_REGISTRY, MEMTRACE_BUNDLE_SPEC,
  MEMTRACE_PLATFORM_PACKAGES, resolveMemtraceBundleSpec,
} from '../src/memtrace-pin.js';
export {
  MEMTRACE_BUNDLE_VERSION, MEMTRACE_BUNDLE_PACKAGE, MEMTRACE_BUNDLE_REGISTRY, MEMTRACE_BUNDLE_SPEC,
  MEMTRACE_PLATFORM_PACKAGES, resolveMemtraceBundleSpec,
};

function readPkgVersion(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version; } catch { return null; }
}

// Returns the staged memtrace + platform package versions and throws when they disagree
// with each other (or with `expectedVersion` when it is an exact version).
export function verifyStagedMemtrace(packageDir, expectedVersion) {
  const nm = join(packageDir, 'node_modules');
  const found = { memtrace: readPkgVersion(join(nm, 'memtrace')) };
  if (!found.memtrace) throw new Error(`Staged memtrace package.json missing under ${nm}`);
  for (const name of MEMTRACE_PLATFORM_PACKAGES) {
    const v = readPkgVersion(join(nm, name)) || readPkgVersion(join(nm, 'memtrace', 'node_modules', name));
    if (v) found[name] = v;
  }
  for (const [name, v] of Object.entries(found)) {
    if (v !== found.memtrace) {
      throw new Error(`Memtrace bundle version mismatch: ${name}@${v} vs memtrace@${found.memtrace}`);
    }
  }
  if (/^\d+\.\d+\.\d+/.test(String(expectedVersion || '')) && found.memtrace !== expectedVersion) {
    throw new Error(`Staged memtrace@${found.memtrace} does not match requested ${expectedVersion}`);
  }
  return found;
}

function main() {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const root = join(__dirname, '..');
  // ORBIT_MEMTRACE_BUNDLE_OUT_DIR lets a check run stage into a scratch dir instead of resources/.
  const outOverride = String(process.env.ORBIT_MEMTRACE_BUNDLE_OUT_DIR || '').trim();
  const outDir = outOverride ? resolve(outOverride) : join(root, 'resources', 'memtrace');
  const packageDir = join(outDir, 'package');
  const { spec, version, overridden } = resolveMemtraceBundleSpec();
  if (overridden) {
    console.warn(`[bundle-memtrace] WARNING: ORBIT_MEMTRACE_PACKAGE_VERSION overrides the committed pin ${MEMTRACE_BUNDLE_SPEC} -> ${spec}. This build is NOT the reproducible pinned bundle.`);
  }

  mkdirSync(outDir, { recursive: true });
  if (existsSync(packageDir)) {
    console.log(`[bundle-memtrace] Clearing ${packageDir} ...`);
    rmSync(packageDir, { recursive: true, force: true });
  }
  mkdirSync(packageDir, { recursive: true });

  console.log(`[bundle-memtrace] Installing ${spec} from ${MEMTRACE_BUNDLE_REGISTRY} into ${packageDir} ...`);
  // Use execSync (shell) so Windows resolves `npm.cmd`. Keep --prefix (quoted, since the
  // path can contain a space like "C:\Sivants Projects\...") so npm treats packageDir as
  // the install root and does NOT walk up to Orbit's own package.json.
  execSync(`npm install --prefix "${packageDir}" --registry ${MEMTRACE_BUNDLE_REGISTRY} --omit=dev --no-audit --no-fund --save-exact ${spec}`, {
    stdio: 'inherit',
    env: { ...process.env, npm_config_update_notifier: 'false' },
  });

  const cli = join(packageDir, 'node_modules', 'memtrace', 'bin', 'memtrace.js');
  if (!existsSync(cli)) {
    throw new Error(`Memtrace CLI was not staged at ${cli}`);
  }
  const staged = verifyStagedMemtrace(packageDir, version);
  console.log(`[bundle-memtrace] Staged versions: ${JSON.stringify(staged)}`);

  console.log(`[bundle-memtrace] Done — ${packageDir} is ready for electron-builder.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

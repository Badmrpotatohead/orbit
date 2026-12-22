// Build-time PerfWidget sampler bundling (#8548).
//
// Installers carry PerfWidget's sampler so an installed Orbit never downloads
// anything. PerfWidget is a public repo, so the build fetches the pinned
// release asset over plain HTTPS (no gh, no GitHub login, #8551) and checks it
// against the pins. Two steps share this file:
//   1. scripts/consume-perfwidget-sampler.mjs (in stage-dist-assets) fetches
//      and verifies the target's pinned asset into a gitignored cache.
//   2. The beforePack hook (scripts/before-pack.cjs) wipes and recreates
//      resources/perfwidget-sampler-pack with exactly that target's binary and
//      checks it against the pin; build.extraResources copies it to
//      <resources>/perfwidget-sampler.
// Pins and the fetch/verify routine come from src/perfwidget-sampler-fetch.js.
// A missing or unverifiable sampler stops the build, in release builds and CI
// alike; nothing here skips.

import { randomBytes } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SAMPLER_RELEASE_TAG, fetchVerifiedSampler, httpsDownload, resolveSamplerPin, samplerDownloadUrl, sha256File,
} from '../src/perfwidget-sampler-fetch.js';

export const ORBIT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SAMPLER_CACHE_DIR = join(ORBIT_ROOT, '.orbit', 'artifacts', 'perfwidget-sampler', SAMPLER_RELEASE_TAG);
export const SAMPLER_PACK_DIR = join(ORBIT_ROOT, 'resources', 'perfwidget-sampler-pack');

export const samplerCacheDir = (env = process.env) => resolve(env.ORBIT_PERFWIDGET_SAMPLER_CACHE || SAMPLER_CACHE_DIR);
export const samplerPackDir = (env = process.env) => resolve(env.ORBIT_PERFWIDGET_SAMPLER_PACK_DESTINATION || SAMPLER_PACK_DIR);

// npm pre-script -> electron-builder target, from package.json's dist scripts.
const LIFECYCLE_TARGETS = Object.freeze({
  predist: ['win32-x64'],
  'predist:win': ['win32-x64'],
  'predist:mac': ['darwin-arm64'],
  'predist:linux': ['linux-x64'],
  'predist:all': ['darwin-arm64', 'win32-x64'],
});

/** Targets the consume step prepares: explicit list, else the npm script, else this host. */
export function samplerBuildTargets(env = process.env, host = `${process.platform}-${process.arch}`) {
  const explicit = String(env.ORBIT_PERFWIDGET_SAMPLER_TARGETS || '').split(',').map(item => item.trim()).filter(Boolean);
  if (explicit.length) return explicit;
  return LIFECYCLE_TARGETS[env.npm_lifecycle_event] || [host];
}

export function samplerFixHint(pin) {
  return `Check that ${samplerDownloadUrl(pin)} is reachable from this machine (GitHub must be reachable over HTTPS; no sign-in is needed), then build again. `
    + 'Release builds never package an installer without the verified sampler.';
}

async function hashOrNull(file) {
  try { return await sha256File(file); } catch { return null; }
}

export function resolveBuildPin(target, { pin } = {}) {
  const resolved = pin || resolveSamplerPin(...String(target).split('-'));
  if (!resolved) {
    throw new Error(`PerfWidget's sampler has no pinned build for ${target}; Orbit cannot package an installer for it.`);
  }
  return resolved;
}

/**
 * Make `<cache>/<target>/<binary>` a pin-verified binary, reusing a cached
 * verified binary or archive before downloading. Returns the binary path.
 */
export async function ensureCachedSampler(target, { cacheDir = samplerCacheDir(), pin: pinOverride, download = httpsDownload, log = console.log } = {}) {
  const pin = resolveBuildPin(target, { pin: pinOverride });
  const targetDir = join(cacheDir, target);
  const cachedBinary = join(targetDir, pin.binary);
  if (await hashOrNull(cachedBinary) === pin.binarySha256) {
    log(`[perfwidget-sampler] ${target}: reusing verified ${pin.binary} from the cache.`);
    return cachedBinary;
  }
  await mkdir(cacheDir, { recursive: true });
  const cachedArchive = join(cacheDir, pin.asset);
  const downloadDir = await mkdtemp(join(cacheDir, '.download-'));
  const staging = join(cacheDir, `.staging-${randomBytes(6).toString('hex')}`);
  try {
    const result = await fetchVerifiedSampler({
      pin, destinationDir: staging, downloadDir, cachedArchive, download,
    });
    if (!result.reusedArchive) await rename(result.archivePath, cachedArchive);
    await chmod(result.binaryPath, 0o755);
    await rm(targetDir, { recursive: true, force: true });
    await rename(staging, targetDir);
    log(`[perfwidget-sampler] ${target}: ${result.reusedArchive ? 'cached' : 'downloaded'} ${pin.asset} and ${pin.binary} match their pinned SHA-256.`);
    return cachedBinary;
  } catch (error) {
    throw new Error(`PerfWidget sampler ${SAMPLER_RELEASE_TAG} for ${target} (${pin.asset}) is not available: ${error.samplerReason || error.message}${error.samplerUrl ? ` URL: ${error.samplerUrl}.` : ''} ${samplerFixHint(pin)}`);
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    await rm(downloadDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Recreate the pack folder with exactly the target's verified binary. Any
 * other file, including another platform's sampler, is wiped first.
 */
export async function stageSamplerForTarget(target, { cacheDir = samplerCacheDir(), packDir = samplerPackDir(), pin: pinOverride, download = httpsDownload, log = console.log } = {}) {
  const pin = resolveBuildPin(target, { pin: pinOverride });
  const source = await ensureCachedSampler(target, { cacheDir, pin, download, log });
  await rm(packDir, { recursive: true, force: true });
  await mkdir(packDir, { recursive: true });
  const staged = join(packDir, pin.binary);
  await copyFile(source, staged);
  await chmod(staged, 0o755);
  const actual = await hashOrNull(staged);
  if (actual !== pin.binarySha256) {
    await rm(packDir, { recursive: true, force: true });
    throw new Error(`Staged ${pin.binary} for ${target} has SHA-256 ${actual}, not the pinned ${pin.binarySha256}. Refusing to package it. ${samplerFixHint(pin)}`);
  }
  const entries = await readdir(packDir);
  if (entries.length !== 1 || entries[0] !== pin.binary || !(await stat(staged)).isFile()) {
    throw new Error(`Sampler pack folder ${packDir} must hold only ${pin.binary}; found ${entries.join(', ')}.`);
  }
  log(`[perfwidget-sampler] Staged ${pin.binary} for ${target} (SHA-256 ${actual}) at ${packDir}.`);
  return { target, pin, staged, sha256: actual };
}

// electron-builder passes `arch` as an Arch enum ordinal; read the enum from the
// toolchain that produced it (as the Image Studio hook does).
async function archName(arch) {
  if (typeof arch === 'string') return arch;
  const { Arch } = await import('builder-util');
  const name = Arch[arch];
  if (!name) throw new Error(`electron-builder passed an unrecognized arch ordinal: ${arch}`);
  return name;
}

/** beforePack: the target comes from electron-builder's context, never the host. */
export default async function stagePerfwidgetSamplerForPack(context, env = process.env) {
  const target = `${context.electronPlatformName}-${await archName(context.arch)}`;
  let pin;
  // Fixture pins are for the hook's own tests, which call it without an
  // electron-builder packager; a real build (context.packager set) never uses one.
  if (env.ORBIT_PERFWIDGET_SAMPLER_TEST_MODE === '1' && env.ORBIT_PERFWIDGET_SAMPLER_TEST_PIN) {
    if (context.packager) throw new Error('ORBIT_PERFWIDGET_SAMPLER_TEST_MODE is refused inside a real electron-builder run.');
    pin = JSON.parse(env.ORBIT_PERFWIDGET_SAMPLER_TEST_PIN);
    console.warn(`[perfwidget-sampler] TEST MODE: staging fixture pin ${pin.binary} for ${target}.`);
  }
  return stageSamplerForTarget(target, { pin, ...(pin ? { download: async () => { throw new Error('test mode never downloads'); } } : {}) });
}

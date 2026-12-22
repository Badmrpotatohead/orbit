// ============================================================
// Orbit — Linux rollback install step
// ============================================================
// Windows hands a verified NSIS installer to `--updated /S`; macOS opens the
// verified .zip/.dmg for a manual install. Linux ships two package shapes:
//
//   * AppImage — one self-contained file. Running Orbit exports its path as
//     $APPIMAGE, and electron-updater's AppImageUpdater updates by replacing
//     that file. A rollback does the same with the verified older AppImage:
//     stage it next to the running file, make it executable, rename it over
//     the original (atomic on one filesystem) and relaunch.
//   * .deb — installed by the package manager as root. Orbit never escalates
//     privileges itself, so the verified package is opened with the desktop's
//     package installer (xdg-open) for the operator to confirm.

import { chmodSync, copyFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';

export function linuxPackageKind(env = process.env) {
  return env.APPIMAGE ? 'appimage' : 'deb';
}

/**
 * Pick the AppImage when Orbit runs as an AppImage, otherwise the .deb, from a
 * latest-linux.yml file list. Falls back to whichever Linux package exists.
 */
export function selectLinuxInstallerAsset(files, { env = process.env } = {}) {
  const appImage = files.find((file) => /\.AppImage$/i.test(file.url));
  const deb = files.find((file) => /\.deb$/i.test(file.url));
  const preferred = linuxPackageKind(env) === 'appimage' ? (appImage || deb) : (deb || appImage);
  if (!preferred) return null;
  return {
    name: basename(preferred.url),
    url: preferred.url,
    sha512: preferred.sha512 || null,
    size: preferred.size ?? null,
    kind: /\.AppImage$/i.test(preferred.url) ? 'appimage' : 'deb',
  };
}

/**
 * Apply a verified rollback package on Linux.
 * @returns {{ ok: boolean, started?: boolean, manual?: boolean, relaunch?: string, reason?: string, message?: string }}
 */
export function installVerifiedLinuxRollback({
  installerPath,
  env = process.env,
  spawnImpl,
  log = () => {},
  fs = { chmodSync, copyFileSync, renameSync, rmSync, statSync },
} = {}) {
  if (typeof spawnImpl !== 'function') return { ok: false, reason: 'spawn-unavailable', message: 'No process launcher was provided.' };
  const target = env.APPIMAGE;
  if (target && /\.AppImage$/i.test(installerPath)) {
    const staged = join(dirname(target), `.${basename(target)}.rollback-${process.pid}`);
    try {
      fs.copyFileSync(installerPath, staged);
      fs.chmodSync(staged, 0o755);
      fs.renameSync(staged, target);
    } catch (error) {
      try { fs.rmSync(staged, { force: true }); } catch { /* best effort */ }
      return {
        ok: false,
        reason: 'appimage-replace-failed',
        message: `The verified AppImage could not replace ${target}: ${error?.message || error}`,
      };
    }
    log(`[rollback] replaced ${target} with the verified AppImage; relaunching`);
    return { ok: true, started: true, relaunch: target };
  }
  const child = spawnImpl('xdg-open', [installerPath], { detached: true, stdio: 'ignore' });
  child?.unref?.();
  log(`[rollback] opened the verified package for a manual install: ${installerPath}`);
  return { ok: true, started: true, manual: true };
}

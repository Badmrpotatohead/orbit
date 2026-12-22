/**
 * Where each platform's compute launcher lives (prompt #8624).
 *
 * Windows (#8621): a LocalSystem service behind a named pipe.
 * macOS: a root launchd daemon that starts Blender as a dedicated user inside
 *   a sandbox-exec profile (posix/launcher-daemon.mjs).
 * Linux: a root systemd service that starts Blender as a dedicated user inside
 *   bwrap with --unshare-net (posix/launcher-daemon.mjs).
 *
 * All three speak the same challenge/HMAC protocol (client.js), so Orbit uses
 * one client; only the endpoint and key path differ. The key is readable by
 * the owner and root/SYSTEM only.
 */
import { join } from 'node:path';

export const LAUNCHER_PLATFORMS = Object.freeze(['win32', 'darwin', 'linux']);

export function launcherPaths(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const stateDir = join(env.ProgramData || 'C:\\ProgramData', 'OrbitCompute');
    return { endpoint: '\\\\.\\pipe\\orbit-compute-launcher', stateDir, keyPath: join(stateDir, 'launcher.key'),
      installDir: join(env.ProgramFiles || 'C:\\Program Files', 'Orbit Compute Launcher') };
  }
  if (platform === 'darwin') {
    const stateDir = '/Library/Application Support/OrbitCompute';
    return { endpoint: '/var/run/orbit-compute-launcher.sock', stateDir, keyPath: `${stateDir}/launcher.key`,
      installDir: '/Library/Application Support/Orbit Compute Launcher', worker: '_orbitcomputeworker', layer: 'sandbox-exec' };
  }
  if (platform === 'linux') {
    const stateDir = '/var/lib/orbit-compute';
    return { endpoint: '/run/orbit-compute-launcher.sock', stateDir, keyPath: `${stateDir}/launcher.key`,
      installDir: '/opt/orbit-compute-launcher', worker: 'orbit-compute-worker', layer: 'bwrap' };
  }
  return null;
}

/**
 * GPU device types the capability probe tries on each platform (CPU is always
 * tried). macOS tries none: render_frame@1 (the probe template) has no Metal
 * device in v1, so a Mac advertises CPU only.
 */
export function probeDeviceTypes(platform = process.platform) {
  if (platform === 'win32') return ['OPTIX', 'CUDA'];
  if (platform === 'linux') return ['OPTIX', 'CUDA', 'HIP'];
  return [];
}

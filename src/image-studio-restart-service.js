// Prompt #7593 — one restart decision, three surfaces.
//
// The Image Studio mode UI, POST /image-studio/restart, and the
// orbit_image_studio_restart MCP tool all run this service, so "is a
// generation in progress?", "do we own this listener?", and "did it come back
// healthy?" are answered once. The process-local pieces (how to spawn a child,
// who owns it, whether the Electron main process is the real owner) arrive as
// dependencies; nothing here reaches for Electron or the Orbit server.
//
// A standalone PM2 backend remains under Image Studio's authority: Orbit
// delegates to that checkout's guarded PM2 command. Unrelated listeners are
// still refused by ownership rather than restarted.

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  IMAGE_STUDIO_BACKEND_PORT,
  IMAGE_STUDIO_RESTART_REFUSALS,
  probeImageStudioWork,
  restartImageStudioBackend,
  restartImageStudioPm2Backend,
} from './image-studio-process.js';
import { ORBIT_MAIN_WAKE_PORT } from './orbit-port.js';

export const IMAGE_STUDIO_RESTART_REASONS = IMAGE_STUDIO_RESTART_REFUSALS;

/**
 * Resolve which Image Studio checkout Orbit would run, mirroring the boot
 * resolution in src/server.js: a standalone registration that exists wins,
 * then the bundled resource copy, then the on-disk Orbit config.
 */
export function resolveImageStudioBackendTarget({
  liveConfig = null,
  resourcesPath = process.resourcesPath,
  resolveConfig = null,
  fileExists = existsSync,
} = {}) {
  let resolved = null;
  try { resolved = resolveConfig?.() || null; } catch { resolved = null; }
  const bundledPath = resourcesPath ? join(resourcesPath, 'image-studio') : null;
  const bundledAvailable = Boolean(bundledPath && fileExists(bundledPath));
  const port = Number(resolved?.port) || Number(liveConfig?.port) || IMAGE_STUDIO_BACKEND_PORT;

  if (resolved?.standalone && resolved.path) {
    return { path: resolved.path, port, source: 'standalone', bundled: false };
  }
  if (bundledAvailable) {
    return { path: bundledPath, port, source: 'bundled', bundled: true };
  }
  if (resolved?.path) {
    return { path: resolved.path, port, source: resolved.source || 'config', bundled: false };
  }
  if (liveConfig?.path) {
    return { path: liveConfig.path, port, source: 'live-config', bundled: false };
  }
  return null;
}

function _log(log, message) {
  try { (log || console.log)(message); } catch { /* logging must never break a restart */ }
}

/**
 * Strip the live ChildProcess handle before a report crosses a process or HTTP
 * boundary; the caller that spawned it keeps the handle itself.
 */
export function serializeImageStudioRestartReport(report = {}) {
  const { child, ...rest } = report || {};
  return { ...rest, pid: rest.pid ?? child?.pid ?? null };
}

export function describeImageStudioRestartReport(report = {}) {
  const port = report.port || IMAGE_STUDIO_BACKEND_PORT;
  const pid = report.pid || 'unknown';
  if (report.ok) {
    return report.action === 'start'
      ? `Sivants Studio backend started (pid ${pid}) on port ${port}.`
      : `Sivants Studio backend restarted (pid ${pid}, was ${report.previousPid}) on port ${port}.`;
  }
  if (report.reason === IMAGE_STUDIO_RESTART_REASONS.WORK_IN_PROGRESS) {
    return 'Sivants Studio is in the middle of a generation, render or batch; nothing was restarted.';
  }
  return report.error || `Sivants Studio backend could not be restarted on port ${port}.`;
}

/**
 * @param {object} options
 * @param {() => Promise<object|null>|object|null} options.resolveTarget  Resolved { path, port } or null.
 * @param {(args: object) => Promise<object>} options.performRestart
 *        Performs the stop+relaunch. Receives { isPath, port, force }.
 * @param {(port: number) => Promise<object>} [options.probeWork]  In-progress probe.
 * @param {(args: object) => Promise<object|null>} [options.beforeRestart]
 *        Optional hook (used by main.js to refresh its tracked child pid).
 */
export function createImageStudioRestartService({
  resolveTarget,
  performRestart,
  probeWork = probeImageStudioWork,
  beforeRestart = null,
  log = console.log,
  now = Date.now,
} = {}) {
  if (typeof resolveTarget !== 'function') throw new TypeError('createImageStudioRestartService requires resolveTarget.');
  if (typeof performRestart !== 'function') throw new TypeError('createImageStudioRestartService requires performRestart.');

  async function inspectImageStudioWork() {
    const target = await Promise.resolve(resolveTarget());
    if (!target?.path) {
      return { ok: false, reason: IMAGE_STUDIO_RESTART_REASONS.NOT_CONFIGURED, target: null };
    }
    const work = typeof probeWork === 'function' ? await probeWork(target.port) : { active: false, supported: false };
    return { ok: true, target, work };
  }

  async function restartImageStudio({ force = false, actor = 'unspecified' } = {}) {
    const startedAt = now();
    const state = await inspectImageStudioWork();
    if (!state.ok) {
      const report = {
        ok: false,
        restarted: false,
        refused: true,
        reason: state.reason,
        error: 'Sivants Studio is not configured for this Orbit install.',
        durationMs: now() - startedAt,
      };
      _log(log, `[image-studio] restart from ${actor} refused: ${report.error}`);
      return report;
    }
    const { target, work } = state;
    if (work?.active && force !== true) {
      const report = {
        ok: false,
        restarted: false,
        refused: true,
        reason: IMAGE_STUDIO_RESTART_REASONS.WORK_IN_PROGRESS,
        error: 'Sivants Studio is generating, rendering or running a batch. Restart anyway with force=true.',
        work,
        port: target.port,
        isPath: target.path,
        durationMs: now() - startedAt,
      };
      _log(log, `[image-studio] restart from ${actor} refused: work in progress (${work.jobs?.length || 0} job(s))`);
      return report;
    }

    try { await beforeRestart?.({ target, force }); } catch (error) {
      _log(log, `[image-studio] pre-restart hook failed: ${error?.message || error}`);
    }

    const raw = await performRestart({ isPath: target.path, port: target.port, force: force === true, target });
    const report = serializeImageStudioRestartReport(raw);
    const result = {
      ...report,
      ok: report.ok === true,
      restarted: report.restarted === true,
      source: report.source || target.source,
      work: work || null,
      actor,
      durationMs: now() - startedAt,
    };
    _log(log, `[image-studio] restart from ${actor}: ${describeImageStudioRestartReport(result)}`);
    return result;
  }

  return { restartImageStudio, inspectImageStudioWork };
}

/**
 * Ask the Electron main process to restart Image Studio's backend.
 *
 * In the desktop app the main process is the process that spawned the backend
 * (`startImageStudio`), so it holds the ChildProcess handle that proves
 * ownership on every platform, and it is the process that kills the backend on
 * quit. The Orbit server therefore delegates to it whenever it is reachable.
 *
 * Returns an explicit `{ unavailable: true }` marker — never a guess — when the
 * main process is not the one answering: the response must carry Orbit's
 * main-process marker header, so a foreign listener that happens to hold the
 * port cannot make Orbit believe a process was restarted when it was not, and
 * the caller can fall back to an in-process restart on a named reason.
 */
export async function requestMainProcessImageStudioRestart({
  force = false,
  actor = 'orbit-server',
  port = ORBIT_MAIN_WAKE_PORT,
  timeoutMs = 30_000,
  fetchImpl = globalThis.fetch,
  log = console.log,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    return { ok: false, unavailable: true, reason: 'fetch-unavailable', error: 'No fetch implementation available for the Orbit main-process handoff.' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const query = `force=${force === true ? '1' : '0'}&actor=${encodeURIComponent(String(actor || 'orbit-server'))}`;
    const response = await fetchImpl(`http://127.0.0.1:${port}/image-studio/restart?${query}`, {
      method: 'POST',
      signal: controller.signal,
    });
    if (response.headers?.get?.('x-orbit-main-process') !== '1') {
      _log(log, `[image-studio] port ${port} answered without the Orbit main-process marker; restarting in-process instead`);
      return { ok: false, unavailable: true, reason: 'not-orbit-main-process', error: `Port ${port} is not answering as Orbit's main process.` };
    }
    const body = await response.json().catch(() => null);
    if (!body || typeof body !== 'object' || typeof body.ok !== 'boolean') {
      return { ok: false, unavailable: true, reason: 'unreadable-main-response', error: `Orbit's main process returned an unreadable restart response.` };
    }
    return { ...body, performedBy: 'orbit-main' };
  } catch (error) {
    const detail = error?.name || error?.message || String(error);
    _log(log, `[image-studio] Orbit main process not reachable on port ${port} (${detail}); restarting in-process`);
    return { ok: false, unavailable: true, reason: 'main-process-unreachable', error: `Orbit's main process is not reachable on port ${port} (${detail}).` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Perform the restart inside the calling process. Used by the Orbit server
 * (CLI/standalone installs and the in-process fallback) and by the Electron
 * main process, which own the backend in their own modes.
 */
export function createLocalImageStudioRestartPerformer({
  spawnBackend,
  healthCheck,
  getPortOwner,
  killTree,
  pm2Restart = restartImageStudioPm2Backend,
  log = console.log,
  healthTimeoutMs,
  portReleaseTimeoutMs,
  ownedPidProvider = () => null,
} = {}) {
  if (typeof spawnBackend !== 'function') throw new TypeError('createLocalImageStudioRestartPerformer requires spawnBackend.');
  return async function performLocalImageStudioRestart({ isPath, port }) {
    const ownedPid = Number(ownedPidProvider?.()) || null;
    const report = await restartImageStudioBackend({
      isPath,
      port,
      ownedPid,
      spawnImpl: ({ isPath: spawnPath, port: spawnPort, serverPath, guardPath, cwd }) => spawnBackend({
        isPath: spawnPath, port: spawnPort, serverPath, guardPath, cwd,
      }),
      ...(healthCheck ? { healthCheck } : {}),
      ...(getPortOwner ? { getPortOwner } : {}),
      ...(killTree ? { killTree } : {}),
      pm2Restart,
      ...(Number.isFinite(healthTimeoutMs) ? { healthTimeoutMs } : {}),
      ...(Number.isFinite(portReleaseTimeoutMs) ? { portReleaseTimeoutMs } : {}),
      log,
    });
    return report;
  };
}

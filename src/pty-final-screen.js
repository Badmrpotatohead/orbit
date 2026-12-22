import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { logsDir } from './paths.js';

export const PTY_FINAL_SCREEN_MAX_BYTES = 512 * 1024;
const PTY_FINAL_SCREEN_DIRNAME = 'final-screens';
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]+$/;

function normalizeSessionId(sessionId) {
  const value = String(sessionId || '').trim();
  if (!value || !SAFE_SESSION_ID_RE.test(value)) return null;
  return value;
}

export function ptyFinalScreenPath(sessionId, { logsRoot = logsDir } = {}) {
  const safeSessionId = normalizeSessionId(sessionId);
  if (!safeSessionId) return null;
  return join(logsRoot, PTY_FINAL_SCREEN_DIRNAME, `${safeSessionId}.ansi`);
}

export async function persistPtyFinalScreen(sessionId, serialized, {
  logsRoot = logsDir,
  maxBytes = PTY_FINAL_SCREEN_MAX_BYTES,
} = {}) {
  const targetPath = ptyFinalScreenPath(sessionId, { logsRoot });
  if (!targetPath) return { persisted: false, reason: 'invalid-session' };

  const data = Buffer.from(String(serialized ?? ''), 'utf8');
  const boundedMax = Math.max(1, Math.min(PTY_FINAL_SCREEN_MAX_BYTES, Number(maxBytes) || PTY_FINAL_SCREEN_MAX_BYTES));
  if (data.length > boundedMax) {
    return { persisted: false, reason: 'oversize', bytes: data.length, maxBytes: boundedMax };
  }

  const targetDir = join(logsRoot, PTY_FINAL_SCREEN_DIRNAME);
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await mkdir(targetDir, { recursive: true });
    await writeFile(tempPath, data);
    await rename(tempPath, targetPath);
    return { persisted: true, path: targetPath, bytes: data.length };
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

export async function readPtyFinalScreen(sessionId, {
  logsRoot = logsDir,
  maxBytes = PTY_FINAL_SCREEN_MAX_BYTES,
} = {}) {
  const targetPath = ptyFinalScreenPath(sessionId, { logsRoot });
  if (!targetPath) return null;
  try {
    const info = await stat(targetPath);
    const boundedMax = Math.max(1, Math.min(PTY_FINAL_SCREEN_MAX_BYTES, Number(maxBytes) || PTY_FINAL_SCREEN_MAX_BYTES));
    if (!info.isFile() || info.size > boundedMax) return null;
    return await readFile(targetPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export async function captureAndDisposePtyFinalScreen({
  screenMirror,
  sessionId,
  persistSnapshot = persistPtyFinalScreen,
  disposeMirror = () => screenMirror?.dispose?.(),
  onDiagnostic = null,
} = {}) {
  let result = { captured: false, reason: 'mirror-unavailable' };
  try {
    if (!screenMirror || !sessionId || screenMirror.disabled || screenMirror.disposed) return result;
    await Promise.resolve(screenMirror.flush?.());
    if (screenMirror.disabled || screenMirror.disposed) return result;
    const serialized = await screenMirror.snapshot();
    const persisted = await persistSnapshot(sessionId, serialized);
    result = persisted?.persisted === false
      ? { captured: false, ...persisted }
      : { captured: true, ...(persisted || {}), serialized };
    return result;
  } catch (error) {
    try { onDiagnostic?.(error); } catch { /* diagnostics never affect PTY exit */ }
    return { captured: false, reason: 'capture-failed', error };
  } finally {
    try { disposeMirror?.(); } catch { /* mirror teardown never affects PTY exit */ }
  }
}

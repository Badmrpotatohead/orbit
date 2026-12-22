// Writes the full effective Claude PTY launch payload (prompt content plus
// composition metadata) to `.orbit/runs/<queueRowId>.claude-pty-payload.json`
// for post-hoc debugging. This was a synchronous mkdirSync + writeFileSync of
// a JSON blob whose size tracks the whole composed prompt — a real file write
// that could block the server main thread, executing right after the
// process_spawn launch stage on every Claude PTY launch.
//
// Extracted so the write can run through the existing scan-executor worker
// seam (launch-worker-operations.js) instead of the server thread.

import { join } from 'node:path';

/**
 * @returns {{ path: string, encodedWrapperChars: number|null, effectiveContentBytes: number }}
 */
export function buildClaudePtyLaunchCapturePayload({
  projectRoot,
  queueRowId,
  effectiveContent,
  encodedWrapperLength,
  compositionMetadata,
  createdAt = new Date().toISOString(),
} = {}) {
  const runsDir = join(projectRoot, '.orbit', 'runs');
  const artifactPath = join(runsDir, `${queueRowId}.claude-pty-payload.json`);
  const effectiveContentText = String(effectiveContent ?? '');
  const effectiveContentBytes = Buffer.byteLength(effectiveContentText, 'utf8');
  const encodedWrapperChars = Number.isFinite(Number(encodedWrapperLength))
    ? Number(encodedWrapperLength)
    : null;
  const payload = {
    kind: 'claude-pty-launch-capture',
    createdAt,
    queueRowId,
    encodedWrapperChars,
    effectiveContentBytes,
    compositionMetadata: compositionMetadata && typeof compositionMetadata === 'object'
      ? { ...compositionMetadata }
      : null,
    effectiveContent: effectiveContentText,
  };
  return { runsDir, artifactPath, payload, encodedWrapperChars, effectiveContentBytes };
}

/**
 * Pure worker-side write: no live handles, no DB, just fs.
 */
export async function writeClaudePtyLaunchCapturePayload(options = {}) {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { runsDir, artifactPath, payload, encodedWrapperChars, effectiveContentBytes } =
    buildClaudePtyLaunchCapturePayload(options);
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  writeFileSync(artifactPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return { path: artifactPath, encodedWrapperChars, effectiveContentBytes };
}

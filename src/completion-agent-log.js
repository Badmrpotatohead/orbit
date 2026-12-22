import { readFileSync } from 'node:fs';

const CLEAN_LOG_SUFFIX = '.clean.log';

export function completionAgentCleanSiblingPath(rawPath) {
  const text = String(rawPath ?? '').trim();
  return /\.log$/i.test(text)
    ? text.replace(/\.log$/i, CLEAN_LOG_SUFFIX)
    : null;
}

export function readCompletionAgentLogFile(rawPath, { preferClean = false, readFile = readFileSync } = {}) {
  const raw = String(rawPath ?? '').trim();
  if (preferClean) {
    const cleanPath = completionAgentCleanSiblingPath(raw);
    if (cleanPath) {
      try {
        const cleanBuffer = readFile(cleanPath);
        if ((cleanBuffer?.byteLength ?? cleanBuffer?.length ?? 0) > 0) {
          return { path: cleanPath, buffer: cleanBuffer };
        }
      } catch {
        // Fall back to the exact raw path below when the clean sibling is absent or unreadable.
      }
    }
  }

  return { path: raw, buffer: readFile(raw) };
}

import {
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { orbitLog } from './paths.js';
import { containsGitCredentials, redactGitCredentials } from './redact.js';

function orbitLogFamily({ logPath = orbitLog, includeActive = true, includeRotated = true } = {}) {
  const directory = dirname(logPath);
  const activeName = basename(logPath);
  let names = [];
  try {
    names = readdirSync(directory).filter(name => (
      (includeActive && name === activeName)
      || (includeRotated && name.startsWith(`${activeName}.`) && name.endsWith('.old'))
    ));
  } catch {
    return [];
  }
  return names.sort().map(name => join(directory, name));
}

function fileContainsGitCredentials(filePath) {
  if (!existsSync(filePath)) return false;
  // Orbit log files are individually capped at 15 MB. One bounded read avoids
  // a streaming matcher missing a token split across chunks.
  return containsGitCredentials(readFileSync(filePath, 'utf8'));
}

/**
 * Startup/readiness check. This never mutates log history: it only reports the
 * files whose contents prove a Git credential was exposed.
 */
export function scanOrbitLogCredentialExposure(options = {}) {
  const files = orbitLogFamily(options);
  const exposedFiles = [];
  for (const filePath of files) {
    try {
      if (fileContainsGitCredentials(filePath)) exposedFiles.push(filePath);
    } catch {
      // A locked/rotating file is not proof of exposure. Callers can surface a
      // later scan; the startup check must not prevent Orbit from launching.
    }
  }
  return {
    detected: exposedFiles.length > 0,
    scannedFiles: files.length,
    exposedFiles,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Explicit operator maintenance. Rewrites only the orbit.log family, using an
 * atomic same-directory replacement and retaining each file's permissions.
 * Synchronous work is intentional: logger.js also writes synchronously, so the
 * active file cannot receive an interleaved JavaScript write during its swap.
 */
export function scrubOrbitLogCredentials(options = {}) {
  const files = orbitLogFamily(options);
  const scrubbedFiles = [];
  for (const filePath of files) {
    let original;
    try { original = readFileSync(filePath, 'utf8'); } catch { continue; }
    const scrubbed = redactGitCredentials(original);
    if (scrubbed === original) continue;

    const tempPath = `${filePath}.credential-scrub-${process.pid}`;
    try {
      const mode = statSync(filePath).mode & 0o777;
      writeFileSync(tempPath, scrubbed, { encoding: 'utf8', mode });
      chmodSync(tempPath, mode);
      renameSync(tempPath, filePath);
      scrubbedFiles.push(filePath);
    } catch (error) {
      try { unlinkSync(tempPath); } catch { /* best effort */ }
      throw error;
    }
  }
  return {
    scannedFiles: files.length,
    scrubbedFiles,
    scrubbedCount: scrubbedFiles.length,
  };
}

export function buildLogCredentialExposureWarning(scan, { scrubbed = false } = {}) {
  if (!scan?.detected && !scrubbed) return null;
  const affected = Array.isArray(scan?.exposedFiles) ? scan.exposedFiles.map(file => basename(file)) : [];
  return {
    key: 'security:git-credential-log-exposure',
    kind: 'security_warning',
    project: 'Orbit',
    queueRowId: null,
    promptNumber: null,
    title: 'Rotate the exposed GitHub token',
    reason: scrubbed
      ? 'Orbit scrubbed credential-shaped text from its log files, but the token must still be treated as compromised. Revoke or rotate it in GitHub now, then update Vault.'
      : `Orbit found credential-shaped text in ${affected.length || 'one or more'} log file${affected.length === 1 ? '' : 's'}. Treat the GitHub token as compromised: revoke or rotate it in GitHub now, then update Vault.`,
    actions: scrubbed ? [] : [{ type: 'scrub-log-credentials' }],
    createdAt: scan?.checkedAt || new Date().toISOString(),
    metadata: {
      affectedFiles: affected,
      scannedFiles: Number(scan?.scannedFiles) || 0,
      scrubbed,
    },
  };
}

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readlinkSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isAsarPathSegment, withoutAsar } from './no-asar-fs.js';

export const DEPENDENCY_FINGERPRINT_RESULT_MARKER = 'ORBIT_DEPENDENCY_FINGERPRINT=';

// The fingerprint is an identity, so it must describe the physical tree. Under
// Electron a `.asar` file is virtualized into a directory whose synthesized
// entries carry a per-process mtime, so hashing orbit's own node_modules (which
// contains an Electron.app) produced a different digest in every process. The
// pool worker's stored fingerprint could then never match the one the main
// process recomputed at assignment, and every freshly provisioned slot was
// rejected as 'dependency-dirty' the moment a run claimed it. Guarding here
// rather than at each call site is deliberate: EVERY caller needs the physical
// view, and the previous guard covered only the Windows helper subprocess.
export function computeDependencyTreeFingerprint(worktreePath) {
  return withoutAsar(() => computeDependencyTreeFingerprintPhysical(worktreePath));
}

function computeDependencyTreeFingerprintPhysical(worktreePath) {
  const root = join(resolve(worktreePath), 'node_modules');
  if (!existsSync(root)) return null;
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('dependency pool node_modules must be a real private directory (no junction/symlink)');
  }
  const hash = createHash('sha256');
  const visit = (dir, relative = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) {
        hash.update(`L:${rel}:${readlinkSync(full)}\n`);
      } else if (info.isDirectory() && !isAsarPathSegment(full)) {
        hash.update(`D:${rel}\n`);
        visit(full, rel);
      } else {
        hash.update(`F:${rel}:${info.size}:${Math.trunc(info.mtimeMs)}\n`);
      }
    }
  };
  visit(root);
  return hash.digest('hex');
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const modulePath = resolve(fileURLToPath(import.meta.url));
  const entryPath = resolve(process.argv[1]);
  return process.platform === 'win32'
    ? modulePath.toLowerCase() === entryPath.toLowerCase()
    : modulePath === entryPath;
}

if (isMainModule()) {
  try {
    // The asar opt-out that used to live here now lives inside
    // computeDependencyTreeFingerprint, so it covers the in-process callers too
    // — this helper only ever ran on Windows, which left macOS and Linux
    // hashing virtualized archives.
    const fingerprint = computeDependencyTreeFingerprint(process.argv[2]);
    process.stdout.write(`${DEPENDENCY_FINGERPRINT_RESULT_MARKER}${JSON.stringify({ fingerprint })}\n`);
  } catch (error) {
    process.stderr.write(`${String(error?.stack || error)}\n`);
    process.exitCode = 1;
  }
}

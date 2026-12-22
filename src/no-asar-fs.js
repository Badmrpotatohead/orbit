import { existsSync, statSync } from 'node:fs';

/**
 * Run a synchronous fs operation against the PHYSICAL filesystem, with
 * Electron's asar virtualization switched off.
 *
 * Electron patches `fs` so that any path containing `.asar` is served from
 * inside the archive — including under ELECTRON_RUN_AS_NODE, which is how both
 * Orbit's main process and its dependency-pool worker run. Two consequences are
 * fatal for anything Orbit does to a worktree's node_modules:
 *
 *   - A `.asar` FILE reports as a DIRECTORY. A recursive removal therefore
 *     descends into electron/dist/Electron.app/Contents/Resources/
 *     default_app.asar and calls rmdir on a file, which fails with ENOTDIR.
 *   - Entries synthesized inside an archive carry an mtime stamped when the
 *     asar wrapper loaded, so it differs in every process. Hashing a tree that
 *     contains an archive therefore yields a different fingerprint each time.
 *
 * This only ever bites orbit itself — the one project whose own dependency tree
 * contains an Electron.app — which is why it stayed invisible until orbit
 * turned on isolation. It presented as a pool slot that could never be rebuilt
 * (ENOTDIR) and, once rebuilt, was immediately rejected as 'dependency-dirty'
 * because the fingerprint the pool worker stored never matched the one the main
 * process recomputed at assignment.
 *
 * `process.noAsar` is Electron's documented opt-out and is an inert property
 * under plain Node, so this is correct on both runtimes. The callback MUST be
 * synchronous: the flag is process-global, so an async callback would leak the
 * setting to unrelated work that happens to interleave.
 */
export function withoutAsar(run) {
  const previous = process.noAsar;
  process.noAsar = true;
  try {
    return run();
  } finally {
    process.noAsar = previous;
  }
}

/** A path containing an asar archive is a terminal leaf for recursive walks. */
export function isAsarPathSegment(pathLike) {
  return String(pathLike || '').split(/[\\/]+/).some(segment => /\.asar$/i.test(segment));
}

/**
 * True when `path` is a real file on disk. Under Electron, a `.asar` FILE is
 * otherwise reported as a DIRECTORY, which is why Dispatch's Mac verifier
 * printed "app.asar exists missing" after every "asar contains" check passed.
 */
export function existsPhysicalFile(path) {
  return withoutAsar(() => {
    try {
      return existsSync(path) && statSync(path).isFile();
    } catch {
      return false;
    }
  });
}

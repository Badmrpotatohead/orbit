// #7874 — reparse-point walk hosted by the scan executor worker.
//
// The server thread must not call this. `scanReparsePoints` in
// worktree-reaper.js submits `worktree-reparse-scan` and awaits it. A partial
// or missing result cannot prove a tree is junction-free, so the cap refuses
// rather than truncates.

import { lstatSync, readdirSync, readlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { withoutAsar } from './no-asar-fs.js';

/**
 * A reparse-point scan that exceeds this many directory entries is refused
 * rather than truncated: a partial scan cannot prove a tree is junction-free,
 * and an unprovable tree is never removed. A linked worktree's hardlink mirror
 * of node_modules is ~120k entries (measured 2026-09-17), so this is roughly
 * eight mirrors of headroom.
 *
 * Measured again 2026-09-26 on dependency-pool slot-1 (a real worktree, not a
 * synthetic tree): one sync pass scanned 167,860 entries and held the calling
 * thread for 22,567ms, during which a 100ms interval fired 0 times.
 */
export const MAX_REPARSE_SCAN_ENTRIES = 1_000_000;

function reparseTarget(path) {
  try { return readlinkSync(path); } catch { return null; }
}

/**
 * Depth-first scan for reparse points (junctions, directory and file symlinks)
 * at ANY depth inside `root`.
 *
 * It NEVER descends through a reparse point. That is the whole safety property:
 * the 2026-09-17 incident shape was a junction nested several directories deep
 * (`.../.orbit/tmp/git-reconcile/node_modules`) whose target was the canonical
 * dependency tree, and a recursive walk that follows it enumerates — and a
 * recursive delete destroys — canonical.
 */
export function scanReparsePointsSync(root, { maxEntries = MAX_REPARSE_SCAN_ENTRIES } = {}) {
  // Worker threads share Electron's process-wide ASAR handle cache with the
  // foreground server. lstat on an archive opens it even if we later skip it.
  // This synchronous boundary prevents both virtual traversal and cached locks.
  return withoutAsar(() => scanPhysicalReparsePoints(root, { maxEntries }));
}

function scanPhysicalReparsePoints(root, { maxEntries }) {
  const start = resolve(String(root || ''));
  const limit = Number(maxEntries);
  const points = [];
  let scanned = 0;
  const pending = [{ path: start, depth: 0 }];
  while (pending.length) {
    const current = pending.pop();
    let entries;
    try {
      entries = readdirSync(current.path, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      return { ok: false, points, scanned, error: `${current.path}: ${error?.message || error}` };
    }
    for (const entry of entries) {
      scanned += 1;
      if (!Number.isFinite(limit) || scanned > limit) {
        return { ok: false, points, scanned, error: `reparse scan exceeded ${maxEntries} entries under ${start}` };
      }
      const child = join(current.path, entry.name);
      let info;
      try {
        info = lstatSync(child);
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        return { ok: false, points, scanned, error: `${child}: ${error?.message || error}` };
      }
      // On Windows a junction and a directory symlink both report as a symbolic
      // link here. Record it and do NOT walk into it.
      if (info.isSymbolicLink()) {
        points.push({ path: child, depth: current.depth + 1, target: reparseTarget(child), directory: !info.isFile() });
        continue;
      }
      if (info.isDirectory()) pending.push({ path: child, depth: current.depth + 1 });
    }
  }
  return { ok: true, points, scanned, error: null };
}

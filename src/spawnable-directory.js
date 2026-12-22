// A child process's working directory has to exist on the real filesystem.
//
// Inside a packaged build the app's own code lives in resources/app.asar.
// Electron patches fs so that archive can be read like a directory, which means
// statSync().isDirectory() answers true for a path that the operating system
// cannot chdir into. spawnSync then fails with ENOENT while pointing at a
// binary that plainly exists, because the failure is the cwd, not the command.
//
// So a candidate that crosses an app.asar segment is rejected outright rather
// than stat-tested. app.asar.unpacked is a genuine directory on disk and stays
// eligible, which is why the check compares whole path segments instead of
// looking for a substring.
import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export function isArchivePath(candidate) {
  if (!candidate) return false;
  return String(candidate).split(/[\\/]+/).includes('app.asar');
}

export function spawnableDirectory(...candidates) {
  const fallback = dirname(process.execPath);
  for (const candidate of [...candidates, fallback]) {
    if (!candidate) continue;
    const resolved = resolve(String(candidate));
    if (isArchivePath(resolved)) continue;
    try {
      if (statSync(resolved).isDirectory()) return resolved;
    } catch { /* candidate does not exist; try the next one */ }
  }
  return fallback;
}

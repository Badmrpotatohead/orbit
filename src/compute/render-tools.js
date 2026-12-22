import { readdirSync, existsSync } from 'node:fs';
import { execFileSync } from '../managed-child-process.js';
import { win32 } from 'node:path';

// Discovery is informational. The elevated installer validates the selected
// executable before it can become part of a worker policy.
export function windowsRenderTools({ drives, list = readdirSync, exists = existsSync, programFiles = process.env.ProgramFiles || 'C:\\Program Files' } = {}) {
  const found = { blender: [], unreal: [] };
  const roots = drives ?? fixedDrives();
  function scan(dir, pattern, suffix, kind) {
    let entries;
    try { entries = list(dir); } catch { return; }
    for (const entry of entries) {
      if (!pattern.test(entry)) continue;
      const exe = win32.join(dir, entry, suffix);
      if (exists(exe)) found[kind].push(exe);
    }
  }
  const rootsPF = new Set([programFiles, ...roots.map(root => win32.join(root, 'Program Files'))]);
  for (const pf of rootsPF) {
    scan(win32.join(pf, 'Blender Foundation'), /^Blender \d+\.\d+$/i, 'blender.exe', 'blender');
    scan(win32.join(pf, 'Epic Games'), /^UE_5\.\d+$/i, 'Engine\\Binaries\\Win64\\UnrealEditor-Cmd.exe', 'unreal');
  }
  for (const root of roots) {
    scan(win32.join(root, 'Tools'), /^Blender \d+\.\d+$/i, 'blender.exe', 'blender');
    scan(win32.join(root, 'Epic Games'), /^UE_5\.\d+$/i, 'Engine\\Binaries\\Win64\\UnrealEditor-Cmd.exe', 'unreal');
  }
  for (const paths of Object.values(found)) {
    const version = path => path.match(/(?:Blender |UE_)(\d+\.\d+)\\/i)[1];
    paths.sort((a, b) => version(b).localeCompare(version(a), 'en', { numeric: true }));
  }
  return found;
}

function fixedDrives() {
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[IO.DriveInfo]::GetDrives() | Where-Object DriveType -eq Fixed | ForEach-Object Name'],
    { windowsHide: true, encoding: 'utf8' }).split(/\r?\n/).filter(root => /^[A-Z]:\\$/i.test(root));
  } catch { return []; }
}

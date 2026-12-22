// The existing scan worker awaits a child; the allocation walk never blocks it.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withoutAsar } from './no-asar-fs.js';
import { MAX_REPARSE_SCAN_ENTRIES } from './worktree-reparse-scan.js';

export async function measureWorkingCopies(paths, runHelper, job) {
  let command, args;
  if (process.platform === 'win32') {
    // FILE_STANDARD_INFO supplies AllocationSize and NumberOfLinks. File length
    // or a guessed cluster size cannot answer how much disk deletion releases.
    // Read through Electron's packaged filesystem, then execute the fixed script
    // in a short-lived child. Powershell cannot open a path inside app.asar.
    const script = readFileSync(new URL('./working-copy-space-windows.ps1', import.meta.url), 'utf8');
    command = 'powershell.exe';
    args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
  } else {
    command = process.execPath;
    // Inline fixed source also works in packaged app.asar. Only the request is
    // supplied through stdin; no path becomes executable source or shell text.
    args = ['--input-type=module', '--eval', `
      import { lstatSync, readdirSync, readFileSync } from 'node:fs';
      import { join } from 'node:path';
      process.noAsar = true;
      const { paths, maxEntries: MAX_REPARSE_SCAN_ENTRIES } = JSON.parse(readFileSync(0, 'utf8'));
      const withoutAsar = operation => operation();
      console.log(JSON.stringify((${measurePosixWorkingCopies.toString()})(paths)));
    `];
  }
  const result = await runHelper({ command, args, job, options: {
    input: JSON.stringify({ paths, maxEntries: MAX_REPARSE_SCAN_ENTRIES }),
    encoding: 'utf8', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    waitForExitOnFailure: true,
  } });
  if (result.status !== 0 || result.error) throw new Error(result.error?.message || result.stderr || 'Disk measurement failed');
  return JSON.parse(result.stdout);
}

function measurePosixWorkingCopies(paths) {
  return withoutAsar(() => paths.map(path => {
    try {
      let logicalBytes = 0, reclaimableBytes = 0, entries = 0;
      const pending = [path];
      while (pending.length) {
        const current = pending.pop();
        if (++entries > MAX_REPARSE_SCAN_ENTRIES) throw new Error('Disk measurement exceeded the scan limit');
        const stat = lstatSync(current);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) pending.push(...readdirSync(current).map(name => join(current, name)));
        else if (stat.isFile()) {
          logicalBytes += stat.size;
          if (!Number.isFinite(stat.blocks)) throw new Error('File allocation is unavailable on this filesystem');
          if (stat.nlink === 1) reclaimableBytes += stat.blocks * 512;
        }
      }
      return { path, logicalBytes, reclaimableBytes, error: null };
    } catch (error) { return { path, logicalBytes: null, reclaimableBytes: null, error: error.message }; }
  }));
}

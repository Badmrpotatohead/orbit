import { execFile } from './managed-child-process.js';
import { chmod } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Make a file executable without ever waiting on synchronous filesystem or
 * shell work. The command fallback preserves the old chmod behavior on hosts
 * where node:fs cannot apply POSIX mode bits.
 */
export async function ensureExecutable(filePath, {
  chmodFn = chmod,
  execFileFn = execFileAsync,
} = {}) {
  try {
    await chmodFn(filePath, 0o755);
    return true;
  } catch {
    try {
      await execFileFn('chmod', ['+x', filePath], {
        cwd: dirname(filePath),
        windowsHide: true,
      });
      return true;
    } catch {
      return false;
    }
  }
}

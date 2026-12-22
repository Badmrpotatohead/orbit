import { constants as fsConstants, existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

// Shared extraction of the settings routes' established temp-file + rename
// writer. Callers get an all-or-nothing JSON replacement and best-effort temp
// cleanup when either the write or rename fails.
export async function writeJsonAtomic(filePath, value) {
  const targetDir = dirname(filePath);
  const tmpPath = join(targetDir, `${basename(filePath)}.orbit-${process.pid}-${Date.now()}.tmp`);
  const json = JSON.stringify(value, null, 2) + '\n';
  await fsp.mkdir(targetDir, { recursive: true });
  if (existsSync(filePath)) {
    await fsp.access(filePath, fsConstants.R_OK | fsConstants.W_OK);
  } else {
    await fsp.access(targetDir, fsConstants.W_OK);
  }
  try {
    await fsp.writeFile(tmpPath, json, { encoding: 'utf8', flag: 'wx' });
    await fsp.rename(tmpPath, filePath);
  } catch (error) {
    try { await fsp.unlink(tmpPath); } catch { /* cleanup best-effort */ }
    throw error;
  }
}

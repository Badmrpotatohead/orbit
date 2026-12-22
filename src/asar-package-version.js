// ============================================================================
// Orbit — read the version of an INSTALLED build out of its app.asar.
// ----------------------------------------------------------------------------
// WHY THIS EXISTS (#7582)
// The rollback CLI has to answer one question before it can do anything: which
// version is currently installed? It cannot ask the running Orbit (the CLI path
// exists precisely for when the app is broken or closed), and the checkout the
// operator runs `npm run rollback` from is NOT the running build — Orbit bumps
// its version inside a detached build worktree, so a source checkout's
// package.json is routinely behind the installed app.
//
// The installed app.asar carries the truth. This reads it directly: the asar
// header is [UInt32 headerSize][pickle: UInt32 stringLength + UTF-8 JSON] and
// every file's content offset is relative to the end of that header. No
// dependency and no extraction — one open, two reads.
// ============================================================================

import { closeSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

export function readAsarFileBuffer(asarPath, fileName = 'package.json') {
  // Electron's asar fs shim intercepts ANY path containing ".asar" and treats it
  // as an entry INSIDE an archive, so opening the archive file itself through it
  // fails with "ENOENT, not found in <archive>". process.noAsar is Electron's
  // documented switch for exactly this case. The read below is synchronous and
  // the flag is always restored, so no other fs caller can observe it.
  const previousNoAsar = process.noAsar;
  process.noAsar = true;
  try {
    return readAsarFileBufferRaw(asarPath, fileName);
  } finally {
    process.noAsar = previousNoAsar;
  }
}

function readAsarFileBufferRaw(asarPath, fileName) {
  const descriptor = openSync(asarPath, 'r');
  try {
    // Layout, matching @electron/asar's own reader:
    //   [0..3]  Pickle header
    //   [4..7]  UInt32 headerSize  (bytes of the header pickle that follows)
    //   [8..11] UInt32 header payload size
    //   [12..15] UInt32 JSON string length
    //   [16..]  UTF-8 JSON header, padded to 4 bytes at the end
    //   [8 + headerSize ..] file contents; each entry's offset is relative here.
    const sizeBuffer = Buffer.alloc(8);
    if (readSync(descriptor, sizeBuffer, 0, 8, 0) !== 8) throw new Error('app.asar header is truncated');
    const headerSize = sizeBuffer.readUInt32LE(4);
    if (!Number.isInteger(headerSize) || headerSize <= 8 || headerSize > 64 * 1024 * 1024) {
      throw new Error(`app.asar header size looks wrong (${headerSize})`);
    }
    const headerBuffer = Buffer.alloc(headerSize);
    if (readSync(descriptor, headerBuffer, 0, headerSize, 8) !== headerSize) {
      throw new Error('app.asar header was not fully readable');
    }
    const stringLength = headerBuffer.readUInt32LE(4);
    if (stringLength + 8 > headerSize) throw new Error('app.asar header length is inconsistent with the archive');
    const header = JSON.parse(headerBuffer.toString('utf8', 8, 8 + stringLength));
    const entry = header?.files?.[fileName];
    if (!entry || entry.unpacked === true || !Number.isFinite(Number(entry.offset)) || !Number.isFinite(Number(entry.size))) {
      throw new Error(`${fileName} is not stored inside app.asar`);
    }
    const contentStart = 8 + headerSize;
    const buffer = Buffer.alloc(Number(entry.size));
    const read = readSync(descriptor, buffer, 0, Number(entry.size), contentStart + Number(entry.offset));
    if (read !== Number(entry.size)) throw new Error(`${fileName} was not fully readable from app.asar`);
    return buffer;
  } finally {
    closeSync(descriptor);
  }
}

export function readPackagedAppVersion(asarPath) {
  const parsed = JSON.parse(readAsarFileBuffer(asarPath, 'package.json').toString('utf8'));
  const version = String(parsed?.version || '').trim();
  if (!version) throw new Error(`app.asar at ${asarPath} carries no version`);
  return version;
}

/**
 * Where an installed Orbit keeps its app.asar, most likely first.
 * Windows NSIS installs per-user by default (electron-builder oneClick:false),
 * so %LOCALAPPDATA%\Programs is the real location; Program Files is the
 * all-users fallback, and macOS has one shape.
 */
export function installedAppAsarCandidates({ platform = process.platform, env = process.env, installDir = null } = {}) {
  const candidates = [];
  if (installDir) candidates.push(join(installDir, 'resources', 'app.asar'));
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || '';
    const programFiles = env.ProgramFiles || env.PROGRAMFILES || '';
    const programFilesX86 = env['ProgramFiles(x86)'] || '';
    for (const root of [localAppData && join(localAppData, 'Programs'), programFiles, programFilesX86]) {
      if (root) candidates.push(join(root, 'Orbit by Sivants', 'resources', 'app.asar'));
    }
  } else if (platform === 'darwin') {
    candidates.push(join('/Applications', 'Orbit by Sivants.app', 'Contents', 'Resources', 'app.asar'));
    const home = env.HOME || '';
    if (home) candidates.push(join(home, 'Applications', 'Orbit by Sivants.app', 'Contents', 'Resources', 'app.asar'));
  } else {
    candidates.push(join('/opt', 'Orbit by Sivants', 'resources', 'app.asar'));
  }
  return candidates;
}

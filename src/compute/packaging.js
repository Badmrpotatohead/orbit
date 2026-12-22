/**
 * Trusted packaging of a compute job's output (prompt #8621).
 *
 * After Blender has exited and the launcher has closed the job to the worker
 * account, Orbit — never Blender — walks out/ with lstat and freezes what it
 * accepts. A file is accepted only when it is a regular file with a name the
 * template expects, one link, no reparse point, and the same file identity when
 * opened as when listed. Accepted bytes are read from that one open descriptor,
 * hashed and copied into a new artifacts/ directory that only Orbit can read.
 * Nothing reached through a symlink, junction, hard link or other reparse point
 * is ever opened, copied or hashed.
 */
import { createHash } from 'node:crypto';
import {
  closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, writeSync, chmodSync,
} from 'node:fs';
import { basename, extname, join } from 'node:path';
import { execFile } from '../managed-child-process.js';
import { writeStoredZip } from './zip-store.js';

export const PACKAGING_ERRORS = Object.freeze({
  OUT_DIR_INVALID: 'out_dir_invalid',
  ARTIFACTS_DIR_EXISTS: 'artifacts_dir_exists',
  OUTPUT_TOO_LARGE: 'output_too_large',
  NO_ARTIFACTS: 'no_artifacts',
});

export const REJECTION_REASONS = Object.freeze({
  LINK: 'link',
  REPARSE_POINT: 'reparse_point',
  HARD_LINK: 'hard_link',
  NOT_REGULAR: 'not_regular_file',
  DIRECTORY: 'unexpected_directory',
  UNEXPECTED_NAME: 'unexpected_name',
  TOO_MANY: 'too_many_files',
  FILE_TOO_LARGE: 'file_too_large',
  CHANGED: 'changed_during_packaging',
  LAUNCHER_DISAGREES: 'launcher_listing_mismatch',
});

const MIME = Object.freeze({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.exr': 'image/x-exr',
  // #8624: export_glb@1 and turntable@1; browser.test@1 result.json.
  '.fbx': 'application/octet-stream', '.usdz': 'model/vnd.usdz+zip', '.obj': 'model/obj',
  '.glb': 'model/gltf-binary', '.mp4': 'video/mp4', '.zip': 'application/zip', '.json': 'application/json' });
const COPY_CHUNK = 1024 * 1024;

export class PackagingError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PackagingError';
    this.code = code;
    Object.assign(this, details);
  }
}

/**
 * Windows reparse attribute for each path, without following links. One
 * PowerShell call for the whole batch; paths travel on stdin, never argv.
 */
export async function windowsReparseFlags(paths) {
  if (process.platform !== 'win32' || paths.length === 0) return paths.map(() => false);
  const script = '$p = [Console]::In.ReadToEnd() | ConvertFrom-Json; '
    + '@($p | ForEach-Object { try { [bool]((Get-Item -LiteralPath $_ -Force -ErrorAction Stop).Attributes -band [IO.FileAttributes]::ReparsePoint) } catch { $true } }) | ConvertTo-Json -Compress';
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 60_000, windowsHide: true }, (error, out) => (error ? reject(error) : resolve(out)));
    child.stdin.end(JSON.stringify(paths));
  });
  const parsed = JSON.parse(stdout.trim() || '[]');
  const flags = Array.isArray(parsed) ? parsed : [parsed];
  if (flags.length !== paths.length) throw new Error('reparse probe returned the wrong number of results');
  // Anything the probe could not classify counts as a reparse point.
  return flags.map(flag => flag !== false);
}

async function freezeDirectoryAcl(dir) {
  if (process.platform !== 'win32') { chmodSync(dir, 0o500); return; }
  const user = process.env.USERNAME;
  if (!user) throw new Error('USERNAME is not set; cannot freeze the artifacts directory');
  await new Promise((resolve, reject) => {
    execFile('icacls', [dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)RX`, '/grant:r', '*S-1-5-18:(OI)(CI)F'],
      { windowsHide: true, timeout: 60_000 }, error => (error ? reject(error) : resolve()));
  });
}

/** Undo freezeDirectoryAcl so retention cleanup (or a test) can delete the directory. */
export async function unfreezeArtifactsDir(dir) {
  if (!existsSync(dir)) return;
  if (process.platform !== 'win32') { chmodSync(dir, 0o700); return; }
  await new Promise((resolve, reject) => {
    execFile('icacls', [dir, '/grant', `${process.env.USERNAME}:(OI)(CI)F`, '/T', '/C', '/Q'],
      { windowsHide: true, timeout: 60_000 }, error => (error ? reject(error) : resolve()));
  });
  await new Promise(resolve => {
    execFile('attrib', ['-R', join(dir, '*'), '/S'], { windowsHide: true, timeout: 60_000 }, () => resolve());
  });
}

function sameIdentity(a, b) {
  return a.ino === b.ino && a.dev === b.dev && a.size === b.size;
}

function copyFromDescriptor(fd, destination, expectedBytes) {
  const hash = createHash('sha512');
  const out = openSync(destination, 'wx', 0o600);
  const buffer = Buffer.allocUnsafe(COPY_CHUNK);
  let total = 0n;
  try {
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      total += BigInt(read);
      if (total > expectedBytes) throw new Error('file grew while it was copied');
      hash.update(buffer.subarray(0, read));
      let written = 0;
      while (written < read) written += writeSync(out, buffer, written, read - written);
    }
  } finally {
    closeSync(out);
  }
  if (total !== expectedBytes) throw new Error('file changed size while it was copied');
  return { bytes: Number(total), sha512: hash.digest('hex') };
}

/**
 * @param {object} options
 * @param {string} options.outDir           the job's out/ directory
 * @param {string} options.artifactsDir     must not exist yet; created and frozen here
 * @param {{names: string[], maxCount: number, maxFileBytes: number, maxTotalBytes: number}} options.expected
 * @param {Array<{name: string, removed?: boolean, kind?: string, bytes?: number}>} [options.launcherListing]
 *        the launcher's own (SYSTEM) listing of out/ after it closed the job; when given,
 *        every accepted file must appear in it as a kept regular file of the same size
 * @param {(paths: string[]) => Promise<boolean[]>} [options.reparseProbe]
 * @param {boolean} [options.freeze]        restrict the artifacts directory ACL (default true)
 */
export async function packageOutputs({ outDir, artifactsDir, expected, launcherListing = null,
  reparseProbe = windowsReparseFlags, freeze = true }) {
  let outStat;
  try { outStat = lstatSync(outDir, { bigint: true }); } catch {
    throw new PackagingError(PACKAGING_ERRORS.OUT_DIR_INVALID, 'out/ does not exist');
  }
  if (!outStat.isDirectory() || outStat.isSymbolicLink()) {
    throw new PackagingError(PACKAGING_ERRORS.OUT_DIR_INVALID, 'out/ is not a plain directory');
  }
  const [outIsReparse] = await reparseProbe([outDir]);
  if (outIsReparse) throw new PackagingError(PACKAGING_ERRORS.OUT_DIR_INVALID, 'out/ is a reparse point');
  if (existsSync(artifactsDir)) throw new PackagingError(PACKAGING_ERRORS.ARTIFACTS_DIR_EXISTS, 'artifacts directory already exists');

  const allowed = new Set(expected.names);
  const rejected = [];
  const candidates = [];
  for (const name of readdirSync(outDir).sort()) {
    const path = join(outDir, name);
    let st;
    try { st = lstatSync(path, { bigint: true }); } catch { rejected.push({ name, reason: REJECTION_REASONS.NOT_REGULAR }); continue; }
    if (st.isSymbolicLink()) { rejected.push({ name, reason: REJECTION_REASONS.LINK }); continue; }
    if (st.isDirectory()) { rejected.push({ name, reason: REJECTION_REASONS.DIRECTORY }); continue; }
    if (!st.isFile()) { rejected.push({ name, reason: REJECTION_REASONS.NOT_REGULAR }); continue; }
    if (st.nlink !== 1n) { rejected.push({ name, reason: REJECTION_REASONS.HARD_LINK }); continue; }
    if (!allowed.has(name)) { rejected.push({ name, reason: REJECTION_REASONS.UNEXPECTED_NAME }); continue; }
    if (st.size > BigInt(expected.fileLimits?.[name] ?? expected.maxFileBytes)) { rejected.push({ name, reason: REJECTION_REASONS.FILE_TOO_LARGE }); continue; }
    if (launcherListing) {
      const entry = launcherListing.find(item => item.name === name);
      if (!entry || entry.removed || entry.kind !== 'file' || BigInt(entry.bytes ?? -1) !== st.size) {
        rejected.push({ name, reason: REJECTION_REASONS.LAUNCHER_DISAGREES });
        continue;
      }
    }
    candidates.push({ name, path, st });
  }
  const reparse = await reparseProbe(candidates.map(candidate => candidate.path));
  const accepted = [];
  candidates.forEach((candidate, index) => {
    if (reparse[index]) rejected.push({ name: candidate.name, reason: REJECTION_REASONS.REPARSE_POINT });
    else accepted.push(candidate);
  });
  const kept = accepted.slice(0, expected.maxCount);
  for (const extra of accepted.slice(expected.maxCount)) rejected.push({ name: extra.name, reason: REJECTION_REASONS.TOO_MANY });
  const total = kept.reduce((sum, candidate) => sum + candidate.st.size, 0n);
  if (total > BigInt(expected.maxTotalBytes)) {
    throw new PackagingError(PACKAGING_ERRORS.OUTPUT_TOO_LARGE, 'output exceeds the template size cap', { rejected });
  }
  if (kept.length === 0) throw new PackagingError(PACKAGING_ERRORS.NO_ARTIFACTS, 'no acceptable output files', { rejected });

  mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
  const manifest = [];
  for (const candidate of kept) {
    let fd;
    try {
      fd = openSync(candidate.path, 'r');
    } catch {
      rejected.push({ name: candidate.name, reason: REJECTION_REASONS.CHANGED });
      continue;
    }
    try {
      // The descriptor must be the very file lstat saw: a swapped-in link or
      // reparse redirection would open a different file identity.
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || !sameIdentity(opened, candidate.st)) {
        rejected.push({ name: candidate.name, reason: REJECTION_REASONS.CHANGED });
        continue;
      }
      const destination = join(artifactsDir, basename(candidate.name));
      const { bytes, sha512 } = copyFromDescriptor(fd, destination, candidate.st.size);
      chmodSync(destination, 0o444);
      manifest.push({ index: manifest.length, name: candidate.name, bytes, sha512,
        mime: MIME[extname(candidate.name).toLowerCase()] || 'application/octet-stream' });
    } catch {
      rejected.push({ name: candidate.name, reason: REJECTION_REASONS.CHANGED });
    } finally {
      closeSync(fd);
    }
  }
  if (manifest.length === 0) throw new PackagingError(PACKAGING_ERRORS.NO_ARTIFACTS, 'no acceptable output files', { rejected });
  if (expected.requireAll && manifest.length !== allowed.size) throw new PackagingError('incomplete_output', 'missing required outputs', { rejected });
  if (freeze) await freezeDirectoryAcl(artifactsDir);
  return { artifactsDir, manifest, rejected };
}

/**
 * #8624 — bundle artifacts that trusted packaging already accepted and copied
 * (into a staging folder) into one stored zip in a fresh artifacts folder, then
 * freeze it. Only Orbit's own copies are read; the zip's single manifest entry
 * is hashed from the bytes written here. Used by turntable@1's PNG_ZIP format.
 */
export async function bundleArtifacts({ stagingDir, staged, artifactsDir, name, sidecar, freeze = true }) {
  if (existsSync(artifactsDir)) throw new PackagingError(PACKAGING_ERRORS.ARTIFACTS_DIR_EXISTS, 'artifacts directory already exists');
  if (!Array.isArray(staged) || staged.length === 0) throw new PackagingError(PACKAGING_ERRORS.NO_ARTIFACTS, 'nothing to bundle');
  mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
  const destination = join(artifactsDir, basename(name));
  const members = staged.filter(entry => entry.name !== sidecar);
  writeStoredZip(destination, members.map(entry => ({ path: join(stagingDir, entry.name), name: entry.name })));
  const fd = openSync(destination, 'r');
  let digest;
  try {
    const st = fstatSync(fd, { bigint: true });
    digest = copyHash(fd, st.size);
  } finally {
    closeSync(fd);
  }
  chmodSync(destination, 0o444);
  const manifest = [{ index: 0, name: basename(name), bytes: digest.bytes, sha512: digest.sha512,
    mime: MIME[extname(name).toLowerCase()] || 'application/octet-stream', contains: members.length }];
  if (sidecar) {
    const entry = staged.find(item => item.name === sidecar);
    copyFileSync(join(stagingDir, entry.name), join(artifactsDir, entry.name));
    chmodSync(join(artifactsDir, entry.name), 0o444);
    manifest.push({ ...entry, index: 1 });
  }
  if (freeze) await freezeDirectoryAcl(artifactsDir);
  return { artifactsDir, manifest, rejected: [] };
}

function copyHash(fd, expectedBytes) {
  const hash = createHash('sha512');
  const buffer = Buffer.allocUnsafe(COPY_CHUNK);
  let total = 0n;
  for (;;) {
    const read = readSync(fd, buffer, 0, buffer.length, null);
    if (read === 0) break;
    total += BigInt(read);
    hash.update(buffer.subarray(0, read));
  }
  if (total !== expectedBytes) throw new Error('bundle changed size while it was hashed');
  return { bytes: Number(total), sha512: hash.digest('hex') };
}

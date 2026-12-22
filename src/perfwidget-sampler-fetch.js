// PerfWidget sampler pins and the one fetch-and-verify routine (#8548).
//
// Used by the installer build (scripts/consume-perfwidget-sampler.mjs and the
// beforePack hook) and by source runs (src/machine-health-sampler.js). A
// packaged Orbit never calls this: it runs the copy bundled in its resources.
//
// Trust: only a release asset whose SHA-256 equals its pin is extracted, only
// the pinned binary entry is taken from it, and only a binary whose SHA-256
// equals its pin is returned. No hash lives anywhere but SAMPLER_PINS.
// The repo is public, so the asset is fetched with a plain HTTPS GET (#8551):
// no gh, no GitHub login. Node built-ins plus extract-zip only, so build
// scripts can import it.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import extractZip from 'extract-zip';

export const SAMPLER_VERSION = '1.3.0';
export const SAMPLER_RELEASE_TAG = `sampler-v${SAMPLER_VERSION}`;
export const SAMPLER_REPO = 'Badmrpotatohead/PerfWidget';

// `sha256` is the release asset (from the release's SHA256SUMS). `binarySha256`
// is the single file inside it, measured from those verified assets on
// 2026-12-16; extraction and quarantine removal do not change file contents.
// Code signing does, which is why the bundled copy is checked before packaging.
export const SAMPLER_PINS = Object.freeze({
  'win32-x64': Object.freeze({
    asset: 'perfwidget-sampler-win-x64.zip', format: 'zip', binary: 'perfwidget-sampler.exe',
    sha256: '567d78da41ee5841302a114b1daf3159a786194bd97843c798ff382d7b8614bb',
    binarySha256: 'e30bae6c9d32b45958547c336e73bf255dedfea419347f926c7a9a42164ef4ae',
  }),
  'darwin-arm64': Object.freeze({
    asset: 'perfwidget-sampler-osx-arm64.tar.gz', format: 'tar.gz', binary: 'perfwidget-sampler',
    sha256: '2514db977c931d76e78ceb0af298187f1954f5425c2b0db3791e109fbcd9e7e2',
    binarySha256: 'f750f05a225cd214c7af19429b4294306bc2f5a6b02fe07b7ada4d0fe84df099',
  }),
  'darwin-x64': Object.freeze({
    asset: 'perfwidget-sampler-osx-x64.tar.gz', format: 'tar.gz', binary: 'perfwidget-sampler',
    sha256: 'a369a8f0fd303f3fa31a4bd8f7ce346fa6e089d8cf842c3c0382e328a91d4a56',
    binarySha256: 'f3f066acd394babdf8f8eebc490b1b4f6ff01ab1ee56747759eac5004b5cac6f',
  }),
  'linux-x64': Object.freeze({
    asset: 'perfwidget-sampler-linux-x64.tar.gz', format: 'tar.gz', binary: 'perfwidget-sampler',
    sha256: '17988ef3b21c531838f125fbdbc82993ba113471e5c6c9f8ddc099431a6f3906',
    binarySha256: 'b2644282850c4972d5b39071a04b03c5e272b280aafb7c0d12a7a96d94f6f8e0',
  }),
});

export function resolveSamplerPin(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  return Object.hasOwn(SAMPLER_PINS, key) ? SAMPLER_PINS[key] : null;
}

// ~32 MB asset; one bound for every caller (runtime and build step).
export const SAMPLER_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/** The pinned tag's pinned asset, built from the pin table (no second copy). */
export function samplerDownloadUrl(pin) {
  return `https://github.com/${SAMPLER_REPO}/releases/download/${SAMPLER_RELEASE_TAG}/${pin.asset}`;
}

/**
 * Default downloader: GET `url` (redirects followed) and stream the body to
 * `destPath`. Rejects with `httpStatus` set for a non-2xx answer; an aborted
 * `signal` rejects with its own reason (a TimeoutError for the build/runtime bound).
 */
export async function httpsDownload(url, destPath, { signal } = {}) {
  const response = await fetch(url, { redirect: 'follow', signal });
  if (!response.ok || !response.body) {
    await response.body?.cancel?.().catch(() => {});
    throw Object.assign(new Error(`HTTP ${response.status}`), { httpStatus: response.status });
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destPath), { signal });
}

function describeDownloadFailure(error, pin) {
  const what = `Could not download ${pin.asset} from GitHub`;
  if (Number.isInteger(error?.httpStatus)) return `${what} (HTTP ${error.httpStatus}).`;
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') return `${what} (timed out).`;
  const detail = String(error?.cause?.code || error?.code || error?.message || 'network error').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120);
  return `${what} (${detail}).`;
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file).on('error', reject).on('data', chunk => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

const cstr = buffer => { const end = buffer.indexOf(0); return buffer.subarray(0, end === -1 ? buffer.length : end).toString('utf8'); };
const octal = buffer => { const text = cstr(buffer).trim(); return text ? parseInt(text, 8) : 0; };
function paxPath(buffer) {
  for (const record of buffer.toString('utf8').split('\n')) {
    const match = /^\d+ path=(.*)$/.exec(record);
    if (match) return match[1];
  }
  return null;
}

// Minimal ustar/GNU/PAX reader: writes exactly one regular-file entry, by its
// archive name, to `destination`. Nothing else in the archive touches disk.
export async function extractTarGzEntry(archivePath, entryName, destination) {
  const data = await promisify(gunzip)(await readFile(archivePath));
  let offset = 0;
  let pendingName = null;
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const size = octal(header.subarray(124, 136));
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const body = offset + 512;
    const next = body + Math.ceil(size / 512) * 512;
    if (!Number.isSafeInteger(size) || size < 0 || body + size > data.length) throw new Error('Truncated sampler archive');
    const ustar = header.subarray(257, 262).toString('ascii') === 'ustar';
    const prefix = ustar ? cstr(header.subarray(345, 500)) : '';
    const name = pendingName ?? (prefix ? `${prefix}/${cstr(header.subarray(0, 100))}` : cstr(header.subarray(0, 100)));
    offset = next;
    if (type === 'L') { pendingName = cstr(data.subarray(body, body + size)); continue; }
    if (type === 'x') { pendingName = paxPath(data.subarray(body, body + size)) ?? pendingName; continue; }
    pendingName = null;
    if ((type === '0' || type === '7') && name.replace(/^\.\//, '') === entryName) {
      await writeFile(destination, data.subarray(body, body + size), { mode: 0o755 });
      return size;
    }
  }
  throw new Error(`Sampler archive does not contain ${entryName}`);
}

// Zip counterpart: unpack into a private scratch folder, then move only the
// named binary to `destination`; the rest of the archive is discarded.
export async function extractZipEntry(archivePath, entryName, destination, { extract = (archive, dir) => extractZip(archive, { dir }) } = {}) {
  const scratch = path.join(path.dirname(destination), `.unzip-${randomBytes(6).toString('hex')}`);
  try {
    await mkdir(scratch, { recursive: true });
    await extract(path.resolve(archivePath), path.resolve(scratch));
    try { await rename(path.join(scratch, entryName), destination); }
    catch { throw new Error(`Sampler archive does not contain ${entryName}`); }
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

export function samplerFetchError(status, reason) {
  return Object.assign(new Error(reason), { samplerStatus: status, samplerReason: reason });
}

async function hashOrNull(hashFile, file) {
  try { return await hashFile(file); } catch { return null; }
}

/**
 * Download (or reuse) the pinned asset, verify it, extract only the binary into
 * `destinationDir`, and verify the binary. Throws an Error carrying
 * `samplerStatus` ('unavailable' for a network, HTTP or timeout problem,
 * 'failed' for a hash or content problem), a plain `samplerReason`, and
 * `samplerUrl` when a download was attempted.
 *
 * - `download(url, destPath, { signal })` writes the body to `destPath` and
 *   rejects on failure (`httpStatus` for a non-2xx answer). Injected in tests.
 * - `cachedArchive`: a previously downloaded asset to reuse when its hash still
 *   matches; a mismatched cache is deleted and downloaded again.
 * - `downloadDir`: where the asset lands (via a temp file, then rename); the
 *   caller owns its cleanup.
 */
export async function fetchVerifiedSampler({
  pin,
  destinationDir,
  downloadDir,
  download = httpsDownload,
  timeoutMs = SAMPLER_DOWNLOAD_TIMEOUT_MS,
  cachedArchive = null,
  hashFile = sha256File,
  extractZipArchive,
  extractTarGz = extractTarGzEntry,
}) {
  if (!pin) throw samplerFetchError('unsupported', 'No PerfWidget sampler build for this platform.');
  let archive = null;
  let reused = false;
  if (cachedArchive) {
    const cachedHash = await hashOrNull(hashFile, cachedArchive);
    if (cachedHash === pin.sha256) { archive = cachedArchive; reused = true; }
    else if (cachedHash) await rm(cachedArchive, { force: true });
  }
  if (!archive) {
    const url = samplerDownloadUrl(pin);
    archive = path.join(downloadDir, pin.asset);
    const partial = path.join(downloadDir, `.${pin.asset}.${randomBytes(6).toString('hex')}.part`);
    try {
      await mkdir(downloadDir, { recursive: true });
      await download(url, partial, { signal: AbortSignal.timeout(timeoutMs) });
      await rename(partial, archive);
    } catch (error) {
      await rm(partial, { force: true }).catch(() => {});
      throw Object.assign(samplerFetchError('unavailable', describeDownloadFailure(error, pin)), { samplerUrl: url });
    }
    const actual = await hashOrNull(hashFile, archive);
    if (!actual) throw samplerFetchError('unavailable', `Could not download ${pin.asset} from GitHub (no file was written).`);
    if (actual !== pin.sha256) {
      await rm(archive, { force: true });
      throw samplerFetchError('failed', `Downloaded ${pin.asset} has SHA-256 ${actual}, not the pinned ${pin.sha256}. Orbit deleted it without extracting or running it.`);
    }
  }
  await mkdir(destinationDir, { recursive: true });
  const binaryPath = path.join(destinationDir, pin.binary);
  try {
    if (pin.format === 'zip') await extractZipEntry(archive, pin.binary, binaryPath, extractZipArchive ? { extract: extractZipArchive } : {});
    else await extractTarGz(archive, pin.binary, binaryPath);
  } catch (error) {
    await rm(binaryPath, { force: true }).catch(() => {});
    throw samplerFetchError('failed', /does not contain/.test(error?.message || '')
      ? `${pin.asset} does not contain ${pin.binary}.`
      : `Could not extract ${pin.binary} from ${pin.asset}: ${String(error?.message || error).slice(0, 200)}`);
  }
  const binarySha256 = await hashOrNull(hashFile, binaryPath);
  if (!binarySha256) throw samplerFetchError('failed', `${pin.asset} does not contain ${pin.binary}.`);
  if (binarySha256 !== pin.binarySha256) {
    await rm(binaryPath, { force: true });
    throw samplerFetchError('failed', `Extracted ${pin.binary} has SHA-256 ${binarySha256}, not the pinned ${pin.binarySha256}. Orbit removed it without running it.`);
  }
  return { binaryPath, binarySha256, archivePath: archive, reusedArchive: reused };
}

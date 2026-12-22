import { constants as fsConstants } from 'node:fs';
import {
  chmod, lstat, mkdir, open, realpath,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

import { orbitDir } from './paths.js';

export const BENCHMARK_IMAGE_COUNT_LIMIT = 10;
export const BENCHMARK_IMAGE_ENCODED_LIMIT = 20 * 1024 * 1024;
export const BENCHMARK_ARTIFACT_BASE_DIR = join(orbitDir, 'benchmark-jobs');

const IMAGE_TYPES = Object.freeze({
  png: { mediaType: 'image/png', extension: 'png' },
  jpeg: { mediaType: 'image/jpeg', extension: 'jpg' },
  gif: { mediaType: 'image/gif', extension: 'gif' },
  webp: { mediaType: 'image/webp', extension: 'webp' },
});

export function projectedBase64Bytes(rawBytes) {
  return 4 * Math.ceil(Number(rawBytes) / 3);
}

function normalizedForComparison(value) {
  const absolute = resolve(value);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function isStrictlyInside(root, candidate) {
  const rel = relative(normalizedForComparison(root), normalizedForComparison(candidate));
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function assertStrictContainment(root, candidate, label) {
  if (!isStrictlyInside(root, candidate)) {
    throw new Error(`${label} is not contained inside the benchmark job artifact directory`);
  }
}

export function normalizeUploadName(value) {
  const name = String(value || '').trim();
  if (!name) throw new Error('An image attachment is missing its filename.');
  if (isAbsolute(name) || name.includes('/') || name.includes('\\') || basename(name) !== name || name === '.' || name === '..') {
    throw new Error(`Image attachment "${name}" has an unsafe filename; choose the file again.`);
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error(`Image attachment "${name}" has an unsafe filename; choose the file again.`);
  }
  return name;
}

function normalizeBase64(value, name) {
  if (typeof value !== 'string' || !value.length) {
    throw new Error(`Image attachment "${name}" has no file contents.`);
  }
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new Error(`Image attachment "${name}" has invalid encoded file contents.`);
  }
  return value;
}

// Shared image-signature sniffer. benchmark-media-verify.js's detectMediaContainer
// composes this with ISO-BMFF/EBML video detection; do not fork this logic.
export function detectImageContainer(bytes) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes || []);
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { kind: 'image', ...IMAGE_TYPES.png };
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { kind: 'image', ...IMAGE_TYPES.jpeg };
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a')) return { kind: 'image', ...IMAGE_TYPES.gif };
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return { kind: 'image', ...IMAGE_TYPES.webp };
  return null;
}

export function detectBenchmarkImageType(bytes) {
  const detected = detectImageContainer(bytes);
  return detected ? { mediaType: detected.mediaType, extension: detected.extension } : null;
}

/**
 * Validate count and projected encoded size without touching upload.data.
 * The UI performs the same calculation from File.size before FileReader runs;
 * this server-side copy is the fail-closed trust boundary.
 */
export function preflightBenchmarkImageUploads(uploads) {
  if (uploads == null) return { uploads: [], projectedEncodedBytes: 0 };
  if (!Array.isArray(uploads)) throw new Error('Image attachments must be a list of selected files.');
  if (uploads.length > BENCHMARK_IMAGE_COUNT_LIMIT) {
    throw new Error(`Attach no more than ${BENCHMARK_IMAGE_COUNT_LIMIT} images to one benchmark job.`);
  }
  let projectedEncodedBytes = 0;
  const planned = uploads.map((upload) => {
    if (!upload || typeof upload !== 'object') throw new Error('Each image attachment must include a filename and file contents.');
    const name = normalizeUploadName(upload.name);
    const rawBytes = Number(upload.size);
    if (!Number.isSafeInteger(rawBytes) || rawBytes < 1) {
      throw new Error(`Image attachment "${name}" has an invalid file size.`);
    }
    const encodedBytes = projectedBase64Bytes(rawBytes);
    projectedEncodedBytes += encodedBytes;
    return { upload, name, rawBytes, encodedBytes };
  });
  if (projectedEncodedBytes > BENCHMARK_IMAGE_ENCODED_LIMIT) {
    throw new Error('The selected images would exceed the 20 MB encoded attachment limit. Choose fewer or smaller images.');
  }
  return { uploads: planned, projectedEncodedBytes };
}

export function benchmarkJobArtifactRoot(jobId, artifactBaseDir = BENCHMARK_ARTIFACT_BASE_DIR) {
  const id = Number(jobId);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('A valid benchmark job id is required for image artifacts.');
  return join(artifactBaseDir, String(id));
}

function normalizeStoredRelativePath(value, name = 'attachment') {
  const raw = String(value || '');
  if (!raw || isAbsolute(raw) || raw.includes('\\') || raw.includes('\u0000')) {
    throw new Error(`Benchmark image attachment "${name}" has an unsafe stored path.`);
  }
  const normalized = posix.normalize(raw);
  if (normalized !== raw || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    throw new Error(`Benchmark image attachment "${name}" has an unsafe stored path.`);
  }
  return normalized;
}

export async function openExclusiveNoFollow(pathname) {
  const noFollow = Number.isInteger(fsConstants.O_NOFOLLOW) ? fsConstants.O_NOFOLLOW : 0;
  return open(pathname, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o600);
}

export async function openReadNoFollow(pathname) {
  const noFollow = Number.isInteger(fsConstants.O_NOFOLLOW) ? fsConstants.O_NOFOLLOW : 0;
  return open(pathname, fsConstants.O_RDONLY | noFollow);
}

export async function assertOwnedDirectory(pathname, label) {
  const stat = await lstat(pathname);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a real job-owned directory, not a symlink.`);
  }
}

/** Copy browser-selected file contents into the immutable directory owned by jobId. */
export async function ingestBenchmarkImageUploads({
  jobId,
  uploads,
  artifactBaseDir = BENCHMARK_ARTIFACT_BASE_DIR,
} = {}) {
  const plan = preflightBenchmarkImageUploads(uploads);
  if (!plan.uploads.length) return [];

  await mkdir(artifactBaseDir, { recursive: true });
  const baseReal = await realpath(artifactBaseDir);
  const jobRoot = benchmarkJobArtifactRoot(jobId, artifactBaseDir);
  await mkdir(jobRoot, { recursive: true });
  await assertOwnedDirectory(jobRoot, 'Benchmark job artifact directory');
  const jobRootReal = await realpath(jobRoot);
  assertStrictContainment(baseReal, jobRootReal, 'Benchmark job artifact directory');

  const imagesDir = join(jobRootReal, 'images');
  await mkdir(imagesDir, { recursive: true });
  await assertOwnedDirectory(imagesDir, 'Benchmark image directory');
  const imagesReal = await realpath(imagesDir);
  assertStrictContainment(jobRootReal, imagesReal, 'Benchmark image directory');

  const byHash = new Map();
  let actualProjectedTotal = 0;
  for (const item of plan.uploads) {
    const encoded = normalizeBase64(item.upload.data, item.name);
    if (encoded.length !== item.encodedBytes) {
      throw new Error(`Image attachment "${item.name}" changed size while it was being copied; choose it again.`);
    }
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length !== item.rawBytes) {
      throw new Error(`Image attachment "${item.name}" changed size while it was being copied; choose it again.`);
    }
    actualProjectedTotal += projectedBase64Bytes(bytes.length);
    if (actualProjectedTotal > BENCHMARK_IMAGE_ENCODED_LIMIT) {
      throw new Error('The selected images would exceed the 20 MB encoded attachment limit. Choose fewer or smaller images.');
    }

    const type = detectBenchmarkImageType(bytes);
    if (!type) {
      throw new Error(`Image attachment "${item.name}" is not a supported PNG, JPEG, GIF, or WebP file (its file signature did not match).`);
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const duplicate = byHash.get(sha256);
    if (duplicate) {
      duplicate.names.push(item.name);
      continue;
    }

    const relativePath = `images/${sha256}.${type.extension}`;
    normalizeStoredRelativePath(relativePath, item.name);
    const destination = join(jobRootReal, ...relativePath.split('/'));
    assertStrictContainment(jobRootReal, destination, `Image attachment "${item.name}" destination`);
    try {
      const existing = await lstat(destination);
      if (existing.isSymbolicLink()) {
        throw new Error(`Image attachment "${item.name}" could not be copied because its job destination is a symlink.`);
      }
      throw new Error(`Image attachment "${item.name}" could not be copied because its immutable job destination already exists.`);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }

    let handle;
    try {
      handle = await openExclusiveNoFollow(destination);
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle?.close();
    }
    const destinationReal = await realpath(destination);
    assertStrictContainment(jobRootReal, destinationReal, `Image attachment "${item.name}" destination`);
    await chmod(destinationReal, 0o444).catch(() => {});

    const record = {
      name: item.name,
      names: [item.name],
      path: relativePath,
      mediaType: type.mediaType,
      sha256,
      rawBytes: bytes.length,
      encodedBytes: projectedBase64Bytes(bytes.length),
    };
    byHash.set(sha256, record);
  }
  return [...byHash.values()];
}

export function benchmarkAttachmentNames(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments.flatMap((attachment) => {
    const names = Array.isArray(attachment?.names) && attachment.names.length
      ? attachment.names
      : [attachment?.name];
    return names.filter(Boolean).map((name) => basename(String(name)));
  });
}

/** Resolve, validate and read immutable job-owned artifacts at execution time. */
export async function loadBenchmarkImageArtifacts({
  jobId,
  attachments,
  artifactBaseDir = BENCHMARK_ARTIFACT_BASE_DIR,
} = {}) {
  if (!Array.isArray(attachments) || !attachments.length) return [];
  const jobRoot = benchmarkJobArtifactRoot(jobId, artifactBaseDir);
  let jobRootReal;
  try {
    jobRootReal = await realpath(jobRoot);
  } catch {
    const first = benchmarkAttachmentNames(attachments)[0] || 'unknown image';
    throw new Error(`Benchmark image attachment "${first}" is missing from this job and cannot be sent.`);
  }

  const loaded = [];
  for (const attachment of attachments) {
    const name = basename(String(attachment?.name || 'unknown image'));
    const relativePath = normalizeStoredRelativePath(attachment?.path, name);
    const candidate = join(jobRootReal, ...relativePath.split('/'));
    assertStrictContainment(jobRootReal, candidate, `Image attachment "${name}"`);
    let candidateReal;
    let bytes;
    let handle;
    try {
      const stat = await lstat(candidate);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('not a regular immutable file');
      // Open first, then resolve/contain-check immediately before reading. The
      // handle pins the validated file even if an attacker swaps a parent path.
      handle = await openReadNoFollow(candidate);
      candidateReal = await realpath(candidate);
      assertStrictContainment(jobRootReal, candidateReal, `Image attachment "${name}"`);
      bytes = await handle.readFile();
    } catch {
      throw new Error(`Benchmark image attachment "${name}" is missing or unreadable and cannot be sent.`);
    } finally {
      await handle?.close();
    }
    const detected = detectBenchmarkImageType(bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (!detected || detected.mediaType !== attachment.mediaType || sha256 !== attachment.sha256) {
      throw new Error(`Benchmark image attachment "${name}" is corrupt or was changed after ingestion and cannot be sent.`);
    }
    loaded.push({
      name,
      names: Array.isArray(attachment.names) ? attachment.names.map((n) => basename(String(n))) : [name],
      mediaType: detected.mediaType,
      data: bytes.toString('base64'),
    });
  }
  return loaded;
}

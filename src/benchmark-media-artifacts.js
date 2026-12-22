import { lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  BENCHMARK_ARTIFACT_BASE_DIR, benchmarkJobArtifactRoot, assertStrictContainment,
  normalizeUploadName, assertOwnedDirectory, openReadNoFollow, openExclusiveNoFollow,
} from './benchmark-artifacts.js';
import { detectMediaContainer } from './benchmark-media-verify.js';

export async function createMediaRunDirectory(jobId, artifactBaseDir = BENCHMARK_ARTIFACT_BASE_DIR) {
  await mkdir(artifactBaseDir, { recursive: true });
  const base = await realpath(artifactBaseDir);
  const job = benchmarkJobArtifactRoot(jobId, base);
  await mkdir(job, { recursive: true });
  await assertOwnedDirectory(job, 'Media job directory');
  assertStrictContainment(base, await realpath(job), 'Media job directory');
  const run = join(job, `media-${randomUUID()}`);
  await mkdir(run);
  const outputDir = join(run, 'generation');
  await mkdir(outputDir);
  return { runDir: run, outputDir };
}

export async function validateMediaSourcePath(sourcePath, outputDir) {
  if (typeof sourcePath !== 'string' || !sourcePath || sourcePath.includes('\0')) throw new Error('unsafe media source path');
  await assertOwnedDirectory(outputDir, 'Requested media output directory');
  const root = await realpath(outputDir);
  // The caller created a canonical directory before sending the POST. Do not
  // accept a replacement junction on it or any ancestor as a new trust root.
  if (relative(resolve(outputDir), root) !== '') throw new Error('Requested media output directory changed its canonical path');
  const source = resolve(sourcePath);
  assertStrictContainment(root, source, 'Media source');
  normalizeUploadName(basename(source));
  if (/[<>:"|?*]/.test(basename(source)) || /[. ]$/.test(basename(source))) throw new Error('unsafe media source filename');
  const info = await lstat(source);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Media source must be a regular file, not a symlink');
  const canonical = await realpath(source);
  assertStrictContainment(root, canonical, 'Media source');
  return canonical;
}

export async function archiveMediaArtifact({ jobId, sourcePath, outputDir, runDir,
  artifactBaseDir = BENCHMARK_ARTIFACT_BASE_DIR, isCancelled = () => false } = {}) {
  const check = () => { if (isCancelled()) throw new Error('media run cancelled; artifact discarded'); };
  check();
  const source = await validateMediaSourcePath(sourcePath, outputDir);
  const job = await realpath(benchmarkJobArtifactRoot(jobId, artifactBaseDir));
  assertStrictContainment(await realpath(artifactBaseDir), job, 'Media job directory');
  const run = await realpath(runDir);
  assertStrictContainment(job, run, 'Media archive');
  await assertOwnedDirectory(runDir, 'Media archive');
  const input = await openReadNoFollow(source);
  let output;
  let destination;
  try {
    await validateMediaSourcePath(source, outputDir);
    const info = await input.stat();
    const pathInfo = await lstat(source);
    if (!info.isFile() || info.ino !== pathInfo.ino || info.dev !== pathInfo.dev) throw new Error('Media source changed during validation');
    const head = Buffer.alloc(4096);
    const { bytesRead } = await input.read(head, 0, head.length, 0);
    const type = detectMediaContainer(head.subarray(0, bytesRead));
    if (!type) throw new Error('Media source has an unsupported container');
    check();
    destination = join(run, `artifact.${type.extension}`);
    assertStrictContainment(job, destination, 'Media destination');
    output = await openExclusiveNoFollow(destination);
    const hash = createHash('sha256');
    let rawBytes = 0;
    for await (const chunk of input.createReadStream({ start: 0, autoClose: false })) {
      check();
      hash.update(chunk);
      await output.writeFile(chunk);
      rawBytes += chunk.length;
    }
    await output.sync();
    check();
    return { name: basename(source), path: `${basename(run)}/${basename(destination)}`, filePath: destination,
      mediaType: type.mediaType, kind: type.kind, sha256: hash.digest('hex'), rawBytes };
  } catch (err) {
    await output?.close(); output = null;
    if (destination) await unlink(destination).catch(() => {});
    throw err;
  } finally { await input.close(); await output?.close(); }
}

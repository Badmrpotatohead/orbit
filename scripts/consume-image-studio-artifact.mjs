#!/usr/bin/env node
// Download (or use a local cache of), verify, and atomically stage the published
// Image Studio program artifact for electron-builder. No source checkout is used.

import { execFileSync } from '../src/managed-child-process.js';
import { createWriteStream } from 'node:fs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import extractZip from 'extract-zip';
import {
  IMAGE_STUDIO_DESTINATION,
  IMAGE_STUDIO_MANIFEST,
  IMAGE_STUDIO_PROVENANCE,
  MAX_STAGED_MB,
  ORBIT_ROOT,
  assertProgramTree,
  dirSizeBytes,
  readArtifactManifest,
  sha256File,
} from './image-studio-artifact-lib.mjs';
import { npmCliPath } from './npm-cli-path.mjs';

async function download(url, outputPath) {
  const privateRepo = 'Badmrpotatohead/sivants-image-studio';
  const releaseTag = 'image-studio-artifacts';
  const parsed = new URL(url);
  const name = parsed.pathname.split('/').pop();
  if (url === `https://github.com/${privateRepo}/releases/download/${releaseTag}/${name}` &&
      /^image-studio-[a-f0-9]{40}\.zip$/.test(name)) {
    execFileSync('gh', ['release', 'download', releaseTag, '--repo', privateRepo, '--pattern', name, '--output', outputPath], {stdio:'inherit'});
    return;
  }
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': 'Orbit-Image-Studio-Artifact-Consumer/1' },
  });
  if (!response.ok || !response.body) {
    throw new Error(`download returned HTTP ${response.status} ${response.statusText}: ${url}`);
  }
  const output = createWriteStream(outputPath, { flags: 'wx' });
  await finished(Readable.fromWeb(response.body).pipe(output));
}

const manifestPath = resolve(process.env.ORBIT_IMAGE_STUDIO_MANIFEST || IMAGE_STUDIO_MANIFEST);
const destination = resolve(process.env.ORBIT_IMAGE_STUDIO_DESTINATION || IMAGE_STUDIO_DESTINATION);
const cacheDir = resolve(process.env.ORBIT_IMAGE_STUDIO_ARTIFACT_CACHE || join(ORBIT_ROOT, '.orbit', 'artifacts', 'image-studio'));
const artifactOverride = process.env.ORBIT_IMAGE_STUDIO_ARTIFACT
  ? resolve(process.env.ORBIT_IMAGE_STUDIO_ARTIFACT)
  : null;
const skipInstall = process.env.ORBIT_IMAGE_STUDIO_SKIP_INSTALL === '1';

let extractionDir;
let downloadPath;
try {
  if (skipInstall && process.env.ORBIT_IMAGE_STUDIO_TEST_MODE !== '1') {
    throw new Error('ORBIT_IMAGE_STUDIO_SKIP_INSTALL is restricted to artifact tests.');
  }

  const manifest = readArtifactManifest(manifestPath);
  mkdirSync(cacheDir, { recursive: true });
  const cachedArtifact = join(cacheDir, manifest.assetName);
  const artifactPath = artifactOverride || cachedArtifact;

  if (!existsSync(artifactPath)) {
    if (artifactOverride || process.env.ORBIT_IMAGE_STUDIO_OFFLINE === '1') {
      throw new Error(
        `Image Studio artifact is missing: ${artifactPath} (configured asset ${manifest.assetName}). `
        + 'Build stopped before electron-builder; publish or restore the artifact.',
      );
    }
    console.log(`[consume-is] Downloading ${manifest.assetName} from ${manifest.url}...`);
    downloadPath = join(cacheDir, `.${manifest.assetName}.${process.pid}.download`);
    rmSync(downloadPath, { force: true });
    try {
      await download(manifest.url, downloadPath);
    } catch (error) {
      throw new Error(`Image Studio artifact ${manifest.assetName} is unavailable: ${error.message}`);
    }
    renameSync(downloadPath, cachedArtifact);
    downloadPath = null;
  }

  const archiveBytes = statSync(artifactPath).size;
  if (archiveBytes !== manifest.archiveBytes) {
    throw new Error(
      `Image Studio artifact size mismatch for ${manifest.assetName}: expected ${manifest.archiveBytes}, got ${archiveBytes}. Refusing partial artifact.`,
    );
  }
  const actualChecksum = sha256File(artifactPath);
  if (actualChecksum.toLowerCase() !== manifest.sha256.toLowerCase()) {
    throw new Error(
      `Image Studio artifact checksum mismatch for ${manifest.assetName}: expected ${manifest.sha256}, got ${actualChecksum}. Refusing corrupt artifact.`,
    );
  }
  console.log(`[consume-is] Verified SHA-256 for ${manifest.assetName}.`);

  const scratchRoot = join(ORBIT_ROOT, '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  extractionDir = mkdtempSync(join(scratchRoot, 'image-studio-extract-'));
  let declaredExtractedBytes = 0;
  await extractZip(artifactPath, {
    dir: extractionDir,
    onEntry(entry) {
      declaredExtractedBytes += Number(entry.uncompressedSize || 0);
      if (declaredExtractedBytes > manifest.stagedBytes || declaredExtractedBytes > MAX_STAGED_MB * 1024 * 1024) {
        throw new Error(
          `Image Studio artifact expands beyond its declared ${manifest.stagedBytes}-byte program size. Refusing oversized archive.`,
        );
      }
    },
  });
  assertProgramTree(extractionDir);

  const stagedBytes = dirSizeBytes(extractionDir);
  if (stagedBytes !== manifest.stagedBytes) {
    throw new Error(
      `Image Studio artifact staged-size mismatch: manifest=${manifest.stagedBytes}, extracted=${stagedBytes}. Refusing partial artifact.`,
    );
  }

  if (!skipInstall) {
    console.log('[consume-is] Installing Image Studio production dependencies...');
    const hasLockfile = existsSync(join(extractionDir, 'package-lock.json'));
    const npmArgs = hasLockfile
      ? ['ci', '--omit=dev', '--no-audit', '--no-fund']
      : ['install', '--omit=dev', '--no-audit', '--no-fund'];
    execFileSync(process.execPath, [npmCliPath(), ...npmArgs], {
      cwd: extractionDir,
      stdio: 'inherit',
      // No shell: this invokes node.exe on npm-cli.js directly (not a .cmd
      // shim), and shell:true concatenates argv UNQUOTED on Windows — a node
      // path containing a space ("C:\Program Files\...") shattered into
      // 'C:\Program' and broke every build on this machine (8/22).
    });
  }

  assertProgramTree(extractionDir, { allowInstalledDependencies: !skipInstall });
  writeFileSync(join(extractionDir, IMAGE_STUDIO_PROVENANCE), `${JSON.stringify(manifest, null, 2)}\n`);
  mkdirSync(dirname(destination), { recursive: true });
  rmSync(destination, { recursive: true, force: true });
  renameSync(extractionDir, destination);
  extractionDir = null;
  console.log(`[consume-is] Staged Image Studio ${manifest.imageStudioCommit} at ${destination}.`);
  console.log(`[consume-is] Program size: ${(manifest.stagedBytes / 1024 / 1024).toFixed(1)} MB / ${MAX_STAGED_MB} MB before production dependencies.`);
} catch (error) {
  console.error(`[consume-is] ERROR: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (downloadPath) rmSync(downloadPath, { force: true });
  if (extractionDir) rmSync(extractionDir, { recursive: true, force: true });
}

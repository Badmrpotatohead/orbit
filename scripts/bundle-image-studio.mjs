#!/usr/bin/env node
// Produce the versioned, source-only Image Studio artifact consumed by Orbit builds.
// Run this on the Image Studio development machine, then upload the emitted zip to
// the dedicated image-studio-artifacts release in Badmrpotatohead/sivants-image-studio.

import { execFileSync } from '../src/managed-child-process.js';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import ZipStream from 'zip-stream';
import {
  IMAGE_STUDIO_DESTINATION,
  IMAGE_STUDIO_MANIFEST,
  MAX_STAGED_BYTES,
  MAX_STAGED_MB,
  ORBIT_ROOT,
  assertProgramTree,
  assertSafeSource,
  bundleRelevantDirtyPaths,
  discoverReferencedAssets,
  dirSizeBytes,
  isExcludedSourcePath,
  isSelectedAssetPath,
  listTree,
  parsePorcelainPaths,
  sha256File,
} from './image-studio-artifact-lib.mjs';

function gitHubVisibility() {
  return execFileSync('gh', ['repo', 'view', 'Badmrpotatohead/sivants-image-studio', '--json', 'visibility', '--jq', '.visibility'], {encoding:'utf8'}).trim();
}

function option(name, fallback) {
  const prefix = `--${name}=`;
  const value = process.argv.slice(2).find(arg => arg.startsWith(prefix));
  return value ? value.slice(prefix.length) : fallback;
}

function git(args, cwd, options = {}) {
  const output = execFileSync('git', args, { cwd, encoding: 'utf8', ...options });
  return typeof output === 'string' ? output.trim() : '';
}

async function writeZip(treeRoot, outputPath) {
  const archive = new ZipStream({ level: 9 });
  const output = createWriteStream(outputPath, { flags: 'wx' });
  archive.pipe(output);

  for (const { full, rel, stat } of listTree(treeRoot)) {
    const data = { name: rel, mode: stat.mode, date: new Date('1980-01-01T00:00:00.000Z') };
    if (stat.isSymbolicLink()) {
      data.type = 'symlink';
      data.linkname = readlinkSync(full);
      await new Promise((accept, reject) => archive.entry('', data, error => error ? reject(error) : accept()));
    } else {
      await new Promise((accept, reject) => archive.entry(createReadStream(full), data, error => error ? reject(error) : accept()));
    }
  }

  archive.finalize();
  await finished(output);
}

const defaultSource = join(ORBIT_ROOT, '..', 'Image Studio');
const source = resolve(option('source', process.env.ORBIT_IMAGE_STUDIO_SOURCE || defaultSource));
const destination = resolve(process.env.ORBIT_IMAGE_STUDIO_DESTINATION || IMAGE_STUDIO_DESTINATION);
const outputDir = resolve(option('output-dir', process.env.ORBIT_IMAGE_STUDIO_ARTIFACT_DIR || join(ORBIT_ROOT, '.orbit', 'tmp', 'image-studio-artifact')));
const manifestPath = resolve(option('manifest', process.env.ORBIT_IMAGE_STUDIO_MANIFEST || IMAGE_STUDIO_MANIFEST));
const shouldPull = !process.argv.includes('--no-pull') && process.env.ORBIT_IMAGE_STUDIO_NO_PULL !== '1';
const ignoredRuntime = new Set();

let stagingDir;
let temporaryArchive;
try {
  assertSafeSource(source, destination);
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    throw new Error(
      `Image Studio source is unavailable at ${source}. Run this producer only on a machine with the Image Studio checkout; Orbit build machines consume the published artifact instead.`,
    );
  }

  if (shouldPull) {
    console.log('[bundle-is] Pulling the Image Studio checkout with --ff-only...');
    try {
      git(['pull', '--ff-only'], source, { stdio: 'inherit' });
    } catch (error) {
      console.warn(`[bundle-is] WARNING: git pull failed; packaging the current checkout. (${error.message})`);
    }
  }

  const commit = git(['rev-parse', 'HEAD'], source);
  if (!/^[a-f0-9]{40}$/i.test(commit)) throw new Error(`Could not resolve a full Image Studio commit from ${source}`);
  const dirty = git(['status', '--porcelain', '--untracked-files=normal'], source);
  const blockingDirty = bundleRelevantDirtyPaths(source, dirty);
  if (blockingDirty.length) {
    throw new Error(
      `Image Studio checkout at ${source} has ${blockingDirty.length} uncommitted file(s) that enter the artifact. `
      + `Commit or remove them before producing commit-addressed artifact ${commit}:\n`
      + blockingDirty.map(rel => `  ${rel}`).join('\n'),
    );
  }
  if (dirty) {
    const ignoredCount = parsePorcelainPaths(dirty).length;
    console.log(`[bundle-is] ${ignoredCount} uncommitted path(s) are outside the bundled set — not a blocker.`);
  }

  console.log('[bundle-is] Enumerating gitignored runtime paths to exclude...');
  try {
    const ignored = git(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'], source, {
      maxBuffer: 128 * 1024 * 1024,
    });
    for (const line of ignored.split('\n')) {
      const rel = line.trim().replace(/[\\/]+$/, '');
      if (rel) ignoredRuntime.add(join(source, ...rel.split('/')));
    }
  } catch (error) {
    console.warn(`[bundle-is] WARNING: could not enumerate gitignored paths; explicit exclusions remain active. (${error.message})`);
  }

  console.log('[bundle-is] Resolving the referenced Image Studio asset closure...');
  const assetSelection = discoverReferencedAssets(source, ignoredRuntime);
  console.log(
    `[bundle-is] Selected ${assetSelection.selected.size} of ${assetSelection.candidates.length} asset file(s) via ${assetSelection.method}.`,
  );

  mkdirSync(outputDir, { recursive: true });
  stagingDir = mkdtempSync(join(outputDir, '.stage-'));
  console.log(`[bundle-is] Staging Image Studio program from ${source}...`);
  cpSync(source, stagingDir, {
    recursive: true,
    filter: path => !isExcludedSourcePath(source, path, ignoredRuntime)
      && isSelectedAssetPath(source, path, assetSelection.selected),
  });

  assertProgramTree(stagingDir);
  const stagedBytes = dirSizeBytes(stagingDir);
  if (stagedBytes > MAX_STAGED_BYTES) {
    throw new Error(
      `Staged Image Studio program is ${(stagedBytes / 1024 / 1024).toFixed(1)} MB, exceeding the ${MAX_STAGED_MB} MB program-only cap.`,
    );
  }

  const assetName = `image-studio-${commit}.zip`;
  const portableManifestName = `image-studio-${commit}.manifest.json`;
  const archivePath = join(outputDir, assetName);
  temporaryArchive = join(outputDir, `.${assetName}.${process.pid}.tmp`);
  rmSync(temporaryArchive, { force: true });
  console.log(`[bundle-is] Writing portable archive ${archivePath}...`);
  await writeZip(stagingDir, temporaryArchive);
  rmSync(archivePath, { force: true });
  renameSync(temporaryArchive, archivePath);
  temporaryArchive = null;

  const archiveBytes = statSync(archivePath).size;
  const sha256 = sha256File(archivePath);
  const releaseTag = 'image-studio-artifacts';
  const url = `https://github.com/Badmrpotatohead/sivants-image-studio/releases/download/${releaseTag}/${assetName}`;
  const manifest = {
    schemaVersion: 1,
    imageStudioCommit: commit,
    builtAt: new Date().toISOString(),
    stagedBytes,
    archiveBytes,
    sha256,
    assetName,
    url,
    assetSelection: {
      method: assetSelection.method,
      referenceRoots: assetSelection.referenceRoots,
      candidateCount: assetSelection.candidates.length,
      selectedCount: assetSelection.selected.size,
      selected: [...assetSelection.selected].sort(),
    },
  };

  mkdirSync(dirname(manifestPath), { recursive: true });
  const serializedManifest = `${JSON.stringify(manifest, null, 2)}\n`;
  const portableManifestPath = join(outputDir, portableManifestName);
  writeFileSync(portableManifestPath, serializedManifest, { flag: 'w' });
  if (resolve(portableManifestPath) !== manifestPath) {
    writeFileSync(manifestPath, serializedManifest, { flag: 'w' });
  }
  console.log(`[bundle-is] Artifact: ${archivePath}`);
  console.log(`[bundle-is] Portable manifest: ${portableManifestPath}`);
  console.log(`[bundle-is] Orbit build manifest: ${manifestPath}`);
  console.log(`[bundle-is] Image Studio commit: ${commit}`);
  console.log(`[bundle-is] Staged size: ${(stagedBytes / 1024 / 1024).toFixed(1)} MB / ${MAX_STAGED_MB} MB`);
  console.log(`[bundle-is] SHA-256: ${sha256}`);
  console.log(`[bundle-is] Publish with: gh release upload ${releaseTag} "${archivePath}" "${portableManifestPath}" --repo Badmrpotatohead/sivants-image-studio`);
  if (process.argv.includes('--publish')) {
    const visibility = gitHubVisibility();
    if (visibility !== 'PRIVATE') throw new Error('Studio artifacts require a private repository.');
    try {
      execFileSync('gh', ['release', 'view', releaseTag, '--repo', 'Badmrpotatohead/sivants-image-studio'], { stdio: 'ignore' });
    } catch {
      execFileSync('gh', [
        'release', 'create', releaseTag,
        '--repo', 'Badmrpotatohead/sivants-image-studio',
        '--title', 'Image Studio build artifacts',
        '--notes', 'Commit-addressed Image Studio program artifacts consumed by Orbit builds.',
      ], { stdio: 'inherit' });
    }
    execFileSync('gh', [
      'release', 'upload', releaseTag, archivePath, portableManifestPath,
      '--repo', 'Badmrpotatohead/sivants-image-studio',
    ], { stdio: 'inherit' });
    console.log(`[bundle-is] Published immutable release assets under ${releaseTag}.`);
  }
} catch (error) {
  console.error(`[bundle-is] ERROR: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (temporaryArchive) rmSync(temporaryArchive, { force: true });
  if (stagingDir) rmSync(stagingDir, { recursive: true, force: true });
}

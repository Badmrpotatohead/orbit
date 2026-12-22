#!/usr/bin/env node

import { spawnSync } from '../src/managed-child-process.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));
const RESULT_MARKER = 'ORBIT_AUTHORITY_READINESS_6607=';
const entryPoints = [
  'scripts/performance-recovery-production-authority-6603.mjs',
  'scripts/performance-recovery-renderer-soak.mjs',
  'scripts/performance-recovery-renderer-soak-electron.mjs',
  'scripts/performance-recovery-renderer-soak-electron.cjs',
  'scripts/performance-recovery-renderer-soak-preload.cjs',
  'scripts/performance-recovery-authority-supervisor-6606.mjs',
];

function pathIsInside(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function assertLocalDependency(name, resolvedPath) {
  const dependencyRoot = path.join(root, 'node_modules');
  if (!resolvedPath || !pathIsInside(dependencyRoot, resolvedPath)) {
    throw new Error(`${name} resolved outside the isolated worktree: ${resolvedPath || 'unresolved'}`);
  }
  if (!existsSync(resolvedPath)) throw new Error(`${name} resolved to a missing path: ${resolvedPath}`);
}

function checkEntryPoint(relativePath) {
  const absolutePath = path.join(root, relativePath);
  if (!existsSync(absolutePath)) throw new Error(`authority entry point is missing: ${relativePath}`);
  const result = spawnSync(process.execPath, ['--check', absolutePath], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || String(result.stderr || result.stdout || '').trim() || `exit ${result.status}`;
    throw new Error(`authority entry point does not parse (${relativePath}): ${detail}`);
  }
  return { path: relativePath, parsed: true };
}

function outputPathFromArgs() {
  const argument = process.argv.slice(2).find((value) => value.startsWith('--output='));
  if (!argument) return null;
  const candidate = path.resolve(root, argument.slice('--output='.length));
  if (!pathIsInside(root, candidate)) throw new Error(`readiness output must remain inside the worktree: ${candidate}`);
  return candidate;
}

function writeEvidence(outputPath, document) {
  if (!outputPath) return;
  mkdirSync(path.dirname(outputPath), { recursive: true });
  const temporary = `${outputPath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  renameSync(temporary, outputPath);
}

export function verifyAuthorityReadiness6607() {
  const lockfilePath = path.join(root, 'package-lock.json');
  if (!existsSync(lockfilePath)) throw new Error('package-lock.json is missing from the isolated worktree');

  const colourPath = require.resolve('@img/colour');
  assertLocalDependency('@img/colour', colourPath);

  const sharpPath = require.resolve('sharp');
  assertLocalDependency('sharp', sharpPath);
  const sharp = require('sharp');
  if (!sharp?.versions?.sharp || !sharp?.versions?.vips) {
    throw new Error('Sharp resolved but did not load its active native runtime');
  }

  const electronPackagePath = require.resolve('electron');
  assertLocalDependency('electron', electronPackagePath);
  const electronExecutable = require('electron');
  assertLocalDependency('Electron executable', electronExecutable);

  return {
    schemaVersion: 1,
    ok: true,
    promptNumber: 6607,
    worktreeRoot: root,
    lockfileSha256: createHash('sha256').update(readFileSync(lockfilePath)).digest('hex'),
    dependencies: {
      colour: { resolved: colourPath, local: true },
      sharp: {
        resolved: sharpPath,
        loaded: true,
        sharpVersion: sharp.versions.sharp,
        vipsVersion: sharp.versions.vips,
      },
      electron: { package: electronPackagePath, executable: electronExecutable, executableExists: true },
    },
    entryPoints: entryPoints.map(checkEntryPoint),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const evidence = verifyAuthorityReadiness6607();
    writeEvidence(outputPathFromArgs(), evidence);
    process.stdout.write(`${RESULT_MARKER}${JSON.stringify(evidence)}\n`);
  } catch (error) {
    const failure = {
      schemaVersion: 1,
      ok: false,
      promptNumber: 6607,
      error: error?.message || String(error),
    };
    try { writeEvidence(outputPathFromArgs(), failure); } catch {}
    process.stderr.write(`${RESULT_MARKER}${JSON.stringify(failure)}\n`);
    process.exitCode = 1;
  }
}

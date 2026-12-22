#!/usr/bin/env node
// electron-builder beforePack hook and standalone gate: never package an empty, partial,
// corrupt, or stale resources/image-studio directory.

import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  IMAGE_STUDIO_DESTINATION,
  IMAGE_STUDIO_MANIFEST,
  IMAGE_STUDIO_PACK_DESTINATION,
  IMAGE_STUDIO_PROVENANCE,
  assertProgramTree,
  dirSizeBytes,
  readArtifactManifest,
} from './image-studio-artifact-lib.mjs';
import {
  DEPENDENCY_BUDGET_MB,
  PRUNE_REPORT,
  formatMb,
  planPlatformPrune,
  resolveTarget,
  stagePrunedTree,
  summarizeByPackage,
  treeBytes,
} from './image-studio-platform-prune.mjs';

export function verifyImageStudioBuildInput() {
  const manifestPath = resolve(process.env.ORBIT_IMAGE_STUDIO_MANIFEST || IMAGE_STUDIO_MANIFEST);
  const destination = resolve(process.env.ORBIT_IMAGE_STUDIO_DESTINATION || IMAGE_STUDIO_DESTINATION);
  const manifest = readArtifactManifest(manifestPath);
  if (!existsSync(destination)) {
    throw new Error(
      `Image Studio build input is missing: ${destination}. Required artifact: ${manifest.assetName}. `
      + 'Run the artifact consume step before electron-builder.',
    );
  }

  assertProgramTree(destination, { allowInstalledDependencies: true });
  const provenancePath = join(destination, IMAGE_STUDIO_PROVENANCE);
  if (!existsSync(provenancePath)) {
    throw new Error(
      `Image Studio build input has no verified artifact provenance: ${provenancePath}. Required artifact: ${manifest.assetName}.`,
    );
  }

  let provenance;
  try {
    provenance = JSON.parse(readFileSync(provenancePath, 'utf8'));
  } catch (error) {
    throw new Error(`Image Studio artifact provenance is invalid: ${provenancePath} (${error.message})`);
  }
  if (provenance.sha256 !== manifest.sha256 || provenance.imageStudioCommit !== manifest.imageStudioCommit) {
    throw new Error(
      `Image Studio build input is stale: staged=${provenance.imageStudioCommit || 'unknown'} required=${manifest.imageStudioCommit}. `
      + `Required artifact: ${manifest.assetName}.`,
    );
  }
  const programBytes = dirSizeBytes(destination, { excludeNodeModules: true }) - statSync(provenancePath).size;
  if (programBytes !== manifest.stagedBytes) {
    throw new Error(
      `Image Studio build input is partial or modified: staged program bytes=${programBytes}, expected=${manifest.stagedBytes}. `
      + `Required artifact: ${manifest.assetName}.`,
    );
  }

  console.log(`[verify-is] PASS: ${manifest.assetName} is fully staged and verified.`);
  return true;
}

// electron-builder passes `arch` as an Arch enum ordinal. Read the enum from the toolchain
// that produced the ordinal rather than hardcoding a table that could drift out from under
// us — mapping arm64 to x64 would ship the wrong binaries with no visible error.
async function archName(arch) {
  if (typeof arch === 'string') return arch;
  const { Arch } = await import('builder-util');
  const name = Arch[arch];
  if (!name) throw new Error(`electron-builder passed an unrecognized arch ordinal: ${arch}`);
  return name;
}

/**
 * Build the per-target pack tree electron-builder actually copies from. The staged tree at
 * IMAGE_STUDIO_DESTINATION is left untouched — the target comes from electron-builder's
 * context (electronPlatformName), never from process.platform, so a Windows or Linux build
 * prunes for Windows or Linux even when it is driven from this Mac.
 */
export async function stageImageStudioForTarget(context) {
  const source = resolve(process.env.ORBIT_IMAGE_STUDIO_DESTINATION || IMAGE_STUDIO_DESTINATION);
  const packDestination = resolve(process.env.ORBIT_IMAGE_STUDIO_PACK_DESTINATION || IMAGE_STUDIO_PACK_DESTINATION);
  const target = resolveTarget({
    electronPlatformName: context.electronPlatformName,
    archName: await archName(context.arch),
  });

  const beforeBytes = treeBytes(source);
  const plan = planPlatformPrune(source, target);
  rmSync(packDestination, { recursive: true, force: true });
  const { linked, copied } = stagePrunedTree(source, packDestination, plan);
  assertProgramTree(packDestination, { allowInstalledDependencies: true, allowDotPaths: [PRUNE_REPORT] });

  const afterBytes = beforeBytes - plan.droppedBytes;
  writeFileSync(join(packDestination, PRUNE_REPORT), `${JSON.stringify({
    target,
    beforeBytes,
    afterBytes,
    droppedBytes: plan.droppedBytes,
    misses: plan.misses,
    drops: plan.drops.map(({ rel, bytes, rule, reason }) => ({ rel, bytes, rule, reason })),
  }, null, 2)}\n`);

  console.log(`[prune-is] Target ${target.platform}/${target.arch}: ${formatMb(beforeBytes)} -> ${formatMb(afterBytes)} (dropped ${formatMb(plan.droppedBytes)} across ${plan.drops.length} paths, ${linked} linked / ${copied} copied).`);
  for (const [pkg, bytes] of summarizeByPackage(plan.drops)) {
    console.log(`[prune-is]   -${formatMb(bytes).padStart(9)}  ${pkg}`);
  }
  // A sibling set with no target match means the conventions matched but the build target
  // is not among the shipped platforms. Nothing is dropped in that case; it is recorded so
  // a dependency that stopped shipping our platform surfaces here instead of at runtime.
  for (const miss of plan.misses) console.warn(`[prune-is] NOTE ${miss}`);

  // The 200 MB program cap never covered dependencies, which is how 645 MB of them reached
  // a 1.6 GB app unnoticed. This records rather than blocks: an oversized dependency tree
  // is a review item, not the imminent irreversible loss that justifies stopping a build.
  const dependencyBytes = afterBytes - dirSizeBytes(source, { excludeNodeModules: true });
  if (dependencyBytes > DEPENDENCY_BUDGET_MB * 1024 * 1024) {
    console.warn(
      `[prune-is] OVER BUDGET: pruned dependencies are ${formatMb(dependencyBytes)}, over the ${DEPENDENCY_BUDGET_MB} MB budget. `
      + 'A dependency bump has outgrown the platform prune — check whether the new bulk is platform-keyed and, if so, why the rules missed it.',
    );
  } else {
    console.log(`[prune-is] Dependencies: ${formatMb(dependencyBytes)} / ${DEPENDENCY_BUDGET_MB} MB budget.`);
  }
  return { target, beforeBytes, afterBytes, plan };
}

export default async function beforePack(context) {
  verifyImageStudioBuildInput();
  await stageImageStudioForTarget(context);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    verifyImageStudioBuildInput();
  } catch (error) {
    console.error(`[verify-is] ERROR: ${error.message}`);
    process.exitCode = 1;
  }
}

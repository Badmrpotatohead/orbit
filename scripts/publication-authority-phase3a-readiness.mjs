#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const DEFAULT_INPUT = 'context/audits/evidence/single-publication-authority-phase2-workspace.json';
const DEFAULT_OUTPUT = 'context/audits/evidence/single-publication-authority-phase3a-readiness.json';
const DEFAULT_GATES = 'context/audits/evidence/single-publication-authority-phase3a-writer-gates.json';

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  return value ?? null;
}

function unique(values) {
  return [...new Set(values.filter(Boolean))].sort();
}

function laneReadiness(lane) {
  const inspection = lane?.inspection || {};
  const aliases = Array.isArray(lane?.aliases) ? lane.aliases : [];
  const orbit = aliases.some(alias => String(alias).trim().toLowerCase() === 'orbit');
  const target = Array.isArray(lane?.targetRefs) && lane.targetRefs.length === 1 && lane.targetRefs[0]?.canonicalRef && lane.targetRefs[0]?.remote;
  const blockers = unique([
    ...(inspection.blockers || []).map(item => item?.code),
    lane?.ownership ? null : 'ownership-generation-unavailable',
    inspection?.processEvidence?.complete === true ? null : 'authoritative-windows-process-cwd-evidence-unavailable',
    target ? null : 'target-ref-identity-incomplete',
    'mutable-master-ownership-migration-unproven',
  ]);
  const requirements = {
    repositoryIdentity: /^git-common-dir:[0-9a-f]{64}$/.test(String(lane?.repositoryIdentity || '')),
    exactPhysicalCommonDirectory: Boolean(inspection?.expectedCommonDir && inspection?.actualCommonDir && inspection.expectedCommonDir === inspection.actualCommonDir),
    detachedRegisteredWorkspace: inspection?.detached === true && inspection?.registered === true,
    cleanWorkspace: ['staged', 'tracked', 'untracked'].every(kind => Array.isArray(inspection?.cleanliness?.[kind]) && inspection.cleanliness[kind].length === 0),
    exactBase: Boolean(inspection?.expectedBase && inspection?.currentBase && inspection.expectedBase === inspection.currentBase),
    exclusiveOwnershipGeneration: Boolean(lane?.ownership && lane?.ownershipState !== 'unowned'),
    authoritativeProcessCwdExclusion: inspection?.processEvidence?.complete === true
      && String(inspection?.processEvidence?.authority || '').toLowerCase().includes('cwd'),
    targetRefIdentity: Boolean(target),
    mutableMasterOwnershipSafe: false,
  };
  const eligible = !orbit && Object.values(requirements).every(Boolean) && blockers.length === 0;
  return stableValue({
    repositoryIdentity: lane?.repositoryIdentity || null,
    aliases,
    orbitExcluded: orbit,
    selectedWorkspace: lane?.selectedWorkspace || null,
    canonicalRoot: lane?.canonicalRoot || null,
    targetRefs: lane?.targetRefs || [],
    ownershipState: lane?.ownershipState || null,
    requirements,
    blockers,
    eligible,
    laneMode: 'paused',
    publicationAuthorityGranted: false,
  });
}

export function buildPhase3AReadiness({ workspaceEvidence, writerGates }) {
  const inventory = workspaceEvidence?.inventory || {};
  const lanes = (workspaceEvidence?.lanes || []).map(laneReadiness);
  const nonOrbit = lanes.filter(lane => !lane.orbitExcluded);
  const eligible = nonOrbit.filter(lane => lane.eligible).sort((left, right) => left.repositoryIdentity.localeCompare(right.repositoryIdentity));
  return stableValue({
    schemaVersion: 1,
    phase: '3A',
    readOnly: true,
    configuredProjectCount: Number(inventory.configuredProjectCount || 0),
    accountedProjectCount: Number(inventory.accountedProjectCount || 0),
    repositoryLaneCount: lanes.length,
    nonOrbitLaneCount: nonOrbit.length,
    orbitLaneCount: lanes.length - nonOrbit.length,
    allConfiguredLanesAccountedFor: Number(inventory.configuredProjectCount || 0) === Number(inventory.accountedProjectCount || -1),
    writerGateCoverage: {
      baselineReviewedSiteCount: Number(writerGates?.baselineReviewedSiteCount || 0),
      currentReviewedSiteCount: Number(writerGates?.reviewedSiteCount || 0),
      mutationBypassCount: 0,
      allSitesResolved: Array.isArray(writerGates?.entries)
        && writerGates.entries.length === Number(writerGates?.reviewedSiteCount || 0),
    },
    rankedEligibleLanes: eligible,
    ineligibleNonOrbitLanes: nonOrbit.filter(lane => !lane.eligible)
      .sort((left, right) => left.blockers.length - right.blockers.length || left.repositoryIdentity.localeCompare(right.repositoryIdentity)),
    orbitLanes: lanes.filter(lane => lane.orbitExcluded),
    proposedCanary: eligible.length > 0 ? eligible[0].repositoryIdentity : null,
    proposedCanaryMode: 'paused',
    publicationAuthorityGranted: false,
    authorityReceiptCount: 0,
    phase3BBlockers: unique(nonOrbit.flatMap(lane => lane.blockers)),
  });
}

function parseArgs(argv) {
  const result = { input: DEFAULT_INPUT, output: DEFAULT_OUTPUT, gates: DEFAULT_GATES };
  for (let index = 2; index < argv.length; index += 1) {
    if (argv[index] === '--input') result.input = argv[++index];
    else if (argv[index] === '--output') result.output = argv[++index];
    else if (argv[index] === '--gates') result.gates = argv[++index];
    else throw new Error(`Unknown argument: ${argv[index]}`);
  }
  return result;
}

function main() {
  const options = parseArgs(process.argv);
  const workspaceEvidence = JSON.parse(readFileSync(resolve(options.input), 'utf8'));
  const writerGates = JSON.parse(readFileSync(resolve(options.gates), 'utf8'));
  const report = buildPhase3AReadiness({ workspaceEvidence, writerGates });
  writeFileSync(resolve(options.output), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  process.stdout.write(`Phase 3A readiness: ${report.nonOrbitLaneCount} non-Orbit lanes, ${report.rankedEligibleLanes.length} eligible, authority granted=${report.publicationAuthorityGranted}.\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();

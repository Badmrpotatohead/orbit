#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdirSync } from 'node:fs';

import { buildPhase3BCanaryReadiness } from '../src/publication-authority-canary.js';
import { queueDb, configPath as defaultConfigPath } from '../src/paths.js';
import {
  evaluateWindowsPublicationBrokerCertification,
  evaluateWindowsPublicationExclusivity,
} from '../src/windows-publication-security-boundary.js';
import { readPublicationWorkspaceReport } from './publication-workspace-report.mjs';

const DEFAULT_READINESS = 'context/audits/evidence/single-publication-authority-phase3b-readiness.json';
const DEFAULT_WINDOWS = 'context/audits/evidence/single-publication-authority-phase3b-windows-cwd.json';
const DEFAULT_BROKER = 'context/audits/evidence/single-publication-authority-windows-broker-6635.json';
const SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const stableValue = value => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value ?? null;
};

function readSourceCommit(root) {
  let gitDirectory = resolve(root, '.git');
  try {
    const pointer = readFileSync(gitDirectory, 'utf8').trim();
    if (pointer.startsWith('gitdir:')) gitDirectory = resolve(root, pointer.slice('gitdir:'.length).trim());
  } catch { /* A normal checkout uses a .git directory. */ }
  try {
    const head = readFileSync(resolve(gitDirectory, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40}$/.test(head)) return head;
    if (!head.startsWith('ref:')) return null;
    const reference = head.slice('ref:'.length).trim();
    try {
      const loose = readFileSync(resolve(gitDirectory, reference), 'utf8').trim();
      if (/^[0-9a-f]{40}$/.test(loose)) return loose;
    } catch { /* The reference may be packed. */ }
    const commonDirectoryPointer = resolve(gitDirectory, 'commondir');
    let commonDirectory = gitDirectory;
    try { commonDirectory = resolve(gitDirectory, readFileSync(commonDirectoryPointer, 'utf8').trim()); } catch { }
    const packed = readFileSync(resolve(commonDirectory, 'packed-refs'), 'utf8');
    const row = packed.split(/\r?\n/).find(line => line.endsWith(` ${reference}`));
    return row?.split(' ')[0] || null;
  } catch { return null; }
}

function parseArgs(argv) {
  const result = {
    configPath: defaultConfigPath,
    databasePath: queueDb,
    readinessPath: DEFAULT_READINESS,
    windowsPath: DEFAULT_WINDOWS,
    brokerPath: DEFAULT_BROKER,
  };
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--config') result.configPath = resolve(String(argv[++index] || ''));
    else if (arg === '--db') result.databasePath = resolve(String(argv[++index] || ''));
    else if (arg === '--readiness-output') result.readinessPath = resolve(String(argv[++index] || ''));
    else if (arg === '--windows-output') result.windowsPath = resolve(String(argv[++index] || ''));
    else if (arg === '--windows-broker-evidence') result.brokerPath = resolve(String(argv[++index] || ''));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return result;
}

function unique(values) {
  return [...new Set(values.filter(Boolean))].sort();
}

function laneModel(lane, allAliasesAccountedFor, machineBoundary = null, boundaryInput = null) {
  const inspection = lane?.inspection || {};
  const processEvidence = inspection.processEvidence || {};
  const aliases = Array.isArray(lane?.aliases) ? lane.aliases : [];
  const target = Array.isArray(lane?.targetRefs) && lane.targetRefs.length === 1
    ? lane.targetRefs[0]
    : null;
  const orbitExcluded = aliases.some(alias => String(alias).trim().toLowerCase() === 'orbit');
  const windowsExclusivity = machineBoundary || evaluateWindowsPublicationExclusivity({
      attestation: boundaryInput?.attestation || {},
      expected: boundaryInput?.expected || { publicationRoot: null, brokerSid: null },
      requireRealWindows: true,
    });
  const requirements = {
    repositoryIdentity: /^git-common-dir:[0-9a-f]{64}$/.test(String(lane?.repositoryIdentity || '')),
    windowsExclusivity: windowsExclusivity.proven === true,
    workspaceOwnership: Boolean(lane?.ownership) && inspection.eligible === true,
    canonicalMigration: false,
    targetIdentity: Boolean(target?.remote && target?.canonicalRef),
    quiescent: false,
    aliasCoverage: allAliasesAccountedFor === true,
  };
  const blockers = unique([
    ...(inspection.blockers || []).map(item => item?.code),
    ...Object.entries(requirements).filter(([, passed]) => passed !== true).map(([name]) => `requirement-${name}-unproven`),
    lane?.ownership ? null : 'ownership-generation-unavailable',
    'canonical-migration-not-executed',
    'live-writer-gate-quiescence-not-proven',
    orbitExcluded ? 'orbit-excluded' : null,
  ]);
  return stableValue({
    repositoryIdentity: lane?.repositoryIdentity || null,
    gitCommonDir: inspection?.expectedCommonDir || null,
    aliases,
    orbitExcluded,
    workspacePath: lane?.selectedWorkspace || null,
    canonicalRoot: lane?.canonicalRoot || null,
    targetRemote: target?.remote || null,
    targetRef: target?.canonicalRef || null,
    requirements,
    windowsExclusivityEvidence: windowsExclusivity,
    windowsCwdEvidence: {
      platformContract: processEvidence.platformContract || null,
      complete: processEvidence.complete === true,
      decision: processEvidence.decision || 'incomplete',
    },
    workspaceAdmission: null,
    canonicalMigrationProof: null,
    unfinishedPermits: null,
    contradictoryReceipts: null,
    activePublicationAttempts: null,
    activePublicationIntents: null,
    blockers,
    eligible: false,
    publicationAuthorityGranted: false,
  });
}

function windowsEvidence(workspaceReport) {
  const observations = (workspaceReport?.lanes || []).map(lane => lane?.inspection?.processEvidence).filter(Boolean);
  const first = observations[0] || {};
  return stableValue({
    schemaVersion: 1,
    phase: '3B',
    readOnly: true,
    method: first.method || 'windows-native-peb-current-directory-v1',
    authorityRole: 'diagnostic-only-not-publication-workspace-exclusion-proof',
    machineBoundaryContract: 'windows-private-acl-publication-broker-v1',
    platformContract: first.platformContract || 'windows-native-peb-current-directory-v1',
    architecture: first.architecture || null,
    enumerationComplete: first.enumerationComplete === true,
    stableEnumeration: first.stableEnumeration === true,
    registryEnumerationComplete: first.registryEnumerationComplete === true,
    observedProcessCount: Number(first.observedProcessCount || 0),
    inaccessibleProcesses: first.inaccessibleProcesses || [],
    processRaces: first.processRaces || [],
    observedCwds: first.observedCwds || [],
    registryCrossCheck: first.registeredProcessCrossCheck || [],
    laneDecisions: (workspaceReport?.lanes || []).map(lane => ({
      repositoryIdentity: lane.repositoryIdentity,
      aliases: lane.aliases,
      workspacePath: lane.selectedWorkspace,
      complete: lane.inspection?.processEvidence?.complete === true,
      decision: lane.inspection?.processEvidence?.decision || 'incomplete',
      rootedProcesses: lane.inspection?.processEvidence?.rootedProcesses || [],
      blockers: lane.inspection?.processEvidence?.blockers || [],
    })),
    authorityGranted: false,
  });
}

export async function buildLivePhase3BReadiness({
  configPath,
  databasePath,
  brokerCertificationEvidence = null,
  boundaryEvidenceByRepository = {},
  expectedSourceCommit = null,
} = {}) {
  const workspaceReport = await readPublicationWorkspaceReport({
    configPath: resolve(configPath || defaultConfigPath),
    databasePath: resolve(databasePath || queueDb),
    processScan: true,
  });
  const inventory = workspaceReport.inventory || {};
  const accounted = Number(inventory.configuredProjectCount || 0) === Number(inventory.accountedProjectCount || -1);
  const machineBoundary = evaluateWindowsPublicationBrokerCertification({
    evidence: brokerCertificationEvidence || {},
    expectedSourceCommit,
  });
  const canary = buildPhase3BCanaryReadiness({
    lanes: (workspaceReport.lanes || []).map(lane => laneModel(
      lane,
      accounted,
      machineBoundary,
      boundaryEvidenceByRepository?.[lane?.repositoryIdentity] || null,
    )),
  });
  const readiness = stableValue({
    ...canary,
    phase: '3B',
    readOnly: true,
    configuredProjectCount: Number(inventory.configuredProjectCount || 0),
    accountedProjectCount: Number(inventory.accountedProjectCount || 0),
    repositoryLaneCount: Number(workspaceReport.lanes?.length || 0),
    allConfiguredAliasesAccountedFor: accounted,
    windowsExclusivityVerdict: machineBoundary.state,
    windowsExclusivityProven: machineBoundary.proven === true,
    windowsBrokerCertificationDigest: machineBoundary.certificationEvidenceDigest,
    windowsCwdEvidenceRole: 'diagnostic-only-not-authority-proof',
    cutoverAttempted: false,
    canonicalMigrationAttempted: false,
    authorityReceiptCount: 0,
    authorityGranted: false,
    liveCandidateManufactured: false,
    liveQueueMutationPerformed: false,
    liveRefMutationPerformed: false,
    liveUpstreamMutationPerformed: false,
  });
  return { readiness, windows: windowsEvidence(workspaceReport) };
}

async function main() {
  const options = parseArgs(process.argv);
  if (!existsSync(options.configPath)) throw new Error(`Config unavailable: ${options.configPath}`);
  const brokerCertificationEvidence = existsSync(options.brokerPath)
    ? JSON.parse(readFileSync(options.brokerPath, 'utf8'))
    : null;
  const expectedSourceCommit = readSourceCommit(SOURCE_ROOT);
  const evidence = await buildLivePhase3BReadiness({ ...options, brokerCertificationEvidence, expectedSourceCommit });
  for (const [path, value] of [[options.readinessPath, evidence.readiness], [options.windowsPath, evidence.windows]]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  }
  process.stdout.write(`Phase 3B readiness: ${evidence.readiness.state}; eligible lanes=${evidence.readiness.eligibleLaneCount}; authority granted=false.\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await main();

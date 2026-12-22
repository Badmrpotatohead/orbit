#!/usr/bin/env node
import { execFile } from '../src/managed-child-process.js';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
  createDeterministicWindowsPublicationBoundaryAdapter,
  evaluateWindowsPublicationExclusivity,
  sealWindowsPublicationBoundaryAttestation,
  WINDOWS_PUBLICATION_BOUNDARY_CONTRACT,
  WINDOWS_PUBLICATION_IPC_CONTRACT,
  WINDOWS_PUBLICATION_BOUNDARY_OPERATIONS,
} from '../src/windows-publication-security-boundary.js';

const execFileAsync = promisify(execFile);
const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(scriptDirectory, '..');
const defaultOutput = resolve(projectRoot, 'context/audits/evidence/single-publication-authority-windows-exclusivity-6622.json');

function parseArgs(argv) {
  const options = { output: defaultOutput, stdoutOnly: false };
  for (let index = 2; index < argv.length; index += 1) {
    if (argv[index] === '--output') options.output = resolve(String(argv[++index] || ''));
    else if (argv[index] === '--stdout-only') options.stdoutOnly = true;
    else throw new Error(`Unknown argument: ${argv[index]}`);
  }
  return options;
}

async function runPowerShell(args) {
  const executable = process.env.SystemRoot
    ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  return execFileAsync(executable, [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy', 'Bypass',
    '-File', join(scriptDirectory, 'windows-publication-boundary-fixture.ps1'),
    ...args,
  ], { windowsHide: true, maxBuffer: 1024 * 1024 });
}

async function probe(operation, fixtureRoot, outsideRoot) {
  const { stdout } = await execFileAsync(process.execPath, [
    join(scriptDirectory, 'windows-publication-boundary-probe.mjs'),
    operation,
    fixtureRoot,
    outsideRoot,
  ], { windowsHide: true });
  return JSON.parse(stdout);
}

function blockedPortableEvidence() {
  const { attestation, expected } = createDeterministicWindowsPublicationBoundaryAdapter();
  const result = evaluateWindowsPublicationExclusivity({ attestation, expected, requireRealWindows: true });
  return {
    schemaVersion: 1,
    phase: '3B-prerequisite-A',
    prompt: 6622,
    verdict: 'BLOCKED',
    realWindowsFixture: false,
    deterministicAdapterAvailable: true,
    result,
    residualBlockers: result.blockers,
    productionMutations: false,
    authorityGranted: false,
  };
}

export async function runWindowsPublicationBoundaryFixture({ scratchRoot = resolve(projectRoot, '.orbit/tmp') } = {}) {
  if (process.platform !== 'win32') return blockedPortableEvidence();
  await mkdir(scratchRoot, { recursive: true });
  const fixtureParent = await mkdtemp(join(scratchRoot, 'publication-boundary-'));
  const fixtureRoot = join(fixtureParent, 'protected-publication-root');
  const outsideRoot = join(fixtureParent, 'outside');
  await mkdir(fixtureRoot);
  await mkdir(outsideRoot);
  for (const name of ['read.txt', 'write.txt', 'rename.txt', 'delete.txt']) await writeFile(join(fixtureRoot, name), `${name}\n`);
  const identityBefore = await stat(fixtureRoot, { bigint: true });
  let protectedFixture = false;
  let raw = null;
  let restoreError = null;
  try {
    protectedFixture = true;
    const protectedResult = await runPowerShell(['-FixturePath', fixtureRoot, '-Mode', 'Protect', '-BrokerSid', 'S-1-5-18']);
    raw = JSON.parse(protectedResult.stdout.trim());
    const probeRows = [];
    for (const operation of [...WINDOWS_PUBLICATION_BOUNDARY_OPERATIONS, 'create', 'aliasCreate']) {
      probeRows.push(await probe(operation, fixtureRoot, outsideRoot));
    }
    const operations = Object.fromEntries(probeRows
      .filter(row => WINDOWS_PUBLICATION_BOUNDARY_OPERATIONS.includes(row.operation))
      .map(row => [row.operation, row.allowed]));
    const brokerSid = raw.brokerSid;
    const expected = {
      publicationRoot: raw.canonicalPath,
      volumeIdentity: `volume:${identityBefore.dev}`,
      fileIdentity: `file:${identityBefore.ino}`,
      brokerSid,
      allowedSids: [brokerSid],
      securityDescriptorFingerprint: raw.securityDescriptorFingerprint,
      brokerTokenIdentity: 'unavailable-without-dedicated-broker-logon',
      ipcPeerSid: raw.ordinaryOrbitSid,
      ipcPeerTokenIdentity: 'unavailable-without-authenticated-named-pipe',
      authorityEpoch: 'fixture-authority-epoch',
      intentId: 'fixture-intent',
      permitId: 'fixture-permit',
      observationRevision: 1,
    };
    const attestation = sealWindowsPublicationBoundaryAttestation({
      schemaVersion: 1,
      contract: WINDOWS_PUBLICATION_BOUNDARY_CONTRACT,
      evidenceKind: 'windows-temporary-fixture',
      platform: 'win32',
      providerAvailable: raw.providerAvailable === true,
      complete: false,
      observationRevision: 1,
      authorityEpoch: expected.authorityEpoch,
      intentId: expected.intentId,
      permitId: expected.permitId,
      pathIdentity: {
        canonicalPath: raw.canonicalPath,
        comparisonKey: raw.canonicalPath.toLowerCase(),
        volumeIdentity: expected.volumeIdentity,
        fileIdentity: expected.fileIdentity,
        ambiguous: false,
      },
      securityDescriptor: {
        readable: raw.postApplyDescriptorReadable === true,
        ownerSid: raw.ownerSid,
        inheritanceProtected: raw.inheritanceProtected,
        canonical: raw.canonicalAcl,
        allowedSids: raw.allowedSids,
        deniedSids: raw.deniedSids,
        unexpectedAllowedSids: raw.allowedSids.filter(sid => sid !== brokerSid),
        fingerprint: raw.securityDescriptorFingerprint,
      },
      reparseAndAliases: {
        rootIsReparsePoint: raw.rootIsReparsePoint,
        pathContainsReparsePoint: false,
        ambiguous: false,
        unresolvedAliases: [],
        externalAliasBypass: false,
      },
      brokerToken: {
        sid: brokerSid,
        tokenIdentity: null,
        rebootPersistentIdentity: brokerSid === 'S-1-5-18',
        active: false,
      },
      ipc: {
        contract: WINDOWS_PUBLICATION_IPC_CONTRACT,
        authenticated: false,
        peerImpersonated: false,
        peerSid: raw.ordinaryOrbitSid,
        peerTokenIdentity: null,
        spoofingRejected: false,
      },
      effectiveAccess: {
        broker: {
          verified: false,
          sid: brokerSid,
          operations: Object.fromEntries(WINDOWS_PUBLICATION_BOUNDARY_OPERATIONS.map(operation => [operation, null])),
          boundedOperationsOnly: false,
          aliasCreate: null,
          changeAcl: null,
          takeOwnership: null,
        },
        ordinaryOrbit: {
          sid: raw.ordinaryOrbitSid,
          operations,
          create: probeRows.find(row => row.operation === 'create')?.allowed ?? null,
          aliasCreate: probeRows.find(row => row.operation === 'aliasCreate')?.allowed ?? null,
          probes: probeRows,
        },
        sameUserExternalDenied: probeRows.every(row => row.allowed === false),
        unauthorizedIdentitiesDenied: false,
        unknownIdentitiesDenied: false,
      },
      leaseAndHandle: {
        active: false,
        stale: null,
        brokerAlive: false,
        handleOpen: false,
        handleIdentity: null,
        fileIdentity: expected.fileIdentity,
        authorityEpoch: expected.authorityEpoch,
        brokerTokenIdentity: null,
      },
      fixture: {
        temporary: true,
        persistentPrincipalCreated: raw.persistentPrincipalCreated,
        privilegedProductionMutationPerformed: raw.privilegedProductionMutationPerformed,
      },
    });
    const result = evaluateWindowsPublicationExclusivity({ attestation, expected, requireRealWindows: true });
    return {
      schemaVersion: 1,
      phase: '3B-prerequisite-A',
      prompt: 6622,
      verdict: result.state,
      realWindowsFixture: true,
      deterministicAdapterAvailable: true,
      canonicalPathIdentity: attestation.pathIdentity,
      ownerAndAclIdentity: attestation.securityDescriptor,
      boundaryAttestation: attestation,
      expectedBinding: expected,
      ordinaryOrbitProcessProbes: probeRows,
      brokerProofExecuted: false,
      authenticatedIpcProofExecuted: false,
      result,
      residualBlockers: result.blockers,
      productionMutations: false,
      authorityGranted: false,
    };
  } finally {
    if (protectedFixture) {
      try {
        await runPowerShell(['-FixturePath', fixtureRoot, '-Mode', 'Cleanup', '-BrokerSid', 'S-1-5-18']);
      } catch (error) {
        restoreError = error;
      }
    }
    if (!protectedFixture && !restoreError) await rm(fixtureParent, { recursive: true, force: true });
    if (restoreError) throw new Error(`Temporary fixture ACL restoration failed: ${restoreError.message}`);
  }
}

async function main() {
  const options = parseArgs(process.argv);
  const evidence = await runWindowsPublicationBoundaryFixture();
  if (!options.stdoutOnly) {
    await mkdir(dirname(options.output), { recursive: true });
    await writeFile(options.output, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  }
  process.stdout.write(`${JSON.stringify(evidence)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  await main().catch(error => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exitCode = 1;
  });
}

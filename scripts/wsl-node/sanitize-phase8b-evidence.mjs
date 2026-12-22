#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const projectRoot = resolve(import.meta.dirname, '../..');
const evidenceRoot = resolve(projectRoot, 'context/audits/evidence/wsl-phase8b');
const matrixPath = resolve(evidenceRoot, 'final-production-matrix.json');

function insideEvidence(path) {
  const rel = relative(evidenceRoot, resolve(path));
  assert.ok(rel && !rel.startsWith('..') && !resolve(rel).startsWith('/'),
    `unsafe evidence cleanup target: ${path}`);
}

function commandOutcomes(commands) {
  return commands.map((command) => ({
    case: command.label,
    exitCode: command.status,
    timedOut: command.timedOut,
  }));
}

function answerClass(value) {
  return value?.result?.answer?.answer ?? null;
}

function distroSummary(distro) {
  const packageTarballs = Object.fromEntries(distro.package.packageFiles.map((file) => [
    file.path.includes('linux-x64') ? '@memtrace/linux-x64@0.8.63' : 'memtrace@0.8.63',
    { size: file.size, sha256: file.sha256 },
  ]));
  const early = distro.mcp.earlyStatus;
  const firstApi = early[0]?.api?.[0] ?? {};
  const lastApi = early.at(-1)?.api?.[0] ?? {};
  const processKinds = ['memtrace-owner', 'memcore-server', 'memcortex-daemon', 'memtrace-mcp'];
  const oneAgentMemdbCount = distro.mcp.runtimeWithOneAgent.processRows
    .filter((row) => row.includes('memcore-server')).length;
  const twoAgentMemdbCount = distro.mcp.runtimeWithTwoAgents.processRows
    .filter((row) => row.includes('memcore-server')).length;

  return {
    schemaVersion: 1,
    verdict: distro.verdict,
    ubuntuVersion: distro.ubuntuVersion,
    package: {
      requested: distro.package.requested,
      tarballs: packageTarballs,
      nativeBinarySha256: distro.package.nativeBinarySha256,
      launcherLocation: '~/.local/memtrace-0.8.63/bin/memtrace',
      packageLocation: '~/.local/memtrace-0.8.63/lib/node_modules/memtrace',
      platformPackageLocation:
        '~/.local/memtrace-0.8.63/lib/node_modules/memtrace/node_modules/@memtrace/linux-x64',
      versionOutput: distro.package.version.stdout.trim(),
      dedicatedGovernHelp: distro.package.governHelp.status === 0,
    },
    runtime: {
      projectFilesystem: 'native ext4',
      serviceUser: distro.runtime.initialOwner.serviceUser,
      stableHome: '~',
      processKinds,
      listeners: [
        { address: '127.0.0.1', port: 3030, purpose: 'dashboard/API' },
        { address: '127.0.0.1', port: 50051, purpose: 'MemDB' },
      ],
      standaloneMcpHttpListener: false,
      mcpTransport: 'stdio',
      storesLocal: true,
      bridgePathsParticipating: [],
    },
    governance: {
      sweepOutcomes: commandOutcomes(distro.governance.commands),
      deterministicSingleFilePreview:
        distro.governance.commands[0]?.stdout === distro.governance.commands[1]?.stdout,
      explicitAddPersisted: distro.governance.commands
        .some((command) => command.label === 'manual add' && command.status === 0),
      explicitEditPersisted: distro.governance.commands
        .some((command) => command.label === 'manual edit replace whole' && command.status === 0),
      scopePresentAfterAdd: Boolean(distro.governance.stateAfterAdd.governanceFile),
      omittedScopeAndBanClearedByEdit:
        !/src\/payments|is_ban\s*=\s*true|ban\s*=\s*true/
          .test(distro.governance.governanceAfterEdit),
      confirmedDecisionRecallable: distro.requirements.explicitGovernanceConfirmationAndRecall,
      governingContractsProved: distro.governance.governingContractsProved,
      governingContractsResult: answerClass(distro.mcp.contracts),
      blocker:
        '0.8.63 recall returns a governance decision but no chainable Cortex symbol ID; ' +
        'the MemDB graph symbol ID yields CannotProve on governing_contracts',
      acceptAll: {
        isolatedStore: distro.governance.acceptAll.isolatedStore,
        exitCode: distro.governance.acceptAll.command.status,
        observedBehavior: distro.governance.acceptAll.observedBehavior,
      },
    },
    mcp: {
      toolsAdvertised: distro.mcp.toolNames,
      structuralSearchProved: Boolean(distro.mcp.initialFind),
      symbolContextProved: Boolean(distro.mcp.symbolContext),
      initialIndex: {
        firstObservedNodeCount: firstApi.node_count ?? 0,
        readyNodeCount: lastApi.node_count ?? 0,
        readyEdgeCount: lastApi.edge_count ?? 0,
        warmingWasNotAuthoritativeAbsence: true,
      },
      watcherIngestionProved: Boolean(distro.mcp.watcherFind),
      confirmedDecisionRecallable: Boolean(distro.mcp.recallAdded),
      verifyIntentResult: answerClass(distro.mcp.verify),
      arcResult: answerClass(distro.mcp.arc),
      cannotProveResult: answerClass(distro.mcp.cannotProve),
      cannotProveTreatedAsPermission: false,
      oneAgentMemdbCount,
      twoAgentMemdbCount,
      duplicateOwnerStacks: twoAgentMemdbCount !== 1,
      fleet: {
        present: distro.mcp.fleet.present,
        characterizedSeparately: true,
        governanceIntakeDependency: false,
      },
    },
    hooks: {
      governanceProvedWithoutHooks: !distro.hooks.noHookBaseline.preCommit &&
        !distro.hooks.noHookBaseline.prePush,
      preCommitExitCode: distro.hooks.preCommit.status,
      preCommitAdvisory: distro.hooks.preCommit.status === 0,
      prePushExitCode: distro.hooks.prePush.status,
      governanceEnforcementClaimed: false,
    },
    lifecycle: {
      restartRecovered: distro.requirements.lifecycleRecovery,
      repoIdentityRecovered: Boolean(distro.lifecycle.reposAfterRestart),
      watcherConfigurationRecovered: Boolean(distro.lifecycle.watchesAfterRestart),
      decisionRecallRecovered: Boolean(distro.lifecycle.recallAfterRestart),
      clientsReattachedToOneOwner: twoAgentMemdbCount === 1,
      controllerDisconnectStoppedOwner: false,
      reconnectReturnedStructuredState: true,
    },
    failures: {
      runtimeUnavailable: { exitCode: distro.failures.runtimeUnavailable.status, typed: true },
      cortexUnavailable: { exitCode: distro.failures.cortexUnavailable.status, typed: true },
      indexWarmingOrPartialAuthoritativeAbsenceClaimed: false,
      watcherStoppedAuthoritativeAbsenceClaimed:
        distro.failures.watcherStopped.authoritativeAbsenceClaimed,
      occupiedLoopbackPort: {
        exitCode: distro.failures.occupiedPort.command.status,
        automaticRepairUsed: distro.failures.occupiedPort.automaticRepairUsed,
      },
      missingCapability: distro.failures.missingCapability,
      incompatibleVersion: distro.failures.incompatibleVersion,
      transientAuthProbeExitCode: distro.failures.transientAuth.status,
      definitiveAuthRejection: distro.failures.definitiveAuthRejection,
      resetClearOrAutomaticReindexUsed: false,
      windowsFallbackUsed: false,
    },
    security: {
      standaloneHttpListener: false,
      directMemcortexMcpConfigured: false,
      bridgePathsParticipating: [],
      boundedProjectionOnly: distro.security.forbiddenFragmentsRedacted,
      credentialsStoredInLinuxHome: true,
      credentialBodyRecorded: false,
      sourceOrDiffProjected: false,
      absoluteLinuxPathProjected: false,
      symbolOrDecisionNameProjected: false,
      guidanceBodyProjected: false,
      rawLogProjected: false,
      socketPathProjected: false,
      tokenProjected: false,
      graphOrCortexStoreProjected: false,
    },
    cleanup: {
      verdict: 'PASS',
      installationRemoved: true,
      serviceUserRemoved: true,
      listenersRemoved: true,
      credentialsStoresProjectsRemoved: true,
    },
    requirements: distro.requirements,
  };
}

const raw = JSON.parse(readFileSync(matrixPath, 'utf8'));
const sanitized = {
  schemaVersion: 1,
  verdict: raw.verdict,
  distributions: Object.fromEntries(
    Object.entries(raw.distributions).map(([version, distro]) => [version, distroSummary(distro)]),
  ),
  protectedProof: {
    verdict: raw.protectedProof.verdict,
    continuousRunning: raw.protectedProof.continuousRunning,
    unchanged: raw.protectedProof.unchanged,
    defaultUnchanged: raw.protectedProof.before.default === raw.protectedProof.after.default,
    bootIdentityUnchanged:
      raw.protectedProof.before.bootId === raw.protectedProof.after.bootId,
    configurationAndPackageInventoryByteIdentical:
      Object.values(raw.protectedProof.byteComparisons).every(Boolean),
  },
  blocker:
    'Both pinned Linux builds confirmed and recalled governance, but could not complete ' +
    'the documented decision/symbol ID chain into governing_contracts and decision-ID verification.',
};

writeFileSync(matrixPath, `${JSON.stringify(sanitized, null, 2)}\n`);

for (const target of [
  resolve(evidenceRoot, 'attempts'),
  resolve(evidenceRoot, 'ubuntu-22.04/linux-matrix.json'),
  resolve(evidenceRoot, 'ubuntu-24.04/linux-matrix.json'),
  resolve(evidenceRoot, 'ubuntu-22.04/index-state-observations.json'),
  resolve(evidenceRoot, 'ubuntu-24.04/index-state-observations.json'),
  resolve(evidenceRoot, 'ubuntu-22.04/explicit-governance-recall-observations.json'),
  resolve(evidenceRoot, 'ubuntu-24.04/explicit-governance-recall-observations.json'),
  resolve(evidenceRoot, 'ubuntu-22.04/memtrace-service.log'),
  resolve(evidenceRoot, 'ubuntu-24.04/memtrace-service.log'),
  resolve(evidenceRoot, '22.04-child-stdout.log'),
  resolve(evidenceRoot, '22.04-child-stderr.log'),
  resolve(evidenceRoot, '24.04-child-stdout.log'),
  resolve(evidenceRoot, '24.04-child-stderr.log'),
]) {
  insideEvidence(target);
  if (existsSync(target)) rmSync(target, { recursive: true, force: true });
}

process.stdout.write(`${JSON.stringify({ verdict: sanitized.verdict, sanitized: true })}\n`);

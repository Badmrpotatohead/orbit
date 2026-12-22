import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';

import { DISPATCH_READINESS_CAPABILITY } from './dispatch-readiness-capability.js';
import { LOCAL_TYPED_COMMAND_CAPABILITIES } from './command-capabilities.js';
import { getSivantsNodeId } from './multi-node.js';
import { getNodeSyncStatus } from './node-sync-status.js';
import { NODE_SWARM_SETTINGS_CAPABILITY } from './node-swarm-settings.js';
import {
  PROJECT_AUTHORITY_CAPABILITIES,
  PROJECT_SNAPSHOT_CAPABILITY,
  isStableNodeId,
} from './project-authority.js';
import { getReadyProjectOperationCapabilities } from './project-operation-readiness.js';
import {
  getReadyProjectRoutingCapabilities,
  PROJECT_ROUTING_CAPABILITY,
} from './project-routing-readiness.js';
import {
  LINUX_HELPER_UPDATE_CAPABILITY,
  negotiateAuthenticatedLinuxHelperCompatibility,
  negotiateLinuxHelperCompatibility,
  normalizeCapabilityVersions,
} from './linux-node-compatibility.js';
import { buildLinuxAgentCliStates } from './linux-agent-capability.js';
import {
  LINUX_HELPER_RECOVERY_COMMAND,
  MUTATION_BLOCKING_UPDATE_STATES,
} from './linux-node-updater.js';
import { getOrbitRuntimeMode, WSL_NODE_MODE } from './runtime-mode.js';
import { agentSessionsAvailable } from './agent-sessions/availability.js';
import { AGENT_SESSIONS_NODE_CAPABILITY } from './agent-sessions/node-authority.js';
import {
  PROMPT_NUMBER_AUTHORITY_LEDGER_CAPABILITY,
  PROMPT_NUMBER_LIVE_ASSIGNMENT_CAPABILITY,
} from './prompt-number-block-leases.js';

export const NODE_METADATA_SCHEMA_VERSION = 1;
export const NODE_PROTOCOL_MIN = 1;
export const NODE_PROTOCOL_MAX = 1;
export const MINIMUM_SUPPORTED_LINUX_HELPER_VERSION = '2.163.12';
export const LOCAL_NODE_CAPABILITIES = Object.freeze([
  ...LOCAL_TYPED_COMMAND_CAPABILITIES,
  DISPATCH_READINESS_CAPABILITY,
  ...PROJECT_AUTHORITY_CAPABILITIES,
  'node-workspace-v1',
  // #8612 — typed read/write of this node's wake-on-note settings over the
  // node workspace transport. Without it a node is shown as "needs update".
  NODE_SWARM_SETTINGS_CAPABILITY,
  PROMPT_NUMBER_LIVE_ASSIGNMENT_CAPABILITY,
  PROMPT_NUMBER_AUTHORITY_LEDGER_CAPABILITY,
]);
const WINDOWS_EDITOR_CONTROLLER_CAPABILITIES = Object.freeze([
  'editor-controller-v1',
  'vscode-wsl-open-v1',
]);
const PROCESS_STARTED_AT = new Date(Date.now() - Math.max(0, process.uptime()) * 1000).toISOString();

let packageVersion = null;
function applicationVersion() {
  if (packageVersion) return packageVersion;
  try {
    packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    packageVersion = 'unknown';
  }
  return packageVersion;
}

function linuxDistribution() {
  if (process.platform !== 'linux') return { id: null, version: null };
  try {
    const pairs = Object.fromEntries(readFileSync('/etc/os-release', 'utf8')
      .split(/\r?\n/)
      .map((line) => line.match(/^([A-Z_]+)=(.*)$/))
      .filter(Boolean)
      .map((match) => [match[1], match[2].replace(/^"|"$/g, '')]));
    return { id: pairs.ID || null, version: pairs.VERSION_ID || null };
  } catch {
    return { id: null, version: null };
  }
}

function stableDistroMetadataId(wsl) {
  if (!wsl) return null;
  try {
    const machineId = readFileSync('/etc/machine-id', 'utf8').trim();
    if (!machineId) return null;
    return `wsl:${createHash('sha256').update(machineId, 'utf8').digest('hex').slice(0, 24)}`;
  } catch {
    return null;
  }
}

function linuxHelperUpdateStatus(wsl, currentVersion) {
  if (!wsl) return null;
  const stateRoot = String(process.env.ORBIT_CONFIG_DIR || '').trim();
  const fallback = {
    schemaVersion: 1,
    currentVersion,
    availableVersion: null,
    required: false,
    optional: false,
    updateGeneration: 0,
    journalState: 'committed',
    code: null,
    preservedServiceState: 'healthy_unchanged',
    mutationsDisabled: false,
    recoveryCommand: null,
    reconcileRequired: false,
    releaseSource: null,
    manifestPath: null,
  };
  if (!stateRoot.startsWith('/') || stateRoot.startsWith('/mnt/') || stateRoot.includes('\\')) return fallback;
  try {
    const availability = JSON.parse(readFileSync(`${stateRoot}/update-availability-v1.json`, 'utf8'));
    const journal = JSON.parse(readFileSync(`${stateRoot}/update-journal-v1.json`, 'utf8'));
    const journalState = String(journal.state || 'committed').slice(0, 40);
    const recoveryRequired = journalState === 'recovery_required';
    return {
      ...fallback,
      availableVersion: String(availability.availableVersion || '').slice(0, 80) || null,
      required: availability.required === true,
      optional: availability.optional === true,
      updateGeneration: Math.max(0, Number(journal.updateGeneration) || 0),
      journalState,
      code: String(journal.failedCode || '').slice(0, 80) || null,
      preservedServiceState: String(journal.preservedServiceState || fallback.preservedServiceState).slice(0, 80),
      mutationsDisabled: recoveryRequired
        || journal.mutationsDisabled === true
        || MUTATION_BLOCKING_UPDATE_STATES.includes(journalState),
      recoveryCommand: recoveryRequired ? LINUX_HELPER_RECOVERY_COMMAND : null,
      reconcileRequired: !['committed', 'rolled_back', 'recovery_required'].includes(journalState),
      releaseSource: String(availability.releaseSource || '').slice(0, 512) || null,
      manifestPath: String(availability.manifestPath || 'manifest.json').slice(0, 256),
    };
  } catch {
    return fallback;
  }
}

export function linuxHelperMutationsDisabled(metadata) {
  return metadata?.updateStatus?.mutationsDisabled === true
    || metadata?.compatibilityResult?.mutationsAllowed === false;
}

export function buildNodeMetadataV1({
  connectionGeneration = 0,
  negotiatedProtocol = NODE_PROTOCOL_MAX,
  displayLabel = null,
  setupState = 'ready',
  credentialState = 'ready',
  compatibilityState = 'compatible',
  updateState = 'current',
  runtimeMode,
  nodeId,
  platform = process.platform,
  architecture = process.arch,
} = {}) {
  let mode = runtimeMode;
  if (!mode) {
    try { mode = getOrbitRuntimeMode(); }
    catch { mode = { kind: 'invalid' }; }
  }
  const wsl = mode?.kind === WSL_NODE_MODE;
  const stableNodeId = String(nodeId || (wsl ? mode.nodeId : getSivantsNodeId()) || '').trim().toLowerCase();
  if (wsl && !isStableNodeId(stableNodeId)) {
    return {
      schemaVersion: NODE_METADATA_SCHEMA_VERSION,
      nodeId: null,
      environment: 'wsl2',
      compatibilityState: 'invalid',
      operationResult: {
        resultVersion: 1,
        outcome: 'cloned_node_state',
        retryable: false,
        reconcileRequired: true,
      },
    };
  }
  const distro = linuxDistribution();
  const capabilities = [
    ...LOCAL_NODE_CAPABILITIES,
    ...getReadyProjectOperationCapabilities(),
    ...getReadyProjectRoutingCapabilities(),
    ...(platform === 'win32' ? WINDOWS_EDITOR_CONTROLLER_CAPABILITIES : []),
    // Agent Sessions is advertised only by a node that is actually offering it. The
    // controller reads this to decide whether a Linux project's Session can be forwarded
    // at all, so a node with the ship switch off (availability.js) must not appear
    // willing — the refusal the operator sees would then be a timeout rather than a
    // sentence naming the node.
    ...(agentSessionsAvailable() ? [AGENT_SESSIONS_NODE_CAPABILITY] : []),
    ...(wsl ? [`${LINUX_HELPER_UPDATE_CAPABILITY.name}-v${LINUX_HELPER_UPDATE_CAPABILITY.version}`] : []),
  ];
  const currentApplicationVersion = applicationVersion();
  return {
    schemaVersion: NODE_METADATA_SCHEMA_VERSION,
    nodeId: stableNodeId || null,
    applicationVersion: currentApplicationVersion,
    processStartedAt: PROCESS_STARTED_AT,
    protocolMin: NODE_PROTOCOL_MIN,
    protocolMax: NODE_PROTOCOL_MAX,
    negotiatedProtocol,
    platform,
    environment: wsl ? 'wsl2' : 'desktop',
    distroMetadataId: stableDistroMetadataId(wsl),
    distributionInstance: wsl ? (String(process.env.WSL_DISTRO_NAME || '').trim() || null) : null,
    distribution: distro.id,
    distributionVersion: distro.version,
    ubuntuVersion: distro.id === 'ubuntu' ? distro.version : null,
    architecture,
    systemd: {
      supported: wsl ? true : null,
      state: wsl ? (existsSync('/run/systemd/system') ? 'running' : 'stopped') : 'not_applicable',
    },
    systemdAvailable: wsl ? existsSync('/run/systemd/system') : null,
    displayLabel: displayLabel || os.hostname(),
    capabilities,
    capabilityVersions: normalizeCapabilityVersions(capabilities),
    minimumSupportedSecurityVersion: wsl ? MINIMUM_SUPPORTED_LINUX_HELPER_VERSION : null,
    connectionGeneration: Math.max(0, Number(connectionGeneration) || 0),
    nodeSyncStatus: getNodeSyncStatus(),
    setupState,
    credentialState,
    compatibilityState,
    updateState,
    updateStatus: linuxHelperUpdateStatus(wsl, currentApplicationVersion),
    agentClis: wsl
      ? buildLinuxAgentCliStates({ platform, environment: 'wsl2' })
      : [],
  };
}

export function negotiateNodeCompatibility(controllerMetadata, helperMetadata, options = {}) {
  const negotiationOptions = {
    minimumSecurityVersion: controllerMetadata?.minimumSupportedSecurityVersion
      || MINIMUM_SUPPORTED_LINUX_HELPER_VERSION,
    ...options,
  };
  return options.authenticated === true
    ? negotiateAuthenticatedLinuxHelperCompatibility(
      controllerMetadata,
      helperMetadata,
      negotiationOptions,
    )
    : negotiateLinuxHelperCompatibility(controllerMetadata, helperMetadata, negotiationOptions);
}

export function remoteNodeCapabilityVersions(node) {
  const explicitVersions = normalizeCapabilityVersions(node?.capabilityVersions);
  return Object.keys(explicitVersions).length
    ? explicitVersions
    : normalizeCapabilityVersions(node?.capabilities);
}

export function supportsProjectRoutingCapability(metadata) {
  return Array.isArray(metadata?.capabilities)
    && metadata.capabilities.includes(PROJECT_ROUTING_CAPABILITY)
    && Number(metadata?.protocolMin) <= NODE_PROTOCOL_MAX
    && Number(metadata?.protocolMax) >= NODE_PROTOCOL_MIN;
}

export function supportsProjectSnapshotCapability(metadata) {
  return Array.isArray(metadata?.capabilities)
    && metadata.capabilities.includes(PROJECT_SNAPSHOT_CAPABILITY)
    && Number(metadata?.protocolMin) <= NODE_PROTOCOL_MAX
    && Number(metadata?.protocolMax) >= NODE_PROTOCOL_MIN;
}

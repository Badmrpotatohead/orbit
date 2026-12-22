'use strict';

const { readFileSync } = require('node:fs');

const MAX_DISABLED_TOOL_COUNT = 128;
const MAX_DISABLED_TOOL_NAME_LENGTH = 256;

const DEFAULT_RUNPOD_DISABLED_TOOLS = Object.freeze([
  'delete-endpoint',
  'purge-endpoint-queue',
  'delete-template',
  'delete-network-volume',
  'delete-container-registry-auth',
  'delete-tag',
]);

// Frozen from the live #5391 inventory. Lookups are deliberately exact and
// server-side: a newly introduced upstream tool must remain "unknown" until it
// is reviewed and added here.
const RUNPOD_TOOL_RISK_BY_NAME = Object.freeze({
  'list-gpu-types': 'read-only',
  'list-data-centers': 'read-only',
  'list-cpu-types': 'read-only',
  'get-gpu-type': 'read-only',
  'get-cpu-type': 'read-only',
  'get-data-center': 'read-only',
  'list-pods': 'read-only',
  'get-pod': 'read-only',
  'create-pod': 'mutating',
  'update-pod': 'mutating',
  'start-pod': 'mutating',
  'stop-pod': 'mutating',
  'restart-pod': 'mutating',
  'delete-pod': 'destructive',
  'list-endpoints': 'read-only',
  'get-endpoint': 'read-only',
  'create-endpoint': 'mutating',
  'update-endpoint': 'mutating',
  'delete-endpoint': 'destructive',
  'list-endpoint-workers': 'read-only',
  'run-endpoint': 'mutating',
  'runsync-endpoint': 'mutating',
  'get-job-status': 'read-only',
  'stream-job': 'read-only',
  'cancel-job': 'mutating',
  'retry-job': 'mutating',
  'endpoint-health': 'read-only',
  'purge-endpoint-queue': 'destructive',
  'list-templates': 'read-only',
  'get-template': 'read-only',
  'create-template': 'mutating',
  'update-template': 'mutating',
  'delete-template': 'destructive',
  'list-network-volumes': 'read-only',
  'get-network-volume': 'read-only',
  'create-network-volume': 'mutating',
  'update-network-volume': 'mutating',
  'delete-network-volume': 'destructive',
  'list-container-registry-auths': 'read-only',
  'get-container-registry-auth': 'read-only',
  'create-container-registry-auth': 'mutating',
  'delete-container-registry-auth': 'destructive',
  'list-tags': 'read-only',
  'get-tag': 'read-only',
  'create-tag': 'mutating',
  'update-tag': 'mutating',
  'delete-tag': 'destructive',
  'attach-tag': 'mutating',
  'detach-tag': 'mutating',
  'get-billing': 'read-only',
});

function normalizeRunpodDisabledTools(value) {
  if (!Array.isArray(value)) {
    throw new TypeError('RunPod disabledTools must be an array.');
  }
  if (value.length > MAX_DISABLED_TOOL_COUNT) {
    throw new RangeError(`RunPod disabledTools cannot contain more than ${MAX_DISABLED_TOOL_COUNT} entries.`);
  }

  const seen = new Set();
  const normalized = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new TypeError('RunPod disabledTools entries must be strings.');
    }
    const name = item.trim();
    if (!name) {
      throw new TypeError('RunPod disabledTools entries cannot be empty.');
    }
    if (name.length > MAX_DISABLED_TOOL_NAME_LENGTH) {
      throw new RangeError(`RunPod disabledTools entries cannot exceed ${MAX_DISABLED_TOOL_NAME_LENGTH} characters.`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      normalized.push(name);
    }
  }
  return normalized;
}

function findRunpodServer(config) {
  const servers = Array.isArray(config?.mcpServers) ? config.mcpServers : [];
  return servers.find((server) => String(server?.name || '').trim().toLowerCase() === 'runpod') || null;
}

function disabledToolsFromConfig(config) {
  const server = findRunpodServer(config);
  if (!server || !Object.prototype.hasOwnProperty.call(server, 'disabledTools')) {
    return [...DEFAULT_RUNPOD_DISABLED_TOOLS];
  }
  return normalizeRunpodDisabledTools(server.disabledTools);
}

function readRunpodDisabledTools(configPath, { readFile = readFileSync } = {}) {
  try {
    if (typeof configPath !== 'string' || !configPath.trim()) {
      return [...DEFAULT_RUNPOD_DISABLED_TOOLS];
    }
    const config = JSON.parse(readFile(configPath, 'utf8'));
    return disabledToolsFromConfig(config);
  } catch {
    return [...DEFAULT_RUNPOD_DISABLED_TOOLS];
  }
}

function isRunpodToolDisabled(name, disabledTools = DEFAULT_RUNPOD_DISABLED_TOOLS) {
  if (typeof name !== 'string') return false;
  let normalized;
  try {
    normalized = normalizeRunpodDisabledTools(disabledTools);
  } catch {
    normalized = [...DEFAULT_RUNPOD_DISABLED_TOOLS];
  }
  return normalized.includes(name);
}

function getRunpodToolRisk(name) {
  if (typeof name !== 'string') return 'unknown';
  return RUNPOD_TOOL_RISK_BY_NAME[name] || 'unknown';
}

function runpodDisabledToolsRevision(disabledTools) {
  const normalized = normalizeRunpodDisabledTools(disabledTools);
  return Buffer.from(JSON.stringify(normalized), 'utf8').toString('base64url');
}

module.exports = {
  DEFAULT_RUNPOD_DISABLED_TOOLS,
  RUNPOD_TOOL_RISK_BY_NAME,
  findRunpodServer,
  disabledToolsFromConfig,
  normalizeRunpodDisabledTools,
  readRunpodDisabledTools,
  isRunpodToolDisabled,
  getRunpodToolRisk,
  runpodDisabledToolsRevision,
};

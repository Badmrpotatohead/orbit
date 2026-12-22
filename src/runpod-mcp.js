// RunPod is registered through a local policy bridge. The bridge resolves the
// API key from Orbit's localhost-only HTTP vault route and never persists it in
// agent configuration. Residual risk: the key exists only in the upstream MCP
// child environment while that process is running; it must never be logged.
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { spawn } from './managed-child-process.js';
import { createRequire } from 'node:module';

import { toUnpackedPath } from './asar-unpacked.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const {
  DEFAULT_RUNPOD_DISABLED_TOOLS,
  normalizeRunpodDisabledTools,
} = require('./runpod-mcp-policy.cjs');
const {
  resolveRunpodApiKeyFromOrbit,
  spawnRunpodUpstream,
} = require('./runpod-mcp-bridge.cjs');

export const RUNPOD_MCP_NAME = 'runpod';
// The bridge is spawned by a plain `node` (here, and by the agent via the
// generated .mcp.json entry), so it must resolve to the unpacked copy. Using
// __dirname directly writes an in-archive path that dies on every packaged
// install while working fine from source. See src/asar-unpacked.js.
export const RUNPOD_MCP_BRIDGE_PATH = toUnpackedPath(join(__dirname, 'runpod-mcp-bridge.cjs'));

export function buildRunpodMcpServer() {
  return {
    name: RUNPOD_MCP_NAME,
    type: 'stdio',
    command: 'node',
    args: [RUNPOD_MCP_BRIDGE_PATH],
    env: {},
    managedBy: 'orbit',
    disabledTools: [...DEFAULT_RUNPOD_DISABLED_TOOLS],
  };
}

function normalizedExistingPolicy(server) {
  if (!Object.prototype.hasOwnProperty.call(server || {}, 'disabledTools')) {
    return [...DEFAULT_RUNPOD_DISABLED_TOOLS];
  }
  try {
    return normalizeRunpodDisabledTools(server.disabledTools);
  } catch {
    return [...DEFAULT_RUNPOD_DISABLED_TOOLS];
  }
}

export function ensureRunpodMcpServer(config) {
  const existing = Array.isArray(config?.mcpServers) ? config.mcpServers : [];
  const desired = buildRunpodMcpServer();
  const index = existing.findIndex((server) => String(server?.name || '').toLowerCase() === RUNPOD_MCP_NAME);
  const next = [...existing];

  if (index >= 0) {
    next[index] = {
      ...desired,
      enabled: existing[index]?.enabled !== false,
      disabledTools: normalizedExistingPolicy(existing[index]),
    };
  } else {
    next.push(desired);
  }

  const changed = JSON.stringify(existing) !== JSON.stringify(next);
  if (!changed) return { changed: false, config };
  return { changed: true, config: { ...config, mcpServers: next } };
}

function isRunpodServer(server) {
  return String(server?.name || '').trim().toLowerCase() === RUNPOD_MCP_NAME;
}

// Boot registration is intentionally conservative. A missing or unavailable
// vault never causes a speculative config write, and user-authored RunPod
// servers are never normalized through Orbit's managed bridge.
export function reconcileRunpodMcpServerAtBoot(config, {
  hasRunpodVaultService = null,
  ensureServer = ensureRunpodMcpServer,
} = {}) {
  const existing = Array.isArray(config?.mcpServers) ? config.mcpServers : [];
  const runpodServers = existing.filter(isRunpodServer);

  // A Vault credential is not MCP consent. RunPod may be stored for other
  // workflows, so boot must never create an agent-visible server solely from
  // the presence of that secret. A user can still add a custom RunPod server,
  // and an already-configured managed server can still be repaired below.
  if (runpodServers.length === 0) {
    return { changed: false, config, removedSeededCount: 0, registered: false };
  }

  if (hasRunpodVaultService === false) {
    // No credential means every Orbit-managed RunPod bridge is unusable. Drop
    // it even if its deny policy changed; preserve only deliberate custom
    // entries that Orbit does not own.
    const next = existing.filter((server) => !(isRunpodServer(server) && server?.managedBy === 'orbit'));
    const removedSeededCount = existing.length - next.length;
    if (!removedSeededCount) {
      return { changed: false, config, removedSeededCount: 0, registered: false };
    }
    return {
      changed: true,
      config: { ...config, mcpServers: next },
      removedSeededCount,
      registered: false,
    };
  }

  if (hasRunpodVaultService !== true) {
    return { changed: false, config, removedSeededCount: 0, registered: false };
  }

  // A custom entry is already a deliberate registration. Leave it byte-for-byte
  // alone instead of rewriting it as Orbit's managed bridge.
  if (runpodServers.some((server) => server?.managedBy !== 'orbit')) {
    return { changed: false, config, removedSeededCount: 0, registered: false };
  }

  const ensured = ensureServer(config);
  return {
    ...ensured,
    removedSeededCount: 0,
    registered: false,
  };
}

function degraded(reason, context) {
  return {
    ok: false,
    reason,
    message: `RunPod MCP ${context} failed: ${reason}. RunPod tools are unavailable until this is resolved.`,
  };
}

function requestRunpodTools(child, { timeoutMs, context }) {
  return new Promise((resolveHealth) => {
    let settled = false;
    let stdout = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* best effort */ }
      resolveHealth(result);
    };
    const timer = setTimeout(() => finish(degraded('timeout', context)), timeoutMs);
    const send = (message) => {
      if (child.stdin.destroyed || child.stdin.writableEnded) return;
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };

    child.once('error', () => finish(degraded('launch_failed', context)));
    child.once('exit', () => finish(degraded('upstream_exited', context)));
    child.stdin.once('error', () => finish(degraded('upstream_input_failed', context)));
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (Buffer.byteLength(stdout) > 1024 * 1024) {
        finish(degraded('protocol_frame_too_large', context));
        return;
      }
      const lines = stdout.split(/\r?\n/);
      stdout = lines.pop() || '';
      for (const line of lines) {
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message?.id === 1 && message?.result) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        }
        if (message?.id === 2 && Array.isArray(message?.result?.tools)) {
          const tools = message.result.tools;
          finish({
            ok: true,
            tools,
            toolNames: tools.map((tool) => tool?.name).filter(Boolean),
            message: `RunPod MCP ${context} passed with ${tools.length} tools.`,
          });
        }
      }
    });
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'orbit', version: '1' } },
    });
  });
}

// Startup stays non-blocking. This handshake deliberately goes through the
// agent-facing bridge, so its tool list is the policy-filtered visible surface.
export function checkRunpodMcpHealth({ timeoutMs = 15_000, spawnImpl = spawn } = {}) {
  let child;
  try {
    child = spawnImpl('node', [RUNPOD_MCP_BRIDGE_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
  } catch {
    return Promise.resolve(degraded('launch_failed', 'agent-visible health check'));
  }
  return requestRunpodTools(child, { timeoutMs, context: 'agent-visible health check' });
}

// Operator enumeration launches the official upstream directly after resolving
// the key over the same localhost-only vault path. It is intentionally separate
// from the agent bridge: the bridge has no bypass mode or bypass flag.
export async function enumerateRunpodMcpToolsForOperator({
  timeoutMs = 15_000,
  resolveApiKey = resolveRunpodApiKeyFromOrbit,
  spawnUpstream = spawnRunpodUpstream,
} = {}) {
  let child;
  try {
    const apiKey = await resolveApiKey();
    child = spawnUpstream(apiKey);
  } catch {
    return degraded('vault_or_launch_unavailable', 'operator enumeration');
  }
  return requestRunpodTools(child, { timeoutMs, context: 'operator enumeration' });
}

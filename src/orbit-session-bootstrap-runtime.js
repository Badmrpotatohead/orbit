import { isMainThread } from 'node:worker_threads';
import { join } from 'node:path';
import { timeBootstrapPart } from './bootstrap-timings.js';
import { runLaunchWorkerTask, currentLaunchWorkerSignal } from './launch-worker-tasks.js';
import { writeClaudeProjectMcpConfig } from './claude-project-mcp-config.js';
import { ensureGoogleCliMcpConfig } from './antigravity-mcp-config.js';
import { loadConfig } from './config.js';
import { syncCodexMcpConfig, writeProjectOrbitCodexConfig } from './codex-config.js';
import { recordLocalMcpAutoConfigResult } from './local-mcp-auto-config.js';
import { log } from './logger.js';
import { syncManagedMcpServersForProject } from './managed-mcp-project-sync.js';
import { scanRegisteredProjectsForTrackedCredentials } from './project-credential-guard.js';
import {
  createOrbitSelfReferentialDelegates,
  createOrbitSessionBootstrap,
  resolveProjectOrbitMcpCredential,
} from './orbit-session-bootstrap.js';

async function loadClaudeProjectConfigWriters() {
  return import('./routes/settings.js');
}

async function writeClaudeSessionConfig(options) {
  const { syncClaudeCodeMcpServersForProject } = await loadClaudeProjectConfigWriters();
  const config = loadConfig();
  const mcpServers = Array.isArray(config?.mcpServers) ? config.mcpServers : [];
  await syncClaudeCodeMcpServersForProject(
    options.projectRoot,
    mcpServers.filter((server) => server?.managedBy !== 'orbit'),
  );
  await syncManagedMcpServersForProject(options.projectRoot, mcpServers);
  return writeClaudeProjectMcpConfig(options);
}

// Keep credential issuance and its plaintext cache in the owning server.
// Only provider file writers cross the worker boundary.
export async function writeBootstrapConfig({ kind, args }) {
  const timings = args[0]?.timings || {};
  try {
    const result = await writeBootstrapConfigImpl({ kind, args });
    return { ...result, bootstrapTimings: timings };
  } catch (error) {
    error.bootstrapTimings = timings;
    throw error;
  }
}
async function writeBootstrapConfigImpl({ kind, args }) {
  if (kind === 'claude') return writeClaudeSessionConfig(...args);
  if (kind === 'commandcode') return writeClaudeSessionConfig(...args);
  if (kind === 'codex') return writeProjectOrbitCodexConfig({ ...args[0], deferConnectionCheck: true });
  if (kind === 'antigravity') return ensureGoogleCliMcpConfig(...args);
  if (kind === 'codex-self') return syncCodexMcpConfig({ ...args[0], deferConnectionCheck: true });
  if (kind === 'claude-self') {
    const { injectManagedOrbitMcpServers } = await loadClaudeProjectConfigWriters();
    return injectManagedOrbitMcpServers(...args);
  }
  throw new Error('Unknown bootstrap config writer');
}
async function writeBootstrapOnMain(kind, args) {
    const timings = args[0]?.timings;
    let result;
    try {
      result = await timeBootstrapPart(timings, 'workerRoundTrip', () => runLaunchWorkerTask('bootstrap-write', { kind, args }));
      for (const [name, duration] of Object.entries(result?.bootstrapTimings || {})) {
        if (timings && duration != null) timings[name] = duration;
      }
      if (result) delete result.bootstrapTimings;
    }
    catch (error) {
      for (const [name, duration] of Object.entries(error.bootstrapTimings || {})) {
        if (timings && duration != null) timings[name] = duration;
      }
      if (['codex', 'codex-self'].includes(kind) && !currentLaunchWorkerSignal()?.aborted) {
        const { recordCodexMcpOutcome } = await import('./codex-mcp-health.js');
        await recordCodexMcpOutcome({ ok: false, reason: 'Bootstrap preparation failed', projectSlug: args[0]?.projectSlug,
          configPath: join(args[0]?.codexDir || join(args[0]?.projectRoot, '.codex'), 'config.toml') });
      }
      throw error;
    }
    // Health projection belongs to the server's already-open queue. A fresh
    // launch worker used to initQueue here, repeating full migration snapshots
    // and compaction inside the six-second bootstrap stage.
    if (result?.connectionCheck) {
      const { checkCodexMcpConnection } = await import('./codex-mcp-health.js');
      result.connection = await timeBootstrapPart(timings, 'healthCheck', () => checkCodexMcpConnection({ ...result.connectionCheck, signal: currentLaunchWorkerSignal() }));
      delete result.connectionCheck;
    } else if (kind === 'codex' && result?.ok === false) {
      const { recordCodexMcpOutcome } = await import('./codex-mcp-health.js');
      await recordCodexMcpOutcome({ ok: false, reason: 'Project configuration conflict', projectSlug: args[0]?.projectSlug, configPath: result.configPath });
    }
    if (kind === 'antigravity' && result) {
      recordLocalMcpAutoConfigResult(kind, result, result.probe);
    }
    return result;
}
const writer = kind => (...args) => isMainThread
  ? writeBootstrapOnMain(kind, args)
  : writeBootstrapConfig({ kind, args });
const selfReferentialDelegates = createOrbitSelfReferentialDelegates({
  injectManagedOrbitMcpServers: writer('claude-self'),
  syncCodexMcpConfig: writer('codex-self'),
  antigravityWriter: writer('antigravity'),
  resolveCredential: resolveProjectOrbitMcpCredential,
});
export const orbitSessionBootstrap = createOrbitSessionBootstrap({
  loadConfig,
  resolveCredential: resolveProjectOrbitMcpCredential,
  claudeWriter: writer('claude'),
  codexWriter: writer('codex'),
  antigravityWriter: writer('antigravity'),
  commandCodeWriter: writer('commandcode'),
  selfReferentialDelegates,
  logger: log,
});

// Startup scan reports paths only and never changes a user's git index.
if (isMainThread) void Promise.resolve().then(() => scanRegisteredProjectsForTrackedCredentials(loadConfig(), { log })).catch(() => {});

export async function ensureProjectOrbitMcpAccess(projectSlug, {
  providers = ['claude', 'codex'],
  bootstrap = orbitSessionBootstrap,
} = {}) {
  const results = [];
  for (const provider of providers) {
    const result = await bootstrap.ensure({ projectSlug, provider });
    results.push(result);
    if (!result.ok) log(`[orbit-mcp-bootstrap] ${provider}/${projectSlug}: ${result.reason}`);
  }
  return results;
}

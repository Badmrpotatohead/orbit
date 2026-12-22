import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createBootstrapTimings, timeBootstrapPart, addBootstrapDuration, withBootstrapTimings } from './bootstrap-timings.js';

import { loadConfig as loadOrbitConfig, saveConfig as saveOrbitConfig } from './config.js';
import { issueProjectScopedToken } from './auth-token-store.js';
import { isOrbitSelfReferentialProjectSlug } from './orbit-mcp-access.js';
import { resolveOrbitPort } from './orbit-port.js';
import {
  InvalidOrbitMcpPreferenceError,
  resolveProjectOrbitMcpPreference,
} from './orbit-mcp-preference.js';

const VALID_PROVIDERS = new Set(['claude', 'codex', 'antigravity', 'commandcode']);

/**
 * Issue the stable per-project credential used by managed Orbit MCP sessions.
 * Plaintext is retained only in the auth-token-store's process-local resolver;
 * persisted config contains the established bcrypt hash and metadata shape.
 * Null means an existing hash is no longer plaintext-resolvable in this process.
 */
export async function resolveProjectOrbitMcpCredential(projectSlug, {
  loadConfig = loadOrbitConfig,
  saveConfig = saveOrbitConfig,
  rotate = false,
} = {}) {
  try {
    const config = loadConfig();
    const readonly = isOrbitSelfReferentialProjectSlug(projectSlug);
    const issued = await issueProjectScopedToken(config, {
      projectSlug,
      readonly,
      saveConfig,
      rotate,
    });
    if (issued.token) return issued.token;

    // The scope has a persisted bcrypt entry but its plaintext is not
    // recoverable in this process (e.g. the entry was minted before a restart;
    // plaintext is never persisted). Rotate once to mint a fresh, resolvable
    // token and re-persist it into config so managed self-referential sessions
    // can actually authenticate. Additive: rotate replaces only this scope.
    if (!rotate) {
      const reissued = await issueProjectScopedToken(config, {
        projectSlug,
        readonly,
        saveConfig,
        rotate: true,
      });
      if (reissued.token) return reissued.token;
    }
    return null;
  } catch {
    // Fail closed. Never include credential material in diagnostics.
  }
  return null;
}

export function resolveProjectOrbitMcpEndpoint(config) {
  if (Object.prototype.hasOwnProperty.call(config || {}, 'orbitMcpEndpoint')) {
    const explicit = String(config?.orbitMcpEndpoint || '').trim();
    if (!explicit) return null;
    try {
      const parsed = new URL(explicit);
      return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : null;
    } catch {
      return null;
    }
  }

  const port = Number(config?._port) > 0
    ? Number(config._port)
    : resolveOrbitPort({ configuredPort: config?.port });
  const base = String(config?.tunnel?.url || config?.publicUrl || `http://127.0.0.1:${port}`).trim();
  if (!base) return null;
  const endpoint = base.replace(/\/+$/, '').endsWith('/mcp-v2')
    ? base.replace(/\/+$/, '')
    : `${base.replace(/\/+$/, '')}/mcp-v2`;
  try {
    const parsed = new URL(endpoint);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

function validationResult({ projectSlug, provider, reason, errorCode }) {
  return {
    ok: false,
    projectSlug: String(projectSlug || ''),
    provider,
    preference: 'inherit',
    effectiveMode: 'unavailable',
    changed: false,
    configPath: '',
    reason,
    errorCode,
  };
}

function writerResult({ projectSlug, provider, preference, effectiveMode, writer }) {
  const conflict = writer?.conflict === true;
  return {
    ok: !conflict && effectiveMode !== 'unavailable',
    projectSlug,
    provider,
    preference,
    effectiveMode: conflict ? 'conflict' : effectiveMode,
    changed: writer?.changed === true,
    configPath: String(writer?.configPath || ''),
    reason: String(writer?.reason || (conflict ? 'managed-state-conflict' : 'bootstrap-complete')),
    ...(conflict ? { errorCode: 'ORBIT_MCP_CONFIG_CONFLICT' } : {}),
  };
}

/**
 * Build the frozen self-referential adapters without coupling the policy core
 * to routes/settings.js or server.js. Callers inject the existing functions;
 * the adapters always use their established read-only branches.
 */
export function createOrbitSelfReferentialDelegates({
  injectManagedOrbitMcpServers,
  syncCodexMcpConfig,
  antigravityWriter,
  resolveCredential = resolveProjectOrbitMcpCredential,
  resolveEndpoint = resolveProjectOrbitMcpEndpoint,
} = {}) {
  const writeJsonMcp = async ({ projectPath, projectSlug, config, timings }) => {
    const credential = await timeBootstrapPart(timings, 'credential', () => resolveCredential(projectSlug));
    const endpoint = resolveEndpoint(config);
    if (!credential || !endpoint) {
      return {
        ok: false,
        changed: false,
        configPath: join(projectPath, '.mcp.json'),
        reason: 'self-referential-credential-unavailable',
      };
    }
    return injectManagedOrbitMcpServers(projectPath, {
      mcpUrl: endpoint,
      token: credential,
      selfReferentialReadOnly: true,
      timings,
    });
  };
  return {
    claude: writeJsonMcp,
    commandcode: writeJsonMcp,
    async codex({ projectPath, projectSlug, config, timings }) {
      return syncCodexMcpConfig({
        codexDir: join(projectPath, '.codex'),
        mcpServers: Array.isArray(config?.mcpServers) ? config.mcpServers : [],
        selfReferentialReadOnly: true,
        projectSlug,
        timings,
        orbitPort: resolveOrbitPort({ configuredPort: config?._port || config?.port }),
      });
    },
    async antigravity({ projectPath, projectSlug, config, timings }) {
      const credential = await timeBootstrapPart(timings, 'credential', () => resolveCredential(projectSlug));
      const endpoint = resolveEndpoint(config);
      if (!credential || !endpoint) {
        const cleared = typeof antigravityWriter === 'function'
          ? await antigravityWriter({
            projectRoot: projectPath,
            projectSlug,
            mode: 'unavailable',
            endpoint,
            credential,
            selfReferentialReadOnly: true,
            timings,
          })
          : null;
        return {
          ok: false,
          changed: cleared?.changed === true,
          configPath: String(cleared?.configPath || ''),
          reason: 'self-referential-credential-unavailable',
        };
      }
      return antigravityWriter({
        projectRoot: projectPath,
        projectSlug,
        mode: 'enabled',
        endpoint,
        credential,
        selfReferentialReadOnly: true,
        timings,
      });
    },
  };
}

/**
 * Create the dependency-injected bootstrap policy writer. This stage writes
 * provider configuration and project identity context only. It does not claim
 * project-scoped authorization enforcement; /mcp-v2 enforcement is Stage 1.5.
 */
export function createOrbitSessionBootstrap({
  loadConfig = loadOrbitConfig,
  resolveCredential = resolveProjectOrbitMcpCredential,
  claudeWriter,
  codexWriter,
  antigravityWriter,
  commandCodeWriter = claudeWriter,
  selfReferentialDelegates,
  logger = null,
} = {}) {
  if (typeof loadConfig !== 'function') throw new TypeError('loadConfig must be a function.');
  if (typeof resolveCredential !== 'function') throw new TypeError('resolveCredential must be a function.');
  if (typeof claudeWriter !== 'function') throw new TypeError('claudeWriter must be a function.');
  if (typeof codexWriter !== 'function') throw new TypeError('codexWriter must be a function.');
  if (typeof antigravityWriter !== 'function') throw new TypeError('antigravityWriter must be a function.');
  if (typeof commandCodeWriter !== 'function') throw new TypeError('commandCodeWriter must be a function.');
  if (!selfReferentialDelegates || typeof selfReferentialDelegates !== 'object') {
    throw new TypeError('selfReferentialDelegates must be provided.');
  }

  const inFlight = new Map();

  const runEnsure = async ({ projectSlug, provider, timings }) => {
    const slug = String(projectSlug || '').trim();
    if (!VALID_PROVIDERS.has(provider)) {
      return validationResult({
        projectSlug: slug,
        provider,
        reason: 'provider-must-be-claude-codex-or-antigravity',
        errorCode: 'INVALID_ORBIT_MCP_PROVIDER',
      });
    }

    let config;
    try {
      config = await timeBootstrapPart(timings, 'loadConfig', loadConfig);
    } catch {
      return validationResult({
        projectSlug: slug,
        provider,
        reason: 'orbit-config-unavailable',
        errorCode: 'ORBIT_CONFIG_UNAVAILABLE',
      });
    }
    const project = config?.projects?.[slug];
    if (!project) {
      return validationResult({
        projectSlug: slug,
        provider,
        reason: 'project-not-found',
        errorCode: 'ORBIT_MCP_PROJECT_NOT_FOUND',
      });
    }

    const rawProjectPath = String(project.path || '').trim();
    if (!rawProjectPath) {
      return validationResult({
        projectSlug: slug,
        provider,
        reason: 'project-path-unavailable',
        errorCode: 'ORBIT_MCP_PROJECT_PATH_INVALID',
      });
    }
    const projectPath = resolve(rawProjectPath);
    try {
      const info = await timeBootstrapPart(timings, 'pathStat', () => stat(projectPath));
      if (!info.isDirectory()) throw new Error('not-directory');
    } catch {
      return validationResult({
        projectSlug: slug,
        provider,
        reason: 'project-path-unresolvable',
        errorCode: 'ORBIT_MCP_PROJECT_PATH_INVALID',
      });
    }

    if (isOrbitSelfReferentialProjectSlug(slug)) {
      const delegate = selfReferentialDelegates[provider];
      if (typeof delegate !== 'function') {
        return validationResult({
          projectSlug: slug,
          provider,
          reason: 'self-referential-delegate-unavailable',
          errorCode: 'ORBIT_MCP_DELEGATE_UNAVAILABLE',
        });
      }
      try {
        const delegated = await timeBootstrapPart(timings, 'writer', () => delegate({ projectPath, projectSlug: slug, provider, config, timings }));
        return {
          ok: delegated?.ok !== false,
          projectSlug: slug,
          provider,
          // The preference resolver is intentionally bypassed; `inherit` is a
          // neutral contract value, not a read of project.settings.orbitMcp.
          preference: 'inherit',
          effectiveMode: delegated?.ok === false ? 'unavailable' : 'self-referential-read-only',
          changed: delegated?.changed === true,
          configPath: String(delegated?.configPath || ''),
          reason: String(delegated?.reason || 'self-referential-read-only-delegate'),
        };
      } catch {
        return validationResult({
          projectSlug: slug,
          provider,
          reason: 'self-referential-delegate-failed',
          errorCode: 'ORBIT_MCP_DELEGATE_FAILED',
        });
      }
    }

    let preference;
    try {
      preference = resolveProjectOrbitMcpPreference(project);
    } catch (error) {
      if (error instanceof InvalidOrbitMcpPreferenceError) {
        return validationResult({
          projectSlug: slug,
          provider,
          reason: 'invalid-project-orbit-mcp-preference',
          errorCode: error.code,
        });
      }
      throw error;
    }

    const writer = {
      claude: claudeWriter,
      codex: codexWriter,
      antigravity: antigravityWriter,
      commandcode: commandCodeWriter,
    }[provider];
    let mode = preference;
    let credential = null;
    let endpoint = null;
    if (preference === 'enabled') {
      if (provider === 'codex') {
        endpoint = `http://127.0.0.1:${resolveOrbitPort({ configuredPort: config?._port || config?.port })}/mcp-v2`;
      } else {
        try { credential = await timeBootstrapPart(timings, 'credential', () => resolveCredential(slug)); } catch { credential = null; }
        endpoint = resolveProjectOrbitMcpEndpoint(config);
        if (!credential || !endpoint) mode = 'unavailable';
      }
    }

    let written;
    try {
      written = await timeBootstrapPart(timings, 'writer', () => writer({
        projectRoot: projectPath,
        projectSlug: slug,
        mode,
        endpoint,
        credential,
        timings,
      }));
    } catch {
      if (typeof logger === 'function') logger(`[orbit-mcp-bootstrap] ${provider}/${slug} writer failed`);
      else if (logger && typeof logger.warn === 'function') logger.warn(`[orbit-mcp-bootstrap] ${provider}/${slug} writer failed`);
      return {
        ...validationResult({
          projectSlug: slug,
          provider,
          reason: 'provider-config-write-failed',
          errorCode: 'ORBIT_MCP_WRITE_FAILED',
        }),
        preference,
      };
    }

    const effectiveMode = mode === 'enabled'
      ? 'full'
      : mode;
    return writerResult({
      projectSlug: slug,
      provider,
      preference,
      effectiveMode,
      writer: written,
    });
  };

  return {
    ensure(input = {}) {
      const key = `${String(input.projectSlug || '').trim()}\u0000${String(input.provider || '')}`;
      const pending = inFlight.get(key);
      if (pending) return pending;
      const timings = createBootstrapTimings();
      const started = performance.now();
      const operation = withBootstrapTimings(timings, () => runEnsure({ ...input, timings })).finally(() => {
        addBootstrapDuration(timings, 'total', performance.now() - started);
        const line = `[orbit-mcp-bootstrap-timing] ${input.provider}/${input.projectSlug} ms=${JSON.stringify(timings)}`;
        try {
          if (typeof logger === 'function') logger(line);
          else logger?.info?.(line);
        } catch { /* duration diagnostics cannot change launch settlement */ }
      });
      inFlight.set(key, operation);
      operation.finally(() => {
        if (inFlight.get(key) === operation) inFlight.delete(key);
      });
      return operation;
    },
  };
}

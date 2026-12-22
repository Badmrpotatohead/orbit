import workLifecycle from '../work-lifecycle.cjs';
// src/plugins/plugin-loader.js
// Orbit plugin loader (Prompt #2056, durability #6499).
//
// Scans ~/.orbit/plugins/ for plugin directories, validates their manifests,
// loads their entry points inside crash-isolating try/catch blocks, hands each
// plugin an `orbitPlugin` API object, and registers the HTTP surface the
// dashboard uses to discover plugins and their sidebar panels.
//
// Design rules (every future Orbit plugin inherits this):
//   - A plugin crash must NEVER propagate to server startup. Bad manifests are
//     warned-and-skipped; entry-point throws disable the plugin and continue.
//   - Vault access is namespaced per plugin: `${pluginId}.${key}`.
//   - postMessage host<->panel bridging is intentionally OUT OF SCOPE here.
//   - This loader never deletes ~/.orbit/plugins. Factory reset
//     (scripts/reset-orbit.cmd) is the only sanctioned destroyer.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative as relativePath, resolve as resolvePath, sep } from 'node:path';
import { createRequire } from 'node:module';
import express from 'express';
import { meetingAssistantAllowed } from './meeting-assistant.js';
import { orbitDir } from '../paths.js';
import { getSecret, setSecret, awaitVaultReady } from '../vault.js';
import { pluginEvents } from './plugin-events.js';
import { registerDiscordApiRoutes } from './discord-api.js';
import { log as orbitFileLog } from '../logger.js';
import { getPluginSecret, setPluginSecret } from './plugin-secrets.js';
import { validatePluginExternalRef, validatePluginOrigin } from './plugin-queue.js';
import { normalizeGitPublishPolicy } from '../git-publish-state.js';
import { findMissingPreviouslyActivePlugins, recordActivePlugin } from './plugin-registry.js';
import { seedFirstPartyPlugins, refreshFirstPartyPlugins } from './plugin-seed.js';
import { publishOrbitHostRoot } from './plugin-host-root.js';
import { backupPluginData, restoreLatestPluginData } from './plugin-data-backup.js';
import { registerPluginWebhooks, registerPluginMedia } from './plugin-webhooks.js';
import { createTriageConnectionApproval } from './triage-connect-approval.js';
import { TRIAGE_MCP_TOOL_NAMES } from '../mcp-triage-tool-definitions.js';
import { ITSAPLAN_MCP_TOOL_NAMES } from '../mcp-itsaplan-tool-definitions.js';

// Plugin entry points are CommonJS modules — createRequire lets this ESM file
// require() them synchronously so a load failure is a catchable throw.
const _require = createRequire(import.meta.url);

// #6503 — plugins are seeded outside the app tree, so Node's node_modules walk
// from a plugin file cannot reach Orbit's dependencies. Publish the host root
// before any plugin is required so plugin CommonJS can resolve host-provided
// native modules (e.g. the better-sqlite3 build matching the Electron ABI).
publishOrbitHostRoot();

const PLUGINS_DIR = join(orbitDir, 'plugins');
const REQUIRED_MANIFEST_FIELDS = ['id', 'name', 'version', 'entry', 'permissions', 'config'];
let _orbitHome = orbitDir;

export const VAULT_NOT_READY_REASON_PREFIX = 'vault was not ready';
export const DISABLED_BY_FLAG_REASON = 'disabled in Settings → Plugins';
export const MISSING_DIRECTORY_REASON_PREFIX = 'plugin directory is gone';

// id -> { id, name, version, status, reason, manifest, dir }
const _plugins = new Map();
const _bootWarnings = [];

let _pluginsSettled = true;
let _settleWaiters = [];

// #2064 — plugin log lines must reach orbit.log, not just stdout. console.log
// goes to the spawned server's stdout (electron-server.log); orbit.log is only
// written by logger.js's log(). Route through both so plugin output is visible
// in the canonical Orbit server log.
function log(msg) {
  const line = `[plugins] ${msg}`;
  try { console.log(line); } catch { /* ignore */ }
  try { orbitFileLog(line); } catch { /* ignore */ }
}

function pluginLog(pluginId, msg) {
  const line = `[plugin:${pluginId}] ${msg}`;
  try { console.log(line); } catch { /* ignore */ }
  try { orbitFileLog(line); } catch { /* ignore */ }
}

export function vaultNotReadyReason(vaultState) {
  return `${VAULT_NOT_READY_REASON_PREFIX} (${vaultState?.reason || 'unavailable'})`;
}

export function disabledByFlagReason() {
  return DISABLED_BY_FLAG_REASON;
}

export function missingDirectoryReason(pluginId) {
  return `${MISSING_DIRECTORY_REASON_PREFIX} (${pluginId})`;
}

function beginPluginActivationWindow() {
  _pluginsSettled = false;
}

function finishPluginActivationWindow() {
  _pluginsSettled = true;
  const waiters = _settleWaiters.splice(0);
  for (const waiter of waiters) {
    try { waiter(); } catch { /* ignore */ }
  }
}

/**
 * Resolves when every vault-gated plugin activation has finished (loaded or
 * disabled with a reason). Used by tools/list so a client never sees a
 * silently short tool list during boot. Times out rather than hanging.
 */
export function whenPluginsSettled(timeoutMs = 15_000) {
  if (_pluginsSettled) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(), Number.isFinite(timeoutMs) ? timeoutMs : 15_000);
    timer.unref?.();
    _settleWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function getPluginWarnings() {
  return _bootWarnings.map((warning) => ({ ...warning }));
}

function pushWarning(warning, host) {
  _bootWarnings.push(warning);
  log(warning.message);
  try {
    host?.broadcastEvent?.({
      type: 'plugin:missing',
      pluginId: warning.id,
      name: warning.name,
      kind: warning.kind,
      message: warning.message,
    });
  } catch {
    /* banner delivery is best-effort */
  }
}

function listPresentPluginIds(pluginsDir) {
  const ids = [];
  let names = [];
  try { names = readdirSync(pluginsDir); } catch { return ids; }
  for (const name of names) {
    const dir = join(pluginsDir, name);
    try { if (statSync(dir).isDirectory()) ids.push(name); } catch { /* skip */ }
  }
  return ids;
}

/**
 * Build the `orbitPlugin` API object handed to a plugin's entry point.
 * `host` carries the bits of the Orbit server a plugin is allowed to touch.
 */
export function createPluginAPI(pluginId, host, manifest = null, { readSecret = getSecret, writeSecret = setSecret } = {}) {
  const secretScope = manifest?.secretScope === 'private' ? pluginId : host?.pluginSecretScopes?.[pluginId];
  let connectedAccess;
  async function connected(api) {
    if (!connectedAccess) {
      const [{ createConnectedToolAccess }, { getMCPBindings }, { callMCPTool }] = await Promise.all([
        import('./plugin-connected-tools.js'), import('../apollo/bindings/mcp-registry.js'), import('../apollo/bindings/mcp-adapter.js'),
      ]);
      connectedAccess = createConnectedToolAccess({ pluginId, manifest, projects: host?.config?.projects,
        getBindings: project => getMCPBindings(project),
        callTool: (binding, args, options) => callMCPTool(binding, args, undefined, options),
        requestApproval: args => api.requestApproval(args) });
    }
    return connectedAccess;
  }
  return {
    workLifecycle: workLifecycle.lifecycle,
    async approveTriageConnection(plan, execute) {
      return createTriageConnectionApproval({ pluginId,
        requestApproval: args => this.requestApproval(args),
        writeEnv: async (...args) => (await import('../deploy.js')).vercelSetEnv(...args),
      })(plan, execute);
    },
    async meetingCapture(operation, input) {
      if (!meetingAssistantAllowed(pluginId, manifest) || !host?.meetingCapture ||
          !['status', 'spending', 'start', 'get', 'events', 'stop', 'voice', 'disableVoice'].includes(operation)) throw new Error('Managed capture is unavailable.');
      return host.meetingCapture[operation](input);
    },
    getMeetingAssistantStatus(selection) {
      if (!meetingAssistantAllowed(pluginId, manifest) || !host?.meetingAssistant) return { available: false, model: null, billingLabel: null, unavailableReason: 'Private meeting assistant access is unavailable.' };
      return host.meetingAssistant.getStatus(selection);
    },
    getCodexMeetingChatStatus(selection) {
      if (!meetingAssistantAllowed(pluginId, manifest) || !host?.codexMeetingChat) return { installed: false, supported: false, available: false, agent: 'codex-chat', unavailableReason: 'Restart Orbit after installing the Codex chat integration.' };
      return host.codexMeetingChat.getStatus(selection);
    },
    enqueueCodexMeetingChat(request) {
      if (!meetingAssistantAllowed(pluginId, manifest) || !host?.codexMeetingChat) throw new Error('Existing Codex chat delivery is unavailable.');
      return host.codexMeetingChat.enqueue(request);
    },
    async askMeetingAssistant(request) {
      if (!meetingAssistantAllowed(pluginId, manifest) || !host?.meetingAssistant) throw new Error('Private meeting assistant access is unavailable.');
      // Connector exposure belongs to this plugin's declared permission and
      // current project scope, never to model or participant instructions.
      const access = manifest.permissions.includes('connected-tools') ? await connected(this) : null;
      return host.meetingAssistant.ask(request, { connected: access });
    },
    closeMeetingAssistant(sessionId) {
      if (!meetingAssistantAllowed(pluginId, manifest)) return;
      return host?.meetingAssistant?.close?.(sessionId);
    },
    publishMeetingAssistantState(payload) {
      if (!meetingAssistantAllowed(pluginId, manifest)) throw new Error('Private meeting assistant access is unavailable.');
      const statuses = new Set(['joining', 'waiting_for_transcript', 'transcribing', 'degraded', 'stopping', 'stopped', 'ended', 'join_failed', 'stop_unconfirmed', 'leave_failed', 'recovery_required', 'storage_failed', 'cleared', 'expired']);
      if (!payload || typeof payload.sessionId !== 'string' || !/^[A-Za-z0-9:_-]{1,200}$/.test(payload.sessionId) ||
          !statuses.has(payload.status) || typeof payload.assistantEnabled !== 'boolean' || typeof payload.requestOpen !== 'boolean') throw new Error('Invalid private meeting state.');
      host?.broadcastEvent?.({ type: 'apollo:live-state', pluginId, sessionId: payload.sessionId,
        status: payload.status, assistantEnabled: payload.assistantEnabled, requestOpen: payload.requestOpen });
      return { published: true };
    },
    async listConnectedTools(project) { return (await connected(this)).list(project); },
    async executeConnectedTool(request, options) { return (await connected(this)).execute(request, options); },
    // Registered project slugs + their on-disk paths.
    getProjects() {
      const projects = (host && host.config && host.config.projects) || {};
      return Object.entries(projects).map(([slug, p]) => ({
        slug,
        name: (p && p.display_name) || null,
        path: (p && p.path) || null,
        publishMode: normalizeGitPublishPolicy(p).mode,
      }));
    },

    // Broadcast a toast to the dashboard via an SSE event.
    showToast(message, type) {
      const allowed = ['info', 'success', 'error', 'warning'];
      const toastType = allowed.includes(type) ? type : 'info';
      try {
        host.broadcastEvent({
          type: 'plugin:toast',
          pluginId,
          message: String(message == null ? '' : message),
          toastType,
        });
      } catch (err) {
        pluginLog(pluginId, `showToast failed: ${err.message}`);
      }
    },

    // Register a handler on Orbit's internal plugin event bus.
    onEvent(event, handler) {
      pluginEvents.on(event, handler);
    },

    // Read a vault secret, namespaced under this plugin's id.
    getSecret(key) {
      try {
        return getPluginSecret(readSecret, pluginId, key, secretScope);
      } catch (err) {
        pluginLog(pluginId, `getSecret('${key}') failed: ${err.message}`);
        return null;
      }
    },

    // Write a vault secret, namespaced under this plugin's id.
    async setSecret(key, value) {
      try {
        return await setPluginSecret(writeSecret, pluginId, key, value, `${pluginId} — ${key}`, secretScope);
      } catch (err) {
        pluginLog(pluginId, `setSecret('${key}') failed: ${err.message}`);
      }
    },

    // Prefixed logger.
    log(message) {
      pluginLog(pluginId, message);
    },

    // Ask the user to approve an action through Orbit's destructive-action
    // popup. A plugin may only request operations its manifest declares in
    // `approvalOperations`, and each must be registered in
    // KNOWN_DESTRUCTIVE_OPS. Resolves { approved, reason }; never throws.
    // #8474 — when the person has not answered within the caller's wait, it
    // resolves { approved: false, pending: true, status: 'pending_approval',
    // requestId, operation, requestedAt, message }. The card is still up, so a
    // plugin must treat that as "waiting", never as a rejection.
    async requestApproval({ operation, description, details } = {}) {
      const declared = manifest?.approvalOperations;
      if (!Array.isArray(declared) || !declared.includes(operation)) {
        pluginLog(pluginId, `requestApproval refused — '${operation}' not declared in manifest approvalOperations`);
        return { approved: false, reason: 'undeclared_operation' };
      }
      try {
        const requireApproval = typeof host?.requireDestructiveOpApproval === 'function'
          ? host.requireDestructiveOpApproval
          : (await import('../destructive-op-gate.js')).requireDestructiveOpApproval;
        return await requireApproval({
          operation,
          description: String(description || operation),
          details: details && typeof details === 'object' ? details : {},
          source: { project: pluginId, callerName: `plugin:${pluginId}` },
        });
      } catch (err) {
        pluginLog(pluginId, `requestApproval('${operation}') failed: ${err.message}`);
        return { approved: false, reason: 'approval_unavailable' };
      }
    },

    // #8050 — put a prompt into Orbit's queue for a registered project. The
    // row always lands awaiting a human (pending review/approval) and is
    // marked so no project auto-dispatch policy can approve it. A plugin can
    // only queue: there is no approve, cancel, edit or launch capability.
    // Resolves { queued, id, promptNumber, status } or { error }; never throws.
    async queuePrompt({ project, title, body, externalRef, origin } = {}) {
      if (typeof host?.queuePluginPrompt !== 'function') {
        return { error: 'Orbit cannot queue prompts from plugins in this build.' };
      }
      const slug = typeof project === 'string' ? project.trim() : '';
      const cleanTitle = typeof title === 'string' ? title.replace(/[\r\n]+/g, ' ').trim().slice(0, 160) : '';
      const cleanBody = typeof body === 'string' ? body.trim() : '';
      if (!slug || !cleanTitle || !cleanBody) return { error: 'project, title and body are required.' };
      if (cleanBody.length > 20_000) return { error: 'Prompt body is too long (20,000 characters at most).' };
      try {
        validatePluginExternalRef(externalRef);
        validatePluginOrigin(origin);
        const result = await host.queuePluginPrompt({
          pluginId,
          pluginName: (manifest && manifest.name) || pluginId,
          project: slug,
          title: cleanTitle,
          body: cleanBody,
          ...(externalRef === undefined ? {} : { externalRef }),
          ...(origin === undefined ? {} : { origin }),
        });
        pluginLog(pluginId, `queued a prompt for '${slug}' — row ${result && result.id}`);
        return result;
      } catch (err) {
        pluginLog(pluginId, `queuePrompt failed: ${err.message}`);
        return { error: err.message };
      }
    },

    // Read back ONLY a row this plugin queued, through the safe v2 projection.
    getQueuedPrompt(id, { strict = false } = {}) {
      if (typeof host?.getPluginQueuedPrompt !== 'function') return null;
      try {
        return host.getPluginQueuedPrompt(pluginId, id);
      } catch (err) {
        pluginLog(pluginId, `getQueuedPrompt failed: ${err.message}`);
        // Sync consumers must distinguish read/projection failures from absence.
        if (strict) throw new Error('Orbit queue read is unavailable.');
        return null;
      }
    },

    findQueuedPromptByExternalRef(ref) {
      if (typeof host?.findPluginQueuedPromptByExternalRef !== 'function') return null;
      try {
        validatePluginExternalRef(ref);
        if (ref === undefined) throw new Error('externalRef is required.');
        return host.findPluginQueuedPromptByExternalRef(pluginId, ref);
      } catch (err) {
        pluginLog(pluginId, `findQueuedPromptByExternalRef failed: ${err.message}`);
        return null;
      }
    },

    // #8050 — read/write one project context file the manifest declares in
    // `contextFiles` (e.g. "reach.md"). The host resolves the path inside the
    // registered project's context directory; a plugin never supplies a path.
    readProjectContextFile(project, name) {
      const target = resolvePluginContextFile(pluginId, manifest, host, project, name);
      if (target.error) return { error: target.error };
      try {
        if (!existsSync(target.path)) return { exists: false, path: target.relativePath, content: null };
        return { exists: true, path: target.relativePath, content: readFileSync(target.path, 'utf8') };
      } catch (err) {
        return { error: err.message };
      }
    },

    writeProjectContextFile(project, name, content, { overwrite = false } = {}) {
      const target = resolvePluginContextFile(pluginId, manifest, host, project, name);
      if (target.error) return { error: target.error };
      const text = typeof content === 'string' ? content : '';
      if (!text.trim()) return { error: 'Nothing to write.' };
      if (text.length > 200_000) return { error: 'File is too large.' };
      try {
        const exists = existsSync(target.path);
        if (exists && overwrite !== true) return { error: 'File exists.', exists: true, path: target.relativePath };
        mkdirSync(dirname(target.path), { recursive: true });
        writeFileSync(target.path, text, 'utf8');
        pluginLog(pluginId, `wrote ${target.relativePath} in project '${target.project}'`);
        return { written: true, overwritten: exists, path: target.relativePath, project: target.project };
      } catch (err) {
        pluginLog(pluginId, `writeProjectContextFile failed: ${err.message}`);
        return { error: err.message };
      }
    },
  };
}

const CONTEXT_FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,60}\.md$/;

/**
 * Resolve <project>/<context dir>/<name> for a plugin, or { error }. The name
 * must be declared in the plugin manifest's `contextFiles`, and the result
 * must stay inside the registered project's directory.
 */
export function resolvePluginContextFile(pluginId, manifest, host, project, name) {
  const declared = Array.isArray(manifest?.contextFiles) ? manifest.contextFiles : [];
  const fileName = typeof name === 'string' ? name.trim() : '';
  if (!CONTEXT_FILE_NAME_RE.test(fileName) || !declared.includes(fileName)) {
    return { error: `'${fileName}' is not a context file plugin '${pluginId}' declared.` };
  }
  const slug = typeof project === 'string' ? project.trim() : '';
  const projectConfig = slug ? host?.config?.projects?.[slug] : null;
  const projectPath = projectConfig && typeof projectConfig.path === 'string' ? projectConfig.path : null;
  if (!projectPath) return { error: `Project '${slug}' is not registered in Orbit.` };
  const contextDirName = typeof projectConfig.context_dir === 'string' && projectConfig.context_dir.trim()
    ? projectConfig.context_dir.trim()
    : 'context';
  const root = resolvePath(projectPath);
  const full = resolvePath(root, contextDirName, fileName);
  const rel = relativePath(root, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return { error: 'Context directory escapes the project.' };
  return { path: full, relativePath: rel.split(sep).join('/'), project: slug };
}

function activatePlugin(record, mod, api, host) {
  const activate = typeof mod === 'function'
    ? mod
    : (mod && typeof mod.default === 'function' ? mod.default
      : (mod && typeof mod.activate === 'function' ? mod.activate : null));
  try {
    if (activate) activate(api);
    else pluginLog(record.id, 'no activate function exported — loaded as inert');
    registerPluginTools(record.id, mod, host);
    if (mod && mod.pluginTools && typeof mod.pluginTools === 'object') record.pluginTools = mod.pluginTools;
    // Only first-party bridges with a core-defined, scoped dispatcher expose agent tools.
    if (['orbit-triage', 'orbit-itsaplan'].includes(record.id)) record.agentTools = mod?.agentTools;
    registerPluginWebhooks(record.id, record.manifest, mod?.webhooks);
    registerPluginMedia(record.id, record.manifest, mod?.media);
    record.status = 'loaded';
    record.reason = null;
    try { recordActivePlugin(_orbitHome, record); } catch { /* history is best-effort */ }
    pluginLog(record.id, `load ok — v${record.version}`);
  } catch (err) {
    record.status = 'disabled';
    record.reason = `load failed: ${err.message}`;
    log(`[plugin:${record.id}] load failed: ${err.message}`);
  }
}

// Only the dedicated, scoped core dispatcher reaches these private bridge methods.
// Panel tools (pair/allow/pause) are deliberately excluded.
export async function callTriageAgentTool(name, args) {
  if (!TRIAGE_MCP_TOOL_NAMES.has(name)) return { error: 'Triage tool unavailable.' };
  const plugin = _plugins.get('orbit-triage');
  if (plugin?.status !== 'loaded' || typeof plugin.agentTools?.[name] !== 'function') {
    return { error: 'Enable the Triage plugin and pair it in Orbit.' };
  }
  return plugin.agentTools[name](args);
}

// Same contract for the itsaplan bridge: only its read-only status reaches agents.
// Pairing, mapping and sync stay panel-only, absent from MCP.
export async function callItsaplanAgentTool(name, args) {
  if (!ITSAPLAN_MCP_TOOL_NAMES.has(name)) return { error: 'itsaplan tool unavailable.' };
  const plugin = _plugins.get('orbit-itsaplan');
  if (plugin?.status !== 'loaded' || typeof plugin.agentTools?.[name] !== 'function') {
    return { error: 'Enable the itsaplan plugin and pair it in Orbit.' };
  }
  return plugin.agentTools[name](args);
}

function requireAndActivatePlugin(record, entryPath, api, host) {
  try {
    // Do not evaluate an entry point before the vault is ready: plugin modules
    // are permitted to begin authentication during their module initialization.
    try { delete _require.cache[_require.resolve(entryPath)]; } catch { /* ignore */ }
    activatePlugin(record, _require(entryPath), api, host);
  } catch (err) {
    record.status = 'disabled';
    record.reason = `load failed: ${err.message}`;
    log(`[plugin:${record.id}] load failed: ${err.message}`);
  }
}

/**
 * Bridge a plugin's exported `pluginTools` map into Orbit's MCP tool registry
 * via host.registerPluginTool() (#2064). Each tool is registered inside its
 * own try/catch — a single malformed tool def is logged and skipped, never
 * crashing the loader or blocking sibling tools.
 *
 * @param {string} id    Plugin id.
 * @param {*}      mod    The loaded plugin module.
 * @param {object} host   Loader host — may carry registerPluginTool.
 */
function registerPluginTools(id, mod, host) {
  const pluginTools = mod && mod.pluginTools;
  if (!pluginTools || typeof pluginTools !== 'object') return;
  if (typeof host.registerPluginTool !== 'function') {
    pluginLog(id, 'exports pluginTools but no MCP bridge is available — skipping');
    return;
  }
  for (const [toolName, toolDef] of Object.entries(pluginTools)) {
    // #8050 — panel-only tools back the plugin's own panel/pages through the
    // localhost call-tool route and are never offered to agents over MCP.
    if (toolDef && toolDef.panelOnly === true) {
      pluginLog(id, `panel-only tool (not on MCP): ${toolName}`);
      continue;
    }
    try {
      host.registerPluginTool(toolDef);
      pluginLog(id, `registered MCP tool: ${toolName}`);
    } catch (err) {
      pluginLog(id, `failed to register MCP tool '${toolName}': ${err.message}`);
    }
  }
}

/**
 * Validate, load, and activate a single plugin directory. Never throws.
 * Returns true when an async vault-gated activation was scheduled.
 */
function loadPlugin(dir, host, deps) {
  const manifestPath = join(dir, 'manifest.json');

  // ── Parse manifest ────────────────────────────────────────────────
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    log(`skipping '${dir}' — manifest.json missing or invalid JSON: ${err.message}`);
    return false;
  }

  // ── Validate manifest schema ──────────────────────────────────────
  const missing = REQUIRED_MANIFEST_FIELDS.filter(
    f => manifest[f] === undefined || manifest[f] === null);
  if (missing.length > 0) {
    log(`skipping '${dir}' — manifest missing required field(s): ${missing.join(', ')}`);
    return false;
  }
  if (!Array.isArray(manifest.permissions)) {
    log(`skipping '${dir}' — manifest 'permissions' must be an array`);
    return false;
  }
  if (!Array.isArray(manifest.config)) {
    log(`skipping '${dir}' — manifest 'config' must be an array`);
    return false;
  }

  const id = String(manifest.id);
  if (_plugins.has(id)) {
    log(`skipping '${dir}' — duplicate plugin id '${id}' (already loaded)`);
    return false;
  }

  const record = {
    id,
    name: String(manifest.name),
    version: String(manifest.version),
    status: 'loaded',
    reason: null,
    manifest,
    dir,
  };

  // ── Load + activate the entry point (crash-isolated) ──────────────
  const entryPath = join(dir, manifest.entry);
  if (!existsSync(entryPath)) {
    record.status = 'disabled';
    record.reason = `entry point not found: ${manifest.entry}`;
    log(`[plugin:${id}] load failed: ${record.reason}`);
    _plugins.set(id, record);
    return false;
  }

  _plugins.set(id, record);
  record.status = 'pending_vault';
  record.reason = 'waiting for vault';
  const waitForVault = deps.awaitVaultReady || awaitVaultReady;
  const readSecret = deps.getSecret || getSecret;
  void waitForVault({ reason: `plugin:${id} activation` }).then((vaultState) => {
    if (!vaultState?.ok) {
      record.status = 'disabled';
      record.reason = vaultNotReadyReason(vaultState);
      pluginLog(id, `skipped — ${record.reason}`);
      return;
    }
    try {
      // #2120 — defer this vault-backed preference along with activation so no
      // plugin-related secret read can race vault initialization.
      const flag = readSecret(`orbit-plugins.${id}.enabled`);
      if (flag !== null && flag !== undefined && String(flag) !== 'true') {
        record.status = 'disabled';
        record.reason = disabledByFlagReason();
        log(`[plugin:${id}] skipped — ${record.reason}`);
        return;
      }
      requireAndActivatePlugin(record, entryPath, createPluginAPI(id, host, record.manifest), host);
    } catch (err) {
      record.status = 'disabled';
      record.reason = `load failed: ${err.message}`;
      log(`[plugin:${id}] load failed: ${err.message}`);
    }
  }).finally(() => {
    if (typeof deps.onActivationDone === 'function') deps.onActivationDone(id);
  });
  return true;
}

function serializePlugin(p) {
  const out = { id: p.id, name: p.name, version: p.version, status: p.status };
  if (p.reason) out.reason = p.reason;
  if (p.status === 'missing') out.missing = true;
  if (p.restored) out.restored = true;
  return out;
}

/**
 * Register the plugin HTTP surface on the Express app:
 *   - GET /api/plugins         — loaded/disabled plugin list
 *   - GET /api/plugins/panels  — sidebar panel descriptors
 *   - static /plugins/:id/*    — serves each panel plugin's directory
 */
export function pluginToolOriginAllowed(req) {
  const origin = req.get?.('origin') ?? req.headers?.origin;
  if (origin !== undefined && origin !== null) {
    if (typeof origin !== 'string') return false;
    try {
      const parsed = new URL(origin);
      const requestHost = req.get?.('host') ?? req.headers?.host;
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin ||
          typeof requestHost !== 'string') return false;
      const hostUrl = new URL(`${parsed.protocol}//${requestHost}`);
      return hostUrl.host === parsed.host && hostUrl.pathname === '/';
    } catch { return false; }
  }
  const site = req.get?.('sec-fetch-site') ?? req.headers?.['sec-fetch-site'];
  return typeof site !== 'string' || site.toLowerCase() !== 'cross-site';
}

function requirePluginToolSameOrigin(req, res, next) {
  if (!pluginToolOriginAllowed(req)) return res.status(403).json({ error: 'Cross-origin plugin tool request denied' });
  return next();
}

// #8119 — optional manifest panel.iconImage: an image file inside the plugin
// folder, served by the plugin's /plugins/<id>/ static mount. Anything that is
// absolute, a URL, escapes the plugin directory, is not an image type, or does
// not exist is ignored (the dashboard then falls back to panel.icon).
const PANEL_ICON_IMAGE_EXT = /\.(png|svg|jpe?g|gif|webp)$/i;
export function panelIconImageUrl(pluginId, pluginDir, panel) {
  const raw = panel && typeof panel.iconImage === 'string' ? panel.iconImage.trim() : '';
  if (!raw || !pluginDir || !PANEL_ICON_IMAGE_EXT.test(raw)) return null;
  if (isAbsolute(raw) || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) return null;
  const base = resolvePath(pluginDir);
  const target = resolvePath(base, raw);
  const rel = relativePath(base, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  try { if (!statSync(target).isFile()) return null; } catch { return null; }
  return `/plugins/${encodeURIComponent(pluginId)}/${rel.split(sep).map(encodeURIComponent).join('/')}`;
}

function registerPluginRoutes(host) {
  const { app } = host;
  // requireLocalhost may be absent in tests — fall back to a pass-through.
  const guard = typeof host.requireLocalhost === 'function'
    ? host.requireLocalhost
    : (_req, _res, next) => next();

  // Static directory mounts for plugins that declare a panel. No sandbox
  // restrictions are imposed here — Prompt 5 owns the panel<->host postMessage
  // bridge and must not be blocked by anything set up at this layer.
  for (const p of _plugins.values()) {
    if (p.status === 'disabled' || p.status === 'missing' || !p.manifest?.panel) continue;
    try {
      app.use(`/plugins/${p.id}`, guard, express.static(p.dir));
    } catch (err) {
      log(`[plugin:${p.id}] failed to mount panel static route: ${err.message}`);
    }
  }

  // More specific route registered before the bare /api/plugins route.
  app.get('/api/plugins/panels', guard, (_req, res) => {
    const panels = [];
    for (const p of _plugins.values()) {
      if (p.status !== 'loaded' || !p.manifest.panel) continue;
      const panel = p.manifest.panel;
      const page = panel.page || panel.entry || 'panel.html';
      panels.push({
        id: p.id,
        icon: panel.icon || 'extension',
        iconImage: panelIconImageUrl(p.id, p.dir, panel),
        tooltip: panel.tooltip || p.name,
        position: panel.position || 'bottom',
        url: panel.url || `/plugins/${p.id}/${page}`,
      });
    }
    res.json(panels);
  });

  app.get('/api/plugins/warnings', guard, (_req, res) => {
    res.json({ warnings: getPluginWarnings() });
  });

  app.get('/api/plugins', guard, (_req, res) => {
    res.json([..._plugins.values()].map(serializePlugin));
  });

  // #2116 — generic per-plugin tool dispatch. Backs the postMessage bridge's
  // plugin:callTool message. A plugin can ONLY reach the tools it declared in
  // its own pluginTools map — never an arbitrary Orbit MCP tool. Localhost
  // gated like every other plugin route.
  app.post('/api/plugins/:pluginId/call-tool', guard, requirePluginToolSameOrigin, express.json(), async (req, res) => {
    const { pluginId } = req.params;
    const { tool, args } = req.body || {};
    const p = _plugins.get(String(pluginId));
    if (!p || p.status !== 'loaded') {
      return res.status(404).json({ error: `Plugin '${pluginId}' not loaded` });
    }
    const tools = p.pluginTools || {};
    const def = tool && tools[tool];
    if (!def || typeof def.handler !== 'function') {
      return res.status(404).json({ error: `Tool '${tool}' not found for plugin '${pluginId}'` });
    }
    try {
      const result = await def.handler(args || {});
      res.json({ ok: true, result });
    } catch (err) {
      log(`[plugin:${pluginId}] call-tool '${tool}' threw: ${err && err.message ? err.message : err}`);
      res.status(500).json({ error: err && err.message ? err.message : String(err) });
    }
  });

  // #2120 — enable/disable toggle. v1 is restart-scoped: this only flips the
  // `orbit-plugins.{id}.enabled` vault flag. The plugin is NOT unloaded or
  // reloaded at runtime — the flag takes effect on the next Orbit restart.
  // Localhost gated like every other plugin route.
  app.post('/api/plugins/:pluginId/toggle', guard, express.json(), async (req, res) => {
    const { pluginId } = req.params;
    const p = _plugins.get(String(pluginId));
    if (!p) {
      return res.status(404).json({ error: `Plugin '${pluginId}' not found` });
    }
    try {
      const service = `orbit-plugins.${pluginId}.enabled`;
      // Default: a plugin with no stored flag is considered enabled.
      const current = getSecret(service);
      const enabled = current === null || current === undefined
        ? true
        : String(current) === 'true';
      const next = !enabled;
      await setSecret(service, String(next), `Orbit Plugins — ${pluginId} enabled`, []);
      res.json({ id: pluginId, enabled: next });
    } catch (err) {
      log(`[plugin:${pluginId}] toggle failed: ${err && err.message ? err.message : err}`);
      res.status(500).json({ error: err && err.message ? err.message : String(err) });
    }
  });

  // #2116 — orbit-discord plugin panel API (ten endpoints).
  try {
    registerDiscordApiRoutes(host);
  } catch (err) {
    log(`failed to register discord plugin API routes: ${err.message}`);
  }
}

function surfaceMissingPlugins(presentIds, host, pluginsDir) {
  const missing = findMissingPreviouslyActivePlugins(_orbitHome, presentIds);
  for (const rec of missing) {
    const id = String(rec.id);
    const name = rec.name || id;
    if (!_plugins.has(id)) {
      _plugins.set(id, {
        id,
        name,
        version: rec.version || 'unknown',
        status: 'missing',
        reason: missingDirectoryReason(id),
        manifest: { permissions: [], config: [], panel: null },
        dir: join(pluginsDir, id),
      });
    }
    pushWarning({
      id,
      name,
      kind: 'missing',
      message: `previously-active plugin '${id}' (${name}) is missing — its directory is gone`,
    }, host);
  }
  return missing;
}

/**
 * Entry point — called once during server (createApp) initialization.
 * Creates ~/.orbit/plugins/, seeds bundled first-party plugins when absent,
 * scans, loads every plugin, and registers the plugin HTTP surface.
 * Guaranteed not to throw. Never deletes ~/.orbit/plugins.
 *
 * @param {object} host
 * @param {import('express').Express} host.app   Express app.
 * @param {object} host.config                   Orbit config (has .projects).
 * @param {function} host.broadcastEvent         Typed-event broadcaster.
 * @param {function} [host.requireLocalhost]     Localhost guard middleware.
 * @param {function} [host.registerPluginTool]   MCP tool registrar (#2064).
 */
export function initPluginLoader(host, deps = {}) {
  if (!host || !host.app) {
    log('initPluginLoader called without an Express app — skipping');
    return { loaded: 0, disabled: 0 };
  }

  _orbitHome = deps.orbitHome || orbitDir;
  log('queue read-back v2 available');
  const pluginsDir = join(_orbitHome, 'plugins');
  const backupsRoot = join(_orbitHome, 'backups');

  beginPluginActivationWindow();
  let pendingActivations = 0;
  const onActivationDone = () => {
    pendingActivations = Math.max(0, pendingActivations - 1);
    if (pendingActivations === 0) finishPluginActivationWindow();
  };

  // The plugins directory must always exist after loader init.
  try {
    if (!existsSync(pluginsDir)) {
      mkdirSync(pluginsDir, { recursive: true });
      log(`created plugins directory: ${pluginsDir}`);
    }
  } catch (err) {
    log(`failed to create plugins directory '${pluginsDir}': ${err.message}`);
  }

  const presentBeforeSeed = listPresentPluginIds(pluginsDir);
  const missingBeforeSeed = findMissingPreviouslyActivePlugins(_orbitHome, presentBeforeSeed);

  const seeded = seedFirstPartyPlugins({
    pluginsDir,
    bundledDir: deps.bundledDir,
    log,
  });

  // #6503 — a plugin installed by an older build keeps that build's code until
  // something rewrites it. Refresh installs whose manifest version no longer
  // matches the bundled one so shipped fixes actually reach them. Data files are
  // never part of this copy.
  try {
    refreshFirstPartyPlugins({ pluginsDir, bundledDir: deps.bundledDir, log });
  } catch (err) {
    log(`first-party plugin refresh failed: ${err.message}`);
  }

  for (const id of seeded) {
    try {
      restoreLatestPluginData({
        pluginId: id,
        destDir: join(pluginsDir, id),
        backupsRoot,
        log,
      });
    } catch (err) {
      log(`data restore for '${id}' failed: ${err.message}`);
    }
  }

  for (const rec of missingBeforeSeed) {
    if (!seeded.includes(rec.id)) continue;
    const name = rec.name || rec.id;
    pushWarning({
      id: rec.id,
      name,
      kind: 'restored',
      message: `previously-active plugin '${rec.id}' (${name}) was missing and has been restored from the bundled copy`,
    }, host);
  }

  // Scan for plugin subdirectories.
  let entries = [];
  try {
    entries = readdirSync(pluginsDir);
  } catch (err) {
    log(`failed to scan plugins directory: ${err.message}`);
    entries = [];
  }

  for (const name of entries) {
    const dir = join(pluginsDir, name);
    let isDir = false;
    try { isDir = statSync(dir).isDirectory(); } catch { isDir = false; }
    if (!isDir) continue;
    try {
      const scheduled = loadPlugin(dir, host, {
        awaitVaultReady: deps.awaitVaultReady,
        getSecret: deps.getSecret,
        onActivationDone,
      });
      if (scheduled) pendingActivations += 1;
    } catch (err) {
      // Defensive — loadPlugin already isolates failures, but never let a
      // surprise throw escape into server startup.
      log(`unexpected error loading '${dir}': ${err.message}`);
    }
  }

  for (const rec of missingBeforeSeed) {
    const live = _plugins.get(rec.id);
    if (live && seeded.includes(rec.id)) live.restored = true;
  }

  surfaceMissingPlugins(listPresentPluginIds(pluginsDir), host, pluginsDir);

  try {
    backupPluginData({
      pluginsDir,
      backupsRoot,
      log,
    });
  } catch (err) {
    log(`plugin data backup failed: ${err.message}`);
  }

  try {
    registerPluginRoutes(host);
  } catch (err) {
    log(`failed to register plugin routes: ${err.message}`);
  }

  if (pendingActivations === 0) finishPluginActivationWindow();

  const loaded = [..._plugins.values()].filter(p => p.status === 'loaded').length;
  const disabled = [..._plugins.values()].filter(p => p.status === 'disabled').length;
  const missing = [..._plugins.values()].filter(p => p.status === 'missing').length;
  log(`init complete — ${loaded} loaded, ${disabled} disabled, ${missing} missing`);
  return { loaded, disabled, missing, seeded, warnings: getPluginWarnings() };
}

/** Inspection helper — current plugin records. */
export function getLoadedPlugins() {
  return [..._plugins.values()];
}

export function resetPluginLoaderForTests() {
  _plugins.clear();
  _bootWarnings.length = 0;
  _orbitHome = orbitDir;
  finishPluginActivationWindow();
}

export { PLUGINS_DIR };

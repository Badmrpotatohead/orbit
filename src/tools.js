import { matchingProjects, projectLedgerKey } from './project-identity.js';
import { guardedFetch } from './web-fetch-guard.js';
import { retiredProvisionalNumberOverrideError } from './prompt-number-options.js';
import { mergePromptEffortOverride } from './prompt-routing-plan.js';
import { normalizeQueueRoutingRequest } from './model-routing-truth.js';
import { APOLLO_AGENT_TOOL_DEFS } from './apollo/agent-tool-defs.js';
// ============================================================
// Orbit — Shared Tool Definitions + Local Executor
// ============================================================
// Used by:
//   chat.js   — in-chat tool calling (AI can call Orbit tools)
//   server.js — MCP tool registration (external clients)
//
// Keeps tool schemas and execution logic in one place so both
// code paths are always in sync.

import { join, extname, basename, resolve, dirname } from 'node:path';
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, copyFileSync, existsSync, appendFileSync, lstatSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execSync, spawnSync } from './instrumented-child-process.js';
import { orbitDir } from './paths.js';
import { evaluateBlockedRowCancellation } from './quarantined-row-recovery.js';
import { localServiceUrl } from './local-origin.js';
import { maskDeployEnvList } from './vault-boundary.js';
import { resolveOrbitPort } from './orbit-port.js';
import { saveConfig, resolveCanonicalProjectsRoot } from './config.js';
import { log, logMcpOp } from './logger.js';
import { isProtectedSourcePath } from './protected-paths.js';
import { getHandoffContextError, isHandoffContextName, parseAuditSlugOnlyName } from './context-tool-paths.js';
import { DANCEOS_TOOL_DEFS, DANCEOS_TOOL_SPECS, executeDanceosTool } from './danceos.js';
import { createRegisteredProject } from './project-scaffold.js';
import { ensureProjectOrbitMcpAccess } from './orbit-session-bootstrap-runtime.js';
import { resolveStash } from './tools/stash-resolver.js';
import {
  cancelCoordinatorCascade,
  getById as getQueueRowById,
  getPromptRowByProjectNumber,
  markCancelledByUser as queueMarkCancelledByUser,
  registerCompletionRecord as queueRegisterCompletionRecord,
} from './queue.js';
import { registerDiaryRun, registerExternalDiaryRun, resolveDiaryQueueOptions, spliceDiaryInstruction } from './diary-registration.js';
import { APOLLO_MODEL_FACING_TOOL_NAMES, buildApolloTurnToolDefinitions } from './apollo/apollo-tool-schema.js';
import { readApolloReference } from './apollo/reference-library.js';
import { fileURLToPath } from 'node:url';
import { getCompletionArchivePath } from './completion-log.js';
import { protectedWrite } from './protected-write.js';
import {
  MCP_READ_EXTRA_FOLDERS_KEY,
  readContainedDirectorySync,
  resolveReadAllowedRoots,
  statContainedReadPathSync,
  withContainedReadFileSync,
} from './mcp-workspace-roots.js';
import {
  buildProjectionNoteLookup,
  getCompletionArchiveNotesMap,
  resolveCompletionSummary,
} from './completion-summary-resolver.js';
import { registerServerConfigEntry, unregisterServerConfigEntry } from './server-config.js';
import { getDiscordDestructiveArgumentError } from './discord-destructive-validation.js';
import { bootstrapProjectFromGit } from './git-bootstrap.js';
import { applyPromptNumberToContent } from './prompt-numbering.js';
import { endSessionWorktree, provisionSessionWorktree } from './session-worktree-isolation.js';
import { rearmCanonicalDependencyIntegrityMonitor } from './canonical-dependency-integrity.js';

// ── Integration config key aliases (camelCase canonical, snake_case deprecated) ──
const INTEGRATION_KEY_ALIASES = {
  vercelProjectId:      'vercel_project_id',
  railwayProjectId:     'railway_project_id',
  railwayEnvironmentId: 'railway_environment_id',
  railwayServiceId:     'railway_service_id',
};

const GIT_OUTPUT_LIMIT_BYTES = 50 * 1024;
const RAILWAY_TOOL_ID_RE = /^[A-Za-z0-9_-]{3,128}$/;
const RAILWAY_TOOL_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const COMPLETION_TOOL_MAX_ENTRIES = 500;
const COMPLETION_TOOL_MAX_RESULT_CHARS = 10_000;
const COMPLETION_TOOL_RESULT_BUDGET = Math.floor(COMPLETION_TOOL_MAX_RESULT_CHARS * 0.9);

function trimCompletionToolText(value, limit) {
  if (typeof value !== 'string' || !Number.isFinite(limit) || value.length <= limit) {
    return { value, truncated: false };
  }
  return { value: limit === 0 ? undefined : `${value.slice(0, limit)}…`, truncated: true };
}

function compactCompletionTerminalReason(reason) {
  if (!reason || typeof reason !== 'object') return null;
  const evidence = reason.evidence && typeof reason.evidence === 'object' ? reason.evidence : {};
  const publish = evidence.publish && typeof evidence.publish === 'object' ? evidence.publish : {};
  const authoritativePublication = evidence.authoritativePublication && typeof evidence.authoritativePublication === 'object'
    ? evidence.authoritativePublication
    : {};
  const integrationMethod = evidence.integrationMethod
    ?? evidence.integration_method
    ?? publish.integrationMethod
    ?? publish.integration_method
    ?? authoritativePublication.integrationMethod
    ?? authoritativePublication.integration_method
    ?? null;
  return {
    state: reason.state ?? null,
    headline: typeof reason.headline === 'string' ? reason.headline.slice(0, 300) : (reason.headline ?? null),
    evidence: {
      commit: evidence.commit ?? evidence.integratedCommit ?? evidence.implementationCommit ?? null,
      shortHash: evidence.shortHash ?? null,
      integrationMethod,
    },
  };
}

/**
 * Keep the Apollo completion tool useful at the transport boundary. Projection
 * entries contain UI and git-forensics data that belongs to the dashboard or to
 * orbit_get_completion_full, not to a list response.
 */
export function compactCompletionEntryForTool(entry, { textLimit = Infinity } = {}) {
  const notes = trimCompletionToolText(entry?.notes, textLimit);
  const reportSummary = trimCompletionToolText(entry?.reportSummary, textLimit);
  return {
    number: entry?.number ?? null,
    description: entry?.description ?? null,
    status: entry?.status ?? null,
    finalState: entry?.finalState ?? null,
    commit: entry?.commit ?? null,
    commitDisplay: {
      state: entry?.commitDisplay?.state ?? null,
    },
    date: entry?.date ?? null,
    reportSummary: reportSummary.value ?? null,
    flags: Array.isArray(entry?.flags) ? entry.flags : [],
    notes: notes.value ?? null,
    notesTruncated: entry?.notesTruncated === true || notes.truncated || reportSummary.truncated,
    terminalReason: compactCompletionTerminalReason(entry?.terminalReason),
  };
}

export function fitCompletionEntriesForTool(entries, { metadata = {} } = {}) {
  const source = Array.isArray(entries) ? entries : [];
  const measure = (list) => JSON.stringify({ ...metadata, entries: list }).length;
  const levels = [Infinity, 600, 300, 120, 0];
  for (const textLimit of levels) {
    const compact = source.map(entry => compactCompletionEntryForTool(entry, { textLimit }));
    if (measure(compact) <= COMPLETION_TOOL_RESULT_BUDGET) {
      return { entries: compact, notesLimit: textLimit, dropped: 0 };
    }
  }

  // Keep at least one identity-bearing entry; orbit_get_completion_full is the
  // deep single-entry path.
  const compact = source.map(entry => compactCompletionEntryForTool(entry, { textLimit: 0 }));
  let dropped = 0;
  while (compact.length > 1 && measure(compact) > COMPLETION_TOOL_RESULT_BUDGET) {
    compact.pop();
    dropped += 1;
  }
  return { entries: compact, notesLimit: 0, dropped };
}

function validateRailwayToolIds(args, fields) {
  for (const field of fields) {
    const value = args?.[field];
    if (typeof value !== 'string' || !value.trim()) {
      return `"${field}" is required and must be a non-empty string.`;
    }
    if (value !== value.trim() || !RAILWAY_TOOL_ID_RE.test(value)) {
      return `"${field}" is not a valid Railway ID.`;
    }
  }
  return null;
}

function validateRailwayToolEnvName(value, field = 'key') {
  if (typeof value !== 'string' || !value.trim()) {
    return `"${field}" is required and must be a non-empty string.`;
  }
  if (value !== value.trim() || !RAILWAY_TOOL_ENV_NAME_RE.test(value)) {
    return `"${field}" must be a valid environment variable name.`;
  }
  return null;
}

function validateRailwayToolValue(value, field = 'value') {
  if (value === undefined || value === null) {
    return `"${field}" is required.`;
  }
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    return `"${field}" must be a string, number, or boolean.`;
  }
  return null;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function validateRailwayToolEnvMap(envMap) {
  if (!envMap || typeof envMap !== 'object' || Array.isArray(envMap)) {
    return '"envMap" is required and must be an object.';
  }
  if (!Object.keys(envMap).length) {
    return '"envMap" must contain at least one environment variable.';
  }
  for (const [key, value] of Object.entries(envMap)) {
    const keyError = validateRailwayToolEnvName(key);
    if (keyError) return keyError;
    const valueError = validateRailwayToolValue(value, key);
    if (valueError) return valueError;
  }
  return null;
}

/** Read an integration key from project config, accepting both camelCase and snake_case alias. */
export function resolveIntegrationKey(project, camelKey, projectSlug) {
  if (project[camelKey] !== undefined) return project[camelKey];
  const snakeKey = INTEGRATION_KEY_ALIASES[camelKey];
  if (snakeKey && project[snakeKey] !== undefined) {
    log(`[config] Project '${projectSlug}' has deprecated key '${snakeKey}' — use '${camelKey}' instead`);
    return project[snakeKey];
  }
  if (camelKey.startsWith('railway') && project.railway && typeof project.railway === 'object') {
    const subKey = camelKey.slice(7);
    const nestedCamelKey = subKey.charAt(0).toLowerCase() + subKey.slice(1);
    if (project.railway[nestedCamelKey] !== undefined) return project.railway[nestedCamelKey];
    const nestedSnakeKey = snakeKey ? snakeKey.slice(8) : undefined;
    if (nestedSnakeKey && project.railway[nestedSnakeKey] !== undefined) return project.railway[nestedSnakeKey];
  }
  if (camelKey.startsWith('vercel') && project.vercel && typeof project.vercel === 'object') {
    const subKey = camelKey.slice(6);
    const nestedCamelKey = subKey.charAt(0).toLowerCase() + subKey.slice(1);
    if (project.vercel[nestedCamelKey] !== undefined) return project.vercel[nestedCamelKey];
    const nestedSnakeKey = snakeKey ? snakeKey.slice(7) : undefined;
    if (nestedSnakeKey && project.vercel[nestedSnakeKey] !== undefined) return project.vercel[nestedSnakeKey];
  }
  return undefined;
}

// ── Pending chat approval gate (in-memory, lost on restart by design) ──
export const pendingApprovals = new Map();

// ── Config bypass detection (#1406) ──────────────────────────────────────────
let _configBypassCount = 0;
const _configBypassWarnedKeys = new Set(); // rate-limit: one log entry per tool+path per process lifetime

export function getConfigBypassCount() { return _configBypassCount; }

function _isConfigBypassPath(resolvedPath) {
  const norm = resolvedPath.replace(/\\/g, '/').toLowerCase();
  const configNorm = resolve(join(orbitDir, 'config.json')).replace(/\\/g, '/').toLowerCase();
  const vaultNorm  = resolve(join(orbitDir, 'vault')).replace(/\\/g, '/').toLowerCase();
  if (norm === configNorm) return 'config';
  if (norm === vaultNorm || norm.startsWith(vaultNorm + '/')) return 'vault';
  return null;
}

function _handleConfigBypass(resolvedPath, toolName, bypassType) {
  _configBypassCount++;
  const warnKey = `${toolName}:${resolvedPath.replace(/\\/g, '/').toLowerCase()}`;
  if (!_configBypassWarnedKeys.has(warnKey)) {
    _configBypassWarnedKeys.add(warnKey);
    const alt = bypassType === 'config'
      ? 'orbit_get_project_settings / orbit_set_project_setting'
      : 'orbit_vault_get / orbit_vault_set';
    log(`[config-bypass] ${toolName} attempted on ${resolvedPath} — should use ${alt} instead`);
  }
  if (bypassType === 'config') {
    return `[config-bypass] ${resolvedPath} accessed directly.\n\nUse these instead:\n- Project settings → orbit_get_project_settings(project: "<slug>") / orbit_set_project_setting(project, key, value)\n- Vault entries → orbit_vault_get(service) / orbit_vault_set(service, value)\n- Tokens → managed by Orbit, do not edit directly\n\nDirect config edits bypass validation, atomic writes, and field name normalization (e.g. vercelProjectId vs vercel_project_id). Edits made this way may be overwritten by the next config save.`;
  }
  return `[config-bypass] ${resolvedPath} accessed directly.\n\nUse this instead:\n- orbit_vault_get(service) / orbit_vault_set(service, value)\n\nDirect vault file access bypasses Orbit's secret management. Edits made this way may be overwritten by the next vault save.`;
}

function _clipUtf8(text, limitBytes = GIT_OUTPUT_LIMIT_BYTES) {
  const raw = String(text ?? '');
  const buf = Buffer.from(raw, 'utf8');
  if (buf.length <= limitBytes) return { text: raw, truncated: false };
  return {
    text: `${buf.subarray(0, limitBytes).toString('utf8')}\n\n[truncated at 50KB]`,
    truncated: true,
  };
}

function _runGitReadOnly(projectPath, args, timeoutMs = 15_000) {
  return spawnSync('git', args, {
    cwd: resolve(projectPath),
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
}

function _gitErrorMessage(result, projectSlug, operation) {
  if (result?.error?.code === 'ENOENT' || /not found/i.test(result?.error?.message || '')) {
    return 'Git is not available on this system.';
  }
  const output = String(result?.stderr || result?.stdout || result?.error?.message || '').trim();
  if (/not a git repository/i.test(output)) {
    return `Project '${projectSlug}' is not a git repository.`;
  }
  if (/unknown revision|ambiguous argument/i.test(output)) {
    return `git ${operation} failed: ${output || 'unknown revision'}`;
  }
  if (output) return `git ${operation} failed: ${output}`;
  const code = result?.status ?? result?.error?.code ?? 'unknown';
  return `git ${operation} failed with exit code ${code}.`;
}

function _parseGitLogOneline(output) {
  return String(output || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = line.match(/^([0-9a-f]+)\s+(.*)$/i);
      if (!match) return { hash: '', message: line };
      return { hash: match[1], message: match[2] };
    });
}
import { buildStatusForProject, buildAllStatuses, formatStatusMarkdown, parseActiveOnly, parseCompletionEntries, parseCompletionEntriesAsync } from './parser.js';
import { _isSuppressed } from './completion-projection.js';
import { projectPromptNumberCorrectionState, canonicalizePromptNumberLabel } from './prompt-number-correction-ledger.js';
import { attachQueueStatusSnapshot } from './queue-status-snapshot.js';
import { listContextFiles, getContextFile, getAllContext, getGlobalContextFileResolved, listGlobalFilesWithSource, syncProjectCoreContextToDefaults } from './context.js';
import { updateCategorizedHandoff, updateProjectHandoffDefault, updateSharedHandoffDefault } from './handoff.js';
import { queuePrompt } from './prompt.js';
import { listActive as queueListActive, countActive as queueCountActive, getAll as queueGetAll, getById as queueGetById, updateStatus as queueUpdateStatus, resetToPending as queueResetToPending, enqueue as queueEnqueue, getDb as queueGetDb, reseatProjectPromptNumber as queueReseatProjectPromptNumber, resolveVerdict as queueResolveVerdict, statusForVerdict as queueStatusForVerdict } from './queue.js';
import { searchProjectFindings } from './project-findings.js';
import { resolveCodeSearchScope } from './memtrace-search-scope.js';
import { parseDecisionsPayload, rankDecisionsByQuery } from './memtrace-cortex.js';
import { executeHostSensitiveReadTool, HOST_SENSITIVE_READ_TOOL_DEFINITIONS } from './mcp-host-read-tools.js';
import { listSecrets, getSecret, getSecretStatus, isVaultInitialized } from './vault.js';
import { orbitVaultSearch, orbitVaultSet } from './vault-mcp.js';
import { detectServices, getServiceConfig, getServiceUrl } from './mcp-registry.js';
import {
  startServer as startManagedServer,
  stopServer as stopManagedServer,
  getServerStatuses,
  getServerLogs,
  augmentServerStatus,
} from './servers.js';

function vaultStatusError(statusResult) {
  const status = statusResult?.status;
  if (status === 'disabled') {
    return { error: true, code: 'VAULT_DISABLED', message: 'Key exists but is disabled.' };
  }
  if (status === 'wrong_project_scope') {
    return { error: true, code: 'VAULT_WRONG_SCOPE', message: 'Key exists in a different project scope.' };
  }
  return { error: true, code: 'VAULT_NOT_FOUND', message: 'Key not found.' };
}

function resolveVaultAliasStatus(services) {
  let wrongScope = null;
  for (const service of services) {
    const result = getSecretStatus(service);
    if (result.status === 'ok') return { status: 'ok', value: result.value, service };
    if (result.status === 'disabled') return { status: 'disabled', service };
    if (result.status === 'wrong_project_scope' && !wrongScope) wrongScope = { status: 'wrong_project_scope', service };
  }
  return wrongScope || { status: 'not_found', service: services[0] };
}

function integrationVaultError(provider, statusResult, fallbackHint) {
  if (statusResult?.status === 'disabled') {
    return {
      error: `${provider} key exists but is disabled in the vault`,
      code: 'VAULT_DISABLED',
      hint: 'Enable the key in Orbit Vault',
    };
  }
  if (statusResult?.status === 'wrong_project_scope') {
    return {
      error: `${provider} key exists in a different project scope`,
      code: 'VAULT_WRONG_SCOPE',
      hint: 'Add or move the key to the current vault scope',
    };
  }
  return { error: `${provider} not configured`, code: 'VAULT_NOT_FOUND', hint: fallbackHint };
}

// ── Tool definitions (neutral format) ────────────────────────
// inputSchema = JSON Schema object (same as MCP inputSchema)

export const ORBIT_TOOL_DEFS = [
  ...APOLLO_AGENT_TOOL_DEFS,
  // ── Discovery + dispatch ──────────────────────────────────────────────────
  // Apollo loads a CORE tool set every turn (src/config/tools.js) and reaches
  // everything else through these two. Shipping all ~143 schemas on every request
  // costs ~18.1k tokens vs ~2.7k for the core — paid per turn, since tools render
  // at position 0. These give full parity without that bill.
  //
  // orbit_call_tool intentionally reaches tools outside Apollo's always-loaded set:
  // Apollo is meant to do anything an MCP chat can do, and the mutating tools keep
  // the same gates a chat gets (queued work stages as pending_approval; destructive
  // git/vault operations carry their own confirmations).
  {
    name: 'orbit_find_tool',
    description: 'Look up Orbit tools by keyword and get their full input schemas. Use this when you need a capability that is not already in your loaded tool list — search first, then call it with orbit_call_tool. Example: orbit_find_tool({query: "vercel deploy"}).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords to match against tool names and descriptions, e.g. "deploy", "sentry", "git commit".' },
        limit: { type: 'number', description: 'Max tools to return (default 8, max 25).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'orbit_call_tool',
    description: 'Invoke any Orbit tool by name, including tools not in your loaded list. Look the tool up with orbit_find_tool first so you pass the right arguments. Example: orbit_call_tool({name: "orbit_vercel_status", args: {project: "orbit"}}).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exact tool name, e.g. "orbit_vercel_status".' },
        args: { type: 'object', description: 'Arguments object for that tool, matching the schema from orbit_find_tool.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'orbit_status',
    description: 'Get the current Claude Code session status. Pass "project" to get one project, or omit for all projects. Returns: current prompt, last completed, code_status (working/idle/stale/waiting), prompts count.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project slug (optional). Omit for all projects.' } }, required: [] },
  },
  {
    name: 'orbit_debug_oauth',
    description: 'Diagnose OAuth JWT validation. Signs a test JWT using the vault oauth-jwt-secret and POSTs to /mcp-v2 with bypass disabled, returning a PASS/FAIL/SECRET_MISSING verdict with aud, iss, and rejection details.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'orbit_list_projects',
    description: 'List projects or filter the full registry by display name, current slug or former slug. Multiple matches are returned for disambiguation.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Case-insensitive name or slug filter.' } }, required: [] },
  },
  {
    name: 'orbit_create_project',
    description: 'Create and register a new Orbit project: scaffolds context files, bootstraps QA, and reports Git setup from registration settlement (including state and failure reason, or pending if still running). Do not run git init when the result is pending.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Project identifier, lowercase, no spaces (e.g. "qubic").' },
        name: { type: 'string', description: 'Display name (e.g. "Qubic").' },
        path: { type: 'string', description: 'Absolute path for the project directory. If omitted, auto-creates under Orbit\'s configured projects root.' },
      },
      required: ['slug', 'name'],
    },
  },
  {
    name: 'orbit_status_markdown',
    description: 'Get session status formatted as readable markdown. Pass "project" for one, omit for all.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project slug (optional).' } }, required: [] },
  },
  {
    name: 'orbit_get_context',
    description: 'Get all context for a project: merged global context + project-specific context files. Returns a single markdown document.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project slug (required).' } }, required: ['project'] },
  },
  {
    name: 'orbit_get_context_file',
    description: 'Get a single context file by name, including subdirectory paths. Checks project context first, then global context. Use orbit_list_context to see available files.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project slug.' }, name: { type: 'string', description: 'File name without .md extension; subdirectories allowed (e.g. "audits/audit-2277-depends-on").' } }, required: ['project', 'name'] },
  },
  {
    name: 'orbit_read_reference',
    description: 'Read an indexed reference document or section. Use section="?" to list headings; omit section for the full document.',
    inputSchema: { type: 'object', properties: {
      id: { type: 'string', description: 'Exact reference index ID.' },
      section: { type: 'string', description: 'Exact heading, or ? to list headings.' },
      project: { type: 'string', description: 'Selected project slug for project references.' },
      conversationId: { type: 'string', description: 'Required for pinned conversation context IDs.' },
    }, required: ['id'] },
  },
  {
    name: 'orbit_list_context',
    description: 'List available context files. If "project" given, lists project + global files. Optional subdirectory/prefix filters narrow the listing, and recursive=true includes nested files.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug (optional).' },
        subdirectory: { type: 'string', description: 'Optional context subdirectory to list, e.g. "audits".' },
        prefix: { type: 'string', description: 'Alias for subdirectory, kept for compatibility with older clients.' },
        recursive: { type: 'boolean', description: 'If true, list all markdown files under the selected directory tree.' },
      },
      required: [],
    },
  },
  {
    name: 'orbit_get_completions',
    description: "Get prompt completion entries from the project's completion projection. Returns compact structured entries (newest first) with number, description, status/finalState, commit, commitDisplay state, date, reportSummary, flags, terminalReason summary, notes, and notesTruncated. Returns up to 500 entries; search results are capped by count. Use 'number' for one compact entry, or orbit_get_completion_full for untruncated single-entry details.",
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project slug.' }, count: { type: 'number', description: 'Max entries to return. Default 20. Pass 9999 for all (capped at 500). Ignored when "number" is provided.' }, number: { type: ['string', 'number'], description: 'If provided, return only the entry matching this prompt number (e.g. 150, "150a"). Triggers full-scan of entire log and all archives.' }, search: { type: 'string', description: 'Full-text search string. If provided, scans ALL entries across the entire log and archives, returning matches up to count.' } }, required: ['project'] },
  },
  {
    name: 'orbit_bootstrap_from_git',
    description: 'Deterministically parse a registered project\'s git history into visibly derived history entries. Run with dryRun=true first to inspect native, foreign, excluded-auto, and unparseable counts; large repos require the returned token for the write. mode="history" imports any repo\'s recent commits into Orbit\'s record without touching prompt numbers.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Registered project slug.' },
        dryRun: { type: 'boolean', description: 'When true, persist only an attestation token and do not import entries or change the counter.' },
        dryRunToken: { type: 'string', description: 'Token returned by dryRun. Required for non-dry execution above the configured commit threshold.' },
        mode: { type: 'string', enum: ['convention', 'history'], description: 'history imports an ordinary repo\'s recent commits (no prompt numbers touched); convention is the default.' },
        maxCommits: { type: 'number', description: 'History mode: newest commits to read (default 2000).' },
        sinceDays: { type: 'number', description: 'History mode: only commits from the last N days.' },
      },
      required: ['project', 'dryRun'],
    },
  },
  {
    name: 'orbit_register_completion',
    description: 'Register an external or commitless terminal completion in queue.db. A shipped registration requires a project commit whose exact subject tag agrees with prompt_label. For a fix that only has a pull request, pass pr_number with the PR merge commit as commit_hash; omit prompt_label to have the next number assigned.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Registered project slug.' },
        prompt_label: { type: 'string', description: 'Requested prompt label, e.g. "567" or "567a". Omit together with pr_number to have the next number assigned.' },
        status: { type: 'string', description: 'Terminal status. "shipped" requires commit_hash.' },
        summary: { type: 'string', description: 'Required completion summary.' },
        commit_hash: { type: 'string', description: 'Required when status is shipped. With pr_number: the PR merge commit.' },
        pr_number: { type: 'number', description: 'For a fix that only has a pull request: the PR number its merge commit names.' },
        queue_row_id: { type: 'number', description: 'Optional stable queue row identity.' },
        launch_attempt_id: { type: 'string', description: 'Required for live run delivery: exact current launch attempt.' },
        run_token: { type: 'string', description: 'Required for live run delivery: exact run token from the delivery identity.' },
        report_text: { type: 'string', description: 'Full final report. Delivery ends the live turn; no project mutations afterwards.' },
        notes: { type: 'string', description: 'Optional completion notes.' },
      },
      required: ['project', 'status', 'summary'],
    },
  },
  {
    name: 'orbit_register_diary',
    description: 'Register an append-only run diary for terminal work outside the Orbit queue and return the complete agent instruction block.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Registered project slug.' },
        run_id: { type: 'string', description: 'Path-safe external run ID.' },
        diary_path: { type: 'string', description: 'Project-relative fallback used only when the project has no diary.path or diaryPath setting.' },
      },
      required: ['project', 'run_id'],
    },
  },
  {
    name: 'orbit_start_worktree_session',
    description: 'Diagnostic/recovery tool for explicitly starting an isolated external-agent worktree. Ordinary first-party repository writes are routed transparently.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Registered project slug.' }, session_id: { type: 'string', description: 'Optional stable caller session ID.' } }, required: ['project'] },
  },
  {
    name: 'orbit_end_worktree_session',
    description: 'Diagnostic/recovery tool for ending an isolated external-agent worktree, parking uncommitted work under refs/salvage before cleanup.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Registered project slug.' }, session_id: { type: 'string', description: 'Session ID returned by the start call.' } }, required: ['project', 'session_id'] },
  },
  {
    name: 'orbit_rearm_dependency_guard',
    description: 'Explicitly re-verify every declared canonical dependency and re-arm a tripped dependency guard without restarting Orbit. This never installs or repairs packages and refuses to re-arm unless the full package verification succeeds.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Registered project slug.' }, confirm: { type: 'boolean', description: 'Must be true to confirm this operator-initiated re-verification.' } }, required: ['project', 'confirm'] },
  },
  {
    name: 'orbit_get_completion_full',
    description: 'Get the full completion log entry for a specific prompt number with untruncated notes. Use when orbit_get_completions notes appear cut off.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project slug' }, number: { type: 'string', description: 'Prompt number e.g. "1704" or "1704a"' } }, required: ['project', 'number'] },
  },
  {
    name: 'orbit_git_status',
    description: 'Run git status --short in the registered project path. Returns the raw short-format status output and a clean boolean.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_exec_shell',
    description: 'Run an allowlisted shell command in a registered project directory. Localhost only. Provide a "project" slug and the working directory is resolved automatically — no explicit cwd needed. Permitted: git read-only subcommands (including git grep), node, npm run, npm list, npm outdated, powershell Get-Content/Select-String/Get-ChildItem/Get-Location/Test-Path/Get-Date/Get-Process/Get-Service/Get-Item/Get-ItemProperty/Get-Command/Get-Module/Get-PSDrive/Get-Host/Get-Variable/Get-History/Get-Alias/Get-Culture/Get-TimeZone/Measure-Command, grep, rg, cat, ls, pwd, echo. Search output is capped at 200 lines and reports truncation explicitly. To run a script requiring an API key, use orbit_vault_get to retrieve the key, then inject it via $env: assignment prefix in the powershell command. The key value never needs to appear in chat.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run.' },
        project: { type: 'string', description: 'Project slug (e.g. "orbit"). When provided, cwd is auto-resolved from the registered project path — no explicit cwd needed.' },
        cwd: { type: 'string', description: 'Optional. Absolute path within a registered project, or a project slug. Omit when "project" is given.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'orbit_stash_resolve',
    description: 'Inspect or resolve a git stash in a registered project. action=show returns git stash show -p output. action=pop applies the stash and removes it. action=drop permanently deletes the stash. pop and drop are destructive and must only run after explicit approval.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['show', 'pop', 'drop'], description: 'Stash action to run. show is read-only; pop and drop are destructive.' },
        project: { type: 'string', description: 'Project slug.' },
        stash_id: { type: 'string', description: 'Optional stash reference, e.g. stash@{0}. Defaults to stash@{0} when omitted by git.' },
      },
      required: ['action', 'project'],
    },
  },
  {
    name: 'orbit_git_diff',
    description: 'Run git diff HEAD or git diff --stat HEAD in the registered project path. Accepts an optional stat flag. Output is capped at 50KB.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
        stat: { type: 'boolean', description: 'If true, run git diff --stat HEAD instead of the full diff.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_git_log',
    description: 'Run git log --oneline with an optional count (default 10, max 50) in the registered project path. Returns parsed hash/message entries.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
        count: { type: 'number', description: 'Optional commit count. Default 10, max 50.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_git_show',
    description: 'Run git show --stat for HEAD or an optional commit hash in the registered project path. Output is capped at 50KB.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
        hash: { type: 'string', description: 'Optional commit hash. Defaults to HEAD.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_handoff',
    description: 'Write category-specific session handoffs, update an override project\'s handoff rules, or explicitly confirm an update to the shared rules for every project. The deprecated update_default mode remains a project-only alias for one release.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['write', 'update_project_default', 'update_shared_default', 'update_default'], description: 'Defaults to write. update_default is a deprecated alias for update_project_default only.' },
        project: { type: 'string', description: 'Project slug. Required except for update_shared_default, which rejects project.' },
        category: { type: 'string', description: 'Optional handoff category, e.g. apollo or general. If omitted, the tool asks before writing.' },
        content: { type: 'string', description: 'Session summary in write mode; standing rules without Session Summary blocks in default-update modes.' },
        confirm: { type: 'boolean', description: 'update_shared_default only. Must be explicitly true.' },
      },
      required: [],
    },
  },
  {
    name: 'orbit_queue_list',
    description: 'List queued prompts for a project. Default returns only active entries (pending + running + awaiting approval). Use status="all" for everything.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
        status: { type: 'string', enum: ['pending', 'running', 'awaiting_approval', 'all'], description: 'Filter by status. Default: returns pending + running + awaiting_approval only.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_pipeline_errors',
    description: 'Get structured list of failed pipeline errors for a project.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
        limit: { type: 'number', description: 'Optional. Max rows to return. Default: 20.' },
        include_retried: { type: 'boolean', description: 'Optional. If true, include rows with FAILED_RETRIED state. Default: false.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_queue_prompt',
    description: "Effort and ultracode are metadata overrides validated against the shared spawn routing plan. Queue a prompt for execution via the SQLite prompt queue. Dependencies must use a standalone `depends_on: #N` line within the first 10 lines; comma-separate multiple prompt numbers and do not use dependency prose. Successful responses include a nullable status_snapshot with last completion, active queue, and code status.",
    inputSchema: { type: 'object', properties: { effort: { type: ['string', 'null'], enum: ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', null], description: 'Per-prompt reasoning effort in metadata. Omit/null inherits the tier; default explicitly sends no effort flag. Validated against the resolved provider/model/harness.' },
              ultracode: { type: ['boolean', 'null'], description: 'Per-prompt Claude ultracode override. Omit/null inherits; false explicitly disables. Available only on capable Claude Code runs. Coordinator subtasks do not inherit this override.' }, project: { type: 'string', description: 'Project slug.' }, content: { type: 'string', description: 'The prompt text to queue. For dependencies, use exactly `depends_on: #5` (or `depends_on: #5, #6`) as a standalone line within the first 10 lines; prose such as `Depends on Project Prompt #5` is rejected.' }, model: { type: 'string', description: 'Optional model override. Omit it to use the configured model tier.' }, complexity: { type: 'string', enum: ['low', 'medium', 'high', 'ludicrous', 'local'], description: 'Routing tier: low, medium, high, ludicrous, or local. `local` runs on the operator-s own local model server at $0 and is refused rather than falling back to a paid model when that server is unreachable; it is never chosen automatically. Classification and tier effort remain active with an explicit model override.' }, diary: { type: 'boolean', description: 'Optional. Register and seed a watchable run diary. Explicit false disables the project diary.defaultEnabled setting.' }, expected_outcome: { type: 'string', enum: ['commit', 'file_write', 'db_change', 'deploy', 'none'], description: "Optional. Expected objective artifact. If omitted, Orbit infers it and returns the choice at queue time; set it explicitly for investigation/document-only work." }, outcome_paths: { type: 'string', description: "Optional JSON array of project-relative file paths for expected_outcome='file_write'." } }, required: ['project', 'content'] },
  },
  {
    name: 'orbit_reseat_prompt_number',
    description: 'Deliberately reseat a project prompt-number counter, including downward. WRITE tool: requires actor, reason, and the exact confirmation text returned by a rejected first call. Refuses collisions in prompts, live assignment ledger rows, completion logs, or Git evidence.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
        new_number: { type: 'integer', minimum: 1, description: 'The exact next prompt number to allocate.' },
        actor: { type: 'string', description: 'Operator identity recorded in the immutable reseat audit.' },
        reason: { type: 'string', description: 'Why this exceptional downward or upward correction is required.' },
        confirmation: { type: 'string', description: 'Exact text: RESEAT <project> TO <new_number>.' },
      },
      required: ['project', 'new_number', 'actor', 'reason', 'confirmation'],
    },
  },
  {
    name: 'orbit_cancel_prompt',
    description: 'Cancel a queued prompt by ID. A finalizing_blocked row requires proof of no attributable commit or unpublished work.',
    inputSchema: { type: 'object', properties: { prompt_id: { type: 'number', description: 'The SQLite row ID of the prompt to cancel (shown in Queue tab or returned by orbit_queue_prompt).' }, project: { type: 'string', description: 'Project slug.' } }, required: ['prompt_id', 'project'] },
  },
  {
    name: 'orbit_reset_prompt',
    description: 'Reset a stuck running prompt back to pending so it can re-execute. Only works on prompts with status "running".',
    inputSchema: { type: 'object', properties: { prompt_id: { type: 'number', description: 'The SQLite row ID of the prompt to reset (shown in Queue tab or returned by orbit_queue_prompt).' }, project: { type: 'string', description: 'Project slug.' } }, required: ['prompt_id', 'project'] },
  },
  {
    name: 'orbit_server_status',
    description: 'Get dev server status (running/stopped/crashed) for one project or all projects.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project slug (optional). Omit for all projects.' } }, required: [] },
  },
  {
    name: 'orbit_server_register',
    description: 'Register a dev server config entry for a project. Duplicate names are rejected unless overwrite is true.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
        name: { type: 'string', description: 'Server name.' },
        command: { type: 'string', description: 'Legacy compatibility command. It is never executable on WSL without classification and approval.' },
        commandSpec: { type: 'object', description: 'Versioned typed managed-server CommandSpecV1 record.' },
        cwd: { type: 'string', description: 'Working directory, relative to the project root. Defaults to ".".' },
        port: { type: 'number', description: 'Expected server port.' },
        autostart: { type: 'boolean', description: 'Whether Orbit should autostart this server.' },
        overwrite: { type: 'boolean', description: 'Replace an existing server with the same name. Defaults to false.', default: false },
      },
      required: ['project', 'name'],
      anyOf: [{ required: ['commandSpec'] }, { required: ['command'] }],
    },
  },
  {
    name: 'orbit_server_unregister',
    description: 'Remove a stopped dev server config entry from a project. Refuses while that server is running.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
        name: { type: 'string', description: 'Server name.' },
      },
      required: ['project', 'name'],
    },
  },
  {
    name: 'orbit_server_start',
    description: 'Start one or all dev servers for a project.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project slug.' }, server: { type: 'string', description: 'Server name (optional). Omit to start all servers for the project.' } }, required: ['project'] },
  },
  {
    name: 'orbit_server_stop',
    description: 'Stop one or all dev servers for a project.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project slug.' }, server: { type: 'string', description: 'Server name (optional). Omit to stop all servers for the project.' } }, required: ['project'] },
  },
  {
    name: 'orbit_server_logs',
    description: 'Tail the log output from a dev server process.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project slug.' }, server: { type: 'string', description: 'Server name.' }, lines: { type: 'number', description: 'Number of log lines to return (default 50).' } }, required: ['project', 'server'] },
  },
  {
    name: 'orbit_server_log',
    description: 'Get recent Orbit server log entries. Returns errors and notable events by default, optionally all entries.',
    inputSchema: { type: 'object', properties: { lines: { type: 'number', description: 'Number of log lines to return (default 50).' }, errors_only: { type: 'boolean', description: 'If true (default), return only 4xx, 5xx, WebSocket events, warnings, and errors. If false, return all entries.' } }, required: [] },
  },
  {
    name: 'orbit_vault_list',
    description: 'List all secrets stored in the Orbit vault. Returns service names, labels, project associations, and dates. NEVER returns key values — metadata only.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'orbit_vault_get',
    description: "Get the actual key/secret value for a vault service. Use this when you need to configure a service or make an API call on the user's behalf. Always confirm with the user before calling this.",
    inputSchema: { type: 'object', properties: { service: { type: 'string', description: 'Service name (e.g. "anthropic", "openai").' } }, required: ['service'] },
  },
  {
    name: 'orbit_vault_search',
    description: 'Search the Orbit vault by partial service or label match. Returns matching metadata entries, and when exactly one match is found also includes the decrypted value. Does not return values for multi-match results.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Partial search text to match against service and label fields.' } }, required: ['query'] },
  },
  {
    name: 'orbit_vault_set',
    description: 'Create a new secret in the Orbit vault. Write-only — cannot overwrite or delete existing entries. Use orbit_vault_list to check for conflicts first.',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', description: 'Vault service name (e.g. "orbit-discord").' },
        key: { type: 'string', description: 'Key name within the service (e.g. "BOT_TOKEN").' },
        value: { type: 'string', description: 'The secret value to store.' },
        project: { type: 'string', description: 'Project slug to scope the entry. If omitted, stored as GLOBAL.' },
        label: { type: 'string', description: 'Human-readable description for the vault UI.' },
      },
      required: ['service', 'key', 'value'],
    },
  },
  {
    name: 'orbit_mcp_detect_services',
    description: 'Scan the Orbit vault for recognized service keys and report which external MCP servers are available. Returns service names, categories, MCP URLs, and availability status. Does not return API keys or credentials.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'orbit_mcp_get_service_url',
    description: 'Get the MCP server URL for a specific service. Returns the public URL and indicates authentication is required, but does not provide the credentials themselves.',
    inputSchema: { type: 'object', properties: { service: { type: 'string', description: 'Service name (e.g. "supabase", "stripe").' } }, required: ['service'] },
  },
  {
    name: 'orbit_vault_detect_services',
    description: 'Alias for orbit_mcp_detect_services. Scans vault for recognized service keys and reports MCP availability. Does not return API keys or credentials.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'orbit_chat_send',
    description: 'Send a message to the Orbit chat and get a complete response. Uses API keys stored in the vault. Returns the full assistant response text and token usage. Spend is tracked per session — after $1.00 accumulated, pass confirm_spend: true to continue.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project slug for context scoping.' }, message: { type: 'string', description: 'The message to send.' }, provider: { type: 'string', description: 'AI provider: anthropic, openai, google, or local. Defaults to anthropic.' }, model: { type: 'string', description: "Model ID. Defaults to provider's first model." }, confirm_spend: { type: 'boolean', description: 'Set to true to bypass the $1.00 per-session spend cap.' } }, required: ['project', 'message'] },
  },
  {
    name: 'orbit_chat_history',
    description: 'Retrieve chat conversation history for an Orbit project. Returns recent conversations with previews, or full conversation details by ID.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project name to retrieve chat history for.' }, conversation_id: { type: 'string', description: 'Optional: specific conversation ID to retrieve full details.' }, limit: { type: 'number', description: 'Max conversations to return (default 10).' } }, required: ['project'] },
  },
  {
    name: 'orbit_web_fetch',
    description: 'Fetch a public web URL and return the page content as clean plain text (HTML stripped). Use for browsing documentation, checking URLs, reading articles, fetching API responses. Local and private-network addresses are refused.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'The URL to fetch.' }, maxChars: { type: 'number', description: 'Maximum characters to return (default 20000, max 50000).' } }, required: ['url'] },
  },
  {
    name: 'orbit_import_design',
    description: 'Import a design context file (DESIGN.md) into the project\'s context/ directory. The file becomes part of the project context served via orbit_get_context. If no file_path given, creates a template DESIGN.md.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project slug.' }, file_path: { type: 'string', description: 'Absolute or relative path to the design file to import (optional). If omitted, creates a template.' } }, required: ['project'] },
  },
  {
    name: 'orbit_read_file',
    description: 'Read a file from a project directory. For files over 200KB, returns a preview only. Use startLine/endLine for specific ranges. Files 50-200KB return head + tail with a gap marker.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project slug.' }, path: { type: 'string', description: 'File path relative to project root (e.g. "src/index.js").' }, startLine: { type: 'number', description: 'First line to return (1-based). Use with endLine for specific ranges of large files.' }, endLine: { type: 'number', description: 'Last line to return (1-based, inclusive). Use with startLine for specific ranges of large files.' } }, required: ['project', 'path'] },
  },
  {
    name: 'orbit_grep_file',
    description: 'Search a single file for regex matches. Returns line numbers + optional context. Use this instead of multiple orbit_read_file calls when looking for a function definition, symbol, or pattern in a large file.',
    inputSchema: {
      type: 'object',
      properties: {
        path:          { type: 'string',  description: 'Absolute path to the file to search. Must be within a registered project directory or the Orbit data directory.' },
        pattern:       { type: 'string',  description: 'Regex pattern (JavaScript flavor, no leading/trailing slashes). Example: "function executeOllamaLocal" or "^async function \\w+Fallback".' },
        caseSensitive: { type: 'boolean', description: 'Default true. Set false for case-insensitive matching.' },
        contextLines:  { type: 'number',  description: 'Lines of context before AND after each match. Default 2. Max 10.' },
        maxMatches:    { type: 'number',  description: 'Cap on matches returned. Default 20. Max 100.' },
      },
      required: ['path', 'pattern'],
    },
  },
  {
    name: 'orbit_list_files',
    description: 'List directory contents in a project. Returns entries with name, type (file/directory), and size. Path defaults to project root if omitted.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project slug.' }, path: { type: 'string', description: 'Directory path relative to project root (optional, defaults to root).' } }, required: ['project'] },
  },
  {
    name: 'orbit_image_generate',
    description: 'Generate an image using Sivants Studio. Calls the local Sivants Studio server to generate an image from a text prompt. Returns the file path and HTTP URL of the generated image. Sivants Studio must be configured and running. Spend is tracked per session — after $1.00 accumulated, pass confirm_spend: true to continue.\n\nModel selection: use the "model" parameter to pick a specific model (e.g. gpt-image-1-5, flux-pro, recraft-v3). The "provider" parameter still works for backwards compatibility.\n\nQuality (GPT Image models only): low ($0.009), medium ($0.034, default), high ($0.133).\n\nSize: 1024x1024 (default/square), 1024x1536 (portrait), 1536x1024 (landscape), 512x512.\n\nStyle (Recraft only): digital_illustration (default), digital_illustration/pixel_art, digital_illustration/hand_drawn, realistic_image, vector_illustration/vector_art.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt:        { type: 'string',  description: 'Text prompt describing the image to generate.' },
        provider:      { type: 'string',  description: 'Provider: flux (default), sdxl, recraft, dalle, gpt. Use "model" for more specific control.' },
        model:         { type: 'string',  description: 'Specific model ID to use. Examples: flux-dev (default flux), flux-pro (higher quality), gpt-image-1, gpt-image-1-5 (preferred GPT), recraft-v3. Overrides the provider-level default when set.' },
        quality:       { type: 'string',  description: 'Image quality tier — GPT Image models only. Options: low ($0.009/image), medium ($0.034/image, default), high ($0.133/image).' },
        size:          { type: 'string',  description: 'Image dimensions. Options: 1024x1024 (default, square), 1024x1536 (portrait), 1536x1024 (landscape), 512x512.' },
        style:         { type: 'string',  description: 'Style preset — Recraft models only. Options: digital_illustration (default), digital_illustration/pixel_art, digital_illustration/hand_drawn, realistic_image, vector_illustration/vector_art.' },
        project:       { type: 'string',  description: 'Project slug to save the image into (optional).' },
        output_path:   { type: 'string',  description: 'Absolute output directory path (optional, defaults to the Sivants Studio project output directory).' },
        confirm_spend: { type: 'boolean', description: 'Set to true to bypass the $1.00 per-session spend cap.' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'orbit_image_models',
    description: 'List available image generation models/providers in Sivants Studio. Returns model IDs, labels, and which API key is required for each. Sivants Studio must be configured and running.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'is_get_balance',
    description: 'Read the current Sivants Studio credit balance. Use this for credit questions. It does not spend, top up, or refund credits.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'is_get_transactions',
    description: 'Read recent Sivants Studio credit charges, including any failed generation that was still charged. Use this with is_get_balance for credit questions. It does not spend, top up, or refund credits.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'orbit_write_context',
    description: "Write (or overwrite) a context file in a project's context directory. Creates the file if it doesn't exist. Note: Do NOT use this tool for handoffs. Use orbit_handoff instead.",
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
        name: { type: 'string', description: 'File name without .md extension (e.g. "tech-stack").' },
        content: { type: 'string', description: 'Full file content as a string.' },
      },
      required: ['project', 'name', 'content'],
    },
  },
  {
    name: 'orbit_append_context',
    description: "Append content to a context file in a project's context directory. Creates the file if it doesn't exist. Note: Do NOT use this tool for handoffs. Use orbit_handoff instead.",
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
        name: { type: 'string', description: 'File name without .md extension (e.g. "tech-stack").' },
        content: { type: 'string', description: 'Content to append to the file.' },
      },
      required: ['project', 'name', 'content'],
    },
  },
  // ── File Write/Delete Tools ──────────────────────────────────
  {
    name: 'orbit_write_file',
    description: 'WARNING: OVERWRITES the ENTIRE file. All existing content is destroyed. Use orbit_edit_file or str_replace for partial changes. Only use this tool when you intend to replace the complete file contents. Write content to a file on disk. Creates the file if it doesn\'t exist, overwrites if it does. Only files within registered project directories or the canonical global context directory are writable. Critical system files (vault.json, config.json, queue.db, .pid) are blocked.',
    inputSchema: {
      type: 'object',
      properties: {
        path:              { type: 'string', description: 'Absolute path to the file to write.' },
        content:           { type: 'string', description: 'File content as a UTF-8 string.' },
        createDirectories: { type: 'boolean', description: 'Create parent directories if missing (max 3 levels). Default: false.' },
        force:             { type: 'boolean', description: 'Set to true to bypass the confirmation gate and intentionally overwrite a protected file. Default: false.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'orbit_delete_file',
    description: 'Delete a file from disk. Only files within registered project directories or the canonical global context directory can be deleted. Critical files (vault.json, config.json, queue.db, COMPLETION_LOG.md, CLAUDE.md, .gitignore, package.json, Cargo.toml, go.mod) are protected.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the file to delete.' },
      },
      required: ['path'],
    },
  },
  // ── Vercel Deploy Tools ──────────────────────────────────────
  {
    name: 'orbit_vercel_list_projects',
    description: 'List Vercel projects. Requires VERCEL_TOKEN in vault. Returns project id, name, url, framework, and git repo info.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'orbit_vercel_get_envs',
    description: 'Get environment variables for a Vercel project. Returns key, targets, id, and a masked value (first 4 characters and length).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Vercel project ID or name.' },
      },
      required: ['projectId'],
    },
  },
  {
    name: 'orbit_vercel_set_env',
    description: 'Create or update an environment variable on a Vercel project. Upserts by checking existing vars first.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Vercel project ID or name.' },
        key:       { type: 'string', description: 'Environment variable name.' },
        value:     { type: 'string', description: 'Environment variable value.' },
        targets:   { type: 'array', items: { type: 'string' }, description: 'Targets: production, preview, development. Defaults to all three.' },
      },
      required: ['projectId', 'key', 'value'],
    },
  },
  {
    name: 'orbit_vercel_sync_envs',
    description: 'Batch upsert environment variables on a Vercel project from a key-value map. Does NOT delete vars not in the map.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Vercel project ID or name.' },
        envMap:    { type: 'object', description: 'Object of key-value pairs to sync (e.g. { "DB_URL": "postgres://..." }).' },
      },
      required: ['projectId', 'envMap'],
    },
  },
  {
    name: 'orbit_vercel_delete_env',
    description: 'Delete an environment variable from a Vercel project by its env var ID.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Vercel project ID or name.' },
        envId:     { type: 'string', description: 'The environment variable ID (from orbit_vercel_get_envs).' },
      },
      required: ['projectId', 'envId'],
    },
  },
  {
    name: 'orbit_vercel_deploy',
    description: 'Trigger a Vercel redeploy of the latest production deployment. Picks up new env vars without re-uploading source. Returns the new deployment ID and URL. To deploy fresh code, push to your connected git branch instead.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug (looks up vercelProjectId from config).' },
        projectId: { type: 'string', description: 'Raw Vercel project ID (backward compat — prefer "project").' },
        target: { type: 'string', enum: ['production', 'preview'], description: 'Deployment target (default: production).' },
      },
      required: [],
    },
  },
  // ── Vercel Project-Slug Tools ─────────────────────────────────
  {
    name: 'orbit_vercel_status',
    description: 'Get the latest deployment status for a Vercel-connected Orbit project. Returns deployment id, state (READY/ERROR/BUILDING), url, and created timestamp. Requires "vercel_project_id" in the project config.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' } }, required: ['project'] },
  },
  {
    name: 'orbit_vercel_logs',
    description: 'Get build and function logs for a Vercel deployment. If no deployment_id given, uses the latest deployment. Default 50 lines, max 500.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, deployment_id: { type: 'string', description: 'Vercel deployment ID (optional — uses latest if omitted).' }, lines: { type: 'number', description: 'Number of log lines to return (default 50, max 500).' } }, required: ['project'] },
  },
  {
    name: 'orbit_vercel_env_list',
    description: 'List environment variable names for a Vercel-connected Orbit project. Returns key names and targets only — never values (security). Requires "vercel_project_id" in the project config.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' } }, required: ['project'] },
  },
  {
    name: 'orbit_vercel_env_set',
    description: 'Create or update an environment variable on a Vercel-connected Orbit project. WRITE tool — requires approval. Environment defaults to "production". Also accepts "preview" or "development".',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' }, key: { type: 'string', description: 'Environment variable name.' }, value: { type: 'string', description: 'Environment variable value.' }, environment: { type: 'string', description: 'Target environment: production (default), preview, or development.' } }, required: ['project', 'key', 'value'] },
  },
  {
    name: 'orbit_vercel_domains',
    description: 'List domains and their verification status for a Vercel-connected Orbit project. Requires "vercel_project_id" in the project config.',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Orbit project slug.' } }, required: ['project'] },
  },
  // ── Railway Deploy Tools (raw-ID) ────────────────────────────
  {
    name: 'orbit_railway_list_projects',
    description: 'List Railway projects with their environments and services. Requires RAILWAY_TOKEN in vault.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'orbit_railway_get_envs',
    description: 'Get environment variables for a Railway service in a specific environment. Returns names and masked values (first 4 characters and length).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId:     { type: 'string', description: 'Railway project ID.' },
        environmentId: { type: 'string', description: 'Railway environment ID.' },
        serviceId:     { type: 'string', description: 'Railway service ID.' },
      },
      required: ['projectId', 'environmentId', 'serviceId'],
    },
  },
  {
    name: 'orbit_railway_set_env',
    description: 'Create or update an environment variable for a Railway service in a specific environment.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId:     { type: 'string', description: 'Railway project ID.' },
        environmentId: { type: 'string', description: 'Railway environment ID.' },
        serviceId:     { type: 'string', description: 'Railway service ID.' },
        key:           { type: 'string', description: 'Environment variable name.' },
        value:         { type: 'string', description: 'Environment variable value.' },
      },
      required: ['projectId', 'environmentId', 'serviceId', 'key', 'value'],
    },
  },
  {
    name: 'orbit_railway_sync_envs',
    description: 'Batch upsert environment variables for a Railway service from a key-value map. Does NOT delete vars not in the map. WRITE tool — requires approval.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId:     { type: 'string', description: 'Railway project ID.' },
        environmentId: { type: 'string', description: 'Railway environment ID.' },
        serviceId:     { type: 'string', description: 'Railway service ID.' },
        envMap:        { type: 'object', description: 'Object of key-value pairs to sync.' },
      },
      required: ['projectId', 'environmentId', 'serviceId', 'envMap'],
    },
  },
  {
    name: 'orbit_railway_delete_env',
    description: 'Delete an environment variable from a Railway service.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId:     { type: 'string', description: 'Railway project ID.' },
        environmentId: { type: 'string', description: 'Railway environment ID.' },
        serviceId:     { type: 'string', description: 'Railway service ID.' },
        key:           { type: 'string', description: 'Environment variable name to delete.' },
      },
      required: ['projectId', 'environmentId', 'serviceId', 'key'],
    },
  },
  {
    name: 'orbit_railway_deploy',
    description: 'Trigger a redeploy of a Railway service. Preferred: pass "project" (Orbit slug) — resolves all IDs from config. Or pass projectId + serviceId + environmentId directly. WRITE tool — requires approval.',
    inputSchema: {
      type: 'object',
      properties: {
        project:       { type: 'string', description: 'Orbit project slug (preferred). Resolves railway_project_id, railway_service_id, railway_environment_id from config.' },
        projectId:     { type: 'string', description: 'Railway project ID (optional if project slug given).' },
        serviceId:     { type: 'string', description: 'Railway service ID (optional if project slug given).' },
        environmentId: { type: 'string', description: 'Railway environment ID (optional if project slug given).' },
      },
      required: [],
    },
  },
  // ── Railway project-slug tools ──────────────────────────────
  {
    name: 'orbit_railway_status',
    description: 'Get the latest Railway deployment status for an Orbit project. Returns status (SUCCESS/FAILED/BUILDING/etc), url, and timestamp. Requires "railway_project_id" in the project config and RAILWAY_TOKEN in vault.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_railway_logs',
    description: 'Fetch recent deployment logs from a Railway service. Preferred: pass "project" (Orbit slug) — resolves IDs from config. Or pass projectId + serviceId + environmentId directly.',
    inputSchema: {
      type: 'object',
      properties: {
        project:       { type: 'string', description: 'Orbit project slug (preferred). Resolves IDs from config.' },
        projectId:     { type: 'string', description: 'Railway project ID (optional if project slug given).' },
        serviceId:     { type: 'string', description: 'Railway service ID (optional if project slug given).' },
        environmentId: { type: 'string', description: 'Railway environment ID (optional if project slug given).' },
        lines:         { type: 'number', description: 'Number of log lines (default 50, max 200).' },
      },
      required: [],
    },
  },
  {
    name: 'orbit_railway_env_set',
    description: 'Set an environment variable on a Railway-connected Orbit project. WRITE tool — requires approval. Requires "railway_project_id" in the project config.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
        key:     { type: 'string', description: 'Environment variable name.' },
        value:   { type: 'string', description: 'Environment variable value.' },
      },
      required: ['project', 'key', 'value'],
    },
  },
  {
    name: 'orbit_railway_restart',
    description: 'Restart a Railway service without triggering a new deployment. WRITE tool — requires approval. Requires "railway_project_id" in the project config.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
      },
      required: ['project'],
    },
  },
  // ── GitHub Tools ────────────────────────────────────────────
  {
    name: 'orbit_github_prs',
    description: 'List pull requests for a GitHub-connected Orbit project. Requires "github_repo" in the project config and a "github" token in vault. Returns: number, title, branch, author, created_at, url.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
        state: { type: 'string', description: 'PR state: open (default), closed, or all.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_github_pr',
    description: 'Create a pull request on a GitHub-connected Orbit project. WRITE tool — requires approval. Requires "github_repo" in config. Creates PR from head branch to base (defaults to "main").',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
        title: { type: 'string', description: 'PR title.' },
        body: { type: 'string', description: 'PR description (optional).' },
        head: { type: 'string', description: 'Source branch name.' },
        base: { type: 'string', description: 'Target branch (defaults to "main").' },
      },
      required: ['project', 'title', 'head'],
    },
  },
  {
    name: 'orbit_github_issues',
    description: 'List issues for a GitHub-connected Orbit project. Requires "github_repo" in the project config. Returns: number, title, labels, created_at, url.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
        state: { type: 'string', description: 'Issue state: open (default), closed, or all.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_github_issue_create',
    description: 'Create an issue on a GitHub-connected Orbit project. WRITE tool — requires approval. Requires "github_repo" in config.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
        title: { type: 'string', description: 'Issue title.' },
        body: { type: 'string', description: 'Issue body (optional).' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Labels to apply (optional).' },
      },
      required: ['project', 'title'],
    },
  },
  {
    name: 'orbit_github_actions',
    description: 'List recent GitHub Actions workflow runs for a GitHub-connected Orbit project. Returns: workflow name, status, conclusion, branch, created_at.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_github_branches',
    description: 'List branches for a GitHub-connected Orbit project. Returns: branch name, last commit SHA, protected status.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
      },
      required: ['project'],
    },
  },
  // ── Neon Database Tools ──
  {
    name: 'orbit_neon_query',
    description: 'Execute a SQL query against a Neon Postgres database. READ-only by default — INSERT/UPDATE/DELETE/DROP/TRUNCATE are blocked unless wrapped in /* orbit:write */ comment. Returns rows (max 100), column names, row count, and execution time. Connection string from vault as "neon" or "neon_{project}".',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug (used to find project-specific connection string).' },
        sql:     { type: 'string', description: 'SQL query to execute.' },
      },
      required: ['project', 'sql'],
    },
  },
  {
    name: 'orbit_neon_tables',
    description: 'List all tables in the public schema of a Neon database with their sizes. Connection string from vault as "neon" or "neon_{project}".',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_neon_schema',
    description: 'Get schema info for a Neon database. If table provided: column names, types, nullable, defaults. If no table: all tables with column counts. Connection string from vault as "neon" or "neon_{project}".',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
        table:   { type: 'string', description: 'Table name (optional). Omit for overview of all tables.' },
      },
      required: ['project'],
    },
  },
  // ── Sentry Error Monitoring Tools ──
  {
    name: 'orbit_sentry_errors',
    description: 'List recent error events from Sentry for an Orbit project. Requires "sentry_org_slug" and "sentry_project_slug" in project config, and "sentry" token in vault. Returns: error title, count, last seen, first seen, Sentry URL.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
        hours:   { type: 'number', description: 'Look-back window in hours (default 24).' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_sentry_issues',
    description: 'List Sentry issues for an Orbit project. Requires "sentry_org_slug" and "sentry_project_slug" in config. Returns: id, title, culprit, count, last seen, assignee.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
        status:  { type: 'string', description: 'Issue status: unresolved (default), resolved, or ignored.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_sentry_resolve',
    description: 'Resolve a Sentry issue by ID. WRITE tool — requires approval. Requires "sentry" token in vault.',
    inputSchema: {
      type: 'object',
      properties: {
        project:  { type: 'string', description: 'Orbit project slug.' },
        issue_id: { type: 'string', description: 'Sentry issue ID to resolve.' },
      },
      required: ['project', 'issue_id'],
    },
  },
  // ── Supabase Database Tools ──
  {
    name: 'orbit_supabase_query',
    description: 'Execute a SQL query against a Supabase database. READ-only by default — write queries blocked unless wrapped in /* orbit:write */ comment. Returns rows (max 100), column names, row count, and execution time. Credentials from vault as "supabase_{project}" (JSON with url + serviceRoleKey).',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
        sql:     { type: 'string', description: 'SQL query to execute.' },
      },
      required: ['project', 'sql'],
    },
  },
  {
    name: 'orbit_supabase_schema',
    description: 'Get schema for all Supabase tables via the OpenAPI spec. Returns table names with column definitions (name, type, nullable). Credentials from vault as "supabase_{project}".',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_supabase_storage',
    description: 'List Supabase storage buckets, or files in a specific bucket. Credentials from vault as "supabase_{project}".',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
        bucket:  { type: 'string', description: 'Bucket name (optional). Omit to list all buckets.' },
      },
      required: ['project'],
    },
  },
  // ── Firestore Database Tools ──
  {
    name: 'orbit_firestore_query',
    description: 'Query a Firestore collection. Read-only. Returns matching documents (max 100) with id, data, and full path. Supports nested collection paths (e.g. "users/uid123/messages"). Filters via where clauses, each an object { field, op, value }. Requires the project\'s Firebase Admin SDK service account JSON in vault under the key "firebase_service_account". Set via orbit_vault_set(\'firebase_service_account\', \'<full json>\', { project: \'<slug>\' }).',
    inputSchema: {
      type: 'object',
      properties: {
        project:    { type: 'string', description: 'Orbit project slug.' },
        collection: { type: 'string', description: 'Collection path. Supports nested paths like "users/abc123/messages".' },
        where: {
          type: 'array',
          description: 'Optional where clauses. Each clause is { field, op, value }.',
          items: {
            type: 'object',
            properties: {
              field: { type: 'string', description: 'Field name to filter on.' },
              op:    { type: 'string', enum: ['==','!=','<','<=','>','>=','in','not-in','array-contains','array-contains-any'], description: 'Comparison operator.' },
              value: {
                anyOf: [
                  { type: 'string' },
                  { type: 'number' },
                  { type: 'boolean' },
                  { type: 'array', items: { type: 'string' } },
                ],
                description: 'Value to compare against. Use a typed array for the array-valued operators (in, not-in, array-contains-any).',
              },
            },
            required: ['field', 'op', 'value'],
          },
        },
        orderBy: {
          type: 'object',
          description: 'Optional ordering. { field: string, direction: "asc" | "desc" }',
          properties: {
            field:     { type: 'string' },
            direction: { type: 'string', enum: ['asc', 'desc'] },
          },
          required: ['field'],
        },
        limit: { type: 'number', description: 'Max documents to return (default 100, max 100).' },
      },
      required: ['project', 'collection'],
    },
  },
  {
    name: 'orbit_firestore_collections',
    description: 'List all top-level Firestore collections. Requires firebase_service_account in vault.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_firestore_schema',
    description: 'List Firestore collections for discoverability. Returns root-level collections, or subcollections under a document path if "path" is provided. Requires firebase_service_account in vault under the project key.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
        path:    { type: 'string', description: 'Optional document path (e.g. "users/abc123") — lists its subcollections. Omit for root collections.' },
      },
      required: ['project'],
    },
  },
  // ── Stripe Billing Tools (read-only) ──
  {
    name: 'orbit_stripe_summary',
    description: 'Get Stripe billing summary: active subscription count, MRR estimate, and last 5 charges. Read-only. Stripe key from vault as "stripe" or "stripe_{project}".',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug (optional — used to look up project-specific Stripe key).' },
      },
      required: [],
    },
  },
  {
    name: 'orbit_stripe_customers',
    description: 'List Stripe customers with email, name, and subscription status. Read-only. Max 25.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug (optional).' },
        limit:   { type: 'number', description: 'Number of customers to return (default 10, max 25).' },
      },
      required: [],
    },
  },
  {
    name: 'orbit_stripe_revenue',
    description: 'Get total revenue, charge count, and average charge for a period. Read-only. Periods: "today", "week", "month" (default).',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug (optional).' },
        period:  { type: 'string', enum: ['today', 'week', 'month'], description: 'Time period: "today", "week", or "month" (default).' },
      },
      required: [],
    },
  },
  // ── App Store + Play Store Status Tools (read-only) ──
  {
    name: 'orbit_appstore_status',
    description: 'Get App Store Connect status: latest build info and current app store version review state. Read-only. Requires appstore_issuer_id, appstore_key_id in vault, appstore_key_path and apple_app_id in project config.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_appstore_builds',
    description: 'List recent TestFlight builds with version, build number, processing state, and upload date. Read-only. Max 25.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
        limit:   { type: 'number', description: 'Number of builds to return (default 5, max 25).' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_playstore_status',
    description: 'Get Google Play Store status: production track version/rollout and internal testing track. Read-only. Requires playstore_service_account in vault or playstore_service_account_path in config, and play_package_name in project config.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
      },
      required: ['project'],
    },
  },
  // ── Slack + Discord Notification Tools ──
  {
    name: 'orbit_slack_notify',
    description: 'Send a message to a Slack channel. WRITE tool — requires approval. Uses "slack" (bot token) or "slack_webhook" (incoming webhook URL) from vault. Never exposes webhook URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug (for context/logging).' },
        channel: { type: 'string', description: 'Slack channel (e.g. "#deploys", "#general"). Required when using bot token; ignored for incoming webhooks.' },
        message: { type: 'string', description: 'Message text. Supports Slack markdown.' },
      },
      required: ['project', 'channel', 'message'],
    },
  },
  {
    name: 'orbit_slack_deploy_notify',
    description: 'Post a formatted deploy status message to Slack. WRITE tool — requires approval. Fetches latest deploy info from Vercel or Railway, then posts a rich summary. Requires "slack" or "slack_webhook" in vault, and either "vercel_project_id" or "railway_project_id" in project config.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
        channel: { type: 'string', description: 'Slack channel to post to (e.g. "#deploys").' },
      },
      required: ['project', 'channel'],
    },
  },
  {
    name: 'orbit_discord_notify',
    description: 'Send a message to a Discord channel via webhook. WRITE tool — requires approval. Uses "discord_webhook_{project}" or "discord_webhook" from vault. Supports Discord markdown. Never exposes webhook URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
        message: { type: 'string', description: 'Message text. Supports Discord markdown.' },
      },
      required: ['project', 'message'],
    },
  },
  {
    name: 'discord_list_roles',
    description: 'List Discord guild roles. Read-only. Requires Discord bot token in vault as "orbit-discord.BOT_TOKEN" or "discord_bot_token".',
    inputSchema: {
      type: 'object',
      properties: {
        guild_id: { type: 'string', description: 'Discord guild/server ID.' },
      },
      required: ['guild_id'],
    },
  },
  {
    name: 'discord_get_channel_permissions',
    description: 'Get a Discord channel permission_overwrites array with role names resolved for readable audits. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: { type: 'string', description: 'Discord channel or category ID.' },
      },
      required: ['channel_id'],
    },
  },
  {
    name: 'discord_set_channel_permission',
    description: 'Set a Discord role permission overwrite on a channel. WRITE tool — requires approval. allow/deny accept named permission strings such as "SEND_MESSAGES"; raw bitfields are not required.',
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: { type: 'string', minLength: 1, description: 'Discord channel or category ID.' },
        role_id: { type: 'string', minLength: 1, description: 'Discord role ID for the overwrite.' },
        allow: {
          anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Permission name or names to allow, e.g. "VIEW_CHANNEL".',
        },
        deny: {
          anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Permission name or names to deny, e.g. "SEND_MESSAGES".',
        },
      },
      required: ['channel_id', 'role_id'],
    },
  },
  {
    name: 'discord_sync_category',
    description: 'Copy a Discord category permission_overwrites onto each child channel. WRITE tool — requires approval. Attempts every child and reports per-channel success or failure.',
    inputSchema: {
      type: 'object',
      properties: {
        category_id: { type: 'string', minLength: 1, description: 'Discord category channel ID.' },
      },
      required: ['category_id'],
    },
  },
  {
    name: 'orbit_decompose',
    description: 'Decompose a task into parallel subtasks. Orbit makes no model call: the first call creates a coordinator and returns job_id plus decompose_input for the calling agent to write the plan; call again with job_id and subtasks to submit it for Gate 1 review. Each subtask includes a files_touched array listing files it will create, edit, or delete.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Full task description to decompose into subtasks.' },
        project: { type: 'string', description: 'Project slug.' },
        max_subtasks: { type: 'number', description: 'Maximum number of subtasks (default 5, max 8).' },
        job_id: { type: 'number', description: 'Follow-up call only: the job_id returned by the first call.' },
        shared_context: { type: 'string', description: 'Follow-up call only: context all subtasks need.' },
        subtasks: { type: 'array', description: 'Follow-up call only: your plan, each { title, prompt, phase, files_touched, depends_on, complexity }.', items: { type: 'object' } },
        advisor_revision: { type: 'object', description: 'Follow-up call only, optional: self-reviewed revision { shared_context, subtasks, summary, changes }.' },
      },
      required: ['task', 'project'],
    },
  },
  {
    name: 'orbit_generate_changelog',
    description: 'Generate a weekly developer changelog summarizing all prompts shipped across all registered projects in the past N days. Calls Gemini Flash to produce a readable summary. Saves to the canonical changelog directory. Returns: { changelog, generated_at, projects_included, total_prompts }.',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Number of past days to cover (default 7, max 30).' },
      },
      required: [],
    },
  },
  {
    name: 'orbit_check_drift',
    description: 'Trigger an immediate drift detection check for a project. Gathers CLAUDE.md rules and the last 20 completion log entries for the calling agent to compare. Orbit makes no model call: it returns the raw data in drift_input (claude_md, model_tiers, completion_entries, finding_schema, instruction) and the agent decides what diverged. Returns: { findings: [] (always empty from Orbit), checked_at, drift_input }.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Orbit project slug.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_get_presence_checks',
    description: 'Get Tier 1.5 functional presence check results for a project. Returns up to 20 most recent entries (newest first). Each entry has: project, promptNumber, timestamp, status (passed|failed), verified, missing, partial.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
        prompt_number: { type: 'number', description: 'If provided, return only entries for this prompt number.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'orbit_get_semantic_diffs',
    description: 'Get Tier 3 semantic diff review results for a project. Returns up to 20 most recent entries (newest first). Each entry has: project, promptNumber, timestamp, match (full|partial|mismatch), missing, unintentional_deletions, notes.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
        prompt_number: { type: 'number', description: 'If provided, return only entries for this prompt number.' },
      },
      required: ['project'],
    },
  },

  // ── Apollo outcome-investigation diagnostic tools (#7647) ──
  {
    name: 'orbit_findings_search',
    description: 'Search a project’s Wiki findings lexically across assertion, detail, and evidence paths. Archived, stale, and retired findings are excluded unless explicitly requested.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
        query: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string' },
        status: { type: 'string', enum: ['lead', 'confirmed', 'stale', 'retired'] },
        include_archived: { type: 'boolean', default: false, description: 'Include usage-decayed archived findings; default false.' },
        limit: { type: 'number', minimum: 1, maximum: 25, description: 'Default 10; maximum 25.' },
      },
      required: ['project', 'query'],
    },
  },
  {
    name: 'orbit_get_review_detail',
    description: 'Get the full Apollo review detail for a queued prompt, including raw verdict, parsed review JSON, and fallback attribution.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project slug.' },
        promptNumber: { type: ['string', 'number'], description: 'Prompt number e.g. "4662" or "4662a".' },
      },
      required: ['project', 'promptNumber'],
    },
  },
  {
    name: 'orbit_code_search',
    description:
      'Search indexed source code through Memtrace semantic/hybrid search. ' +
      'Pass scope:"project" (or repo_id / an absolute file_path) when looking for something in the current project. ' +
      'The default is an unscoped workspace search, which ranks across every indexed repo. ' +
      'Returns matching symbols and file locations. Memtrace must be installed and indexed for useful results.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural-language code query, symbol name, function name, or error text to search for.' },
        project: { type: 'string', description: 'Project slug, used when scope is "project".' },
        scope: { type: 'string', enum: ['workspace', 'project'], description: 'Search scope. "workspace" (default) searches every indexed project; "project" narrows to the given project.' },
        repo_id: { type: 'string', description: 'Optional Memtrace repository id to constrain the search to a single repo.' },
        file_path: { type: 'string', description: 'Optional absolute file path to scope the search to the repo that contains it.' },
        limit: { type: 'number', description: 'Maximum results to return. Default: 20.' },
        include_diagnostics: { type: 'boolean', description: 'Include Memtrace diagnostic ranking fields when available. Default: false.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'orbit_recall_decision',
    description:
      'Recall the WHY behind code from Memtrace Cortex — past decisions, bans, and conventions ' +
      'captured from commits, saves, and conversations. Free-text query.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural-language question or the code area in question, e.g. "why is the queue single-threaded".' },
        project: { type: 'string', description: 'Optional project slug to scope decisions to that repo. Omit for machine-global recall.' },
        limit: { type: 'number', description: 'Maximum decisions to return. Default: 8.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'orbit_why_here',
    description: 'Explain the governing Cortex decision/conversation lineage for one Memtrace symbol id. Use a symbol_id returned by Memtrace code search.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol_id: { type: 'string', description: 'Positive MemCortex symbol node id returned by Memtrace.' },
      },
      required: ['symbol_id'],
    },
  },
  ...HOST_SENSITIVE_READ_TOOL_DEFINITIONS,

  // ── Godot MCP Proxy Tools ──
  {
    name: 'orbit_godot_list_projects',
    description: 'Find Godot projects in a directory. Requires godotMcp configured in the canonical Orbit config file.',
    inputSchema: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: 'Path to scan for Godot projects.' },
      },
      required: ['directory'],
    },
  },
  {
    name: 'orbit_godot_get_project_info',
    description: 'Get Godot project metadata and file counts. Requires godotMcp configured.',
    inputSchema: {
      type: 'object',
      properties: {
        project_path: { type: 'string', description: 'Path to the Godot project.' },
      },
      required: ['project_path'],
    },
  },
  {
    name: 'orbit_godot_launch_editor',
    description: 'Open the Godot editor for a project. Requires godotMcp configured.',
    inputSchema: {
      type: 'object',
      properties: {
        project_path: { type: 'string', description: 'Path to the Godot project.' },
      },
      required: ['project_path'],
    },
  },
  {
    name: 'orbit_godot_run_project',
    description: 'Run a Godot project in debug mode. Requires godotMcp configured.',
    inputSchema: {
      type: 'object',
      properties: {
        project_path: { type: 'string', description: 'Path to the Godot project.' },
      },
      required: ['project_path'],
    },
  },
  {
    name: 'orbit_godot_stop_project',
    description: 'Stop a running Godot project. Requires godotMcp configured.',
    inputSchema: {
      type: 'object',
      properties: {
        project_path: { type: 'string', description: 'Path to the Godot project.' },
      },
      required: ['project_path'],
    },
  },
  {
    name: 'orbit_godot_get_debug_output',
    description: 'Get debug output from a running Godot project. Requires godotMcp configured.',
    inputSchema: {
      type: 'object',
      properties: {
        project_path: { type: 'string', description: 'Path to the Godot project.' },
      },
      required: ['project_path'],
    },
  },
  {
    name: 'orbit_godot_get_version',
    description: 'Get installed Godot version. Requires godotMcp configured.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'orbit_godot_create_scene',
    description: 'Create a new .tscn scene file. Requires godotMcp configured.',
    inputSchema: {
      type: 'object',
      properties: {
        project_path: { type: 'string', description: 'Path to the Godot project.' },
        scene_name: { type: 'string', description: 'Name for the new scene.' },
      },
      required: ['project_path', 'scene_name'],
    },
  },
  {
    name: 'orbit_godot_add_node',
    description: 'Add a node to an existing scene. Requires godotMcp configured.',
    inputSchema: {
      type: 'object',
      properties: {
        scene_path: { type: 'string', description: 'Path to the .tscn scene file.' },
        node_type: { type: 'string', description: 'Godot node type (e.g. Node2D, Sprite2D).' },
        node_name: { type: 'string', description: 'Name for the new node.' },
        parent_path: { type: 'string', description: 'Optional path to parent node within the scene.' },
      },
      required: ['scene_path', 'node_type', 'node_name'],
    },
  },
  {
    name: 'orbit_godot_save_scene',
    description: 'Save scene changes. Requires godotMcp configured.',
    inputSchema: {
      type: 'object',
      properties: {
        scene_path: { type: 'string', description: 'Path to the .tscn scene file.' },
      },
      required: ['scene_path'],
    },
  },
  // ── Cloudflare Tools ──
  {
    name: 'orbit_cloudflare_dns_list',
    description: 'List DNS records for a Cloudflare zone. Read-write tool. Defaults to sivants.com. Requires "cloudflare api edit" token in vault.',
    inputSchema: {
      type: 'object',
      properties: {
        zone: { type: 'string', description: 'Domain name (default: sivants.com).' },
      },
      required: [],
    },
  },
  {
    name: 'orbit_cloudflare_dns_upsert',
    description: 'Create or update a DNS record. If a record with the same name+type exists it is patched, otherwise a new one is created. WRITE tool — requires approval.',
    inputSchema: {
      type: 'object',
      properties: {
        zone:    { type: 'string', description: 'Domain name (default: sivants.com).' },
        type:    { type: 'string', description: 'DNS record type (A, AAAA, CNAME, TXT, MX, etc).' },
        name:    { type: 'string', description: 'Record name (e.g. "app.sivants.com").' },
        content: { type: 'string', description: 'Record value (e.g. IP address or target).' },
        proxied: { type: 'boolean', description: 'Whether to proxy through Cloudflare (default: false for new, unchanged for updates).' },
      },
      required: ['type', 'name', 'content'],
    },
  },
  {
    name: 'orbit_cloudflare_dns_delete',
    description: 'Delete a DNS record by name. Deletes all records matching the name (and optionally type). WRITE tool — requires approval.',
    inputSchema: {
      type: 'object',
      properties: {
        zone: { type: 'string', description: 'Domain name (default: sivants.com).' },
        name: { type: 'string', description: 'Record name to delete.' },
        type: { type: 'string', description: 'DNS record type filter (optional — deletes all types if omitted).' },
      },
      required: ['name'],
    },
  },
  {
    name: 'orbit_cloudflare_tunnel_list',
    description: 'List all Cloudflare tunnels on the account. Returns id, name, status, and created_at.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'orbit_cloudflare_tunnel_get_config',
    description: 'Get ingress configuration for a Cloudflare tunnel. Returns the ingress rules array.',
    inputSchema: {
      type: 'object',
      properties: {
        tunnel_id: { type: 'string', description: 'Cloudflare tunnel ID.' },
      },
      required: ['tunnel_id'],
    },
  },
  {
    name: 'orbit_cloudflare_tunnel_set_config',
    description: 'Update ingress rules for a Cloudflare tunnel. Automatically appends http_status:404 catchall if missing. WRITE tool — requires approval.',
    inputSchema: {
      type: 'object',
      properties: {
        tunnel_id: { type: 'string', description: 'Cloudflare tunnel ID.' },
        ingress:   { type: 'array', items: { type: 'object', properties: { hostname: { type: 'string' }, service: { type: 'string' } }, required: ['service'] }, description: 'Array of ingress rules ({ hostname?, service }).' },
      },
      required: ['tunnel_id', 'ingress'],
    },
  },
  {
    name: 'orbit_cloudflare_cert_list',
    description: 'List edge certificates for a Cloudflare zone. Returns hosts, type, status, and expires_on.',
    inputSchema: {
      type: 'object',
      properties: {
        zone: { type: 'string', description: 'Domain name (default: sivants.com).' },
      },
      required: [],
    },
  },
  // ── Railway Deployments ──
  {
    name: 'orbit_railway_deployments',
    description: 'List recent deployments for a Railway service. Returns id, status, createdAt, commitMessage. Preferred: pass "project" (Orbit slug) — resolves IDs from config. Or pass projectId + serviceId directly.',
    inputSchema: {
      type: 'object',
      properties: {
        project:   { type: 'string', description: 'Orbit project slug.' },
        projectId: { type: 'string', description: 'Railway project ID (alternative to project slug).' },
        serviceId: { type: 'string', description: 'Railway service ID (required if using projectId).' },
      },
      required: [],
    },
  },
  // ── DanceOS Integration Tools (built-in MCP proxy — #2240) ──
  ...DANCEOS_TOOL_DEFS,
];

// ── Provider format converters ────────────────────────────────

/**
 * Recursively sanitize a JSON Schema object for Gemini's function_declarations format.
 * Gemini does not support array types (e.g. ["string", "null"]) — it requires a single
 * type string. This function deep-clones the schema and normalizes any array types to
 * their first non-null element, defaulting to "string" if none is found.
 */
function sanitizeSchemaForGemini(schema, _ctx = { toolName: '<unknown>', path: '' }) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map((s, i) =>
    sanitizeSchemaForGemini(s, { ..._ctx, path: `${_ctx.path}[${i}]` })
  );

  const result = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'type' && Array.isArray(value)) {
      // Pick first non-null type, or fall back to 'string'
      const base = value.find(t => t !== 'null') ?? 'string';
      result[key] = base;
    } else if (value && typeof value === 'object') {
      const childPath = _ctx.path ? `${_ctx.path}.${key}` : key;
      result[key] = sanitizeSchemaForGemini(value, { ..._ctx, path: childPath });
    } else {
      result[key] = value;
    }
  }

  // Defensive walk (audit-1476): Gemini's OpenAPI-3.0 subset rejects array nodes
  // whose `items` is missing or lacks any type discriminator. A single bad schema
  // 400s the entire 107-tool request, with the symptom being Apollo emitting
  // `tool_code` Python pseudocode instead of real functionCalls. Patch in place
  // and warn loudly so the source schema gets fixed.
  // Gemini's OpenAPI-3.0 subset rejects `anyOf` branches that carry only a
  // `required` list — the "either campaignId or id" idiom. Google answers 400 with
  // "required: only allowed for OBJECT type" and "property is not defined", and a
  // single bad declaration fails the WHOLE tool array, which disables Apollo's
  // Gemini routing at boot and silently drops it to Haiku. Measured 2026-09-04:
  // orbit_danceos_get_campaign_stats (declaration 72 of 76) took down both
  // gemini-3.1-flash-lite and gemini-3.5-flash-lite.
  //
  // The constraint is genuinely inexpressible in Gemini's subset, so encode it in
  // the description instead of dropping it silently: the model still learns that
  // one of the alternatives is needed, and the executor keeps validating for real.
  // Branches that DO describe a shape (a type, properties, an enum) are left alone.
  if (Array.isArray(result.anyOf)) {
    const requiredOnly = result.anyOf.filter(branch => branch && typeof branch === 'object'
      && Array.isArray(branch.required)
      && Object.keys(branch).length === 1);
    if (requiredOnly.length === result.anyOf.length && requiredOnly.length > 0) {
      const alternatives = requiredOnly
        .map(branch => branch.required.join(' + '))
        .filter(Boolean);
      delete result.anyOf;
      if (alternatives.length) {
        const note = `Provide one of: ${alternatives.join(', or ')}.`;
        result.description = result.description ? `${result.description} ${note}` : note;
      }
      console.warn(`[gemini-schema] tool=${_ctx.toolName} path=${_ctx.path || '<root>'} anyOf of bare required[] is not expressible in Gemini's schema subset — folded into the description.`);
    }
  }
  if (result.type === 'array') {
    const items = result.items;
    const itemsHasTypeInfo = items && typeof items === 'object' &&
      ('type' in items || 'anyOf' in items || 'oneOf' in items || '$ref' in items);
    if (!itemsHasTypeInfo) {
      console.warn(`[gemini-schema] tool=${_ctx.toolName} path=${_ctx.path || '<root>'} array.items missing type — defaulting to string. Fix the source schema.`);
      result.items = { type: 'string' };
    }
  }

  return result;
}

/**
 * Format tool definitions for a specific provider's API format.
 * @param {'anthropic'|'openai'|'google'|'local'} provider
 * @returns {object[]} tools array ready to pass to the API
 */
export function formatToolsForProvider(provider, options = {}) {
  const allowedToolNames = Array.isArray(options.allowedToolNames) ? new Set(options.allowedToolNames) : null;
  const selectedDefs = allowedToolNames
    ? ORBIT_TOOL_DEFS.filter(t => allowedToolNames.has(t.name))
    : ORBIT_TOOL_DEFS;
  const toolDefs = options.apolloCompact === true
    ? buildApolloTurnToolDefinitions(selectedDefs, { onboarding: options.apolloOnboarding === true }).map(t => ({ ...t, inputSchema: t.parameters }))
    : selectedDefs;
  if (provider === 'anthropic') {
    return toolDefs.map(t => ({
      name:         t.name,
      description:  t.description,
      input_schema: t.inputSchema,
    }));
  }
  if (provider === 'openai' || provider === 'local') {
    return toolDefs.map(t => ({
      type: 'function',
      function: {
        name:        t.name,
        description: t.description,
        parameters:  t.inputSchema,
      },
    }));
  }
  if (provider === 'google') {
    // Curated Apollo tool surface (audit-1476 follow-up). With the full 107-tool
    // array, Gemini (both 2.5-flash and 3.1-flash-lite-preview) silently
    // degrades to function-as-text output (`orbit_queue_prompt(project='...')`
    // as a string instead of a real functionCall block). With ~20 tools both
    // models return clean functionCall JSON. Diagnostic evidence in
    // scripts/diagnostics/test-apollo-proxy.js A/B/C tests.
    //
    // Apollo is designed to RUN Orbit itself (queue, status, context, image gen).
    // Heavy lifting (deployment, db, code edits, github ops, monitoring) lives
    // in outside chats with full-tool MCP access. Adding a tool here means
    // Apollo genuinely needs it for in-app workflows; if in doubt, leave it out
    // and reach for it via outside chat.
    const APOLLO_TOOL_NAMES = allowedToolNames || new Set(APOLLO_MODEL_FACING_TOOL_NAMES);
    return [{
      functionDeclarations: toolDefs
        .filter(t => APOLLO_TOOL_NAMES.has(t.name))
        .map(t => ({
          name:        t.name,
          description: t.description,
          parameters:  sanitizeSchemaForGemini(t.inputSchema, { toolName: t.name, path: '' }),
        })),
    }];
  }
  return [];
}

// ── Web fetch ─────────────────────────────────────────────────

/**
 * Fetch a URL and return stripped plain text.
 * @param {string} url
 * @param {number} maxChars
 * @returns {Promise<string>}
 */
export async function fetchWebPage(url, maxChars = 20000) {
  // #8573 — public internet only; local and private addresses are refused.
  const res = await guardedFetch(url, {
    headers: { 'User-Agent': 'Orbit/2.0 (+https://sivants.com)' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);

  const contentType = res.headers.get('content-type') || '';
  const raw = await res.text();

  // If not HTML, return raw text directly
  if (!contentType.includes('html')) {
    return raw.slice(0, Math.min(maxChars, 50000));
  }

  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    .replace(/<nav[\s\S]*?<\/nav>/gi, '')
    .replace(/<footer[\s\S]*?<\/footer>/gi, '')
    .replace(/<header[\s\S]*?<\/header>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, Math.min(maxChars, 50000));
}

// ── Local tool executor ───────────────────────────────────────

/**
 * Create a tool executor bound to the given config.
 * Returns an async function: execute(name, args) → result (JSON-serializable)
 * @param {object} config — Orbit config object (config.projects, config.globalContextDir)
 */
export function createToolExecutor(config, { onQueue, stagingStore, requireApproval, broadcast, callSivants, kickOffMemtracePreflight, queueEnqueueForApproval = queueEnqueue, logFn, getCompletionEntries, getProjectionViewEntries, memtraceProxy = null, readRoots: scopedReadRoots = null, restrictCodeSearchToProject = false } = {}) {
  const emitLog = typeof logFn === 'function' ? logFn : log;
  const resolveProject = (slug) => {
    if (!slug) return { error: '"project" parameter is required.' };
    const p = config.projects[slug];
    if (!p) return { error: `Project '${slug}' not found. Available: ${Object.keys(config.projects).join(', ')}` };
    return { project: p };
  };

  const kickOffPreflight = (queueRowId, projectSlug, promptContent) => {
    if (typeof kickOffMemtracePreflight !== 'function') return;
    try {
      kickOffMemtracePreflight(queueRowId, projectSlug, promptContent);
    } catch {
      // Preflight is advisory; approval staging must remain non-blocking.
    }
  };

  async function loadCompletionEntriesForTool(slug, project, { count = 20, number = undefined } = {}) {
    if (typeof getCompletionEntries === 'function') {
      return getCompletionEntries(slug, config, false, number != null ? 0 : count);
    }
    const logPath = join(project.path, project.completion_log || 'COMPLETION_LOG.md');
    if (number != null) return parseCompletionEntriesAsync(logPath, 0, number);
    return parseCompletionEntries(logPath, count, undefined);
  }

  async function enrichCompletionEntriesForTool(slug, project, entries) {
    let projectionEntries = [];
    try {
      const projectionResult = typeof getProjectionViewEntries === 'function'
        ? await getProjectionViewEntries(slug)
        : [];
      projectionEntries = Array.isArray(projectionResult) ? projectionResult : [];
    } catch {
      projectionEntries = [];
    }
    const projectionLookup = buildProjectionNoteLookup(projectionEntries);
    const projectionByNumber = new Map();
    for (const entry of projectionEntries) {
      const key = String(entry?.number ?? '').trim().toLowerCase();
      if (key && !projectionByNumber.has(key)) projectionByNumber.set(key, entry);
    }
    let archiveNotes = null;
    let activeDescriptions = new Map();
    try {
      const logPath = join(project.path, project.completion_log || 'COMPLETION_LOG.md');
      archiveNotes = getCompletionArchiveNotesMap(getCompletionArchivePath(logPath));
      activeDescriptions = new Map(
        (await parseActiveOnly(logPath, { limit: 0 })).map(entry => [
          String(entry?.number ?? '').trim().toLowerCase(),
          entry?.description || null,
        ]),
      );
    } catch {
      archiveNotes = new Map();
    }
    const canonicalStatusLabel = (row) => {
      const verdict = String(row?.verdict || '').trim().toLowerCase();
      if (verdict === 'shipped') return '✅ Shipped';
      if (verdict === 'partial' || verdict === 'integrated_not_published') return '⚠️ Partial';
      if (verdict === 'failed' || verdict === 'evidence_incomplete' || verdict === 'evidence_conflict') return '❌ Failed';
      if (verdict === 'cancelled') return '🚫 Cancelled';
      return null;
    };
    const canonicalCommit = (row) => [
      row?.integrated_commit_hash,
      row?.commit_verified_hash,
      row?.run_commit_hash,
      row?.reported_commit_hash,
    ].map(value => String(value || '').trim().toLowerCase())
      .find(value => /^[0-9a-f]{7,64}$/i.test(value)) || null;
    return (Array.isArray(entries) ? entries : []).map((entry) => {
      const key = String(entry?.number ?? '').trim().toLowerCase();
      const projectionEntry = projectionByNumber.get(key) || projectionByNumber.get(key.replace(/[a-z]+$/, '')) || null;
      let queueRow = null;
      try {
        const rowId = entry?.queueRowId || projectionEntry?.queueRowId || null;
        queueRow = rowId != null
          ? getQueueRowById(Number(rowId))
          : getPromptRowByProjectNumber(slug, entry?.number);
      } catch { queueRow = null; }
      const notes = resolveCompletionSummary({
        projectionEntry,
        projectionLookup,
        entry,
        archiveNotes,
        number: entry?.number,
        description: entry?.description || projectionEntry?.description || null,
        titleContext: [
          entry?.description,
          projectionEntry?.description,
          activeDescriptions.get(key),
          activeDescriptions.get(key.replace(/[a-z]+$/, '')),
        ],
      });
      return {
        number: entry?.number ?? projectionEntry?.number ?? null,
        description: entry?.description || projectionEntry?.description || null,
        ...(canonicalStatusLabel(queueRow) ? { status: canonicalStatusLabel(queueRow) } : {}),
        ...(canonicalStatusLabel(queueRow) ? {} : (projectionEntry?.status != null ? { status: projectionEntry.status } : {})),
        ...(canonicalCommit(queueRow)
          ? { commit: canonicalCommit(queueRow) }
          : { commit: projectionEntry?.commit ?? entry?.commit ?? null }),
        finalState: projectionEntry?.finalState ?? entry?.finalState ?? null,
        commitDisplay: projectionEntry?.commitDisplay ?? entry?.commitDisplay ?? null,
        date: entry?.date ?? projectionEntry?.date ?? entry?.timestamp ?? null,
        reportSummary: projectionEntry?.reportSummary ?? entry?.reportSummary ?? null,
        notes,
        notesTruncated: entry?.notesTruncated === true || projectionEntry?.notesTruncated === true,
        terminalReason: projectionEntry?.terminalReason ?? entry?.terminalReason ?? null,
        searchText: [entry?.notes, projectionEntry?.notes, projectionEntry?.reportSummary, entry?.reportSummary]
          .filter(Boolean).join(' '),
        queueRowId: queueRow?.id || entry?.queueRowId || projectionEntry?.queueRowId || null,
        flags: projectionEntry?.flags || entry?.flags || [],
      };
    });
  }

  // Resolves a Vercel project name → prj_xxx ID. Caches result in the Orbit
  // project config (projectSlug) if provided. No-ops if already starts with "prj_".
  const resolveVercelProjectId = async (projectIdOrName, token, projectSlug = null) => {
    if (projectIdOrName.startsWith('prj_')) return projectIdOrName;
    const res = await fetch(`https://api.vercel.com/v9/projects/${encodeURIComponent(projectIdOrName)}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res.status === 401 || res.status === 403) {
      throw Object.assign(new Error('Vercel auth failed — check VERCEL_TOKEN in vault'), { _vercelError: true });
    }
    if (!res.ok) {
      throw Object.assign(
        new Error(`Vercel project '${projectIdOrName}' not found — check the project name matches exactly in Vercel dashboard (status ${res.status})`),
        { _vercelError: true }
      );
    }
    const data = await res.json();
    const resolvedId = data.id;
    log(`[vercel] Resolved Vercel project name '${projectIdOrName}' → ${resolvedId}${projectSlug ? ' (cached)' : ''}`);
    if (projectSlug && config.projects[projectSlug]) {
      config.projects[projectSlug].vercel_project_id = resolvedId;
      try { saveConfig(config); } catch (e) { log(`[vercel] Cache write failed: ${e.message}`); }
    }
    return resolvedId;
  };

  return async function execute(name, args) {
    if (args?.project) args = { ...args, project: projectLedgerKey(config, args.project) || args.project };
    // ── orbit_find_tool ──
    // Keyword search over the full registry. Returns schemas so the model can then
    // call the tool via orbit_call_tool without ever having its schema in-prompt.
    if (name === 'orbit_find_tool') {
      const query = String(args?.query || '').trim().toLowerCase();
      if (!query) return { error: '"query" parameter is required.' };
      const limit = Math.min(Math.max(Number(args?.limit) || 8, 1), 25);
      const terms = query.split(/\s+/).filter(Boolean);
      const scored = ORBIT_TOOL_DEFS
        .map((def) => {
          const haystack = `${def.name} ${def.description || ''}`.toLowerCase();
          // Name matches outrank description matches so "git" surfaces orbit_git_* first.
          const score = terms.reduce((acc, term) => {
            if (def.name.toLowerCase().includes(term)) return acc + 2;
            if (haystack.includes(term)) return acc + 1;
            return acc;
          }, 0);
          return { def, score };
        })
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || a.def.name.localeCompare(b.def.name))
        .slice(0, limit);
      if (!scored.length) {
        return { query, matches: [], hint: 'No tool matched. Try a broader keyword, or orbit_find_tool({query: "list"}) to browse.' };
      }
      return {
        query,
        matches: scored.map(({ def }) => ({
          name: def.name,
          description: def.description,
          inputSchema: def.inputSchema,
        })),
        next_step: 'Call the tool with orbit_call_tool({name, args}).',
      };
    }

    // ── orbit_call_tool ──
    // Dispatch by name into this same executor. Guarded against self-recursion so a
    // model that nests the call cannot spin.
    if (name === 'orbit_call_tool') {
      const target = String(args?.name || '').trim();
      if (!target) return { error: '"name" parameter is required.' };
      if (target === 'orbit_call_tool' || target === 'orbit_find_tool') {
        return { error: `orbit_call_tool cannot invoke ${target}. Call the target tool directly.` };
      }
      if (!ORBIT_TOOL_DEFS.some((def) => def.name === target)) {
        return { error: `Unknown tool '${target}'. Use orbit_find_tool to look up the exact name.` };
      }
      const targetArgs = (args?.args && typeof args.args === 'object' && !Array.isArray(args.args)) ? args.args : {};
      return execute(target, targetArgs);
    }

    // ── orbit_web_fetch ──
    if (name === 'orbit_web_fetch') {
      if (!args.url) return { error: '"url" parameter is required.' };
      try {
        const text = await fetchWebPage(args.url, args.maxChars || 20000);
        return { url: args.url, length: text.length, text };
      } catch (err) {
        return { error: err.message, url: args.url };
      }
    }

    // ── orbit_status ──
    if (name === 'orbit_status') {
      if (args.project) {
        const { project, error } = resolveProject(args.project);
        if (error) return { error };
        return { ...buildStatusForProject(args.project, project), slug: project.currentSlug || args.project };
      }
      return buildAllStatuses(config.projects).map(status => ({ ...status, slug: config.projects[status.slug].currentSlug || status.slug }));
    }

    // ── orbit_list_projects ──
    if (name === 'orbit_list_projects') {
      const statuses = buildAllStatuses(matchingProjects(config, args?.query));
      const projects = statuses.map(s => ({
        slug: config.projects[s.slug].currentSlug || s.slug,
        project_id: config.projects[s.slug].id,
        display_name: s.project,
        path: config.projects[s.slug].path,
        status: s.code_status,
        current_prompt: s.current_prompt,
      }));
      return args?.query ? { ambiguous: projects.length > 1, projects } : { projects };
    }

    // ── orbit_create_project ──
    if (name === 'orbit_create_project') {
      if (!args.slug) return { success: false, error: '"slug" parameter is required.' };
      if (!args.name) return { success: false, error: '"name" parameter is required.' };
      const slug = args.slug.toLowerCase().replace(/\s+/g, '-');
      const projectPath = args.path ? resolve(args.path) : join(resolveCanonicalProjectsRoot(config), slug);
      try {
        const result = await createRegisteredProject({
          slug,
          name: args.name,
          projectPath,
          existingProjects: config.projects,
        });
        await ensureProjectOrbitMcpAccess(slug);
        config.projects[slug] = result.project;
        return {
          success: true,
          slug,
          name: args.name,
          path: result.project.path,
          filesWritten: result.filesWritten,
          git: result.git,
          qaBootstrapped: result.qaBootstrapped,
        };
      } catch (err) {
        delete config.projects[slug];
        return { success: false, error: err.message };
      }
    }

    // ── orbit_status_markdown ──
    if (name === 'orbit_status_markdown') {
      if (args.project) {
        const { project, error } = resolveProject(args.project);
        if (error) return { error };
        return { markdown: formatStatusMarkdown(buildStatusForProject(args.project, project)) };
      }
      return { markdown: buildAllStatuses(config.projects).map(formatStatusMarkdown).join('\n\n---\n\n') };
    }

    // ── orbit_get_context ──
    if (name === 'orbit_get_context') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      return { context: getAllContext(args.project, project, config.globalContextDir, config.defaultsGlobalDir, config.coreContextDir, { logger: log }) };
    }

    if (name === 'orbit_read_reference') {
      let pinnedContext = {};
      if (String(args.id || '').startsWith('pin/')) {
        try {
          const row = queueGetDb().prepare('SELECT f.id, f.context_pins FROM apollo_conversations c JOIN apollo_folders f ON f.id = c.folder_id WHERE c.id = ?').get(args.conversationId || '');
          if (row) pinnedContext = { folderId: row.id, pins: JSON.parse(row.context_pins || '[]') };
        } catch { return { error: 'Pinned conversation context unavailable.' }; }
      }
      return readApolloReference(config, args, resolve(dirname(fileURLToPath(import.meta.url)), '..'), pinnedContext);
    }

    // ── orbit_get_context_file ──
    if (name === 'orbit_get_context_file') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      if (!args.name) return { error: '"name" parameter is required.' };
      const contextDir = join(project.path, project.context_dir);
      const file = getContextFile(contextDir, args.name, config.globalContextDir)
        || getContextFile(config.globalContextDir, args.name, config.globalContextDir)
        || getGlobalContextFileResolved(config.globalContextDir, config.defaultsGlobalDir, config.coreContextDir, args.name, { projectConfig: project });
      if (!file) {
        return { error: `File '${args.name}' not found.`, available_project: listContextFiles(contextDir).map(f => f.name), available_global: listContextFiles(config.globalContextDir).map(f => f.name) };
      }
      return { name: args.name, content: file.content };
    }

    // ── orbit_list_context ──
    if (name === 'orbit_list_context') {
      if (!args.project) {
        const globalFiles = listGlobalFilesWithSource(config.globalContextDir, config.defaultsGlobalDir, config.coreContextDir).map(f => ({ ...f, source: 'global' }));
        return { files: globalFiles };
      }
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      const contextDir = join(project.path, project.context_dir);
      const globalFiles = listGlobalFilesWithSource(config.globalContextDir, config.defaultsGlobalDir, config.coreContextDir, { projectConfig: project }).map(f => ({ ...f, source: 'global' }));
      const projectFiles = listContextFiles(contextDir).map(f => ({ ...f, source: 'project' }));
      return { project: project.display_name, files: [...globalFiles, ...projectFiles] };
    }

    // ── orbit_get_completions ──
    if (name === 'orbit_get_completions') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      const count = typeof args.count === 'number' ? args.count : 20;
      let number = args.number != null ? String(args.number) : undefined;
      const search = args.search ? String(args.search).toLowerCase() : undefined;
      // Correction-ledger canonicalization (repository ledger + legacy config import).
      const correction = projectPromptNumberCorrectionState({
        ...(config.projects[args.project] || {}),
        slug: args.project,
      });
      if (number != null) number = canonicalizePromptNumberLabel(number, correction.ledger).number || number;
      const suppressedRanges = correction.suppressedRanges.length ? correction.suppressedRanges : null;
      const suppress = (e) => suppressedRanges && _isSuppressed(e.number, suppressedRanges);

      const rawEntries = await loadCompletionEntriesForTool(args.project, project, {
        count: number != null || search != null ? 0 : count,
        number,
      });
      let entries = await enrichCompletionEntriesForTool(args.project, project, suppressedRanges ? rawEntries.filter(e => !suppress(e)) : rawEntries);

      if (search != null) {
        const hits = entries.filter(e => {
          const haystack = [e.number, e.description, e.status, e.commit, e.date, e.notes, e.searchText, e.model]
            .filter(Boolean).join(' ').toLowerCase();
          return haystack.includes(search);
        });
        const selected = count > 0 ? hits.slice(0, Math.min(count, COMPLETION_TOOL_MAX_ENTRIES)) : hits.slice(0, COMPLETION_TOOL_MAX_ENTRIES);
        const fitted = fitCompletionEntriesForTool(selected, {
          metadata: { search, total_scanned: entries.length },
        });
        const result = { entries: fitted.entries, search, total_scanned: entries.length };
        if (fitted.notesLimit === 0) result.notesTruncation = 'Notes omitted to fit the transport limit. Use orbit_get_completion_full with number for full details.';
        else if (Number.isFinite(fitted.notesLimit)) result.notesTruncation = `Notes trimmed to ${fitted.notesLimit} chars to fit the transport limit. Use orbit_get_completion_full with number for full details.`;
        if (fitted.dropped > 0) {
          result.degraded = { truncated: true, reason: 'entries_dropped_to_fit_transport_limit', droppedEntries: fitted.dropped };
          result.notice = `Showing ${fitted.entries.length} of ${selected.length} matching completion entries; ${fitted.dropped} older entr${fitted.dropped === 1 ? 'y was' : 'ies were'} omitted to fit the transport limit. Use a narrower search or orbit_get_completion_full with number.`;
        }
        return result;
      }

      if (number != null) {
        const needle = String(number).trim().toLowerCase().replace(/^#/, '');
        entries = entries.filter(e => String(e.number ?? '').trim().toLowerCase() === needle);
      }
      const selected = entries.slice(0, count > 0 ? Math.min(count, COMPLETION_TOOL_MAX_ENTRIES) : COMPLETION_TOOL_MAX_ENTRIES);
      const fitted = fitCompletionEntriesForTool(selected);
      const result = { entries: fitted.entries };
      if (fitted.notesLimit === 0) result.notesTruncation = 'Notes omitted to fit the transport limit. Use orbit_get_completion_full with number for full details.';
      else if (Number.isFinite(fitted.notesLimit)) result.notesTruncation = `Notes trimmed to ${fitted.notesLimit} chars to fit the transport limit. Use orbit_get_completion_full with number for full details.`;
      if (fitted.dropped > 0) {
        result.degraded = { truncated: true, reason: 'entries_dropped_to_fit_transport_limit', droppedEntries: fitted.dropped };
        result.notice = `Showing ${fitted.entries.length} of ${selected.length} completion entries; ${fitted.dropped} older entr${fitted.dropped === 1 ? 'y was' : 'ies were'} omitted to fit the transport limit. Use a narrower count or orbit_get_completion_full with number.`;
      }
      return result;
    }

    if (name === 'orbit_register_completion') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      try {
        return await queueRegisterCompletionRecord({
          project: args.project,
          projectPath: project.path,
          promptLabel: args.prompt_label,
          status: args.status,
          summary: args.summary,
          commitHash: args.commit_hash ?? null,
          prNumber: args.pr_number ?? null,
          queueRowId: args.queue_row_id ?? null,
          launchAttemptId: args.launch_attempt_id ?? null,
          runToken: args.run_token ?? null,
          reportText: args.report_text ?? null,
          notes: args.notes ?? null,
          source: 'orbit_register_completion',
          projectConfig: project,
          logFn: (decision) => emitLog(`[completion-registration] ${JSON.stringify(decision)}`),
        });
      } catch (err) {
        return { error: 'completion_registration_refused', message: String(err?.message || err) };
      }
    }

    if (name === 'orbit_register_diary') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      try {
        return registerExternalDiaryRun({
          project,
          runId: args.run_id,
          diaryPath: args.diary_path,
          // The viewer resolves a diary from config alone, so a path supplied only as a
          // tool argument leaves the run unreachable. Persist it on first use.
          persistDiaryPath: (resolvedPath) => {
            const slug = args.project;
            if (!slug || !config.projects?.[slug]) return;
            config.projects[slug].diaryPath = resolvedPath;
            saveConfig(config);
            emitLog(`[diary] persisted diaryPath='${resolvedPath}' for ${slug} so the Diary tab can find this run`);
          },
        });
      } catch (err) {
        return { error: 'diary_registration_refused', message: String(err?.message || err) };
      }
    }

    if (name === 'orbit_start_worktree_session') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      const sessionId = String(args.session_id || randomUUID());
      try {
        const result = await provisionSessionWorktree({
          projectRoot: project.path,
          projectId: project.id,
          sessionId,
          kind: 'external-agent',
          configuredBranch: project.settings?.worktree?.workspaceBranch
            ? project.gitPublish?.branch ?? null
            : project.settings?.worktree?.canonicalBranch ?? null,
        });
        return {
          session_id: sessionId,
          working_directory: result.worktreePath,
          branch: result.branch,
          dependency_pool_slot_consumed: false,
          canonical_warning: result.canonicalWarning,
        };
      } catch (err) {
        return { error: 'session_worktree_provisioning_failed', message: String(err?.message || err) };
      }
    }

    if (name === 'orbit_end_worktree_session') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      try {
        return await endSessionWorktree({
          projectRoot: project.path,
          sessionId: args.session_id,
          kind: 'external-agent',
        });
      } catch (err) {
        return { error: 'session_worktree_cleanup_failed', message: String(err?.message || err) };
      }
    }

    if (name === 'orbit_rearm_dependency_guard') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      if (args.confirm !== true) {
        return { error: 'dependency_guard_rearm_confirmation_required', message: 'Set confirm=true only after the operator explicitly requests dependency guard re-verification.' };
      }
      const result = rearmCanonicalDependencyIntegrityMonitor({ projectRoot: project.path });
      return result.rearmed
        ? result
        : { ...result, error: 'dependency_guard_not_rearmed', message: result.status?.message || result.reason };
    }

    // ── orbit_get_completion_full ──
    if (name === 'orbit_get_completion_full') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      if (args.number == null || String(args.number).trim() === '') return { error: '"number" parameter is required.' };
      const logPath = join(project.path, project.completion_log);
      const correction = projectPromptNumberCorrectionState({ ...project, slug: args.project });
      const canonical = canonicalizePromptNumberLabel(args.number, correction.ledger).number;
      const labels = [...new Set([canonical, String(args.number), ...Object.keys(correction.renumberMap)
        .filter(label => correction.renumberMap[label] === canonical)].filter(Boolean))];
      let entries = [];
      for (const label of labels) {
        entries = await parseCompletionEntriesAsync(logPath, 0, label, { notesLimit: Infinity });
        if (entries.length) break;
      }
      if (!entries.length && typeof getCompletionEntries === 'function') {
        entries = (await getCompletionEntries(args.project, config, false, 0))
          .filter(entry => canonicalizePromptNumberLabel(entry.number, correction.ledger).number === canonical);
      }
      if (!entries.length) return { error: `No completion entry found for #${args.number}.` };
      return { entry: { ...entries[0], number: canonical || entries[0].number } };
    }

    // ── orbit_git_status ──
    if (name === 'orbit_git_status') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      const result = _runGitReadOnly(project.path, ['status', '--short']);
      if (result.error || result.status !== 0) return { error: _gitErrorMessage(result, args.project, 'status') };
      const status = String(result.stdout || '');
      return { status, isClean: status.trim().length === 0 };
    }

    // ── orbit_exec_shell ──
    if (name === 'orbit_exec_shell') {
      if (!args.command) return { error: '"command" parameter is required.' };
      // #2256 — when a project slug is given, auto-resolve cwd from the
      // registered project path so callers never need a separate orbit_status
      // round-trip just to learn the path. Explicit cwd still wins.
      let cwd = args.cwd;
      if (!cwd && args.project) {
        const { project, error } = resolveProject(args.project);
        if (error) return { error };
        cwd = project.path;
      }
      if (!cwd) return { error: 'Provide a "project" slug or an explicit "cwd".' };
      try {
        const res = await fetch(`http://127.0.0.1:${resolveOrbitPort()}/api/shell/exec`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ command: args.command, cwd }),
          signal: AbortSignal.timeout(35_000),
        });
        const data = await res.json().catch(async () => ({ error: await res.text() }));
        return data;
      } catch (err) {
        return { error: `orbit_exec_shell failed: ${err.message}` };
      }
    }

    // ── orbit_debug_oauth ──
    if (name === 'orbit_debug_oauth') {
      try {
        const res = await fetch(`http://127.0.0.1:${resolveOrbitPort()}/api/debug/oauth-test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(15_000),
        });
        const data = await res.json().catch(async () => ({ verdict: 'FAIL', error: await res.text() }));
        return data;
      } catch (err) {
        return { verdict: 'FAIL', error: `orbit_debug_oauth failed: ${err.message}` };
      }
    }

    // ── orbit_stash_resolve ──
    if (name === 'orbit_stash_resolve') {
      return await resolveStash({
        action: args.action,
        project: args.project,
        stashId: args.stash_id ?? args.stash_index,
        config,
        broadcast,
      });
    }

    // ── orbit_git_diff ──
    if (name === 'orbit_git_diff') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      const result = _runGitReadOnly(project.path, args.stat ? ['diff', '--stat', 'HEAD'] : ['diff', 'HEAD']);
      if (result.error || result.status !== 0) return { error: _gitErrorMessage(result, args.project, 'diff') };
      const clipped = _clipUtf8(result.stdout || '');
      return { diff: clipped.text, stat: !!args.stat, truncated: clipped.truncated };
    }

    // ── orbit_git_log ──
    if (name === 'orbit_git_log') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      const rawCount = typeof args.count === 'number' && Number.isFinite(args.count) ? args.count : 10;
      const count = Math.max(1, Math.min(50, Math.trunc(rawCount)));
      const result = _runGitReadOnly(project.path, ['log', '--oneline', `-${count}`]);
      if (result.error || result.status !== 0) return { error: _gitErrorMessage(result, args.project, 'log') };
      return { entries: _parseGitLogOneline(result.stdout || '') };
    }

    // ── orbit_git_show ──
    if (name === 'orbit_git_show') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      const hash = args.hash ? String(args.hash).trim() : 'HEAD';
      const result = _runGitReadOnly(project.path, ['show', '--stat', hash]);
      if (result.error || result.status !== 0) return { error: _gitErrorMessage(result, args.project, 'show') };
      const clipped = _clipUtf8(result.stdout || '');
      return { show: clipped.text, hash, truncated: clipped.truncated };
    }

    // ── orbit_handoff ──
    if (name === 'orbit_handoff') {
      const mode = args.mode === undefined || args.mode === null ? 'write' : String(args.mode).trim().toLowerCase();
      if (mode !== 'write' && mode !== 'update_project_default' && mode !== 'update_shared_default' && mode !== 'update_default') {
        return { error: 'Invalid orbit_handoff mode. Use "write", "update_project_default", or "update_shared_default".' };
      }
      const effectiveMode = mode === 'update_default' ? 'update_project_default' : mode;
      if (mode === 'update_default') {
        console.warn('[orbit_handoff] mode="update_default" is deprecated; use mode="update_project_default".');
      }
      if (effectiveMode === 'update_shared_default') {
        if (args.confirm !== true) {
          return updateSharedHandoffDefault(args.content, { confirm: args.confirm });
        }
        if (Object.prototype.hasOwnProperty.call(args, 'project')) {
          return { error: 'update_shared_default does not accept a project. Remove project to update the shared handoff rules.' };
        }
        const result = updateSharedHandoffDefault(args.content, { confirm: true });
        if (result.error) return result;
        return { updated: true, scope: 'shared', length: result.length };
      }
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      if (effectiveMode === 'update_project_default') {
        const result = updateProjectHandoffDefault(project, args.content);
        if (result.error) return result;
        return { updated: true, scope: 'project', project: args.project, length: result.length };
      }
      const result = updateCategorizedHandoff(args.project, args.category, args.content, config);
      if (result.needsInput) {
        return { needs_input: true, question: result.question };
      }
      if (result.error) return { error: result.error };
      return result;
    }

    // ── orbit_bootstrap_from_git ──
    if (name === 'orbit_bootstrap_from_git') {
      const { error } = resolveProject(args.project);
      if (error) return { error };
      try {
        return await bootstrapProjectFromGit({
          db: queueGetDb(),
          config,
          project: args.project,
          dryRun: args.dryRun === true,
          dryRunToken: args.dryRunToken || null,
          requesterIdentity: 'local-tool-executor',
          saveConfig,
          mode: String(args.mode || '').toLowerCase() === 'history' ? 'history' : 'convention',
          maxCommits: args.maxCommits,
          sinceDays: args.sinceDays,
        });
      } catch (bootstrapError) {
        return { error: bootstrapError.message, outcome: 'error' };
      }
    }

    // ── orbit_queue_list ──
    if (name === 'orbit_queue_list') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      // Bound at the source, newest-first — same contract as the MCP surface. This
      // path had the identical unbounded dump: status="all" materialized every row.
      // Default 20 — same measured reason as the MCP surface: ~425 chars/row means 50 rows
      // overflow the 10k transport ceiling and hand the work back to the truncator.
      const limit = Math.max(1, Math.min(typeof args.limit === 'number' ? args.limit : 20, 500));
      const rows = queueListActive(args.project, args.status || null, { limit, newestFirst: true, authoritative: true });
      const total = queueCountActive(args.project, args.status || null);
      const parsePromptNumber = (content) => {
        const match = (content || '').match(/Prompt\s*#(\d+)/i);
        return match ? parseInt(match[1], 10) : null;
      };
      const entries = rows.map(r => ({
        id: r.id,
        project: r.project,
        status: r.status,
        promptNumber: parsePromptNumber(r.content),
        description: (r.content || '').split('\n')[0].substring(0, 120),
        createdAt: r.created_at,
        metadata: r.metadata || {},
      }));
      const result = { showing: entries.length, total, entries };
      if (total > entries.length) {
        result.notice = `Showing ${entries.length} of ${total} (newest first). Pass a larger "limit" or a narrower "status" to see more.`;
      }
      return result;
    }

    // ── orbit_pipeline_errors ──
    if (name === 'orbit_pipeline_errors') {
      const { error } = resolveProject(args.project);
      if (error) return { error };
      const limit = typeof args.limit === 'number' ? args.limit : 20;
      const includeRetried = args.include_retried === true;
      // Bound the scan in SQL — same contract as the MCP surface (mcp-tools/queue.js).
      const scanWindow = Math.min(1000, Math.max(limit * 5, 100));
      const candidateRows = queueGetDb().prepare(`
        SELECT id, content, status, verdict, report_status, metadata, terminal_reason, created_at
        FROM prompts
        WHERE project = ?
          AND (verdict IS NOT NULL OR report_status IS NOT NULL OR status IN ('completed', 'partial', 'failed'))
        ORDER BY completed_at DESC, id DESC
        LIMIT ?
      `).all(args.project, scanWindow);
      const rows = candidateRows.filter(row => queueResolveVerdict(row) === 'failed');
      const parsePNum = (content) => {
        const match = (content || '').match(/Prompt\s*#(\d+)/i);
        return match ? parseInt(match[1], 10) : null;
      };
      let mapped = rows.map(r => {
        let meta = {};
        if (r.metadata) { try { meta = JSON.parse(r.metadata); } catch { /* ignore */ } }
        let term = {};
        if (r.terminal_reason) { try { term = JSON.parse(r.terminal_reason); } catch { /* ignore */ } }
        const gitDirty = meta.gitPreflightDirty;
        const dirtyWorktree = !!gitDirty;
        const dirtyFiles = Array.isArray(gitDirty?.paths)
          ? gitDirty.paths.map(p => String(p || '').trim()).filter(Boolean)
          : (gitDirty && typeof gitDirty.statusShort === 'string')
            ? gitDirty.statusShort.split('\n').map(l => l.trim()).filter(Boolean)
            : [];
        return {
          id: r.id,
          promptNumber: parsePNum(r.content),
          model: meta.resolvedModel || null,
          provider: meta.resolvedProvider || null,
          status: queueStatusForVerdict(queueResolveVerdict(r)),
          verdict: queueResolveVerdict(r),
          description: String(r.content || '').substring(0, 120),
          terminalState: term.state || null,
          terminalHeadline: term.headline || null,
          dirtyWorktree,
          dirtyFiles,
          fallbackTo: meta.fallback_to || null,
          createdAt: r.created_at,
        };
      });
      if (!includeRetried) mapped = mapped.filter(item => item.terminalState !== 'FAILED_RETRIED');
      const errors = mapped.slice(0, limit);
      const pipelineResult = { showing: errors.length, errors };
      if (candidateRows.length === scanWindow && errors.length < limit) {
        pipelineResult.degraded = {
          truncated: true,
          reason: 'scan_window_saturated',
          scanWindow,
          note: 'Scanned the most recent failures only; more may exist beyond the window.',
        };
      }
      return pipelineResult;
    }

    // ── orbit_queue_prompt ──
    if (name === 'orbit_reseat_prompt_number') {
      const { project, error } = resolveProject(args.project);
      if (error) return { success: false, error };
      try {
        const result = queueReseatProjectPromptNumber({
          project: args.project,
          newNumber: args.new_number,
          actor: args.actor,
          reason: args.reason,
          confirmation: args.confirmation,
        });
        project.nextPromptNumber = result.newNumber;
        project.promptNumberFloorOverride = {
          active: true,
          nextPromptNumber: result.newNumber,
          actor: result.actor,
          reason: result.reason,
          reseatedAt: result.createdAt,
        };
        return result;
      } catch (reseatError) {
        return {
          success: false,
          code: reseatError?.code || 'PROMPT_NUMBER_RESEAT_FAILED',
          error: reseatError?.message || String(reseatError),
          ...(reseatError?.expectedConfirmation ? { expectedConfirmation: reseatError.expectedConfirmation } : {}),
          ...(reseatError?.source ? { source: reseatError.source } : {}),
          ...(reseatError?.rowId ? { rowId: reseatError.rowId } : {}),
          ...(reseatError?.assignmentId ? { assignmentId: reseatError.assignmentId } : {}),
          ...(reseatError?.configNumber != null ? { configNumber: reseatError.configNumber } : {}),
          ...(reseatError?.ledgerNumber != null ? { ledgerNumber: reseatError.ledgerNumber } : {}),
          ...(reseatError?.ledgerHighWater != null ? { ledgerHighWater: reseatError.ledgerHighWater } : {}),
        };
      }
    }

    // ── orbit_queue_prompt ──
    if (name === 'orbit_queue_prompt') {
      const retiredOverride = retiredProvisionalNumberOverrideError(args);
      if (retiredOverride) return retiredOverride;
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      if (!args.content) return { error: '"content" parameter is required.' };
      const hasExpectedOutcome = Object.prototype.hasOwnProperty.call(args, 'expected_outcome') && args.expected_outcome != null;
      const expectedOutcome = args.expected_outcome;
      const hasOutcomePaths = Object.prototype.hasOwnProperty.call(args, 'outcome_paths');
      let outcomePaths = args.outcome_paths ?? [];
      if (typeof outcomePaths === 'string') {
        try {
          outcomePaths = JSON.parse(outcomePaths);
        } catch {
          return { error: 'Invalid outcome_paths: expected a JSON array of strings.' };
        }
      }
      if (hasExpectedOutcome && !['commit', 'file_write', 'db_change', 'deploy', 'none'].includes(String(expectedOutcome))) {
        return { error: `Invalid expected_outcome '${expectedOutcome}'. Allowed values: commit, file_write, db_change, deploy, none.` };
      }
      if (!Array.isArray(outcomePaths) || !outcomePaths.every(p => typeof p === 'string')) {
        return { error: 'Invalid outcome_paths: expected a JSON array of strings.' };
      }
      let diaryOptions;
      try {
        diaryOptions = resolveDiaryQueueOptions({ project, diary: args.diary });
      } catch (error) {
        return { error: error.message };
      }

      const routing = normalizeQueueRoutingRequest({ content: args.content, complexity: args.complexity, model: args.model });
      if (!routing.ok) return { error: routing.error };
      const model = routing.requestedModel;
      const hasEffort = Object.hasOwn(args, 'effort') || Object.hasOwn(args, 'ultracode');
      const effortRequest = hasEffort ? mergePromptEffortOverride({ project: args.project, content: routing.content, model }, config, args, { actor: 'mcp-submitter' }) : null;
      if (effortRequest && !effortRequest.ok) return { error: effortRequest.error };

      const testModeAutoApprove = process.env.ORBIT_TEST_MODE === '1';
      const needsApproval = !testModeAutoApprove && config.settings?.requireQueueApproval !== false;
      const status = testModeAutoApprove ? 'pending' : (needsApproval ? 'pending_approval' : 'pending');
      const result = await queuePrompt(args.project, routing.content, config, status, model, hasEffort ? { effortOverride: effortRequest.override } : null, {
        applyPromptNumber: (content, assignedNumber) => spliceDiaryInstruction(
          applyPromptNumberToContent(content, assignedNumber),
          diaryOptions,
          assignedNumber,
        ),
        ...(hasExpectedOutcome ? { expectedOutcome } : {}),
        ...(hasOutcomePaths ? { outcomePaths } : {}),
      });
      if (!result.success) return { error: result.error };
      let diaryRegistration = null;
      if (diaryOptions.enabled) {
        try {
          diaryRegistration = registerDiaryRun({
            diaryOptions,
            assignedNumber: result.assignedNumber,
            queueRowId: result.id,
          });
        } catch (error) {
          try { queueUpdateStatus(result.id, 'failed', `Diary registration failed: ${error.message}`); } catch { /* durable row remains available for diagnosis */ }
          return { error: `Diary registration failed: ${error.message}`, id: result.id };
        }
      }
      kickOffPreflight(result.id, args.project, args.content);
      if (broadcast) broadcast({ type: 'queue-updated', project: args.project });
      if (!needsApproval && result.status === 'pending' && onQueue) onQueue(args.project);
      const resp = {
        queued: true,
        status: result.status || status,
        id: result.id,
        project: args.project,
        ...(result.dependencyPlacement?.dependencyBlocked ? {
          dependencyBlocked: true,
          waitingFor: result.dependencyPlacement.waitingFor || [],
        } : {}),
      };
      if (diaryRegistration) Object.assign(resp, { diary_injected: true, runId: diaryRegistration.runId });
      resp.outcome = result.outcomeSummary;
      if (model) resp.model = model;
      if (result.status === 'waiting') {
        resp.message = `Prompt queued in Waiting — ${result.dependencyPlacement?.waitingFor?.join(', ') || 'dependency unconfirmable - manual review required'}.`;
      } else if (needsApproval) {
        resp.message = `Prompt queued — ID: ${result.id}, awaiting your approval in the Queue tab before Claude Code will execute it.`;
      }

      if (args.complexity === 'medium') {
        resp.review_reminder = '⚠️ APOLLO REVIEW REQUIRED: Send this prompt through Apollo Review before the user approves it. Reconcile feedback, revise if needed, then tell the user to approve.';
      } else if (args.complexity === 'high') {
        resp.review_reminder = '⚠️ OPUS REVIEW REQUIRED: Prepare the context block and ask the user to paste it into their Opus window. Wait for Opus feedback, reconcile, revise if needed, then tell the user to approve.';
      } else if (args.complexity === 'local') {
        // #7615 — a local-tier prompt must not commission a frontier review: the
        // whole point of the tier is that nothing paid runs for it.
        resp.review_reminder = 'Local tier — no review dispatched. This prompt runs on the operator-s local model server at $0. If the server is unreachable, Orbit parks the row rather than falling back to a paid model.';
      }

      return attachQueueStatusSnapshot(resp, args.project, project);
    }

    // ── orbit_cancel_prompt ──
    if (name === 'orbit_cancel_prompt') {
      const { error } = resolveProject(args.project);
      if (error) return { error };
      const id = Number(args.prompt_id);
      const entry = queueGetById(id);
      if (!entry) return { cancelled: false, id, project: args.project, message: `Queue entry #${id} not found in project '${args.project}'.` };
      if (entry.project !== args.project) return { cancelled: false, id, project: args.project, message: `Queue entry #${id} does not belong to project '${args.project}'.` };
      const isCoordinatorParent = entry.coordinator_id && /^COORDINATOR EXECUTION:/i.test(String(entry.content || '').trim());
      if (entry.status === 'running' && !isCoordinatorParent) return { cancelled: false, id, project: args.project, message: `Prompt #${id} is currently running and cannot be cancelled via this tool.` };
      let blockedCancellation = null;
      if (entry.status === 'finalizing_blocked') {
        try {
          blockedCancellation = await evaluateBlockedRowCancellation({
            db: queueGetDb(), row: entry, projectRoot: config.projects?.[args.project]?.path || null,
          });
        } catch (error) {
          blockedCancellation = { allowed: false, reason: `Orbit could not check this prompt for saved work (${error?.message || error}).` };
        }
        if (!blockedCancellation.allowed) return { cancelled: false, id, project: args.project, message: blockedCancellation.reason };
      }
      if (entry.status !== 'pending' && entry.status !== 'pending_approval' && !(isCoordinatorParent && entry.status === 'running') && !blockedCancellation?.allowed) return { cancelled: false, id, project: args.project, message: `Prompt #${id} has status '${entry.status}' and cannot be cancelled.` };
      if (isCoordinatorParent) {
        cancelCoordinatorCascade(entry.coordinator_id, {
          reason: 'Coordinator parent cancelled via local tools',
          source: 'tools:orbit_cancel_prompt',
        });
      }
      if (blockedCancellation?.allowed) queueMarkCancelledByUser(id);
      else queueUpdateStatus(id, 'cancelled', 'Cancelled by user');
      return { cancelled: true, id, project: args.project, message: `Prompt #${id} cancelled.` };
    }

    // ── orbit_reset_prompt ──
    if (name === 'orbit_reset_prompt') {
      const { error } = resolveProject(args.project);
      if (error) return { error };
      const id = Number(args.prompt_id);
      const entry = queueGetById(id);
      if (!entry) return { reset: false, id, project: args.project, message: `Queue entry #${id} not found in project '${args.project}'.` };
      if (entry.project !== args.project) return { reset: false, id, project: args.project, message: `Queue entry #${id} does not belong to project '${args.project}'.` };
      if (entry.status !== 'running') return { reset: false, id, project: args.project, message: `Prompt #${id} has status '${entry.status}' — only running prompts can be reset.` };
      queueResetToPending(id);
      return { reset: true, id, project: args.project, status: 'pending', message: `Prompt #${id} reset to pending and will re-execute shortly.` };
    }

    // ── orbit_server_status ──
    if (name === 'orbit_server_status') {
      const statuses = getServerStatuses(args.project || null);
      if (args.project) {
        const { project, error } = resolveProject(args.project);
        if (error) return { error };
        for (const sc of (project.servers || [])) {
          if (!statuses.find(s => s.name === sc.name)) {
            statuses.push(augmentServerStatus({ slug: args.project, name: sc.name, status: 'stopped', pid: null, port: sc.port || null, command: sc.command }));
          }
        }
      } else {
        for (const [slug, project] of Object.entries(config.projects)) {
          for (const sc of (project.servers || [])) {
            if (!statuses.find(s => s.slug === slug && s.name === sc.name)) {
              statuses.push(augmentServerStatus({ slug, name: sc.name, status: 'stopped', pid: null, port: sc.port || null, command: sc.command }));
            }
          }
        }
      }
      return statuses;
    }

    // ── orbit_server_register ──
    if (name === 'orbit_server_register') {
      try {
        return registerServerConfigEntry(args.project, args, {
          liveConfig: config,
          writer: 'mcp-local',
          overwrite: args.overwrite === true,
          emit: typeof broadcast === 'function' ? broadcast : undefined,
        });
      } catch (err) {
        return { error: err.message, code: err.code || 'command_validation_failed', details: err.details || null };
      }
    }

    // ── orbit_server_unregister ──
    if (name === 'orbit_server_unregister') {
      try {
        return unregisterServerConfigEntry(args.project, args.name, {
          liveConfig: config,
          emit: typeof broadcast === 'function' ? broadcast : undefined,
        });
      } catch (err) {
        return { error: err.message };
      }
    }

    // ── orbit_server_start ──
    if (name === 'orbit_server_start') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      const servers = project.servers || [];
      if (servers.length === 0) return { error: `Project '${args.project}' has no servers configured.` };
      const targets = args.server ? servers.filter(s => s.name === args.server) : servers;
      if (args.server && targets.length === 0) return { error: `Server '${args.server}' not found. Available: ${servers.map(s => s.name).join(', ')}` };
      return Promise.all(targets.map(sc => startManagedServer(args.project, sc.name, { ...sc, _projectPath: project.path })));
    }

    // ── orbit_server_stop ──
    if (name === 'orbit_server_stop') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      if (args.server) return stopManagedServer(args.project, args.server);
      const running = getServerStatuses(args.project);
      return running.filter(s => s.status === 'running').map(s => stopManagedServer(args.project, s.name));
    }

    // ── orbit_server_logs ──
    if (name === 'orbit_server_logs') {
      if (!args.server) return { error: '"server" parameter is required.' };
      const { error } = resolveProject(args.project);
      if (error) return { error };
      const lines = typeof args.lines === 'number' ? args.lines : 50;
      return { lines: getServerLogs(args.project, args.server, lines) };
    }

    // ── orbit_server_log ──
    if (name === 'orbit_server_log') {
      const maxLines = typeof args.lines === 'number' ? args.lines : 50;
      const errorsOnly = args.errors_only !== false; // default true
      const logFilePath = join(orbitDir, 'orbit.log');
      let content = '';
      try { content = readFileSync(logFilePath, 'utf8'); } catch { /* file may not exist yet */ }
      let allLines = content.split('\n').filter(l => l.length > 0);
      if (errorsOnly) {
        allLines = allLines.filter(l =>
          / 4\d\d | 5\d\d /.test(l) ||
          /\b(error|warn|warning)\b/i.test(l) ||
          /websocket|ws (?:open|close|error|disconnect)/i.test(l)
        );
      }
      const result = allLines.slice(-maxLines);
      return { lines: result, total: result.length, errors_only: errorsOnly };
    }

    // ── orbit_vault_list ──
    if (name === 'orbit_vault_list') {
      const secrets = listSecrets();
      return { initialized: isVaultInitialized(), secrets };
    }

    // ── orbit_vault_get ──
    if (name === 'orbit_vault_get') {
      if (!args.service) return { error: '"service" parameter is required.' };
      try {
        const key = getSecret(args.service);
        if (key === null) return vaultStatusError(getSecretStatus(args.service));
        return { service: args.service, key };
      } catch (err) {
        return { error: err.message };
      }
    }

    // ── orbit_vault_search ──
    if (name === 'orbit_vault_search') {
      try {
        return orbitVaultSearch(args);
      } catch (err) {
        return { error: err.message };
      }
    }

    // ── orbit_vault_set ──
    if (name === 'orbit_vault_set') {
      try {
        return await orbitVaultSet(args);
      } catch (err) {
        return { error: err.message };
      }
    }

    // ── orbit_mcp_detect_services / orbit_vault_detect_services ──
    if (name === 'orbit_mcp_detect_services' || name === 'orbit_vault_detect_services') {
      return detectServices();
    }

    // ── orbit_mcp_get_service_url ──
    if (name === 'orbit_mcp_get_service_url') {
      if (!args.service) return { error: '"service" parameter is required.' };
      const result = getServiceUrl(args.service);
      if (result) return result;
      const cfg = getServiceConfig(args.service);
      if (cfg) return { error: 'no_mcp', label: cfg.label, description: cfg.description || '' };
      return { error: 'not_found' };
    }

    // ── orbit_import_design ──
    if (name === 'orbit_import_design') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      const contextDir = join(project.path, project.context_dir);
      mkdirSync(contextDir, { recursive: true });
      const destPath = join(contextDir, 'DESIGN.md');
      if (args.file_path) {
        try {
          copyFileSync(args.file_path, destPath);
          return { ok: true, message: `Imported ${args.file_path} to ${destPath}` };
        } catch (err) {
          return { error: `Failed to copy: ${err.message}` };
        }
      }
      // Create template
      if (!existsSync(destPath)) {
        writeFileSync(destPath, `# Design Context\n\nAdd design system info, color palette, typography, component conventions here.\n`, 'utf8');
      }
      return { ok: true, message: `DESIGN.md created at ${destPath}. Edit it to add your design context.` };
    }

    // ── orbit_read_file ──
    if (name === 'orbit_read_file') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      if (!args.path) return { error: '"path" parameter is required.' };
      const absPath = resolve(project.path, args.path);
      const readRoots = [{ path: project.path, kind: 'project' }];
      const _rfBypassType = _isConfigBypassPath(absPath);
      const _rfBypassWarn = _rfBypassType ? _handleConfigBypass(absPath, 'orbit_read_file', _rfBypassType) : null;
      const _rfW = _rfBypassWarn ? { _warning: _rfBypassWarn } : {};
      try {
        const snapshot = withContainedReadFileSync(absPath, readRoots, ({ fd, stat, path }) => {
          const ext = extname(path).toLowerCase();
          const imageExts = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico'];
          const binaryExts = ['.wasm', '.zip', '.tar', '.gz', '.exe', '.dll', '.so'];
          if (imageExts.includes(ext)) return { path, stat, ext, image: true, buffer: readFileSync(fd) };
          if (binaryExts.includes(ext) || stat.size > 2_000_000) return { path, stat, ext, binary: true };
          return { path, stat, ext, image: false, buffer: readFileSync(fd) };
        });
        const { stat, ext } = snapshot;
        if (snapshot.image) {
          const data = snapshot.buffer.toString('base64');
          return { type: 'image', path: args.path, content: `data:image/${ext.slice(1)};base64,${data}`, ..._rfW };
        }
        if (snapshot.binary) {
          return { type: 'binary', path: args.path, size: stat.size, ..._rfW };
        }

        // Text mode — context-aware size tiers
        const SIZE_SMALL = 50 * 1024;
        const SIZE_MEDIUM = 200 * 1024;
        const fullContent = snapshot.buffer.toString('utf8');
        const allLines = fullContent.split('\n');
        const sizeKB = Math.round(stat.size / 1024);

        // Line-range mode: return only the requested slice
        if (typeof args.startLine === 'number' || typeof args.endLine === 'number') {
          const start = Math.max(1, Math.floor(args.startLine || 1)) - 1;
          const end = args.endLine ? Math.min(allLines.length, Math.floor(args.endLine)) : Math.min(start + 500, allLines.length);
          const slice = allLines.slice(start, end);
          return {
            type: 'text', path: args.path, size: stat.size, totalLines: allLines.length,
            lineRange: { start: start + 1, end: Math.min(end, allLines.length) },
            content: slice.join('\n'), ..._rfW,
          };
        }

        // Small files (<50KB): return full content
        if (stat.size <= SIZE_SMALL) {
          return { type: 'text', path: args.path, size: stat.size, content: fullContent, ..._rfW };
        }

        // Medium files (50-200KB): head + tail with gap marker
        if (stat.size <= SIZE_MEDIUM) {
          const HEAD_LINES = 2000;
          const TAIL_LINES = 500;
          if (allLines.length <= HEAD_LINES + TAIL_LINES) {
            return { type: 'text', path: args.path, size: stat.size, content: fullContent, ..._rfW };
          }
          const head = allLines.slice(0, HEAD_LINES).join('\n');
          const tail = allLines.slice(-TAIL_LINES).join('\n');
          const gapLines = allLines.length - HEAD_LINES - TAIL_LINES;
          const combined = head + `\n\n/* ──── ${gapLines} lines omitted (lines ${HEAD_LINES + 1}–${allLines.length - TAIL_LINES}) ──── */\n\n` + tail;
          return {
            type: 'text', path: args.path, size: stat.size, truncated: true, totalLines: allLines.length,
            content: combined,
            notice: `File is large (${sizeKB}KB). Showing first ${HEAD_LINES} + last ${TAIL_LINES} lines. Use startLine/endLine for specific content.`,
            ..._rfW,
          };
        }

        // Large files (>200KB): preview only — no full content
        const PREVIEW_LINES = 50;
        const preview = allLines.slice(0, PREVIEW_LINES).join('\n');
        return {
          type: 'text', path: args.path, size: stat.size, truncated: true, totalLines: allLines.length,
          notice: `File too large for chat context (${sizeKB}KB, ~${allLines.length} lines). Use startLine/endLine to read specific ranges.`,
          suggestions: [
            `orbit_read_file with startLine/endLine — e.g. startLine: 1, endLine: 100`,
            `Search for specific content with grep or search tools`,
          ],
          preview,
          content: preview + `\n\n... (file too large, ${allLines.length - PREVIEW_LINES} more lines omitted)`,
          ..._rfW,
        };
      } catch (err) {
        if (err?.code === 'READ_PATH_OUTSIDE_ROOT') return { error: 'Path resolves outside the project root.' };
        if (err?.code === 'READ_PATH_NOT_FOUND') return { error: 'File not found.' };
        if (err?.code === 'READ_PATH_CHANGED') return { error: 'Path changed during read.' };
        return { error: `File not found or unreadable: ${err.message}` };
      }
    }

    // ── orbit_grep_file ──
    if (name === 'orbit_grep_file') {
      if (!args.path) return { error: '"path" parameter is required.', code: 'ERR_PATH_NOT_ALLOWED' };
      if (typeof args.pattern !== 'string') return { error: '"pattern" parameter is required and must be a string.', code: 'ERR_INVALID_PATTERN' };

      const resolved = resolve(args.path);

      const readRoots = scopedReadRoots || resolveReadAllowedRoots({
        orbitDir,
        projects: config.projects,
        extraFolders: config.settings?.[MCP_READ_EXTRA_FOLDERS_KEY],
      });

      // Compile regex defensively
      const caseSensitive = args.caseSensitive !== false;
      const contextLines = Math.max(0, Math.min(10, typeof args.contextLines === 'number' ? Math.floor(args.contextLines) : 2));
      const maxMatches   = Math.max(1, Math.min(100, typeof args.maxMatches   === 'number' ? Math.floor(args.maxMatches)   : 20));

      let regex;
      try {
        regex = new RegExp(args.pattern, caseSensitive ? 'g' : 'gi');
      } catch (err) {
        return { error: `Invalid regex pattern: ${err.message}`, code: 'ERR_INVALID_PATTERN' };
      }

      // Read file
      let content;
      try {
        const snapshot = withContainedReadFileSync(resolved, readRoots, ({ fd, stat }) => {
          if (stat.size > 5 * 1024 * 1024) return { tooLarge: true };
          return { content: readFileSync(fd, 'utf8') };
        });
        if (snapshot.tooLarge) {
          return { error: 'File too large for grep (>5MB). Use orbit_read_file with line ranges.', code: 'ERR_FILE_TOO_LARGE' };
        }
        content = snapshot.content;
      } catch (err) {
        if (err?.code === 'READ_PATH_OUTSIDE_ROOT') {
          return { error: 'Access denied. Path must be within an allowed read root.', code: 'ERR_PATH_NOT_ALLOWED' };
        }
        if (err?.code === 'READ_PATH_NOT_FOUND') return { error: `File not found: ${resolved}`, code: 'ERR_FILE_NOT_FOUND' };
        if (err?.code === 'READ_PATH_CHANGED') return { error: 'Path changed during read.', code: 'ERR_PATH_CHANGED' };
        return { error: `Failed to read file: ${err.message}`, code: 'ERR_READ_FAILED' };
      }

      const lines = content.split(/\r?\n/);
      const matches = [];
      let totalMatches = 0;

      for (let i = 0; i < lines.length; i++) {
        regex.lastIndex = 0;
        if (regex.test(lines[i])) {
          totalMatches++;
          if (matches.length < maxMatches) {
            matches.push({
              lineNumber:    i + 1,
              line:          lines[i],
              contextBefore: lines.slice(Math.max(0, i - contextLines), i),
              contextAfter:  lines.slice(i + 1, i + 1 + contextLines),
            });
          }
        }
      }

      return {
        path:            args.path,
        pattern:         args.pattern,
        totalMatches,
        returnedMatches: matches.length,
        truncated:       totalMatches > maxMatches,
        matches,
      };
    }

    // ── orbit_list_files ──
    if (name === 'orbit_list_files') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      const relPath = args.path || '';
      const absPath = resolve(project.path, relPath);
      const readRoots = [{ path: project.path, kind: 'project' }];
      try {
        const entries = readContainedDirectorySync(absPath, readRoots).entries.map(entry => {
          try {
            const inspected = statContainedReadPathSync(join(absPath, entry.name), readRoots);
            return { name: entry.name, type: inspected.stat.isDirectory() ? 'directory' : 'file', size: inspected.stat.size };
          } catch { return { name: entry.name, type: 'unknown', size: 0 }; }
        });
        return { path: relPath || '.', entries };
      } catch (err) {
        if (err?.code === 'READ_PATH_OUTSIDE_ROOT') return { error: 'Path resolves outside the project root.' };
        if (err?.code === 'READ_PATH_NOT_FOUND') return { error: 'Directory not found.' };
        if (err?.code === 'READ_PATH_CHANGED') return { error: 'Directory path changed during read.' };
        if (err?.code === 'READ_PATH_NOT_DIRECTORY') return { error: 'Path is not a directory.' };
        return { error: `Directory not found: ${err.message}` };
      }
    }

    // ── orbit_image_models ──
    if (name === 'orbit_image_models') {
      const isPort = config.imageStudio?.port || 4854;
      try {
        const res  = await fetch(localServiceUrl(isPort, '/api/models'));
        const data = await res.json();
        return { models: data };
      } catch {
        return { error: 'Image Studio server is not running. Configure it in the canonical Orbit config file: {"image_studio":{"port":4854,"path":"/path/to/image-studio"}}' };
      }
    }

    // ── is_get_balance / is_get_transactions ──
    // Same reads as is.getCredits and is.getTransactions. No spend, top-up, or refund.
    if (name === 'is_get_balance' || name === 'is_get_transactions') {
      const studio = await import('./apollo/bindings/imagestudio.js');
      return name === 'is_get_balance'
        ? await studio.getCredits(config)
        : await studio.getTransactions(config);
    }

    // ── orbit_image_generate ──
    if (name === 'orbit_image_generate') {
      if (!args.prompt) return { error: '"prompt" parameter is required.' };
      const isPort = config.imageStudio?.port || 4854;
      const proj   = args.project;
      const outputDir = args.output_path ||
        (proj && config.projects[proj]?.path ? `${config.projects[proj].path}/assets/images` : undefined);
      try {
        const body = { prompt: args.prompt, provider: args.provider || 'flux', variationCount: 1, projectId: proj || 'orbit', outputDir,
          ...(args.model   ? { model:   args.model   } : {}),
          ...(args.quality ? { quality: args.quality } : {}),
          ...(args.size    ? { size:    args.size    } : {}),
          ...(args.style   ? { style:   args.style   } : {}),
        };
        const res  = await fetch(localServiceUrl(isPort, '/api/generate'), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        // Collect SSE stream
        const text = await res.text();
        const events = text.split('\n')
          .filter(l => l.startsWith('data: '))
          .map(l => { try { return JSON.parse(l.slice(6)); } catch { return null; } })
          .filter(Boolean);
        const done = events.find(e => e.type === 'done');
        const err  = events.find(e => e.type === 'error' || e.error);
        if (err)  return { error: err.message || err.error };
        if (done) {
          const result = done.results?.[0];
          return { ok: true, filePath: result?.filePath, fileUri: result?.fileUri, passNumber: done.passNumber, outputDir: done.outputDir };
        }
        return { error: 'Generation did not complete.' };
      } catch (e) {
        return { error: `Sivants Studio error: ${e.message}` };
      }
    }

    // ── orbit_write_context ──
    if (name === 'orbit_write_context') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      if (!args.name) return { error: '"name" parameter is required.' };
      if (typeof args.content !== 'string') return { error: '"content" parameter is required.' };
      if (isHandoffContextName(args.name)) return { error: getHandoffContextError('orbit_write_context') };
      const safeName = basename(args.name.replace(/\.\./g, '')).replace(/\.md$/i, '');
      if (!safeName) return { error: 'Invalid name parameter.' };
      const contextDir = join(project.path, project.context_dir);
      mkdirSync(contextDir, { recursive: true });
      const filePath = join(contextDir, `${safeName}.md`);
      const auditSlugOnly = parseAuditSlugOnlyName(`${safeName}.md`);
      if (auditSlugOnly) {
        const numberedPattern = new RegExp(`^audit-\\d+-${escapeRegExp(auditSlugOnly.slug)}\\.md$`, 'i');
        let numberedExists = false;
        try {
          numberedExists = readdirSync(contextDir).some(entry => numberedPattern.test(entry));
        } catch { /* ignore */ }
        if (numberedExists) {
          return { error: `Audit file rejected: use the numbered filename audit-{NUMBER}-{slug}.md instead of ${auditSlugOnly.filename}` };
        }
        log(`[audit-naming] slug-only audit file written without numbered counterpart: ${auditSlugOnly.filename}`);
      }
      try {
        writeFileSync(filePath, args.content, 'utf8');
        syncProjectCoreContextToDefaults(project, filePath, args.content, { logger: log });
        const bytes = Buffer.byteLength(args.content, 'utf8');
        log(`[orbit_write_context] path: ${filePath} | bytes: ${bytes} | session: local`);
        logMcpOp('orbit_write_context', `project:${args.project}`, filePath, bytes, 'session:local');
        try {
          // TODO(#NEXT): consider batching these MCP write commits into
          // the prompt finalization commit rather than committing
          // immediately. See audit #1958 for context - immediate commits
          // here can amplify .git/ thrash if an agent makes many sequential
          // write tool calls within one prompt.
          execSync(`git add "${filePath}"`, { cwd: project.path, stdio: 'pipe', timeout: 10000 });
          execSync(`git commit -m "MCP: orbit_write_context wrote ${safeName}.md"`, { cwd: project.path, stdio: 'pipe', timeout: 10000 });
        } catch {
          // Not a git repo or nothing to commit — non-fatal
        }
        return { success: true, project: args.project, name: safeName, path: filePath };
      } catch (err) {
        return { error: err.message };
      }
    }

    // ── orbit_append_context ──
    if (name === 'orbit_append_context') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      if (!args.name) return { error: '"name" parameter is required.' };
      if (typeof args.content !== 'string') return { error: '"content" parameter is required.' };
      if (isHandoffContextName(args.name)) return { error: getHandoffContextError('orbit_append_context') };
      const safeName = basename(args.name.replace(/\.\./g, '')).replace(/\.md$/i, '');
      if (!safeName) return { error: 'Invalid name parameter.' };
      const contextDir = join(project.path, project.context_dir);
      mkdirSync(contextDir, { recursive: true });
      const filePath = join(contextDir, `${safeName}.md`);
      try {
        appendFileSync(filePath, args.content, 'utf8');
        syncProjectCoreContextToDefaults(project, filePath, null, { logger: log });
        return { success: true, project: args.project, name: safeName, path: filePath };
      } catch (err) {
        return { error: err.message };
      }
    }

    // ── orbit_write_file ──
    if (name === 'orbit_write_file') {
      if (!args.path) return { error: '"path" parameter is required.' };
      if (typeof args.content !== 'string') return { error: '"content" parameter is required and must be a string.' };

      const MAX_BYTES = 10 * 1024 * 1024;
      if (Buffer.byteLength(args.content, 'utf8') > MAX_BYTES) {
        return { error: 'Content exceeds 10MB size limit.' };
      }

      const resolved = resolve(args.path);

      // Config bypass detection (#1406) — check before write roots / blocked-paths gates
      const _wfBypassType = _isConfigBypassPath(resolved);
      const _wfBypassWarn = _wfBypassType ? _handleConfigBypass(resolved, 'orbit_write_file', _wfBypassType) : null;

      // Allowed write roots
      const writeRoots = [resolve(join(orbitDir, 'global'))];
      for (const p of Object.values(config.projects)) {
        if (p.path) writeRoots.push(resolve(p.path));
      }
      const normWrite = resolved.replace(/\\/g, '/').toLowerCase();
      const writeAllowed = writeRoots.some(root => {
        const nr = root.replace(/\\/g, '/').toLowerCase();
        return normWrite === nr || normWrite.startsWith(nr + '/');
      });
      if (!writeAllowed) return { error: 'Access denied. orbit_write_file can only write to registered project directories or the canonical global context directory.', ...(_wfBypassWarn ? { _warning: _wfBypassWarn } : {}) };

      // Path safety
      if (resolved.includes('\0')) return { error: 'Path contains null bytes.' };
      if (/::/.test(resolved)) return { error: 'NTFS alternate data streams not allowed.' };
      if (/^\\\\/.test(resolved)) return { error: 'UNC paths not allowed.' };
      if (resolved.split(/[/\\]/).includes('..')) return { error: 'Path traversal (..) not allowed after resolve.' };

      const existsBeforeWrite = existsSync(resolved);
      let existingSize = null;
      if (existsBeforeWrite) {
        try {
          existingSize = statSync(resolved).size;
        } catch (err) {
          return { error: `Unable to read existing file size: ${err.message}` };
        }
        if (existingSize > 5 * 1024 && args.force !== true) {
          const sizeKb = ((existingSize / 1024).toFixed(1)).replace(/\.0$/, '');
          return {
            status: 'requires_confirmation',
            data: {
              message: `This will overwrite ${basename(resolved)} (${sizeKb}KB). The existing content will be permanently replaced. Use orbit_edit_file to make partial changes instead. Confirm to proceed with full overwrite.`,
              action_id: 'orbit_write_file_confirm',
            },
          };
        }
      }

      const protectedForceWriteBasenames = new Set(['.env', '.env.local', '.env.production', 'claude.md', 'completion_log.md', 'agents.md']);
      const resolvedBasename = basename(resolved).toLowerCase();
      if ((resolvedBasename.includes('.env') || protectedForceWriteBasenames.has(resolvedBasename)) && args.force !== true) {
        return {
          error: `orbit_write_file blocked — '${basename(resolved)}' is a protected file. Use orbit_str_replace for targeted edits, or pass force=true to overwrite intentionally.`,
          ...(_wfBypassWarn ? { _warning: _wfBypassWarn } : {}),
        };
      }

      // Blocked files
      const blockedPaths = [
        resolve(join(orbitDir, 'vault.json')),
        resolve(join(orbitDir, 'queue.db')),
        resolve(join(orbitDir, 'config.json')),
        resolve(join(orbitDir, 'orbit.pid')),
        resolve(join(orbitDir, 'wake.flag')),
      ];
      const normResolved = resolved.replace(/\\/g, '/').toLowerCase();
      if (blockedPaths.some(bp => bp.replace(/\\/g, '/').toLowerCase() === normResolved)) {
        return { error: 'This file is protected and cannot be written by orbit_write_file.', ...(_wfBypassWarn ? { _warning: _wfBypassWarn } : {}) };
      }
      if (basename(resolved).toLowerCase().endsWith('.pid')) {
        return { error: '.pid files are protected.' };
      }

      // Symlink check
      try {
        const st = lstatSync(resolved);
        if (st.isSymbolicLink()) {
          const realTarget = realpathSync(resolved);
          const normReal = realTarget.replace(/\\/g, '/').toLowerCase();
          const symlinkOk = writeRoots.some(root => {
            const nr = root.replace(/\\/g, '/').toLowerCase();
            return normReal === nr || normReal.startsWith(nr + '/');
          });
          if (!symlinkOk) return { error: 'Symlink target is outside allowed write roots.' };
        }
      } catch { /* file doesn't exist yet */ }

      // Approval gate: project writes stage for approval; global writes proceed immediately
      const globalRoot = resolve(join(orbitDir, 'global')).replace(/\\/g, '/').toLowerCase();
      const isGlobalWrite = normResolved === globalRoot || normResolved.startsWith(globalRoot + '/');

      let directWriteProject = 'global';
      if (!isGlobalWrite) {
        let projectSlugForWrite = null;
        let projectRootForWrite = null;
        for (const [slug, proj] of Object.entries(config.projects)) {
          if (proj.path) {
            const projRoot = resolve(proj.path).replace(/\\/g, '/').toLowerCase();
            if (normResolved === projRoot || normResolved.startsWith(projRoot + '/')) {
              projectSlugForWrite = slug;
              projectRootForWrite = resolve(proj.path);
              break;
            }
          }
        }
        if (!projectSlugForWrite) return { error: 'Could not resolve path to a registered project. Cannot stage for approval.' };

        const bytes = Buffer.byteLength(args.content, 'utf8');
        emitLog(`[write:tools:write_file] project=${projectSlugForWrite} path=${resolved} bytes=${bytes} caller=local`);
        if (!isProtectedSourcePath(resolved, projectRootForWrite)) {
          directWriteProject = projectSlugForWrite;
        } else {

          let beforeSize = null;
          try { beforeSize = existsSync(resolved) ? statSync(resolved).size : null; } catch { /* ignore */ }
          const contentPreview = args.content.slice(0, 500);
          const meta = { type: 'file_write', path: resolved, content: args.content, createDirectories: args.createDirectories || false, beforeSize, afterSize: bytes };
          const queueContent = `FILE WRITE: ${basename(resolved)}\n\nPath: ${resolved}\nBefore: ${beforeSize !== null ? `${beforeSize} bytes` : '(new file)'} → After: ${bytes} bytes\n\nPreview (first 500 chars):\n${contentPreview}${args.content.length > 500 ? '\n...(truncated)' : ''}`;
          const rowId = queueEnqueueForApproval(projectSlugForWrite, queueContent, meta, 'pending_approval');
          kickOffPreflight(rowId, projectSlugForWrite, queueContent);
          log(`[orbit_write_file] staged for approval | path: ${resolved} | queue_id: ${rowId} | session: local`);
          return { staged: true, status: 'pending_approval', id: rowId, project: projectSlugForWrite, message: `Write staged — ID: ${rowId}. Review and approve in the Queue tab.`, path: resolved, bytes };
        }
      }

      // Non-protected writes proceed immediately.
      const parentDir = dirname(resolved);
      if (!existsSync(parentDir)) {
        if (!args.createDirectories) return { error: 'Parent directory does not exist. Set createDirectories: true to create it.' };
        let checkDir = parentDir;
        let levelsNeeded = 0;
        while (!existsSync(checkDir)) {
          levelsNeeded++;
          const parent = dirname(checkDir);
          if (parent === checkDir) break;
          checkDir = parent;
        }
        if (levelsNeeded > 3) return { error: `Would need to create ${levelsNeeded} directory levels (max 3).` };
        mkdirSync(parentDir, { recursive: true });
      }

      // Atomic write
      const created = !existsBeforeWrite;
      const tmpPath = join(parentDir, `.orbit-tmp-${randomUUID()}`);
      const bytes = Buffer.byteLength(args.content, 'utf8');
      emitLog(`[write:tools:write_file] project=${directWriteProject} path=${resolved} bytes=${bytes} caller=local`);
      try {
        if (/\\COMPLETION_LOG(?:\.archive)?\.md$/i.test(resolved)) {
          protectedWrite({
            path: resolved,
            content: args.content,
            classification: 'completion_log',
            override: { reason: 'orbit_write_file completion-log write' },
          });
        } else {
          writeFileSync(tmpPath, args.content, 'utf8');
          renameSync(tmpPath, resolved);
        }
        if (config.projects?.[directWriteProject]) {
          syncProjectCoreContextToDefaults(config.projects[directWriteProject], resolved, args.content, { logger: log });
        }
      } catch (err) {
        try { unlinkSync(tmpPath); } catch {}
        return { error: `Write failed: ${err.message}` };
      }

      if (!created) {
        const sizeKb = ((existingSize / 1024).toFixed(1)).replace(/\.0$/, '');
        emitLog(`[write-file] WARNING: overwrote existing file ${resolved} (${sizeKb}KB)`);
      }
      emitLog(`[orbit_write_file] ${new Date().toISOString()} | path: ${resolved} | bytes: ${bytes} | created: ${created} | session: local`);
      return { path: resolved, written: true, bytes, created };
    }

    // ── orbit_delete_file ──
    if (name === 'orbit_delete_file') {
      if (!args.path) return { error: '"path" parameter is required.' };

      const resolved = resolve(args.path);

      // Config bypass detection (#1406) — check before roots / protected-paths gates
      const _dfBypassType = _isConfigBypassPath(resolved);
      const _dfBypassWarn = _dfBypassType ? _handleConfigBypass(resolved, 'orbit_delete_file', _dfBypassType) : null;

      // Allowed roots
      const deleteRoots = [resolve(join(orbitDir, 'global'))];
      for (const p of Object.values(config.projects)) {
        if (p.path) deleteRoots.push(resolve(p.path));
      }
      const normDel = resolved.replace(/\\/g, '/').toLowerCase();
      const deleteAllowed = deleteRoots.some(root => {
        const nr = root.replace(/\\/g, '/').toLowerCase();
        return normDel === nr || normDel.startsWith(nr + '/');
      });
      if (!deleteAllowed) return { error: 'Access denied. orbit_delete_file can only delete files within registered project directories or the canonical global context directory.', ...(_dfBypassWarn ? { _warning: _dfBypassWarn } : {}) };

      // Path safety
      if (resolved.includes('\0')) return { error: 'Path contains null bytes.' };
      if (/::/.test(resolved)) return { error: 'NTFS alternate data streams not allowed.' };
      if (/^\\\\/.test(resolved)) return { error: 'UNC paths not allowed.' };
      if (resolved.split(/[/\\]/).includes('..')) return { error: 'Path traversal (..) not allowed after resolve.' };

      // Protected files
      const protectedPaths = [
        resolve(join(orbitDir, 'vault.json')),
        resolve(join(orbitDir, 'queue.db')),
        resolve(join(orbitDir, 'config.json')),
      ];
      const normDelResolved = resolved.replace(/\\/g, '/').toLowerCase();
      if (protectedPaths.some(bp => bp.replace(/\\/g, '/').toLowerCase() === normDelResolved)) {
        return { error: 'This file is protected and cannot be deleted.', ...(_dfBypassWarn ? { _warning: _dfBypassWarn } : {}) };
      }
      const protectedNames = ['completion_log.md', 'claude.md', '.gitignore', 'package.json', 'cargo.toml', 'go.mod'];
      if (protectedNames.includes(basename(resolved).toLowerCase())) {
        return { error: `${basename(resolved)} is a protected file and cannot be deleted.` };
      }

      // Symlink + file existence check
      let fileSize = null;
      try {
        const st = lstatSync(resolved);
        if (st.isSymbolicLink()) {
          const realTarget = realpathSync(resolved);
          const normReal = realTarget.replace(/\\/g, '/').toLowerCase();
          const symlinkOk = deleteRoots.some(root => {
            const nr = root.replace(/\\/g, '/').toLowerCase();
            return normReal === nr || normReal.startsWith(nr + '/');
          });
          if (!symlinkOk) return { error: 'Symlink target is outside allowed roots.' };
        }
        if (st.isDirectory()) return { error: 'Path is a directory. orbit_delete_file only deletes files.' };
        fileSize = st.size;
      } catch (err) {
        if (err.code === 'ENOENT') return { error: 'File not found.' };
        return { error: `Delete failed: ${err.message}` };
      }

      // Approval gate — stage deletion for user review
      const normDelPath = resolved.replace(/\\/g, '/').toLowerCase();
      let projectSlugForDelete = null;
      for (const [slug, proj] of Object.entries(config.projects)) {
        if (proj.path) {
          const projRoot = resolve(proj.path).replace(/\\/g, '/').toLowerCase();
          if (normDelPath === projRoot || normDelPath.startsWith(projRoot + '/')) {
            projectSlugForDelete = slug;
            break;
          }
        }
      }
      if (!projectSlugForDelete) {
        // Must be in global dir — proceed immediately
        try { unlinkSync(resolved); } catch (err) { return { error: `Delete failed: ${err.message}` }; }
        log(`[orbit_delete_file] ${new Date().toISOString()} | path: ${resolved} | session: local`);
        return { deleted: true, path: resolved };
      }

      const meta = { type: 'file_delete', path: resolved, fileSize };
      const queueContent = `FILE DELETE: ${basename(resolved)}\n\nPath: ${resolved}\nSize: ${fileSize !== null ? `${fileSize} bytes` : 'unknown'}\n\n⚠️ This will permanently delete this file.`;
      const rowId = queueEnqueueForApproval(projectSlugForDelete, queueContent, meta, 'pending_approval');
      kickOffPreflight(rowId, projectSlugForDelete, queueContent);
      log(`[orbit_delete_file] staged for approval | path: ${resolved} | queue_id: ${rowId} | session: local`);
      return { staged: true, status: 'pending_approval', id: rowId, project: projectSlugForDelete, message: `Delete staged — ID: ${rowId}. Review and approve in the Queue tab.`, path: resolved };
    }

    // ── Vercel project-slug tools (resolve vercel_project_id from config) ──
    if (name === 'orbit_vercel_status' || name === 'orbit_vercel_logs' ||
        name === 'orbit_vercel_env_list' || name === 'orbit_vercel_env_set' ||
        name === 'orbit_vercel_domains') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      const rawVercelId = resolveIntegrationKey(project, 'vercelProjectId', args.project);
      if (!rawVercelId) return { error: `Project '${args.project}' has no "vercelProjectId" in config. Add it to use Vercel tools.` };
      // Check vault for vercel key
      let vKey;
      try {
        const vStatus = resolveVaultAliasStatus(['vercel', 'VERCEL_TOKEN']);
        vKey = vStatus.status === 'ok' ? vStatus.value : null;
        if (!vKey) return integrationVaultError('Vercel', vStatus, 'Add vercel key to Orbit Vault');
      } catch { return { error: 'Vercel not configured', code: 'VAULT_NOT_FOUND', hint: 'Add vercel key to Orbit Vault' }; }
      let vercelProjectId;
      try {
        vercelProjectId = await resolveVercelProjectId(rawVercelId, vKey, args.project);
      } catch (err) {
        return { error: err.message };
      }
      try {
        const { vercelStatus, vercelLogs, vercelEnvList, vercelEnvSet, vercelDomains } = await import('./deploy.js');
        if (name === 'orbit_vercel_status') return await vercelStatus(vercelProjectId);
        if (name === 'orbit_vercel_logs') return await vercelLogs(vercelProjectId, args.deployment_id, args.lines || 50);
        if (name === 'orbit_vercel_env_list') return await vercelEnvList(vercelProjectId);
        if (name === 'orbit_vercel_env_set') {
          if (!args.key || !args.value) return { error: '"key" and "value" parameters are required.' };
          return await vercelEnvSet(vercelProjectId, args.key, args.value, args.environment || 'production');
        }
        if (name === 'orbit_vercel_domains') return await vercelDomains(vercelProjectId);
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    // ── Railway project-slug tools (resolve railway_project_id from config) ──
    if (name === 'orbit_railway_status' ||
        name === 'orbit_railway_env_set' || name === 'orbit_railway_restart') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      const railwayProjectId = resolveIntegrationKey(project, 'railwayProjectId', args.project);
      if (!railwayProjectId) return { error: `Project '${args.project}' has no "railwayProjectId" in config. Add it to use Railway tools.` };
      const railwayServiceId = resolveIntegrationKey(project, 'railwayServiceId', args.project);
      const railwayEnvId = resolveIntegrationKey(project, 'railwayEnvironmentId', args.project);
      // Check vault for railway key
      try {
        const rStatus = resolveVaultAliasStatus(['railway', 'RAILWAY_TOKEN']);
        if (rStatus.status !== 'ok') return integrationVaultError('Railway', rStatus, 'Add railway key to Orbit Vault (orbit vault set RAILWAY_TOKEN)');
      } catch { return { error: 'Railway not configured', code: 'VAULT_NOT_FOUND', hint: 'Add railway key to Orbit Vault (orbit vault set RAILWAY_TOKEN)' }; }
      try {
        const { railwayStatus, railwaySetEnv, railwayRestart } = await import('./deploy.js');
        if (name === 'orbit_railway_status') {
          const validationError = validateRailwayToolIds({ projectId: railwayProjectId, serviceId: railwayServiceId }, ['projectId', 'serviceId']);
          if (validationError) return { error: true, code: 'VALIDATION_ERROR', message: `${validationError} Check railwayProjectId and railwayServiceId in project config.` };
          return await railwayStatus(railwayProjectId, railwayServiceId);
        }
        if (name === 'orbit_railway_env_set') {
          const idError = validateRailwayToolIds({ projectId: railwayProjectId, environmentId: railwayEnvId, serviceId: railwayServiceId }, ['projectId', 'environmentId', 'serviceId']);
          if (idError) return { error: true, code: 'VALIDATION_ERROR', message: `${idError} Check Railway IDs in project config.` };
          const keyError = validateRailwayToolEnvName(args.key);
          if (keyError) return { error: true, code: 'VALIDATION_ERROR', message: keyError };
          const valueError = validateRailwayToolValue(args.value);
          if (valueError) return { error: true, code: 'VALIDATION_ERROR', message: valueError };
          return await railwaySetEnv(railwayProjectId, railwayEnvId, railwayServiceId, args.key, args.value);
        }
        if (name === 'orbit_railway_restart') {
          const validationError = validateRailwayToolIds({ serviceId: railwayServiceId }, ['serviceId']);
          if (validationError) return { error: true, code: 'VALIDATION_ERROR', message: `${validationError} Check railwayServiceId in project config.` };
          return await railwayRestart(railwayServiceId);
        }
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    // ── Vercel + Railway deploy tools: delegate to deploy.js ──
    if (name === 'orbit_vercel_list_projects' || name === 'orbit_vercel_get_envs' ||
        name === 'orbit_vercel_set_env' || name === 'orbit_vercel_sync_envs' ||
        name === 'orbit_vercel_delete_env' || name === 'orbit_vercel_deploy' ||
        name === 'orbit_railway_list_projects' || name === 'orbit_railway_get_envs' ||
        name === 'orbit_railway_set_env' || name === 'orbit_railway_sync_envs' ||
        name === 'orbit_railway_delete_env' || name === 'orbit_railway_deploy') {
      try {
        const { vercelListProjects, vercelGetEnvs, vercelSetEnv, vercelSyncEnvs,
                vercelDeleteEnv, vercelDeploy,
                railwayListProjects, railwayGetEnvs, railwaySetEnv, railwaySyncEnvs,
                railwayDeleteEnv, railwayDeploy } = await import('./deploy.js');

        // Helper: resolve + cache a raw projectId for tools that also have an Orbit project slug
        const resolveVercelRawId = async (rawId, projectSlug = null) => {
          if (!rawId) return { error: '"projectId" parameter is required.' };
          let token;
          try {
            token = getSecret('vercel') || getSecret('VERCEL_TOKEN');
            if (!token) return { error: 'Vercel not configured', hint: 'Add vercel key to Orbit Vault' };
          } catch { return { error: 'Vercel not configured', hint: 'Add vercel key to Orbit Vault' }; }
          try {
            return { resolvedId: await resolveVercelProjectId(rawId, token, projectSlug) };
          } catch (err) {
            return { error: err.message };
          }
        };

        if (name === 'orbit_vercel_list_projects') return await vercelListProjects();
        if (name === 'orbit_vercel_get_envs') {
          const r = await resolveVercelRawId(args.projectId);
          if (r.error) return r;
          // #8057 — Apollo never receives env values; masked like orbit_vault_get.
          return maskDeployEnvList(await vercelGetEnvs(r.resolvedId));
        }
        if (name === 'orbit_vercel_set_env') {
          const r = await resolveVercelRawId(args.projectId);
          if (r.error) return r;
          return await vercelSetEnv(r.resolvedId, args.key, args.value, args.targets);
        }
        if (name === 'orbit_vercel_sync_envs') {
          const r = await resolveVercelRawId(args.projectId);
          if (r.error) return r;
          return await vercelSyncEnvs(r.resolvedId, args.envMap);
        }
        if (name === 'orbit_vercel_delete_env') {
          const r = await resolveVercelRawId(args.projectId);
          if (r.error) return r;
          return await vercelDeleteEnv(r.resolvedId, args.envId);
        }
        if (name === 'orbit_vercel_deploy') {
          let vid = args.projectId;
          let projectSlug = null;
          if (!vid && args.project) {
            const { project, error } = resolveProject(args.project);
            if (error) return { error };
            vid = resolveIntegrationKey(project, 'vercelProjectId', args.project);
            if (!vid) return { error: `Project '${args.project}' has no "vercelProjectId" in config.` };
            projectSlug = args.project;
          }
          if (!vid) return { error: '"project" or "projectId" parameter is required.' };
          const r = await resolveVercelRawId(vid, projectSlug);
          if (r.error) return r;
          const target = args.target || 'production';
          return await vercelDeploy(r.resolvedId, target, projectSlug);
        }
        if (name === 'orbit_railway_list_projects') return await railwayListProjects();
        if (name === 'orbit_railway_get_envs') {
          const validationError = validateRailwayToolIds(args, ['projectId', 'environmentId', 'serviceId']);
          if (validationError) return { error: true, code: 'VALIDATION_ERROR', message: validationError };
          return maskDeployEnvList(await railwayGetEnvs(args.projectId, args.environmentId, args.serviceId));
        }
        if (name === 'orbit_railway_set_env') {
          const idError = validateRailwayToolIds(args, ['projectId', 'environmentId', 'serviceId']);
          if (idError) return { error: true, code: 'VALIDATION_ERROR', message: idError };
          const keyError = validateRailwayToolEnvName(args.key);
          if (keyError) return { error: true, code: 'VALIDATION_ERROR', message: keyError };
          const valueError = validateRailwayToolValue(args.value);
          if (valueError) return { error: true, code: 'VALIDATION_ERROR', message: valueError };
          return await railwaySetEnv(args.projectId, args.environmentId, args.serviceId, args.key, args.value);
        }
        if (name === 'orbit_railway_sync_envs') {
          const idError = validateRailwayToolIds(args, ['projectId', 'environmentId', 'serviceId']);
          if (idError) return { error: true, code: 'VALIDATION_ERROR', message: idError };
          const envMapError = validateRailwayToolEnvMap(args.envMap);
          if (envMapError) return { error: true, code: 'VALIDATION_ERROR', message: envMapError };
          return await railwaySyncEnvs(args.projectId, args.environmentId, args.serviceId, args.envMap);
        }
        if (name === 'orbit_railway_delete_env') {
          const idError = validateRailwayToolIds(args, ['projectId', 'environmentId', 'serviceId']);
          if (idError) return { error: true, code: 'VALIDATION_ERROR', message: idError };
          const keyError = validateRailwayToolEnvName(args.key);
          if (keyError) return { error: true, code: 'VALIDATION_ERROR', message: keyError };
          return await railwayDeleteEnv(args.projectId, args.environmentId, args.serviceId, args.key);
        }
        if (name === 'orbit_railway_deploy') {
          let rid = args.projectId;
          let sid = args.serviceId;
          let eid = args.environmentId;
          if (args.project) {
            const { project, error } = resolveProject(args.project);
            if (error) return { error };
            rid = rid || resolveIntegrationKey(project, 'railwayProjectId', args.project);
            sid = sid || resolveIntegrationKey(project, 'railwayServiceId', args.project);
            eid = eid || resolveIntegrationKey(project, 'railwayEnvironmentId', args.project);
          }
          const validationError = validateRailwayToolIds({ projectId: rid, serviceId: sid, environmentId: eid }, ['projectId', 'serviceId', 'environmentId']);
          if (validationError) return { error: true, code: 'VALIDATION_ERROR', message: args.project ? `${validationError} Check railwayProjectId, railwayServiceId, and railwayEnvironmentId in project config.` : validationError };
          return await railwayDeploy(rid, sid, eid);
        }
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    // ── GitHub Tools ──────────────────────────────────────────
    if (name === 'orbit_github_prs' || name === 'orbit_github_pr' ||
        name === 'orbit_github_issues' || name === 'orbit_github_issue_create' ||
        name === 'orbit_github_actions' || name === 'orbit_github_branches') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      const repo = project.github_repo;
      if (!repo) return { error: `Project '${args.project}' has no "github_repo" in config. Add it in format "owner/repo".` };
      try {
        const { githubPrs, githubCreatePr, githubIssues, githubCreateIssue, githubActions, githubBranches } = await import('./github.js');
        if (name === 'orbit_github_prs') return { prs: await githubPrs(repo, args.state || 'open', project) };
        if (name === 'orbit_github_pr') {
          if (!args.title || !args.head) return { error: '"title" and "head" parameters are required.' };
          return await githubCreatePr(repo, args.title, args.body, args.head, args.base || 'main', project);
        }
        if (name === 'orbit_github_issues') return { issues: await githubIssues(repo, args.state || 'open', project) };
        if (name === 'orbit_github_issue_create') {
          if (!args.title) return { error: '"title" parameter is required.' };
          return await githubCreateIssue(repo, args.title, args.body, args.labels, project);
        }
        if (name === 'orbit_github_actions') return { runs: await githubActions(repo, project) };
        if (name === 'orbit_github_branches') return { branches: await githubBranches(repo, project) };
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    // ── Sentry Tools ──────────────────────────────────────────
    if (name === 'orbit_sentry_errors' || name === 'orbit_sentry_issues' || name === 'orbit_sentry_resolve') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      const org = project.sentry_org_slug;
      const slug = project.sentry_project_slug;
      if (!org || !slug) return { error: `Project '${args.project}' needs "sentry_org_slug" and "sentry_project_slug" in config.` };
      try {
        const { sentryErrors, sentryIssues, sentryResolve } = await import('./sentry.js');
        if (name === 'orbit_sentry_errors') return { errors: await sentryErrors(org, slug, args.hours || 24) };
        if (name === 'orbit_sentry_issues') return { issues: await sentryIssues(org, slug, args.status || 'unresolved') };
        if (name === 'orbit_sentry_resolve') {
          if (!args.issue_id) return { error: '"issue_id" parameter is required.' };
          return await sentryResolve(args.issue_id);
        }
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    // ── DanceOS Integration Tools (built-in MCP proxy — #2240) ──
    // commit_campaign_send is gated by Orbit's destructive-action confirmation
    // surface inside executeDanceosTool; nothing here can bypass it.
    if (DANCEOS_TOOL_SPECS[name]) {
      const res = await executeDanceosTool(name, args || {});
      if (res.ok) return res.result;
      return res.rejected
        ? { error: res.error, rejected: true, reason: res.reason }
        : { error: res.error };
    }

    // ── Neon database tools ──
    if (name === 'orbit_neon_query' || name === 'orbit_neon_tables' || name === 'orbit_neon_schema') {
      try {
        const { neonQuery, neonTables, neonSchema } = await import('./database.js');
        if (name === 'orbit_neon_query') {
          if (!args.sql) return { error: '"sql" parameter is required.' };
          return await neonQuery(args.project, args.sql);
        }
        if (name === 'orbit_neon_tables') return await neonTables(args.project);
        if (name === 'orbit_neon_schema') return await neonSchema(args.project, args.table);
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    // ── Supabase database tools ──
    if (name === 'orbit_supabase_query' || name === 'orbit_supabase_schema' || name === 'orbit_supabase_storage') {
      try {
        const { supabaseQuery, supabaseSchema, supabaseStorage } = await import('./database.js');
        if (name === 'orbit_supabase_query') {
          if (!args.sql) return { error: '"sql" parameter is required.' };
          return await supabaseQuery(args.project, args.sql);
        }
        if (name === 'orbit_supabase_schema') return await supabaseSchema(args.project);
        if (name === 'orbit_supabase_storage') return await supabaseStorage(args.project, args.bucket);
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    // ── Firestore database tools ──
    if (name === 'orbit_firestore_query' || name === 'orbit_firestore_collections' || name === 'orbit_firestore_schema') {
      try {
        const { firestoreQuery, firestoreCollections, firestoreSchema } = await import('./database.js');
        if (name === 'orbit_firestore_query') {
          if (!args.collection) return { error: '"collection" parameter is required.' };
          // The Gemini-facing schema declares `where` as an array of { field, op, value } objects
          // (audit-1476). The lower-level firestoreQuery() in database.js still expects [field,op,value]
          // tuples — convert here. Reject malformed input strictly; never silently guess.
          let whereTuples;
          if (args.where !== undefined && args.where !== null) {
            if (!Array.isArray(args.where)) {
              return { error: '"where" must be an array of { field, op, value } objects.' };
            }
            whereTuples = args.where.map((clause, i) => {
              if (clause && typeof clause === 'object' && !Array.isArray(clause) &&
                  'field' in clause && 'op' in clause && 'value' in clause) {
                return [clause.field, clause.op, clause.value];
              }
              throw new Error(`where[${i}] must be { field, op, value } — got ${JSON.stringify(clause)}`);
            });
          }
          return await firestoreQuery(args.project, args.collection, whereTuples, args.orderBy, args.limit);
        }
        if (name === 'orbit_firestore_collections') return await firestoreCollections(args.project);
        if (name === 'orbit_firestore_schema') return await firestoreSchema(args.project, args.path);
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    // ── Stripe billing tools (read-only) ──
    if (name === 'orbit_stripe_summary' || name === 'orbit_stripe_customers' || name === 'orbit_stripe_revenue') {
      try {
        const { stripeSummary, stripeCustomers, stripeRevenue } = await import('./stripe.js');
        if (name === 'orbit_stripe_summary') return await stripeSummary(args.project);
        if (name === 'orbit_stripe_customers') return { customers: await stripeCustomers(args.project, args.limit) };
        if (name === 'orbit_stripe_revenue') return await stripeRevenue(args.project, args.period);
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    // ── App Store + Play Store Status Tools (read-only) ────────
    if (name === 'orbit_appstore_status' || name === 'orbit_appstore_builds') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      try {
        const { appstoreStatus, appstoreBuilds } = await import('./appstore.js');
        if (name === 'orbit_appstore_status') return await appstoreStatus(project);
        if (name === 'orbit_appstore_builds') return { builds: await appstoreBuilds(project, args.limit) };
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    if (name === 'orbit_playstore_status') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      try {
        const { playstoreStatus } = await import('./playstore.js');
        return await playstoreStatus(project);
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    if (
      name === 'discord_list_roles' ||
      name === 'discord_get_channel_permissions' ||
      name === 'discord_set_channel_permission' ||
      name === 'discord_sync_category'
    ) {
      const validationError = getDiscordDestructiveArgumentError(name, args);
      if (validationError) return { error: true, code: validationError.code, message: validationError.message, terminal: true };
      try {
        const {
          discordListRoles,
          discordGetChannelPermissions,
          discordSetChannelPermission,
          discordSyncCategory,
        } = await import('./discord-permissions.js');
        if (name === 'discord_list_roles') return await discordListRoles(args.guild_id);
        if (name === 'discord_get_channel_permissions') return await discordGetChannelPermissions(args.channel_id);
        if (name === 'discord_set_channel_permission') {
          return await discordSetChannelPermission(args.channel_id, args.role_id, { allow: args.allow, deny: args.deny });
        }
        if (name === 'discord_sync_category') return await discordSyncCategory(args.category_id);
      } catch (err) {
        return err.error ? err : { error: true, code: err.code || 'DISCORD_ERROR', message: err.message };
      }
    }

    // ── Slack + Discord Notification Tools ──────────────────────
    if (name === 'orbit_slack_notify' || name === 'orbit_slack_deploy_notify' || name === 'orbit_discord_notify') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      try {
        const { slackNotify, slackDeployNotify, discordNotify } = await import('./notify.js');
        if (name === 'orbit_slack_notify') {
          if (!args.message) return { error: '"message" parameter is required.' };
          return await slackNotify(args.channel, args.message);
        }
        if (name === 'orbit_slack_deploy_notify') {
          // Get deploy info from Vercel or Railway
          const vercelId = resolveIntegrationKey(project, 'vercelProjectId', args.project);
          const railwayId = resolveIntegrationKey(project, 'railwayProjectId', args.project);
          const railwaySvc = resolveIntegrationKey(project, 'railwayServiceId', args.project);
          let deployInfo;
          if (vercelId) {
            const { vercelStatus } = await import('./deploy.js');
            deployInfo = await vercelStatus(vercelId);
          } else if (railwayId && railwaySvc) {
            const { railwayStatus } = await import('./deploy.js');
            deployInfo = await railwayStatus(railwayId, railwaySvc);
          } else {
            return { error: `Project '${args.project}' has no "vercelProjectId" or "railwayProjectId"+"railwayServiceId" in config.` };
          }
          if (deployInfo.error) return deployInfo;
          return await slackDeployNotify(args.project, args.channel, deployInfo);
        }
        if (name === 'orbit_discord_notify') {
          if (!args.message) return { error: '"message" parameter is required.' };
          return await discordNotify(args.project, args.message);
        }
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    // ── orbit_check_drift ─────────────────────────────────────────
    if (name === 'orbit_check_drift') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      // #3987 — gate claude_md_drift behind the Intelligence-tab "CLAUDE.md drift checks"
      // toggle. Short-circuits before the provider call.
      if (config.settings?.driftCheckEnabled === false) {
        return { disabled: true, findings: [], message: 'Drift checks are turned off in Settings → Intelligence.' };
      }
      try {
        // Read CLAUDE.md (truncate to 4000 chars)
        const claudeMdPath = join(project.path, 'CLAUDE.md');
        if (!existsSync(claudeMdPath)) return { error: `CLAUDE.md not found at ${claudeMdPath}` };
        const claudeMd = readFileSync(claudeMdPath, 'utf8').slice(0, 4000);

        // Get last 20 completion log entries
        const logPath = join(project.path, project.completion_log || 'COMPLETION_LOG.md');
        const entries = parseCompletionEntries(logPath, 20);

        const tiers = config.modelTiers || {};
        const modelTiers = Object.entries(tiers).map(([t, v]) => ({ tier: t, model: v?.model ?? null }));

        // The calling agent is already a model: hand it the raw material the
        // drift model used to receive and let it decide. No provider call here.
        return {
          findings: [],
          checked_at: new Date().toISOString(),
          drift_input: {
            claude_md: claudeMd,
            claude_md_truncated_to_chars: 4000,
            model_tiers: modelTiers,
            completion_entries: entries.map(e => ({
              number: e.number,
              description: e.description,
              model: e.model || null,
              status: e.status || null,
              notes: (e.notes || '').substring(0, 200),
            })),
            finding_schema: { severity: 'warning | info', rule: 'string — the rule name', finding: 'string — what diverged, citing specific prompt numbers' },
            instruction: 'Compare the CLAUDE.md rules in claude_md against completion_entries and identify divergence between documented rules and actual practice. Look for: routing tags missing, wrong models used, mid-prompt questions asked, audit results dumped into the completion log instead of audit files, prompt numbering issues. Each finding MUST cite the specific prompt numbers (for example #558a, #557) that triggered it; group related violations into one finding and list the first 10 prompt numbers, then append "and N more". Reply with a JSON array of finding objects matching finding_schema, or [] if there is no drift. Orbit has not analysed this data; findings is empty until you report yours.',
          },
        };
      } catch (err) {
        return { error: err.message };
      }
    }

    // ── orbit_get_presence_checks ──
    if (name === 'orbit_get_presence_checks') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      try {
        const { presenceChecksPath } = await import('./paths.js');
        let raw = '';
        try { raw = readFileSync(presenceChecksPath, 'utf8'); } catch { /* file may not exist */ }
        const lines = raw.split('\n').filter(l => l.trim());
        const entries = [];
        for (const line of lines) {
          try { entries.push(JSON.parse(line)); } catch { /* skip */ }
        }
        const filtered = entries
          .filter(e => e.project === args.project && (args.prompt_number == null || e.promptNumber === args.prompt_number))
          .reverse()
          .slice(0, 20);
        return { entries: filtered };
      } catch (err) {
        return { error: err.message };
      }
    }

    // ── orbit_get_semantic_diffs ──
    if (name === 'orbit_get_semantic_diffs') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      try {
        const { semanticDiffsPath } = await import('./paths.js');
        let raw = '';
        try { raw = readFileSync(semanticDiffsPath, 'utf8'); } catch { /* file may not exist */ }
        const lines = raw.split('\n').filter(l => l.trim());
        const entries = [];
        for (const line of lines) {
          try { entries.push(JSON.parse(line)); } catch { /* skip */ }
        }
        const filtered = entries
          .filter(e => e.project === args.project && (args.prompt_number == null || e.promptNumber === args.prompt_number))
          .reverse()
          .slice(0, 20);
        return { entries: filtered };
      } catch (err) {
        return { error: err.message };
      }
    }

    // ── orbit_findings_search ──
    if (name === 'orbit_findings_search') {
      const { project, error } = resolveProject(args.project);
      if (error) return { error };
      if (!String(args.query || '').trim()) return { error: 'query is required.', code: 'invalid_query' };
      const rawLimit = args.limit == null ? 10 : Number(args.limit);
      if (!Number.isFinite(rawLimit) || rawLimit < 1 || rawLimit > 25) return { error: 'limit must be between 1 and 25.', code: 'invalid_limit' };
      try {
        const findings = searchProjectFindings(queueGetDb(), {
          project: args.project,
          projectId: project?.id ?? null,
          projectSlug: args.project,
          query: args.query,
          paths: Array.isArray(args.paths) ? args.paths : [],
          scope: args.scope || null,
          status: args.status || null,
          includeArchived: args.include_archived === true,
          limit: Math.trunc(rawLimit),
        });
        return { project: args.project, findings };
      } catch (err) {
        return { error: err.message };
      }
    }

    // ── orbit_get_review_detail ──
    if (name === 'orbit_get_review_detail') {
      const { error } = resolveProject(args.project);
      if (error) return { error };
      const promptNumberRaw = args.promptNumber ?? args.prompt_number ?? args.number;
      const number = String(promptNumberRaw ?? '').replace(/^#/, '').trim().toLowerCase();
      if (!number) return { error: 'Missing required promptNumber.' };
      const db = queueGetDb();
      const row = db.prepare(`
        SELECT id, project, prompt_number, status, review_verdict, review_text, review_skipped, updated_at, created_at
          FROM prompts
         WHERE project = ? AND lower(CAST(prompt_number AS TEXT)) = ?
         ORDER BY created_at ASC, id ASC
         LIMIT 1
      `).get(args.project, number);
      if (!row) {
        return { status: 'not_found', project: args.project, promptNumber: String(promptNumberRaw), message: `No queued prompt found for ${args.project} #${promptNumberRaw}.` };
      }
      if (!row.review_verdict && !row.review_text && Number(row.review_skipped || 0) !== 1) {
        return { status: 'not_reviewed', project: row.project, promptNumber: row.prompt_number, queueRowId: row.id, message: 'No Apollo review was run for this prompt.' };
      }
      if (Number(row.review_skipped || 0) === 1 && !row.review_verdict && !row.review_text) {
        return { status: 'not_reviewed', project: row.project, promptNumber: row.prompt_number, queueRowId: row.id, message: 'Review was skipped for this prompt.' };
      }
      let parsed = null;
      let parseError = null;
      const reviewTextTrimmed = typeof row.review_text === 'string' ? row.review_text.trim() : '';
      if (reviewTextTrimmed) {
        try {
          const candidate = JSON.parse(reviewTextTrimmed);
          if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) parsed = candidate;
          else parseError = 'review_text JSON is not an object';
        } catch (err) {
          parseError = err?.message || 'review_text is not valid JSON';
        }
      }
      const review = {
        verdict: parsed?.verdict ?? null,
        findings: Array.isArray(parsed?.findings) ? parsed.findings : [],
        patches: Array.isArray(parsed?.patches) ? parsed.patches : [],
        rubricChecks: parsed?.rubricChecks && typeof parsed.rubricChecks === 'object' && !Array.isArray(parsed.rubricChecks) ? parsed.rubricChecks : null,
        patchApplication: parsed?.patchApplication ?? null,
        reviewAttribution: parsed?.reviewAttribution ?? null,
        escalationNote: parsed?.escalationNote ?? null,
        shippedWorkWarning: parsed?.shippedWorkWarning ?? null,
      };
      return {
        status: parseError ? 'parse_error' : 'reviewed',
        project: row.project,
        promptNumber: row.prompt_number,
        queueRowId: row.id,
        review_verdict: row.review_verdict || null,
        review_text: review,
        reviewAttribution: review.reviewAttribution,
        usedFallback: /reviewed on .* fallback/i.test(String(review.reviewAttribution || '')),
        reviewCompletedAt: row.updated_at || null,
        ...(parseError ? { parseError, rawReviewText: row.review_text || null } : {}),
      };
    }

    // ── orbit_code_search / orbit_recall_decision / orbit_why_here (Memtrace-backed) ──
    if (name === 'orbit_code_search') {
      if (!memtraceProxy) return { error: 'Memtrace is not available on this node.' };
      try {
        const searchScope = await resolveCodeSearchScope({
          args,
          sessionProjectSlug: args.project || null,
          projects: config.projects,
          memtraceProxy,
          restrictToSessionProject: restrictCodeSearchToProject,
        });
        if (searchScope.scopeError) return searchScope.scopeError;
        return await memtraceProxy.search({
          query: args.query,
          limit: typeof args.limit === 'number' ? args.limit : 20,
          repo_id: searchScope.repoIdForSearch,
          file_path: args.file_path || null,
          include_diagnostics: !!args.include_diagnostics,
          scope_source: searchScope.scopeSource,
          searched_project_slug: searchScope.searchedProjectSlug,
          searched_repo_name: searchScope.searchedRepoName,
          project_slug: args.project || null,
          allowDefaultRepo: searchScope.allowDefaultRepo === true,
          workspaceWide: searchScope.workspaceWide === true,
        });
      } catch (err) {
        return { error: err.message };
      }
    }

    if (name === 'orbit_recall_decision') {
      if (!memtraceProxy || typeof memtraceProxy.recallDecisions !== 'function') {
        return { status: 'unavailable', reason: 'Cortex recall unavailable — Memtrace 0.8.55+ required.', decisions: [] };
      }
      try {
        const limit = typeof args.limit === 'number' ? args.limit : 8;
        const slug = (typeof args.project === 'string' && args.project.trim()) ? args.project.trim() : null;
        let repoId = null;
        if (slug && typeof memtraceProxy.resolveRepoIdForProjectSlug === 'function') {
          repoId = memtraceProxy.resolveRepoIdForProjectSlug(slug) || null;
        }
        const resp = await memtraceProxy.recallDecisions({ query: args.query, repo_id: repoId, limit });
        if (!resp?.ok) {
          const reason = resp?.warmingUp
            ? `Cortex ${resp?.cortexStatus?.snapshotState || 'warming'}`
            : (resp?.error || `status ${resp?.status || 'unknown'}`);
          return { status: resp?.warmingUp ? 'warming' : 'unavailable', reason, decisions: [] };
        }
        const parsed = parseDecisionsPayload(resp.data);
        if (parsed.state === 'pending') {
          return { status: 'pending', message: 'Cortex is still warming its index — try again shortly.', decisions: [] };
        }
        const ranked = rankDecisionsByQuery(parsed.decisions, args.query, limit);
        return { status: 'ok', count: ranked.length, decisions: ranked, followUp: { tool: 'orbit_decision_detail', parameter: 'decision_id' } };
      } catch (err) {
        return { error: err.message };
      }
    }

    if (name === 'orbit_why_here') {
      const symbolId = String(args.symbol_id || '').trim();
      if (!/^\d+$/.test(symbolId) || symbolId === '0') return { error: 'symbol_id must be a positive MemCortex node id' };
      if (!memtraceProxy) return { status: 'unavailable', reason: 'Memtrace is not available on this node.' };
      try {
        const response = await memtraceProxy.whyIsThisHere?.({ symbol_id: symbolId });
        if (!response?.ok) return { status: 'unavailable', reason: response?.error || 'Cortex unavailable' };
        return { status: 'ok', symbol_id: symbolId, lineage: response.data };
      } catch (err) {
        return { error: err.message };
      }
    }

    // ── orbit_read_server_log / orbit_query_queue_db_readonly (host-sensitive reads) ──
    // Apollo runs as the operator's own local assistant on this node — the same trust
    // boundary that already lets it run orbit_exec_shell and read orbit_vault_list — so
    // it is granted the 'operator' authority these tools require at runtime. This is
    // unrelated to (and does not change) the separate credential-based authorization
    // external MCP clients go through in mcp-server.js.
    if (name === 'orbit_read_server_log' || name === 'orbit_query_queue_db_readonly') {
      try {
        const hostResult = await executeHostSensitiveReadTool(name, args, { authorization: { authority: 'operator' } });
        const text = hostResult?.content?.[0]?.text;
        const parsed = typeof text === 'string' ? JSON.parse(text) : null;
        if (!parsed) return { error: `${name} produced no result.` };
        if (hostResult.isError || parsed.error) return { error: parsed.message || parsed.error || `${name} failed.` };
        return parsed;
      } catch (err) {
        return { error: err.message };
      }
    }

    // ── Cloudflare Tools ──────────────────────────────────────
    if (name.startsWith('orbit_cloudflare_')) {
      try {
        const { dnsList, dnsUpsert, dnsDelete, tunnelList, tunnelGetConfig, tunnelSetConfig, certList } = await import('./cloudflare.js');
        if (name === 'orbit_cloudflare_dns_list') return { records: await dnsList(args.zone) };
        if (name === 'orbit_cloudflare_dns_upsert') {
          if (!args.type || !args.name || !args.content) return { error: '"type", "name", and "content" are required.' };
          return await dnsUpsert(args.zone, args.type, args.name, args.content, args.proxied);
        }
        if (name === 'orbit_cloudflare_dns_delete') {
          if (!args.name) return { error: '"name" parameter is required.' };
          return await dnsDelete(args.zone, args.name, args.type);
        }
        if (name === 'orbit_cloudflare_tunnel_list') return { tunnels: await tunnelList() };
        if (name === 'orbit_cloudflare_tunnel_get_config') {
          if (!args.tunnel_id) return { error: '"tunnel_id" parameter is required.' };
          return await tunnelGetConfig(args.tunnel_id);
        }
        if (name === 'orbit_cloudflare_tunnel_set_config') {
          if (!args.tunnel_id || !args.ingress) return { error: '"tunnel_id" and "ingress" are required.' };
          return await tunnelSetConfig(args.tunnel_id, args.ingress);
        }
        if (name === 'orbit_cloudflare_cert_list') return { certificates: await certList(args.zone) };
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    // ── Railway Logs (raw IDs) ───────────────────────────────
    if (name === 'orbit_railway_logs') {
      let rid = args.projectId;
      let sid = args.serviceId;
      let eid = args.environmentId;
      if (args.project) {
        const { project, error } = resolveProject(args.project);
        if (error) return { error };
        rid = rid || project.railwayProjectId || project.railway_project_id || project.railway?.projectId || project.railway?.project_id;
        sid = sid || project.railwayServiceId || project.railway_service_id || project.railway?.serviceId || project.railway?.service_id;
        eid = eid || project.railwayEnvironmentId || project.railway_environment_id || project.railway?.environmentId || project.railway?.environment_id;
      }
      const validationError = validateRailwayToolIds({ projectId: rid, serviceId: sid, environmentId: eid }, ['projectId', 'serviceId', 'environmentId']);
      if (validationError) return { error: true, code: 'VALIDATION_ERROR', message: validationError };
      try {
        const rKey = getSecret('railway') || getSecret('RAILWAY_TOKEN');
        if (!rKey) return { error: 'Railway token not found in vault. Add it as \'railway\'.' };
      } catch { return { error: 'Railway token not found in vault. Add it as \'railway\'.' }; }
      try {
        const { railwayLogs } = await import('./deploy.js');
        return await railwayLogs(rid, sid, Math.min(args.lines || 50, 200), eid);
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    // ── Railway Deployments ──────────────────────────────────
    if (name === 'orbit_railway_deployments') {
      let rid = args.projectId;
      let sid = args.serviceId;
      if (!rid && args.project) {
        const { project, error } = resolveProject(args.project);
        if (error) return { error };
        rid = project.railwayProjectId || project.railway_project_id || project.railway?.projectId || project.railway?.project_id;
        sid = sid || project.railwayServiceId || project.railway_service_id || project.railway?.serviceId || project.railway?.service_id;
        if (!rid) return { error: `Project '${args.project}' has no "railway_project_id" in config.` };
        if (!sid) return { error: `Project '${args.project}' has no "railway_service_id" in config.` };
      }
      const validationError = validateRailwayToolIds({ projectId: rid, serviceId: sid }, ['projectId', 'serviceId']);
      if (validationError) return { error: true, code: 'VALIDATION_ERROR', message: validationError };
      try {
        const rKey = getSecret('railway') || getSecret('RAILWAY_TOKEN');
        if (!rKey) return { error: 'Railway not configured', hint: 'Add railway key to Orbit Vault' };
      } catch { return { error: 'Railway not configured', hint: 'Add railway key to Orbit Vault' }; }
      try {
        const { railwayDeployments } = await import('./deploy.js');
        return await railwayDeployments(rid, sid);
      } catch (err) {
        return err.error ? err : { error: err.message };
      }
    }

    // ── orbit_chat_send + orbit_chat_history: skip in local executor to avoid recursion ──
    if (name === 'orbit_chat_send') return { error: 'orbit_chat_send is not available as a local tool call.' };
    if (name === 'orbit_chat_history') return { error: 'orbit_chat_history is not available as a local tool call.' };

    // ── Godot MCP Proxy Tools ──
    if (name.startsWith('orbit_godot_')) {
      const { callGodotTool, isGodotProxyEnabled, configureGodotProxy } = await import('./godot-proxy.js');

      if (!isGodotProxyEnabled() && config.godotMcp) {
        configureGodotProxy(config.godotMcp);
      }

      if (!isGodotProxyEnabled()) {
        return { error: 'Godot MCP proxy is not enabled. Add godotMcp config to the canonical Orbit config file.' };
      }

      const GODOT_TOOL_MAP = {
        'orbit_godot_get_version': 'get_godot_version',
      };
      const godotToolName = GODOT_TOOL_MAP[name] || name.replace('orbit_godot_', '');
      return await callGodotTool(godotToolName, args);
    }

    return { error: `Unknown tool: ${name}` };
  };
}

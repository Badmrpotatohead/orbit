import path from 'node:path';
import { existsSync } from 'node:fs';
import { execFile as _builtinExecFile } from './managed-child-process.js';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  detectMemtraceWorkspaceMismatch,
  findMemtraceRepoByProjectPath,
  memtraceRepoId,
  memtraceRepoPathCandidates,
  normalizeMemtracePath,
  resolveMemtraceRepoIdFromRepos,
} from './memtrace-workspace.js';
import {
  buildCodeSearchScopeMetadata,
  buildRepoScopeUnresolvableError,
  normalizeCodeSearchScopeSource,
} from './memtrace-search-scope.js';
import { REPO_ID_MAP } from './config.js';
import { beginMemtraceActivity } from './memtrace-activity.js';
import { MEMTRACE_CHILD_LANES, memtraceChildGovernor } from './memtrace-child-governor.js';
import { buildMemtraceResourceManagedLaunch } from './memtrace-resource-policy.js';
import { isMemtraceStoreMembershipError } from './memtrace-freshness.js';
const _execFileAsync = promisify(_builtinExecFile);

// Projects Memtrace has told us belong to a different store (their own
// `.memdb`, permanently outside this workspace's active store). Excluded
// once, for the lifetime of this process ("this workspace generation"):
// never retried, never counted toward the registered/missing denominator.
// Keyed by resolved project path, lowercased.
const _registrationExcludedProjects = new Map();

/**
 * Run a one-shot `memtrace` CLI child through the shared governor so the
 * registration path counts against the same process cap as catch-up. The
 * governor force-kills the tracked pid if the CLI outlives its lease.
 */
function _governedMemtraceCli(execFileAsyncFn, lane, label, resourcePolicyEnabled = false) {
  return (file, args, options = {}) => memtraceChildGovernor.run(lane, { label }, (lease) => {
    const childEnv = { ...(options.env || process.env) };
    if (resourcePolicyEnabled) childEnv.MEMTRACE_CPU_GOVERNOR = 'on';
    const launch = buildMemtraceResourceManagedLaunch(file, args, { env: childEnv });
    const pending = execFileAsyncFn(launch.command, launch.args, { ...options, env: childEnv });
    // promisify(execFile) exposes the spawned ChildProcess; an injected test
    // double does not, and then there is no pid worth tracking.
    if (pending?.child) lease.track(pending.child);
    return pending;
  });
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_REPOS_TIMEOUT_MS = 15_000;
const DEFAULT_REPOS_RETRY_BASE_MS = 1_000;
const DEFAULT_REPOS_RETRY_MAX_MS = 30_000;
const DEFAULT_LIVENESS_TIMEOUT_MS = 15_000;
const DEFAULT_MONITOR_INTERVAL_MS = 2_000;
const DEFAULT_INITIALIZATION_RETRY_BASE_MS = 30_000;
const DEFAULT_INITIALIZATION_RETRY_MAX_MS = 15 * 60_000;
const DEFAULT_WARNING_BACKOFF_BASE_MS = 30_000;
const DEFAULT_WARNING_BACKOFF_MAX_MS = 15 * 60_000;
const DEFAULT_MEMTRACE_URL = process.env.MEMTRACE_REST_URL || 'http://127.0.0.1:3030';
const STOP_WORDS = new Set(['the', 'a', 'an', 'for', 'with', 'in', 'on']);
const MEMTRACE_INDEX_ARTIFACT_FILE_WARN_THRESHOLD = 50_000;

export const MEMTRACE_EXCLUDE_PATTERNS = Object.freeze([
  'node_modules/**',
  'dist/**',
  'build/**',
  'out/**',
  'coverage/**',
  '.git/**',
  '.memdb/**',
  '.memtrace/**',
  '.next/**',
  '.nuxt/**',
  '.svelte-kit/**',
  '.turbo/**',
  '.vite/**',
  '.cache/**',
  'tmp/**',
  'temp/**',
  '*.log',
  '*.tmp',
  '*.temp',
  '*.map',
  '*.min.js',
  '*.bundle.js',
  '*.chunk.js',
  '*.tsbuildinfo',
]);

function _sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function _parseMcpToolResult(result) {
  if (result?.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const blocks = Array.isArray(result?.content) ? result.content : [];
  for (const block of blocks) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    try { return JSON.parse(block.text); } catch { /* keep looking */ }
  }
  return result && typeof result === 'object' ? result : null;
}

async function _memtraceIndexHelpSupportsExclude(exe, execFileAsyncFn) {
  try {
    const result = await execFileAsyncFn(exe, ['index', '--help'], {
      encoding: 'utf8',
      timeout: 3_000,
      windowsHide: true,
    });
    const help = String(result?.stdout ?? result ?? '');
    return /\B--(?:exclude|ignore)\b/.test(help);
  } catch {
    return false;
  }
}

function _buildMemtraceIndexArgs(indexPath, workspace, excludePatterns = [], excludeSupported = false, clear = false) {
  const args = ['index', indexPath, '--workspace', workspace];
  if (clear) args.push('--clear');
  if (excludeSupported) {
    for (const pattern of excludePatterns || []) {
      if (typeof pattern === 'string' && pattern.trim()) args.push('--exclude', pattern.trim());
    }
  }
  return args;
}

function _registrationGateState(gateResult) {
  if (gateResult === true) return { idle: true };
  if (gateResult === false) return { idle: false, reason: 'prompt queue has running rows' };
  if (gateResult && typeof gateResult === 'object') {
    return {
      idle: gateResult.idle !== false,
      reason: gateResult.reason || 'prompt queue has running rows',
      runningCount: Number(gateResult.runningCount || 0) || 0,
      rows: Array.isArray(gateResult.rows) ? gateResult.rows : [],
    };
  }
  return { idle: true };
}

function _repoIndexedFileCount(repo) {
  for (const key of ['file_count', 'fileCount', 'files', 'indexed_files', 'indexedFileCount']) {
    const n = Number(repo?.[key]);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function _memtraceRepoNeedsTargetedIndex(match) {
  if (!match) return false;
  const indexedFileCount = _repoIndexedFileCount(match?.repo || match);
  return indexedFileCount === 0;
}

export class MemtraceProxy {
  constructor({
    cwd = process.cwd(),
    log = console.log,
    searchToolName = process.env.ORBIT_MEMTRACE_SEARCH_TOOL || process.env.ORBIT_MEMTRACE_TOOL_NAME || null,
    requestTimeoutMs = DEFAULT_TIMEOUT_MS,
    reposTimeoutMs = DEFAULT_REPOS_TIMEOUT_MS,
    reposRetryBaseMs = DEFAULT_REPOS_RETRY_BASE_MS,
    reposRetryMaxMs = DEFAULT_REPOS_RETRY_MAX_MS,
    livenessTimeoutMs = DEFAULT_LIVENESS_TIMEOUT_MS,
    monitorIntervalMs = DEFAULT_MONITOR_INTERVAL_MS,
    initializationRetryBaseMs = DEFAULT_INITIALIZATION_RETRY_BASE_MS,
    initializationRetryMaxMs = DEFAULT_INITIALIZATION_RETRY_MAX_MS,
    warningBackoffBaseMs = DEFAULT_WARNING_BACKOFF_BASE_MS,
    warningBackoffMaxMs = DEFAULT_WARNING_BACKOFF_MAX_MS,
    consecutiveLivenessFailureThreshold = 5,
    endpoint = DEFAULT_MEMTRACE_URL,
    repoId = null,
    workspaceMode = 'parent',
    workspaceName = null,
    workspacePath = null,
    projectRoot = cwd,
  } = {}) {
    this.cwd = path.resolve(cwd);
    this.log = typeof log === 'function' ? log : console.log;
    this.searchToolNameOverride = searchToolName;
    this.requestTimeoutMs = requestTimeoutMs;
    this.reposTimeoutMs = reposTimeoutMs;
    this.reposRetryBaseMs = reposRetryBaseMs;
    this.reposRetryMaxMs = reposRetryMaxMs;
    this.livenessTimeoutMs = livenessTimeoutMs;
    this.monitorIntervalMs = monitorIntervalMs;
    this.initializationRetryBaseMs = Math.max(1_000, Number(initializationRetryBaseMs) || DEFAULT_INITIALIZATION_RETRY_BASE_MS);
    this.initializationRetryMaxMs = Math.max(this.initializationRetryBaseMs, Number(initializationRetryMaxMs) || DEFAULT_INITIALIZATION_RETRY_MAX_MS);
    this.warningBackoffBaseMs = Math.max(1_000, Number(warningBackoffBaseMs) || DEFAULT_WARNING_BACKOFF_BASE_MS);
    this.warningBackoffMaxMs = Math.max(this.warningBackoffBaseMs, Number(warningBackoffMaxMs) || DEFAULT_WARNING_BACKOFF_MAX_MS);
    this.endpoint = new URL(endpoint);
    this.apiOrigin = this.endpoint.origin;
    this.defaultRepoId = repoId ?? null;
    this.workspaceMode = workspaceMode === 'named' && String(workspaceName || '').trim()
      ? 'named'
      : (workspaceMode === 'single' ? 'single' : 'parent');
    this.workspaceName = this.workspaceMode === 'named' ? String(workspaceName).trim() : null;
    this.workspacePath = workspacePath || null;
    this.projectRoot = path.resolve(projectRoot || cwd);

    this._ready = false;
    this._initializing = null;
    this._initializationState = 'idle';
    this._lastInitializationError = null;
    this._initializationFailureCount = 0;
    this._nextInitializationAt = 0;
    this._initializationRetryTimer = null;
    // Lifecycle generation fences asynchronous initialization/health work: a
    // shutdown bumps it so work started before the reset can never mutate
    // state that belongs to a later lifecycle.
    this._lifecycleGeneration = 0;
    this._stopped = false;
    this._healthAbortController = new AbortController();
    this._warningBackoff = new Map();
    this._reposLoaded = false;
    this._reposLoading = false;
    this._reposError = null;
    this._repos = [];
    this._reposDiscoveryPromise = null;
    this._reposAbortController = null;
    this._reposGeneration = 0;
    this._reposDiscoveryGeneration = 0;
    this.consecutiveLivenessFailureThreshold = consecutiveLivenessFailureThreshold;
    this._consecutiveLivenessFailures = 0;
    this._degraded = false;
    this._monitorTimer = null;
    this._monitorTickRunning = false;
    this._tools = [
      { name: 'find_code' },
      { name: 'get_repos' },
      { name: 'get_graph_nodes' },
    ];
    this._toolsLoaded = false;
    this._searchToolName = 'find_code';
    this._serverVersion = null;
    this._resolvedRepoId = null;
    this._quarantinedStores = new Map();
    this._cortexMcpSession = null;
    this._cortexMcpSessionPromise = null;
  }

  get tools() {
    return this._tools.slice();
  }

  hasTool(name) {
    const target = String(name || '').trim();
    if (!target) return false;
    return this._tools.some(tool => tool?.name === target);
  }

  get searchToolName() {
    return this._searchToolName;
  }

  getHealth() {
    return {
      running: this._ready,
      ready: this._ready,
      degraded: this._degraded,
      reposLoaded: this._reposLoaded,
      reposLoading: this._reposLoading,
      status: this._initializationState,
      stopped: this._stopped === true,
      initializing: !!this._initializing,
      unavailable: this._initializationState === 'unavailable',
      pid: null,
      endpoint: this.endpoint.toString(),
      tools: this._tools.length,
      searchToolName: this._searchToolName,
      repo_id: this.defaultRepoId || this._resolvedRepoId,
      repoCount: this._repos.length,
      reposError: this._reposError,
      lastError: this._lastInitializationError || this._reposError,
      retryAt: this._nextInitializationAt || null,
      retryFailures: this._initializationFailureCount,
      serverVersion: this._serverVersion,
      workspaceMode: this.workspaceMode,
      workspaceName: this.workspaceName,
      workspacePath: this.workspacePath,
      quarantine: this.getQuarantineState(),
    };
  }

  getRepos() {
    return this._repos.slice();
  }

  async getReposViaHttpFallback({ signal = null, timeoutMs = 5_000 } = {}) {
    const budget = Number(timeoutMs);
    return this._getRepos({
      signal,
      timeoutMs: Number.isFinite(budget) && budget > 0 ? budget : 5_000,
    });
  }

  async refreshRepos({ signal = null, timeoutMs = 2_500 } = {}) {
    if (!this._ready) return this.getRepos();
    const repos = await this._getRepos({ signal, timeoutMs });
    this._repos = repos;
    this._reposLoaded = true;
    this._reposLoading = false;
    this._reposError = null;
    if (!this._resolvedRepoId) {
      this._resolvedRepoId = this._resolveRepoIdFromRepos(repos);
    }
    return this.getRepos();
  }

  getRepositories() {
    const registration = getMemtraceRegistrationDiagnostics(this.workspacePath || this.projectRoot);
    const workspaceMismatch = detectMemtraceWorkspaceMismatch({
      workspaceMode: this.workspaceMode,
      workspaceName: this.workspaceName,
      workspacePath: this.workspacePath,
      projectRoot: this.projectRoot,
      repos: this._repos,
      state: this.getHealth(),
      processInfo: registration?.processInfo || null,
    });
    return {
      ...this.getHealth(),
      registration,
      workspaceMismatch,
      repos: this.getRepos(),
    };
  }

  async ready() {
    if (this._ready) {
      this._ensureConnectivityMonitor();
      this._ensureRepoDiscovery();
      return this;
    }
    if (this._initializing) return this._initializing;
    if (Date.now() < this._nextInitializationAt) return this;

    // A ready() after shutdown() starts a fresh lifecycle generation. Work
    // started before the shutdown can never publish into the new generation:
    // its stale success, catch, and finally paths are fenced out instead of
    // setting ready, clearing a newer promise, scheduling a retry, or
    // overwriting newer backoff state.
    this._stopped = false;
    const generation = this._lifecycleGeneration;
    this._initializationState = 'initializing';
    this._lastInitializationError = null;
    const pending = this._initialize({ generation })
      .catch((err) => {
        if (!this._isCurrentLifecycle(generation)) return;
        this._lastInitializationError = err?.message || 'init failed';
        this._initializationState = 'unavailable';
        this._warn(`init failed: ${this._lastInitializationError}`);
        this._reset();
      })
      .finally(() => {
        if (!this._isCurrentLifecycle(generation)) return;
        if (this._initializing === pending) this._initializing = null;
        if (!this._ready) {
          this._scheduleInitializationRetry();
        } else {
          this._initializationFailureCount = 0;
          this._nextInitializationAt = 0;
        }
      })
      .then(() => this);
    this._initializing = pending;

    return this._initializing;
  }

  _isCurrentLifecycle(generation) {
    return generation === this._lifecycleGeneration && !this._stopped;
  }

  _scheduleInitializationRetry() {
    if (this._initializationRetryTimer || this._ready || this._stopped) return;
    this._initializationFailureCount += 1;
    const generation = this._lifecycleGeneration;
    const exponent = Math.min(this._initializationFailureCount - 1, 12);
    const delayMs = Math.min(this.initializationRetryBaseMs * (2 ** exponent), this.initializationRetryMaxMs);
    this._nextInitializationAt = Date.now() + delayMs;
    this._initializationRetryTimer = setTimeout(() => {
      if (!this._isCurrentLifecycle(generation)) return;
      this._initializationRetryTimer = null;
      this._nextInitializationAt = 0;
      if (!this._ready) void this.ready();
    }, delayMs);
    this._initializationRetryTimer.unref?.();
  }

  _clearInitializationBackoff() {
    if (this._initializationRetryTimer) clearTimeout(this._initializationRetryTimer);
    this._initializationRetryTimer = null;
    this._initializationFailureCount = 0;
    this._nextInitializationAt = 0;
  }

  async search({ query, limit = 20, repo_id = null, file_path = null, include_diagnostics = false, signal = null, timeoutMs = this.requestTimeoutMs, scope_source = null, searched_project_slug = null, searched_repo_name = null, project_slug = null, projectSlug = null, allowDefaultRepo = false, workspaceWide = false } = {}) {
    return this._findCode({
      query,
      limit,
      repo_id,
      file_path,
      include_diagnostics,
      signal,
      timeoutMs,
      scope_source,
      searched_project_slug,
      searched_repo_name,
      project_slug: project_slug || projectSlug,
      allowDefaultRepo,
      workspaceWide,
    });
  }

  // Real blast-radius via the Memtrace 0.8.55 REST endpoint GET /api/impact.
  // Hit directly (like /api/search) so it does NOT depend on MCP tool discovery
  // (the proxy only discovers 3 builtins, so callTool('get_impact') is gated out).
  // Returns { ok, data } on success or { ok:false, ... }; never throws.
  async getImpact({ symbol, repo_id = null, file_path = null, signal = null, timeoutMs = 4_000 } = {}) {
    const name = typeof symbol === 'string' ? symbol.trim() : '';
    if (!name) return { ok: false, error: 'missing-symbol' };
    if (this._initializing) return { ok: false, unavailable: true, warmingUp: true };
    const params = new URLSearchParams();
    params.set('symbol', name);
    if (repo_id) params.set('repo', String(repo_id));
    if (file_path) params.set('file_path', String(file_path));
    try {
      const response = await this._fetchJson('/api/impact', { signal, searchParams: params, timeoutMs });
      if (!response.ok) return { ok: false, status: response.status, error: response.error };
      return { ok: true, data: response.data };
    } catch (err) {
      return { ok: false, error: err?.message || 'impact-request-failed' };
    }
  }

  async getCortexStatus({ signal = null, timeoutMs = 10_000 } = {}) {
    try {
      const response = await this._fetchJson('/api/cortex/status', { signal, timeoutMs });
      if (!response.ok || !response.data || typeof response.data !== 'object') {
        return { ok: false, unavailable: true, status: response.status || 0 };
      }
      return { ok: true, data: response.data };
    } catch (err) {
      return { ok: false, unavailable: true, error: err?.message || 'cortex-status-request-failed' };
    }
  }

  // Cortex decision recall uses the documented 1.1.x status endpoint as its
  // readiness authority, then the existing REST decision stream for the cheap
  // bulk read. The daemon currently ignores q/limit, so Orbit still ranks and
  // caps the captured response client-side.
  async recallDecisions({ query = '', repo_id = null, limit = 10, signal = null, timeoutMs = 10_000 } = {}) {
    if (this._initializing) return { ok: false, unavailable: true, warmingUp: true };
    const status = await this.getCortexStatus({ signal, timeoutMs });
    if (!status.ok || status.data?.daemonRunning !== true) {
      return { ok: false, unavailable: true, error: 'Cortex unavailable', cortexStatus: status.data || null };
    }
    if (status.data?.snapshotState !== 'fresh') {
      return {
        ok: false,
        unavailable: true,
        warmingUp: true,
        error: `Cortex ${status.data?.snapshotState || 'warming'}`,
        cortexStatus: status.data,
      };
    }
    const params = new URLSearchParams();
    const q = typeof query === 'string' ? query.trim() : '';
    if (q) params.set('q', q);
    if (repo_id) params.set('repo', String(repo_id));
    if (Number.isFinite(Number(limit))) params.set('limit', String(Math.max(1, Math.min(50, Number(limit)))));
    try {
      const response = await this._fetchJson('/api/cortex/decisions', { signal, searchParams: params, timeoutMs });
      if (!response.ok) return { ok: false, status: response.status };
      return { ok: true, data: response.data };
    } catch (err) {
      return { ok: false, error: err?.message || 'recall-request-failed' };
    }
  }

  async _ensureCortexMcpSession({ timeoutMs = 10_000 } = {}) {
    if (this._cortexMcpSession?.lease?.isActive?.() === false) this._cortexMcpSession = null;
    if (this._cortexMcpSession) return this._cortexMcpSession;
    if (this._cortexMcpSessionPromise) return this._cortexMcpSessionPromise;
    this._cortexMcpSessionPromise = (async () => {
      const bin = await _detectMemtraceBin();
      if (!bin?.exe) throw new Error('Memtrace binary not found');
      // The Cortex client is long-lived, so it takes a governed slot like every
      // other self-spawned Memtrace child. Its lane is evictable: a catch-up or
      // registration child may reclaim the slot, and the next Cortex call
      // transparently re-attaches.
      const lease = await memtraceChildGovernor.acquire(MEMTRACE_CHILD_LANES.CORTEX, { label: 'orbit-cortex-proxy mcp' });
      const client = new Client({ name: 'orbit-cortex-proxy', version: '1.0.0' }, { capabilities: {} });
      const transport = new StdioClientTransport({
        command: bin.exe,
        args: this.workspaceMode === 'named' && this.workspaceName
          ? ['mcp', '--workspace', this.workspaceName]
          : ['mcp'],
        cwd: this.workspacePath || this.cwd,
        env: { ...process.env, MEMTRACE_OWNER_ATTACH: '1' },
        stderr: 'pipe',
      });
      lease.track(transport);
      try {
        await client.connect(transport, { timeout: timeoutMs });
      } catch (error) {
        try { await transport.close?.(); } catch { /* best effort */ }
        await memtraceChildGovernor.release(lease, 'cortex-connect-failed');
        throw error;
      }
      const session = { client, transport, lease };
      // An evicted or timed-out lease means the child is already gone; drop the
      // cached session so the next call re-attaches instead of writing to a
      // dead transport.
      lease.expired.catch(() => {
        if (this._cortexMcpSession === session) this._cortexMcpSession = null;
      });
      this._cortexMcpSession = session;
      return session;
    })().finally(() => { this._cortexMcpSessionPromise = null; });
    return this._cortexMcpSessionPromise;
  }

  async _resetCortexMcpSession() {
    const session = this._cortexMcpSession;
    this._cortexMcpSession = null;
    this._cortexMcpSessionPromise = null;
    try { await session?.transport?.close?.(); } catch { /* best effort */ }
    if (session?.lease) await memtraceChildGovernor.release(session.lease, 'cortex-session-reset');
  }

  async _callCortexMcpTool(name, args, { timeoutMs = 5_000 } = {}) {
    try {
      const { client } = await this._ensureCortexMcpSession({ timeoutMs });
      const result = await client.callTool(
        { name, arguments: args || {} },
        undefined,
        { timeout: timeoutMs },
      );
      return { ok: true, data: _parseMcpToolResult(result) };
    } catch (error) {
      await this._resetCortexMcpSession();
      return { ok: false, unavailable: true, error: error?.message || `${name} failed` };
    }
  }

  async whyIsThisHere({ symbol_id, timeoutMs = 5_000 } = {}) {
    const id = String(symbol_id || '').trim();
    if (!/^\d+$/.test(id) || id === '0') return { ok: false, error: 'symbol_id must be a positive numeric id' };
    return this._callCortexMcpTool('why_is_this_here', { symbol_id: id }, { timeoutMs });
  }

  async governingContracts({ symbol_id, timeoutMs = 5_000 } = {}) {
    const id = String(symbol_id || '').trim();
    if (!/^\d+$/.test(id) || id === '0') return { ok: false, error: 'symbol_id must be a positive numeric id' };
    return this._callCortexMcpTool('governing_contracts', { symbol_id: id }, { timeoutMs });
  }

  async verifyIntent({ decision_id, timeoutMs = 5_000 } = {}) {
    return this._callCortexMcpTool('verify_intent', { decision_id: String(decision_id) }, { timeoutMs });
  }

  async getDecisionArc({ decision_id, timeoutMs = 5_000 } = {}) {
    return this._callCortexMcpTool('get_arc', { decision_id: String(decision_id) }, { timeoutMs });
  }

  async getDecisionDetail({ decision_id, timeoutMs = 5_000 } = {}) {
    const id = String(decision_id || '').trim();
    if (!/^\d+$/.test(id) || id === '0') return { ok: false, error: 'decision_id must be a positive numeric id' };
    const [verification, arc] = await Promise.all([
      this.verifyIntent({ decision_id: id, timeoutMs }),
      this.getDecisionArc({ decision_id: id, timeoutMs }),
    ]);
    if (!verification.ok && !arc.ok) return { ok: false, unavailable: true, error: verification.error || arc.error };
    return { ok: true, data: { decision_id: id, verification: verification.ok ? verification.data : null, arc: arc.ok ? arc.data : null } };
  }

  async resolveRepoIdForProjectPath(projectPath, { signal = null, timeoutMs = 2_500 } = {}) {
    if (!projectPath) return null;
    let repos = [];
    if (this._ready) {
      try {
        repos = await this._getRepos({ signal, timeoutMs });
        this._repos = repos;
        this._reposLoaded = true;
        this._reposError = null;
      } catch {
        repos = this._reposLoaded ? this._repos : [];
      }
    } else if (this._reposLoaded) {
      repos = this._repos;
    }
    return resolveMemtraceRepoIdFromRepos(repos, {
      projectPath,
      cachedRepoId: null,
      basePath: this.cwd,
    });
  }

  async resolveRepoIdForFilePath(filePath, { signal = null, timeoutMs = 2_500 } = {}) {
    if (!filePath) return null;
    let repos = [];
    if (this._ready) {
      try {
        repos = await this._getRepos({ signal, timeoutMs });
        this._repos = repos;
        this._reposLoaded = true;
        this._reposError = null;
      } catch {
        repos = this._reposLoaded ? this._repos : [];
      }
    } else if (this._reposLoaded) {
      repos = this._repos;
    }

    const fileNorm = normalizeMemtracePath(filePath, { basePath: this.cwd });
    if (!fileNorm) return null;

    let best = null;
    for (const repo of repos) {
      const repoId = this._extractRepoId(repo);
      if (!repoId) continue;
      for (const repoPath of this._repoPathCandidates(repo)) {
        const repoNorm = normalizeMemtracePath(repoPath, { basePath: this.cwd });
        if (!repoNorm) continue;
        if (fileNorm === repoNorm || fileNorm.startsWith(`${repoNorm}/`)) {
          if (!best || repoNorm.length > best.repoNorm.length) {
            best = { repoId, repoNorm };
          }
        }
      }
    }
    return best ? String(best.repoId).trim() : null;
  }

  resolveRepoIdForProjectSlug(projectSlug) {
    return this._resolveRepoIdForProjectSlug(projectSlug);
  }

  async callTool(name, args = {}, { signal = null, timeoutMs = this.requestTimeoutMs } = {}) {
    if (this._initializing) {
      return { ok: false, unavailable: true, warmingUp: true, error: 'Memtrace is warming up' };
    }
    // Fast-fail when the daemon is unreachable (Memtrace disabled / down / hung)
    // so agents fall back immediately instead of waiting out a long per-tool
    // timeout — repos discovery alone could block ~2 min, which stalls Codex and
    // gets the whole prompt reaped. The liveness probe stays bounded when up.
    const probe = await this._probeReachable({ timeoutMs: this.livenessTimeoutMs, signal });
    if (!probe.healthy) {
      this._initializationState = 'unavailable';
      this._lastInitializationError = 'Memtrace daemon not reachable';
      return { ok: false, unavailable: true, error: 'Memtrace daemon not reachable' };
    }
    if (name === 'find_code' || name === 'search') {
      return this._findCode({ ...(args || {}), signal, timeoutMs });
    }

    if (name === 'get_repos' || name === 'list_repos') {
      return this.getRepos();
    }

    if (name === 'get_graph_nodes' || name === 'graph_nodes') {
      const quarantine = this._activeQuarantine();
      if (quarantine) return this._quarantinedToolResult(quarantine);
      return this._getGraphNodes(args, { signal, timeoutMs });
    }

    // Fleet's daemon REST surface is intentionally separate from the generic
    // MCP bridge. Current daemons expose these two mutation routes directly;
    // using them avoids tool-list discovery and keeps observer calls bounded.
    if (name === 'fleet_publish_intent' || name === 'fleet_record_episode') {
      return this._callFleetObserverTool(name, args, { signal, timeoutMs });
    }

    await this.ready();
    await this.refreshTools({ signal, timeoutMs }).catch(() => {});
    if (!this.hasTool(name)) {
      return { ok: false, unsupported: true, error: `Tool not supported: ${name}` };
    }
    const quarantine = this._activeQuarantine();
    if (quarantine) return this._quarantinedToolResult(quarantine);
    return this._callGenericTool(name, args, { signal, timeoutMs });
  }

  async refreshTools({ signal = null, timeoutMs = this.requestTimeoutMs } = {}) {
    await this.ready();
    if (!this._ready) return this.tools;
    const candidates = ['/api/tools', '/api/mcp/tools', '/tools'];
    for (const pathname of candidates) {
      const response = await this._fetchJson(pathname, { signal, timeoutMs });
      if (!response.ok) continue;
      const tools = this._extractToolList(response.data);
      if (tools.length) {
        const builtins = this._tools.filter(tool => ['find_code', 'get_repos', 'get_graph_nodes'].includes(tool?.name));
        const names = new Set(builtins.map(tool => tool.name));
        const merged = builtins.slice();
        for (const tool of tools) {
          if (!tool?.name || names.has(tool.name)) continue;
          names.add(tool.name);
          merged.push(tool);
        }
        this._tools = merged;
        this._toolsLoaded = true;
        return this.tools;
      }
    }
    this._toolsLoaded = true;
    return this.tools;
  }

  async watchDirectory({ path: watchPath, repo_id = null, excludePatterns = MEMTRACE_EXCLUDE_PATTERNS } = {}) {
    if (!watchPath || typeof watchPath !== 'string') {
      return this._emptySearchResult();
    }
    if (!repo_id || typeof repo_id !== 'string') {
      return this._emptySearchResult();
    }

    const result = this._emptySearchResult();
    result.excludePatterns = excludePatterns;
    result.excludeSupported = false;
    return result;
  }

  shutdown() {
    // Bump the lifecycle generation first: every pending initialization and
    // health probe started before this point becomes stale, so none of its
    // success/catch/finally paths can set ready, clear a newer promise,
    // schedule a retry, or touch newer backoff state.
    this._lifecycleGeneration += 1;
    this._stopped = true;
    this._initializing = null;
    this._clearInitializationBackoff();
    this._lastInitializationError = null;
    this._initializationState = 'stopped';
    void this._resetCortexMcpSession();
    this._reset();
  }

  setStoreQuarantine(storeId, verdict = {}) {
    const id = String(storeId || '').trim();
    if (!id) return this.getQuarantineState();
    const entry = {
      storeId: id,
      quarantined: true,
      reason: verdict.reason || 'Store looks corrupt',
      reasons: Array.isArray(verdict.reasons) && verdict.reasons.length ? verdict.reasons : [verdict.reason || 'Store looks corrupt'],
      metrics: verdict.metrics || null,
      updatedAt: new Date().toISOString(),
    };
    this._quarantinedStores.set(id, entry);
    return this.getQuarantineState();
  }

  clearStoreQuarantine(storeId = null) {
    if (storeId) this._quarantinedStores.delete(String(storeId).trim());
    else this._quarantinedStores.clear();
    return this.getQuarantineState();
  }

  getQuarantineState() {
    const stores = Array.from(this._quarantinedStores.values());
    const active = stores[0] || null;
    return {
      active: stores.length > 0,
      storeId: active?.storeId || null,
      reason: active?.reason || null,
      reasons: active?.reasons || [],
      metrics: active?.metrics || null,
      updatedAt: active?.updatedAt || null,
      stores,
    };
  }

  async _initialize({ generation = this._lifecycleGeneration } = {}) {
    this._reset();
    if (!this._isCurrentLifecycle(generation)) return;
    const healthController = this._healthAbortController;
    this._initializationState = 'initializing';
    this._lastInitializationError = null;
    this._ensureConnectivityMonitor();
    const probe = await this._probeReachable({ timeoutMs: this.livenessTimeoutMs });
    if (!this._isCurrentLifecycle(generation) || this._healthAbortController !== healthController) return;
    if (!probe.healthy) {
      this._reposError = 'Memtrace daemon not reachable';
      this._lastInitializationError = this._reposError;
      this._initializationState = 'unavailable';
      this._warn('Memtrace daemon not reachable');
      return;
    }

    this._ready = true;
    this._initializationState = 'ready';
    this._degraded = false;
    this._reposError = null;
    this._clearInitializationBackoff();
    this._ensureRepoDiscovery();
    this._log(`ready (daemon reachable; endpoint=${this.apiOrigin})`);
  }

  _reset() {
    this._ready = false;
    if (this._initializationState === 'ready') this._initializationState = 'idle';
    this._reposLoaded = false;
    this._reposLoading = false;
    this._reposError = null;
    this._repos = [];
    this._resolvedRepoId = null;
    this._serverVersion = null;
    this._toolsLoaded = false;
    this._reposGeneration += 1;
    this._reposDiscoveryGeneration = 0;
    this._consecutiveLivenessFailures = 0;
    this._degraded = false;
    this._monitorTickRunning = false;
    this._abortRepoDiscovery();
    this._abortHealthProbes();
    if (this._monitorTimer) {
      clearInterval(this._monitorTimer);
      this._monitorTimer = null;
    }
  }

  _abortHealthProbes() {
    try { this._healthAbortController?.abort(); } catch { /* ignore */ }
    // Replace the aborted controller so later probes are not born cancelled.
    this._healthAbortController = new AbortController();
  }

  _abortRepoDiscovery() {
    if (this._reposAbortController) {
      try { this._reposAbortController.abort(); } catch { /* ignore */ }
      this._reposAbortController = null;
    }
    this._reposLoading = false;
    this._reposDiscoveryPromise = null;
  }

  _ensureConnectivityMonitor() {
    if (this._monitorTimer) return;
    this._monitorTimer = setInterval(() => {
      void this._tickConnectivity();
    }, this.monitorIntervalMs);
    this._monitorTimer.unref?.();
  }

  async _tickConnectivity() {
    if (this._monitorTickRunning) return;
    const generation = this._lifecycleGeneration;
    const healthController = this._healthAbortController;
    this._monitorTickRunning = true;
    try {
      const probe = await this._probeReachable({ timeoutMs: this.livenessTimeoutMs });
      // A tick that spanned a shutdown — or a reset that aborted its own
      // probe — must not resurrect or degrade the new lifecycle's state.
      if (!this._isCurrentLifecycle(generation) || this._healthAbortController !== healthController) return;
      if (probe.healthy) {
        this._consecutiveLivenessFailures = 0;
        this._degraded = false;
        if (!this._ready) {
          this._ready = true;
          this._initializationState = 'ready';
          this._lastInitializationError = null;
          this._reposError = null;
          this._clearInitializationBackoff();
          this._log(`ready (daemon reachable; endpoint=${this.apiOrigin})`);
          this._ensureRepoDiscovery();
        }
      } else if (probe.reason === 'timeout') {
        this._consecutiveLivenessFailures += 1;
        this._degraded = true;
      } else {
        this._degraded = false;
        this._consecutiveLivenessFailures += 1;
        if (this._consecutiveLivenessFailures >= this.consecutiveLivenessFailureThreshold && this._ready) {
          this._ready = false;
          this._reposLoaded = false;
          this._reposLoading = false;
          this._reposError = 'daemon not reachable';
          this._lastInitializationError = this._reposError;
          this._initializationState = 'unavailable';
          this._repos = [];
          this._abortRepoDiscovery();
          this._warn('daemon connectivity lost');
        }
      }
    } finally {
      this._monitorTickRunning = false;
    }
  }

  _ensureRepoDiscovery() {
    if (this._reposDiscoveryPromise || this._reposLoaded) return this._reposDiscoveryPromise;
    this._reposAbortController?.abort?.();
    this._reposAbortController = new AbortController();
    const { signal } = this._reposAbortController;
    const generation = ++this._reposGeneration;
    this._reposDiscoveryGeneration = generation;
    this._reposLoading = true;
    this._reposError = null;
    this._reposDiscoveryPromise = this._discoverReposLoop({ generation, signal })
      .catch((err) => {
        if (!signal.aborted) {
          this._reposError = err?.message || 'repo discovery failed';
          this._warn(this._reposError);
        }
      })
      .finally(() => {
        if (this._reposGeneration === generation) {
          this._reposLoading = false;
        }
        if (this._reposDiscoveryGeneration === generation) {
          this._reposDiscoveryPromise = null;
        }
      });
    return this._reposDiscoveryPromise;
  }

  async _discoverReposLoop({ generation, signal }) {
    let delayMs = this.reposRetryBaseMs;
    while (generation === this._reposGeneration && !signal.aborted) {
      try {
        const repos = await this._getRepos({ signal, timeoutMs: this.reposTimeoutMs });
        if (generation !== this._reposGeneration || signal.aborted) return;
        this._repos = repos;
        this._reposLoaded = true;
        this._reposLoading = false;
        this._reposError = null;
        if (!this._resolvedRepoId) {
          this._resolvedRepoId = this._resolveRepoIdFromRepos(repos);
        }
        this._log(`repos loaded (${repos.length} repos; repo_id=${this._resolvedRepoId || 'unknown'})`);
        return;
      } catch (err) {
        if (generation !== this._reposGeneration || signal.aborted) return;
        this._reposLoaded = false;
        this._reposLoading = true;
        this._reposError = err?.message || 'repo discovery failed';
        this._warn(`repo discovery failed; retrying in ${delayMs}ms: ${this._reposError}`);
        await this._sleepWithAbort(delayMs, signal);
        delayMs = Math.min(delayMs * 2, this.reposRetryMaxMs);
      }
    }
  }

  _sleepWithAbort(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const cleanup = () => {
        try { clearTimeout(timer); } catch { /* ignore */ }
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
        }
      };
      const finish = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve();
      };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      const onAbort = signal
        ? () => {
            finish();
          }
        : null;
      if (signal) {
        if (signal.aborted) {
          finish();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async _probeReachable({ timeoutMs = this.livenessTimeoutMs, signal = null } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const forwarded = [];
    const forwardAbort = (source) => {
      if (!source) return;
      if (source.aborted) {
        controller.abort();
        return;
      }
      const onAbort = () => controller.abort();
      source.addEventListener('abort', onAbort, { once: true });
      forwarded.push({ source, onAbort });
    };
    // Lifecycle abort (shutdown/_reset) cancels in-flight health work
    // immediately; the caller's own signal stays independent of it.
    forwardAbort(this._healthAbortController?.signal || null);
    forwardAbort(signal);

    try {
      const url = new URL('/api/health', this.apiOrigin);
      const response = await fetch(url, {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (!response || response.status !== 200) {
        return { healthy: false, reason: 'error' };
      }

      const text = await response.text();
      if (!text.trim()) {
        return { healthy: false, reason: 'error' };
      }

      try {
        const body = JSON.parse(text);
        return body?.status === 'ok'
          ? { healthy: true, reason: 'ok' }
          : { healthy: false, reason: 'error' };
      } catch {
        return { healthy: false, reason: 'error' };
      }
    } catch (err) {
      const code = err?.code || err?.cause?.code || '';
      const name = err?.name || '';
      const message = err?.message || '';
      if (code === 'ECONNREFUSED') {
        return { healthy: false, reason: 'refused' };
      }
      if (name === 'AbortError' || code === 'ABORT_ERR' || /timeout/i.test(message)) {
        return { healthy: false, reason: 'timeout' };
      }
      return { healthy: false, reason: 'error' };
    } finally {
      clearTimeout(timer);
      for (const { source, onAbort } of forwarded) {
        try { source.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      }
    }
  }

  _emptySearchResult() {
    return { likelyFiles: [], likelySymbols: [] };
  }

  _unavailableSearchResult(reason = 'daemon-not-ready') {
    return { unavailable: true, reason };
  }

  _activeQuarantine() {
    return Array.from(this._quarantinedStores.values())[0] || null;
  }

  _quarantinedSearchResult(quarantine, scopeMetadata = {}) {
    return {
      ...this._emptySearchResult(),
      ...scopeMetadata,
      unavailable: true,
      quarantined: true,
      reason: 'store-quarantined',
      message: `Store looks corrupt — rebuild required${quarantine?.reason ? ` (${quarantine.reason})` : ''}`,
      quarantine,
    };
  }

  _quarantinedToolResult(quarantine) {
    return {
      ok: false,
      unavailable: true,
      quarantined: true,
      reason: 'store-quarantined',
      error: `Store looks corrupt — rebuild required${quarantine?.reason ? ` (${quarantine.reason})` : ''}`,
      quarantine,
    };
  }

  async _repoScopeUnresolvableResult({ signal = null } = {}) {
    if (this._ready && !this._reposLoaded) {
      await this.refreshRepos({ signal }).catch(() => {});
    }
    return buildRepoScopeUnresolvableError({ registeredRepos: this.getRepos() });
  }

  _repoNameForId(repoId) {
    const target = String(repoId || '').trim().toLowerCase();
    if (!target) return null;
    const repo = this._repos.find((candidate) => String(this._extractRepoId(candidate) || '').trim().toLowerCase() === target);
    if (!repo || typeof repo !== 'object') return null;
    return repo.name || repo.displayName || repo.display_name || repo.slug || null;
  }

  _inferScopeSource({ scope_source = null, repo_id = null, file_path = null } = {}) {
    const explicit = normalizeCodeSearchScopeSource(scope_source);
    if (scope_source && explicit) return explicit;
    if (repo_id) return 'explicit_repo_id';
    return 'default_repo';
  }

  _searchScopeMetadata({ resolvedRepoId = null, scope_source = null, repo_id = null, file_path = null, searched_project_slug = null, searched_repo_name = null } = {}) {
    return buildCodeSearchScopeMetadata({
      searchedRepoId: resolvedRepoId,
      searchedProjectSlug: searched_project_slug,
      searchedRepoName: searched_repo_name || this._repoNameForId(resolvedRepoId),
      scopeSource: this._inferScopeSource({ scope_source, repo_id, file_path }),
    });
  }

  _extractKeywords(query) {
    if (typeof query !== 'string') return [];
    return query
      .trim()
      .split(/\s+/)
      .filter(token => token && !STOP_WORDS.has(token.toLowerCase()));
  }

  _stripExtendedPrefix(filePath) {
    if (typeof filePath !== 'string') return '';
    return filePath.replace(/^\\\\\?\\/, '');
  }

  _normalizeFilePath(filePath) {
    const stripped = this._stripExtendedPrefix(filePath);
    if (!stripped) return '';
    if (!path.isAbsolute(stripped)) return stripped;
    return path.relative(process.cwd(), stripped);
  }

  _toComparablePath(filePath) {
    const stripped = this._stripExtendedPrefix(filePath);
    if (!stripped) return '';
    const absolute = path.isAbsolute(stripped) ? path.normalize(stripped) : path.resolve(this.cwd, stripped);
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  }

  _repoPathCandidates(repo) {
    if (!repo || typeof repo !== 'object') return [];
    return memtraceRepoPathCandidates(repo);
  }

  _extractRepoId(repo) {
    const repoId = memtraceRepoId(repo);
    return typeof repoId === 'string' && repoId.length > 0 ? repoId : null;
  }

  _resolveRepoIdForProjectSlug(projectSlug) {
    const slug = typeof projectSlug === 'string' && projectSlug.trim() ? projectSlug.trim() : null;
    if (!slug) return null;
    return REPO_ID_MAP[slug] || REPO_ID_MAP[slug.toLowerCase()] || null;
  }

  _resolveRepoIdFromRepos(repos, { allowDefaultRepo = false, projectSlug = null } = {}) {
    const list = Array.isArray(repos) ? repos : [];
    const projectRepoId = this._resolveRepoIdForProjectSlug(projectSlug);
    if (projectRepoId) return projectRepoId;
    if (list.length === 0) return null;
    const pathRepoId = resolveMemtraceRepoIdFromRepos(list, { projectPath: this.cwd, basePath: this.cwd });
    if (pathRepoId) return pathRepoId;
    if (allowDefaultRepo && this.defaultRepoId) return this.defaultRepoId;
    return null;
  }

  async _resolveRepoId({ repo_id = null, signal = null, allowDefaultRepo = false, projectSlug = null } = {}) {
    if (repo_id) return repo_id;
    const projectRepoId = this._resolveRepoIdForProjectSlug(projectSlug);
    if (projectRepoId) return projectRepoId;
    if (this._resolvedRepoId) return this._resolvedRepoId;
    if (this._reposLoaded) {
      const resolved = this._resolveRepoIdFromRepos(this._repos, { allowDefaultRepo, projectSlug });
      if (resolved) this._resolvedRepoId = resolved;
      return resolved;
    }

    if (this._reposDiscoveryPromise && signal && !signal.aborted) {
      try {
        await Promise.race([
          this._reposDiscoveryPromise,
          this._sleepWithAbort(Math.min(this.requestTimeoutMs, 1_000), signal),
        ]);
      } catch { /* ignore */ }
      if (this._resolvedRepoId) return this._resolvedRepoId;
      if (this._reposLoaded) {
        const resolved = this._resolveRepoIdFromRepos(this._repos, { allowDefaultRepo, projectSlug });
        if (resolved) this._resolvedRepoId = resolved;
        return resolved;
      }
    }

    if (this._resolvedRepoId) return this._resolvedRepoId;
    if (allowDefaultRepo && this.defaultRepoId) return this.defaultRepoId;
    return null;
  }

  async _findCode(args = {}) {
    const finishActivity = beginMemtraceActivity('search');
    try {
      return await this._findCodeTracked(args);
    } finally {
      finishActivity();
    }
  }

  async _findCodeTracked({ query, limit = 20, repo_id = null, file_path = null, include_diagnostics = false, signal = null, timeoutMs = this.requestTimeoutMs, scope_source = null, searched_project_slug = null, searched_repo_name = null, project_slug = null, allowDefaultRepo = false, workspaceWide = false } = {}) {
    const keywords = this._extractKeywords(query);
    const effectiveProjectSlug = project_slug || searched_project_slug || null;
    const projectRepoId = this._resolveRepoIdForProjectSlug(effectiveProjectSlug);
    // workspaceWide intentionally searches every indexed repo (no repo_id), so it
    // is not "unresolvable" — skip the guard and never consult the sticky default.
    if (!repo_id && !projectRepoId && !allowDefaultRepo && !workspaceWide) {
      return this._repoScopeUnresolvableResult({ signal });
    }
    const metadataRepoId = repo_id || projectRepoId || (allowDefaultRepo ? this.defaultRepoId : null) || (workspaceWide ? null : this._resolvedRepoId) || null;
    if (keywords.length === 0) {
      return {
        ...this._emptySearchResult(),
        ...this._searchScopeMetadata({
          resolvedRepoId: metadataRepoId,
          scope_source,
          repo_id,
          file_path,
          searched_project_slug,
          searched_repo_name,
        }),
      };
    }

    if (this._initializing) {
      return {
        ...this._unavailableSearchResult('warming-up'),
        ...this._searchScopeMetadata({
          resolvedRepoId: metadataRepoId,
          scope_source,
          repo_id,
          file_path,
          searched_project_slug,
          searched_repo_name,
        }),
      };
    }

    await this.ready();
    if (!this._ready) {
      return {
        ...this._unavailableSearchResult(this._initializationState === 'initializing' ? 'warming-up' : 'daemon-not-ready'),
        ...this._searchScopeMetadata({
          resolvedRepoId: metadataRepoId,
          scope_source,
          repo_id,
          file_path,
          searched_project_slug,
          searched_repo_name,
        }),
      };
    }

    const resolvedRepoId = workspaceWide
      ? null
      : await this._resolveRepoId({ repo_id, signal, allowDefaultRepo, projectSlug: effectiveProjectSlug });
    if (!resolvedRepoId && !workspaceWide) {
      return this._repoScopeUnresolvableResult({ signal });
    }
    const scopeMetadata = this._searchScopeMetadata({
      resolvedRepoId,
      scope_source,
      repo_id,
      file_path,
      searched_project_slug,
      searched_repo_name,
    });
    const quarantine = this._activeQuarantine();
    if (quarantine) return this._quarantinedSearchResult(quarantine, scopeMetadata);
    const params = new URLSearchParams();
    params.set('q', keywords.join(' '));
    params.set('limit', String(limit));
    if (resolvedRepoId) params.set('repo_id', resolvedRepoId);
    if (file_path) params.set('file_path', file_path);

    const response = await this._fetchJson('/api/search', { signal, searchParams: params, timeoutMs });
    if (!response.ok) {
      if (response.status === 0) {
        this._ready = false;
        this._reposLoaded = false;
        this._reposLoading = false;
        this._reposError = 'daemon not reachable';
        this._lastInitializationError = this._reposError;
        this._initializationState = 'unavailable';
        this._repos = [];
        this._abortRepoDiscovery();
        return { ...this._unavailableSearchResult(response.error === 'timeout' ? 'timeout' : 'daemon-not-ready'), ...scopeMetadata };
      }
      return { ...this._emptySearchResult(), ...scopeMetadata };
    }
    const results = this._extractSearchResults(response.data);
    if (results.length === 0) {
      return { ...this._emptySearchResult(), ...scopeMetadata,
        indexedRevision: response.data?.revision || response.data?.commit_hash || null };
    }

    const communityMatches = results
      .filter((result) => this._isCommunitySearchResult(result))
      .map((result) => ({ ...this._toCommunityMatch(result), indexIdentity: {
        repositoryId: result.repo_id || resolvedRepoId || null,
        revision: result.revision || result.commit_hash || response.data?.revision || null,
        branch: result.branch || response.data?.branch || null,
      } }));
    const codeResults = results.filter((result) => !this._isCommunitySearchResult(result));
    const rawFiles = codeResults.map((result) => this._normalizeFilePath(result?.file_path || result?.path || ''));
    // `file` is the absolute path used for `likelySymbols[].file`. `relFile`
    // rides along purely so `likelyFiles` below can stay the raw relative path
    // downstream consumers expect (e.g. memtrace-preflight.js's risk classifier
    // matches it against `^src/`).
    const resultItems = codeResults.map((result, index) => ({
      file: rawFiles[index] ? path.resolve(
        this._repoPathCandidates(this._repos.find(repo =>
          this._extractRepoId(repo) === (result.repo_id || resolvedRepoId)))[0] || this.cwd,
        this._stripExtendedPrefix(result?.file_path || result?.path || '')) : '',
      relFile: rawFiles[index] || '',
      indexIdentity: {
        repositoryId: result.repo_id || resolvedRepoId || null,
        revision: result.revision || result.commit_hash || response.data?.revision || null,
        branch: result.branch || response.data?.branch || null,
      },
      name: typeof result?.name === 'string' ? result.name : '',
      kind: typeof result?.kind === 'string' ? result.kind : '',
      symbol_id: result?.symbol_id ?? result?.symbolId ?? result?.node_id ?? result?.nodeId ?? result?.id ?? null,
    }));
    return {
      ...scopeMetadata,
      indexedRevision: response.data?.revision || response.data?.commit_hash || null,
      likelyFiles: resultItems.map((item) => item.relFile || item.file || ''),
      likelySymbols: resultItems.map(({ file, name, symbol_id, indexIdentity }) => ({
        file,
        name,
        symbol_id,
        indexIdentity,
      })),
      ...(communityMatches.length > 0 ? { communityMatches } : {}),
    };
  }

  async _getRepos({ signal = null, timeoutMs = this.reposTimeoutMs } = {}) {
    const response = await this._fetchJson('/api/repos', { signal, timeoutMs });
    if (!response.ok) {
      if (response.status >= 200 && response.status < 300) {
        this._warn(`repo discovery returned HTTP ${response.status} without a recognized JSON repo list; treating as empty`);
        return [];
      }
      throw new Error(`Memtrace repo discovery failed (${response.status || 'network error'})`);
    }

    const repos = this._extractRepoList(response.data);
    return repos;
  }

  async _getGraphNodes(args = {}, { signal = null, timeoutMs = this.requestTimeoutMs } = {}) {
    const repoId = await this._resolveRepoId({ repo_id: args?.repo_id || null, signal });
    if (!repoId) return [];

    const params = new URLSearchParams();
    params.set('repo_id', repoId);
    if (Number.isFinite(Number(args?.limit))) {
      params.set('limit', String(Number(args.limit)));
    }

    const response = await this._fetchJson('/api/graph/nodes', { signal, searchParams: params, timeoutMs });
    return this._extractNodeList(response.data);
  }

  async _callGenericTool(name, args = {}, { signal = null, timeoutMs = this.requestTimeoutMs } = {}) {
    const body = { name, args: args || {}, arguments: args || {} };
    const attempts = [
      { pathname: `/api/tools/${encodeURIComponent(name)}`, body: args || {} },
      { pathname: '/api/tools/call', body },
      { pathname: '/api/mcp/tools/call', body },
    ];
    let lastStatus = 0;
    for (const attempt of attempts) {
      const response = await this._fetchJson(attempt.pathname, {
        signal,
        method: 'POST',
        body: attempt.body,
        timeoutMs,
      });
      lastStatus = response.status;
      if (response.ok) return response.data ?? { ok: true };
      if (response.status === 404 || response.status === 405) continue;
      break;
    }
    return { ok: false, error: `Tool call failed (${lastStatus || 'network error'})` };
  }

  async _callFleetObserverTool(name, args = {}, { signal = null, timeoutMs = this.requestTimeoutMs } = {}) {
    const pathname = name === 'fleet_publish_intent'
      ? '/api/fleet/intents'
      : '/api/fleet/episodes';
    const response = await this._fetchJson(pathname, {
      signal,
      method: 'POST',
      body: args || {},
      timeoutMs,
    });
    if (response.ok) return response.data ?? { ok: true };
    return { ok: false, error: response.error || `Fleet observer call failed (${response.status || 'network error'})` };
  }

  async _fetchJson(pathname, { signal = null, searchParams = null, method = 'GET', body = null, timeoutMs = this.requestTimeoutMs } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    let onExternalAbort = null;
    if (signal) {
      if (signal.aborted) {
        controller.abort();
      } else {
        onExternalAbort = () => controller.abort();
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const cleanup = () => {
      clearTimeout(timer);
      if (signal && onExternalAbort) {
        try { signal.removeEventListener('abort', onExternalAbort); } catch { /* ignore */ }
      }
    };

    try {
      const url = new URL(pathname, this.apiOrigin);
      if (searchParams) {
        const params = searchParams instanceof URLSearchParams ? searchParams : new URLSearchParams(searchParams);
        url.search = params.toString();
      }

      const response = await fetch(url, {
        method,
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });

      if (!response.ok) {
        return { ok: false, status: response.status, data: null };
      }

      const text = await response.text();
      if (!text.trim()) {
        return { ok: true, status: response.status, data: null };
      }

      try {
        return { ok: true, status: response.status, data: JSON.parse(text) };
      } catch {
        return { ok: false, status: response.status, data: null, parseError: true };
      }
    } catch (err) {
      return {
        ok: false,
        status: 0,
        data: null,
        error: err?.name === 'AbortError' ? 'timeout' : (err?.message || 'request-failed'),
      };
    } finally {
      cleanup();
    }
  }

  _extractSearchResults(data) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.results)) return data.results;
    if (Array.isArray(data?.items)) return data.items;
    return [];
  }

  _isCommunitySearchResult(result) {
    return typeof result?.kind === 'string' && result.kind.toLowerCase() === 'community';
  }

  _toCommunityMatch(result) {
    return {
      id: typeof result?.id === 'string' ? result.id : '',
      kind: typeof result?.kind === 'string' ? result.kind : 'Community',
      name: typeof result?.name === 'string' ? result.name : '',
      file_path: typeof result?.file_path === 'string'
        ? result.file_path
        : (typeof result?.path === 'string' ? result.path : ''),
      score: Number.isFinite(Number(result?.score)) ? Number(result.score) : null,
    };
  }

  _extractRepoList(data) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.repos)) return data.repos;
    if (Array.isArray(data?.repositories)) return data.repositories;
    if (Array.isArray(data?.data?.repos)) return data.data.repos;
    if (Array.isArray(data?.data?.repositories)) return data.data.repositories;
    if (Array.isArray(data?.items)) return data.items;
    return [];
  }

  _extractToolList(data) {
    const raw = Array.isArray(data)
      ? data
      : (Array.isArray(data?.tools) ? data.tools : (Array.isArray(data?.items) ? data.items : []));
    return raw
      .map((tool) => {
        if (typeof tool === 'string') return { name: tool };
        if (tool && typeof tool.name === 'string') return tool;
        return null;
      })
      .filter(Boolean);
  }

  _extractNodeList(data) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.nodes)) return data.nodes;
    if (Array.isArray(data?.items)) return data.items;
    return [];
  }

  _warn(message) {
    const key = String(message || 'unknown warning');
    const now = Date.now();
    const state = this._warningBackoff.get(key) || { emitted: 0, suppressed: 0, nextAt: 0 };
    if (now < state.nextAt) {
      state.suppressed += 1;
      this._warningBackoff.set(key, state);
      return false;
    }
    const exponent = Math.min(state.emitted, 12);
    const delayMs = Math.min(this.warningBackoffBaseMs * (2 ** exponent), this.warningBackoffMaxMs);
    const suffix = state.suppressed > 0 ? ` (suppressed ${state.suppressed} repeats)` : '';
    this._log(`warning: ${key}${suffix}`);
    this._warningBackoff.set(key, { emitted: state.emitted + 1, suppressed: 0, nextAt: now + delayMs });
    return true;
  }

  _log(message) {
    this.log(`[memtrace] ${message}`);
  }
}

// ── ensureAllProjectsRegistered ───────────────────────────────────────────────
function _normMemtracePath(p, basePath = process.cwd()) {
  return normalizeMemtracePath(p, { basePath });
}

// Detect the memtrace CLI binary. Returns { exe, buildArgs } or null.
// On Windows, resolves the node.js script path from the .cmd wrapper so we can
// invoke it via process.execPath — avoids cmd.exe argument-escaping issues with
// paths that contain spaces.
// Returns { exe, buildArgs, env? } — callers must merge env into spawn options.
let _memtraceBinResolution = null;
const MEMTRACE_BIN_RESOLUTION_TTL_MS = 10 * 60_000;
export async function _detectMemtraceBin(execFileAsyncFn, execFileSyncFn) {
  const cacheResolution = typeof execFileSyncFn !== 'function';
  const asyncFn = typeof execFileSyncFn === 'function'
    ? async (...args) => execFileSyncFn(...args)
    : (typeof execFileAsyncFn === 'function' ? execFileAsyncFn : _execFileAsync);
  const now = Date.now();
  if (cacheResolution && _memtraceBinResolution?.value && now - _memtraceBinResolution.at < MEMTRACE_BIN_RESOLUTION_TTL_MS) {
    return _memtraceBinResolution.value;
  }
  if (cacheResolution && _memtraceBinResolution?.promise) return _memtraceBinResolution.promise;
  const promise = (async () => {
  if (process.platform === 'win32') {
    try {
      const result = await asyncFn('where', ['memtrace.cmd'], {
        encoding: 'utf8', timeout: 3_000, windowsHide: true,
      });
      const out = result?.stdout ?? result;
      const cmdPath = String(out).trim().split(/[\r\n]+/)[0].trim();
      if (!cmdPath) return null;
      const npmBinDir = path.dirname(cmdPath);
      const pkgDir = path.join(npmBinDir, 'node_modules', 'memtrace');

      // Spawn the native Rust binary directly — bypasses the memtrace.js JS wrapper
      // which internally uses { shell: true } on Windows (routing through cmd.exe).
      // With shell: false (the default for execFile), windowsHide: true sets
      // CREATE_NO_WINDOW at the OS level and no console window appears.
      const nativeBin = path.join(pkgDir, 'node_modules', '@memtrace', 'win32-x64', 'bin', 'memtrace.exe');
      if (existsSync(nativeBin)) {
        const exe = path.resolve(nativeBin);
        const excludeSupported = await _memtraceIndexHelpSupportsExclude(exe, asyncFn);
        return {
          exe,
          execFileAsync: asyncFn,
          excludeSupported,
          buildArgs: (p, workspace, excludePatterns, clear = false) => _buildMemtraceIndexArgs(p, workspace, excludePatterns, excludeSupported, clear),
        };
      }

      return null;
    } catch { return null; }
  }
  try {
    const result = await asyncFn('which', ['memtrace'], {
      encoding: 'utf8', timeout: 3_000,
    });
    const out = result?.stdout ?? result;
    const found = String(out).trim().split('\n')[0].trim();
    if (!found) return null;
    const exe = path.resolve(found);
    const excludeSupported = await _memtraceIndexHelpSupportsExclude(exe, asyncFn);
    return {
      exe,
      execFileAsync: asyncFn,
      excludeSupported,
      buildArgs: (p, workspace, excludePatterns, clear = false) => _buildMemtraceIndexArgs(p, workspace, excludePatterns, excludeSupported, clear),
    };
  } catch { return null; }
  })();
  if (cacheResolution) _memtraceBinResolution = { at: now, value: null, promise };
  const value = await promise;
  if (cacheResolution) _memtraceBinResolution = { at: Date.now(), value, promise: null };
  return value;
}

const _registrationReconcilers = new Map();

function _projectEntries(projects) {
  const entries = Array.isArray(projects)
    ? projects
    : Object.entries(projects || {});
  return entries
    .map(([slug, project]) => ({
      slug: String(slug || '').trim(),
      path: typeof project?.path === 'string' && project.path.trim() ? path.resolve(project.path.trim()) : null,
    }))
    .filter((project) => project.slug && project.path);
}

async function _fetchMemtraceHealth(endpoint, timeoutMs = 5_000) {
  try {
    const resp = await fetch(new URL('/api/health', endpoint), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return false;
    const data = await resp.json().catch(() => null);
    return data?.status === 'ok';
  } catch {
    return false;
  }
}

async function _fetchMemtraceRepos(endpoint, timeoutMs = 5_000) {
  const resp = await fetch(new URL('/api/repos', endpoint), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`repo discovery failed (${resp.status || 'network error'})`);
  const data = await resp.json().catch(() => null);
  return Array.isArray(data) ? data
    : Array.isArray(data?.repos) ? data.repos
    : Array.isArray(data?.repositories) ? data.repositories
    : [];
}

function _initialDiagnostics(workspacePath) {
  return {
    workspacePath,
    running: false,
    active: false,
    lastAttemptAt: null,
    nextRetryAt: null,
    activeJob: null,
    queueLength: 0,
    lastError: null,
    attempts: 0,
    maxAttempts: 0,
    registeredCount: 0,
    missingCount: 0,
    unsearchableCount: 0,
    targetedReindexCount: 0,
    excludedCount: 0,
    deferred: false,
    deferReason: null,
    excludePatterns: MEMTRACE_EXCLUDE_PATTERNS,
    excludeSupported: null,
    excludeSupportWarned: false,
  };
}

function _getReconcilerKey(workspacePath, projectRoot = process.cwd()) {
  return _normMemtracePath(workspacePath || projectRoot, projectRoot);
}

function _mergeProjects(existing, projects) {
  for (const project of projects) {
    existing.set(_normMemtracePath(project.path, project.path), project);
  }
}

async function _runRegistrationReconciler(job) {
  const {
    log, endpoint, bin, workspacePath, projectRoot, maxAttempts, baseDelayMs, maxDelayMs,
    execFileAsyncFn, idleGateDelayMs, excludePatterns, coverageWarningThreshold, resourcePolicyEnabled,
  } = job;
  const _log = (msg) => log(`[memtrace] ${msg}`);
  let delayMs = baseDelayMs;
  job.diagnostics.running = true;
  job.diagnostics.active = true;
  job.diagnostics.maxAttempts = maxAttempts;
  const waitForIdle = async () => {
    if (typeof job.queueIdleFn !== 'function') return true;
    for (;;) {
      let gate;
      try {
        gate = _registrationGateState(await job.queueIdleFn());
      } catch (err) {
        job.diagnostics.lastError = `queue idle check failed: ${err?.message || err}`;
        throw new Error(job.diagnostics.lastError);
      }
      if (gate.idle) {
        job.diagnostics.deferred = false;
        job.diagnostics.deferReason = null;
        job.diagnostics.nextRetryAt = null;
        return true;
      }
      const runningCount = gate.runningCount || gate.rows?.length || 0;
      const detail = runningCount ? `${gate.reason}; ${runningCount} running row(s)` : gate.reason;
      job.diagnostics.deferred = true;
      job.diagnostics.deferReason = detail;
      job.diagnostics.lastError = detail;
      job.diagnostics.nextRetryAt = new Date(Date.now() + idleGateDelayMs).toISOString();
      if (job.diagnostics.lastDeferredLog !== detail) {
        _log(`registration reconciler deferred until prompt queue is idle: ${detail}`);
        job.diagnostics.lastDeferredLog = detail;
      }
      await _sleep(idleGateDelayMs);
    }
  };
  const warnArtifactCoverage = async (project) => {
    try {
      const repos = await _fetchMemtraceRepos(endpoint);
      const match = findMemtraceRepoByProjectPath(repos, project.path, { basePath: projectRoot });
      const indexedFileCount = _repoIndexedFileCount(match?.repo || match);
      if (indexedFileCount !== null && indexedFileCount > coverageWarningThreshold) {
        _log(`${project.slug}: WARNING indexed file count is ${indexedFileCount}, which may indicate artifact directories were swallowed by Memtrace indexing`);
      }
    } catch (err) {
      _log(`${project.slug}: warning: post-index coverage check failed: ${err?.message || err}`);
    }
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await waitForIdle();
    job.diagnostics.attempts = attempt;
    job.diagnostics.lastAttemptAt = new Date().toISOString();
    job.diagnostics.nextRetryAt = null;
    try {
      const healthy = await _fetchMemtraceHealth(endpoint);
      if (!healthy) {
        job.diagnostics.lastError = 'Memtrace daemon not reachable';
        throw new Error(job.diagnostics.lastError);
      }

      const repos = await _fetchMemtraceRepos(endpoint);
      // Projects already known to belong to a different Memtrace store are
      // real Orbit projects, but Memtrace 1.2.0 permanently refuses to
      // register them into this workspace's store. Excluding them here keeps
      // them out of the missing/unsearchable denominator instead of being
      // re-attempted (and re-refused) every reconciliation cycle.
      const allProjects = Array.from(job.projects.values());
      const excludedProjects = allProjects.filter(project => _registrationExcludedProjects.has(_normMemtracePath(project.path, project.path)));
      const projects = allProjects.filter(project => !_registrationExcludedProjects.has(_normMemtracePath(project.path, project.path)));
      const missing = [];
      const unsearchable = [];
      let registeredCount = 0;
      for (const project of projects) {
        const match = findMemtraceRepoByProjectPath(repos, project.path, { basePath: projectRoot });
        if (match) {
          registeredCount++;
          if (_memtraceRepoNeedsTargetedIndex(match)) {
            unsearchable.push(project);
          }
        } else {
          missing.push(project);
        }
      }
      const indexTargets = missing.concat(unsearchable);

      job.diagnostics.registeredCount = registeredCount;
      job.diagnostics.missingCount = missing.length;
      job.diagnostics.unsearchableCount = unsearchable.length;
      job.diagnostics.targetedReindexCount = unsearchable.length;
      job.diagnostics.excludedCount = excludedProjects.length;
      job.diagnostics.queueLength = indexTargets.length;
      if (!indexTargets.length) {
        job.diagnostics.lastError = null;
        _log(`registration reconciler: all ${registeredCount} project(s) registered${excludedProjects.length ? ` (${excludedProjects.length} excluded, outside the active workspace store)` : ''}`);
        return true;
      }

      if (unsearchable.length) {
        _log(`registration reconciler: ${unsearchable.length} registered project(s) have no searchable index data; forcing targeted reindex`);
      }

      for (const project of indexTargets) {
        await waitForIdle();
        job.diagnostics.activeJob = { slug: project.slug, path: project.path };
        job.diagnostics.queueLength = Math.max(0, job.diagnostics.queueLength - 1);
        const stillHealthy = await _fetchMemtraceHealth(endpoint);
        if (!stillHealthy) {
          job.diagnostics.lastError = 'Memtrace daemon not reachable before registration job';
          throw new Error(job.diagnostics.lastError);
        }

        if (!bin.excludeSupported && !job.diagnostics.excludeSupportWarned) {
          _log(`warning: installed Memtrace CLI does not advertise --exclude support; Orbit exclusion contract cannot be enforced upstream`);
          job.diagnostics.excludeSupportWarned = true;
        }
        const runRegistrationCli = _governedMemtraceCli(
          execFileAsyncFn,
          MEMTRACE_CHILD_LANES.REGISTRATION,
          `memtrace register ${project.slug}`,
          resourcePolicyEnabled,
        );
        try {
          await runRegistrationCli(bin.exe, bin.buildArgs(project.path, workspacePath, excludePatterns), {
            cwd: workspacePath,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
            stdio: 'pipe',
            ...(bin.env ? { env: bin.env } : {}),
          });
        } catch (err) {
          const stderr = err?.stderr || err?.message || String(err);
          if (isMemtraceStoreMembershipError(stderr)) {
            _registrationExcludedProjects.set(_normMemtracePath(project.path, project.path), {
              message: stderr,
              excludedAt: new Date().toISOString(),
            });
            job.diagnostics.excludedCount += 1;
            job.diagnostics.queueLength = Math.max(0, job.diagnostics.queueLength);
            _log(`${project.slug}: outside the active workspace store — has its own database; excluded from registration (${project.path})`);
            continue;
          }
          throw err;
        }
        _log(`${project.slug}: ${unsearchable.includes(project) ? 'targeted reindex queued for registered project with no searchable index data' : 'registration queued'} (${project.path})`);
        await warnArtifactCoverage(project);
      }
      job.diagnostics.activeJob = null;
      job.diagnostics.lastError = null;
      return true;
    } catch (err) {
      job.diagnostics.activeJob = null;
      job.diagnostics.lastError = err?.message || 'registration reconciliation failed';
      if (attempt >= maxAttempts) {
        _log(`registration reconciler gave up after ${attempt} attempt(s): ${job.diagnostics.lastError}`);
        return false;
      }
      job.diagnostics.nextRetryAt = new Date(Date.now() + delayMs).toISOString();
      _log(`registration reconciler attempt ${attempt} failed; retrying in ${delayMs}ms: ${job.diagnostics.lastError}`);
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        timer.unref?.();
      });
      delayMs = Math.min(delayMs * 2, maxDelayMs);
    }
  }
  return false;
}

export function getMemtraceRegistrationDiagnostics(workspacePath = null, projectRoot = process.cwd()) {
  const key = _getReconcilerKey(workspacePath || projectRoot, projectRoot);
  const job = _registrationReconcilers.get(key);
  if (!job) return _initialDiagnostics(path.resolve(workspacePath || projectRoot));
  return { ...job.diagnostics };
}

/**
 * Rebuild one configured project's Memtrace repository from scratch. Unlike the
 * registration reconciler, this intentionally indexes an existing repository
 * with --clear so stale nodes from removed or reshaped files cannot survive.
 */
export async function reindexMemtraceProject(
  project,
  {
    log: logFn = console.log,
    execFileSync: execFileSyncFn,
    execFileAsync: execFileAsyncFn = _execFileAsync,
    workspacePath = process.cwd(),
    projectRoot = process.cwd(),
    endpoint = DEFAULT_MEMTRACE_URL,
    queueIdle = null,
    idleGateDelayMs = 30_000,
    excludePatterns = MEMTRACE_EXCLUDE_PATTERNS,
    resourcePolicyEnabled = false,
  } = {},
) {
  const [entry] = _projectEntries({ [project?.slug || 'project']: project });
  if (!entry) throw new Error('A project path is required for Memtrace reindexing');

  const resolvedWorkspacePath = path.resolve(workspacePath || projectRoot || process.cwd());
  const resolvedProjectRoot = path.resolve(projectRoot || process.cwd());
  const bin = await _detectMemtraceBin(execFileAsyncFn, execFileSyncFn);
  if (!bin) throw new Error('Memtrace binary not found');

  const waitForIdle = async () => {
    if (typeof queueIdle !== 'function') return;
    for (;;) {
      const gate = _registrationGateState(await queueIdle());
      if (gate.idle) return;
      const runningCount = gate.runningCount || gate.rows?.length || 0;
      const detail = runningCount ? `${gate.reason}; ${runningCount} running row(s)` : gate.reason;
      logFn(`[memtrace] reindex deferred until prompt queue is idle for ${entry.slug}: ${detail}`);
      await _sleep(Math.max(1, Number(idleGateDelayMs) || 30_000));
    }
  };

  await waitForIdle();
  if (!await _fetchMemtraceHealth(endpoint)) {
    throw new Error('Memtrace daemon not reachable');
  }
  if (!bin.excludeSupported) {
    logFn('[memtrace] warning: installed Memtrace CLI has no verified --exclude support; using post-index artifact coverage warnings only');
  }

  const runReindexCli = _governedMemtraceCli(
    execFileAsyncFn,
    MEMTRACE_CHILD_LANES.REGISTRATION,
    `memtrace reindex ${entry.slug}`,
    resourcePolicyEnabled,
  );
  await runReindexCli(bin.exe, bin.buildArgs(entry.path, resolvedWorkspacePath, excludePatterns, true), {
    cwd: resolvedWorkspacePath,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
    stdio: 'pipe',
    ...(bin.env ? { env: bin.env } : {}),
  });
  logFn(`[memtrace] ${entry.slug}: cleared and reindexed (${entry.path})`);
  return true;
}

/**
 * Ensure every project in `projects` is registered with the memtrace daemon.
 * Checks the existing /api/repos list to avoid duplicate `memtrace index` calls.
 * Safe to call with `void` from startup — each project's execFileSync is yielded
 * between to avoid starving the event loop.
 *
 * @param {Record<string,{path?:string}>|Array<[string,{path?:string}]>} projects
 * @param {{ log?: Function, execFileSync?: Function, queueIdle?: Function }} [opts]
 */
export async function ensureAllProjectsRegistered(
  projects,
  {
    log: logFn = console.log,
    execFileSync: execFileSyncFn,
    execFileAsync: execFileAsyncFn = _execFileAsync,
    workspacePath = process.cwd(),
    projectRoot = process.cwd(),
    endpoint = DEFAULT_MEMTRACE_URL,
    maxAttempts = 12,
    baseDelayMs = 30_000,
    maxDelayMs = 120_000,
    queueIdle = null,
    idleGateDelayMs = 30_000,
    excludePatterns = MEMTRACE_EXCLUDE_PATTERNS,
    coverageWarningThreshold = MEMTRACE_INDEX_ARTIFACT_FILE_WARN_THRESHOLD,
    resourcePolicyEnabled = false,
  } = {},
) {
  const _log = (msg) => logFn(`[memtrace] ${msg}`);
  const resolvedWorkspacePath = path.resolve(workspacePath || projectRoot || process.cwd());
  const resolvedProjectRoot = path.resolve(projectRoot || process.cwd());
  const entries = _projectEntries(projects);
  const key = _getReconcilerKey(resolvedWorkspacePath, resolvedProjectRoot);

  const existing = _registrationReconcilers.get(key);
  if (existing?.promise) {
    _mergeProjects(existing.projects, entries);
    existing.diagnostics.queueLength = Math.max(existing.diagnostics.queueLength, entries.length);
    if (typeof queueIdle !== 'function' && typeof existing.queueIdleFn === 'function') {
      existing.queueIdleFn = null;
      existing.diagnostics.deferred = false;
      existing.diagnostics.deferReason = 'manual override';
      _log(`registration reconciler idle gate bypassed by explicit manual request for ${resolvedWorkspacePath}`);
    }
    _log(`registration reconciler already active for ${resolvedWorkspacePath} — observing existing job`);
    return existing.promise;
  }

  const bin = await _detectMemtraceBin(execFileAsyncFn, execFileSyncFn);
  if (!bin) {
    _log('warning: memtrace binary not found — skipping auto-registration');
    return false;
  }
  if (!bin.excludeSupported) {
    _log('warning: installed Memtrace CLI has no verified --exclude support; using post-index artifact coverage warnings only');
  }

  const job = {
    projects: new Map(),
    log: logFn,
    endpoint,
    bin,
    execFileAsyncFn,
    workspacePath: resolvedWorkspacePath,
    projectRoot: resolvedProjectRoot,
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    queueIdleFn: typeof queueIdle === 'function' ? queueIdle : null,
    idleGateDelayMs: Math.max(1, Number(idleGateDelayMs) || 30_000),
    excludePatterns,
    coverageWarningThreshold,
    resourcePolicyEnabled,
    diagnostics: _initialDiagnostics(resolvedWorkspacePath),
    promise: null,
  };
  _mergeProjects(job.projects, entries);
  job.diagnostics.queueLength = entries.length;
  job.diagnostics.excludePatterns = excludePatterns;
  job.diagnostics.excludeSupported = !!bin.excludeSupported;
  job.promise = _runRegistrationReconciler(job)
    .finally(() => {
      job.diagnostics.running = false;
      job.diagnostics.active = false;
      job.diagnostics.activeJob = null;
      job.promise = null;
    });
  _registrationReconcilers.set(key, job);
  return job.promise;
}

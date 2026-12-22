import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import chokidar from 'chokidar';
import { managedProjectRuleFiles } from './project-rule-file-contract.js';
import { _detectMemtraceBin } from './memtrace-proxy.js';

const GOVERNANCE_BACKFILL_VERSION = 1;
const DEFAULT_IDLE_GATE_DELAY_MS = 30_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

function idleGateState(value) {
  if (value === false) return { idle: false, reason: 'prompt queue has running rows' };
  if (value && typeof value === 'object') {
    return {
      idle: value.idle !== false,
      reason: value.reason || 'prompt queue has running rows',
      runningCount: Number(value.runningCount || 0) || 0,
    };
  }
  return { idle: true, reason: null, runningCount: 0 };
}

function normalizedRulePaths(projects) {
  const paths = [];
  for (const project of Object.values(projects || {})) {
    if (!project?.path) continue;
    for (const name of managedProjectRuleFiles()) {
      const filePath = resolve(project.path, name);
      if (existsSync(filePath)) paths.push(filePath);
    }
  }
  return [...new Set(paths)];
}

async function fileDigest(filePath) {
  const content = await readFile(filePath);
  return createHash('sha256').update(content).digest('hex');
}

async function writeJsonAtomic(filePath, value) {
  await mkdir(dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(temporaryPath, filePath);
}

export function isMemtraceGovernanceIntakeEnabled(config) {
  return config?.memtrace?.enabled === true
    && config?.settings?.memtraceGovernanceIntakeEnabled !== false;
}

export class MemtraceGovernanceIntake {
  constructor({
    statePath,
    enabled = () => true,
    queueIdle = null,
    log = console.log,
    resolveBinary = () => _detectMemtraceBin(),
    execFileAsync,
    commandCwd = null,
    idleGateDelayMs = DEFAULT_IDLE_GATE_DELAY_MS,
    commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  } = {}) {
    this.statePath = resolve(statePath);
    this.enabled = typeof enabled === 'function' ? enabled : () => enabled !== false;
    this.queueIdle = typeof queueIdle === 'function' ? queueIdle : null;
    this.log = typeof log === 'function' ? log : console.log;
    this.resolveBinary = resolveBinary;
    this.execFileAsync = execFileAsync;
    this.commandCwd = commandCwd ? resolve(commandCwd) : null;
    this.idleGateDelayMs = Math.max(1, Number(idleGateDelayMs) || DEFAULT_IDLE_GATE_DELAY_MS);
    this.commandTimeoutMs = Math.max(1, Number(commandTimeoutMs) || DEFAULT_COMMAND_TIMEOUT_MS);
    this._state = null;
    this._pending = [];
    this._entries = new Map();
    this._draining = null;
    this._watcher = null;
    this._stopped = false;
    this._lastDeferredReason = null;
    this._idleTimer = null;
    this._idleWaitResolve = null;
  }

  async _loadState() {
    if (this._state) return this._state;
    try {
      const parsed = JSON.parse(await readFile(this.statePath, 'utf8'));
      this._state = {
        backfillVersion: Number(parsed?.backfillVersion || 0) || 0,
        files: parsed?.files && typeof parsed.files === 'object' ? parsed.files : {},
      };
    } catch {
      this._state = { backfillVersion: 0, files: {} };
    }
    return this._state;
  }

  async _saveState() {
    await writeJsonAtomic(this.statePath, this._state || { backfillVersion: 0, files: {} });
  }

  async _waitForIdle() {
    if (!this.queueIdle) return true;
    while (!this._stopped && this.enabled()) {
      const gate = idleGateState(await this.queueIdle());
      if (gate.idle) {
        this._lastDeferredReason = null;
        return true;
      }
      const reason = gate.runningCount ? `${gate.reason}; ${gate.runningCount} running row(s)` : gate.reason;
      if (reason !== this._lastDeferredReason) {
        this.log(`[memtrace-governance] deferred until prompt queue is idle: ${reason}`);
        this._lastDeferredReason = reason;
      }
      await new Promise(resolveDelay => {
        this._idleWaitResolve = resolveDelay;
        this._idleTimer = setTimeout(() => {
          this._idleTimer = null;
          this._idleWaitResolve = null;
          resolveDelay();
        }, this.idleGateDelayMs);
      });
    }
    return false;
  }

  async _runPreview(entry) {
    if (!await this._waitForIdle()) return { ok: false, reason: 'disabled-or-stopped' };
    if (!existsSync(entry.path)) return { ok: true, skipped: true, reason: 'file-missing' };
    const bin = await this.resolveBinary();
    if (!bin?.exe) return { ok: false, reason: 'memtrace-binary-not-found' };
    const runner = this.execFileAsync || bin.execFileAsync;
    if (typeof runner !== 'function') return { ok: false, reason: 'memtrace-executor-unavailable' };
    await runner(bin.exe, ['govern', entry.path], {
      cwd: this.commandCwd || dirname(entry.path),
      encoding: 'utf8',
      timeout: this.commandTimeoutMs,
      windowsHide: true,
      stdio: 'pipe',
      env: { ...process.env, ...(bin.env || {}), MEMTRACE_OWNER_ATTACH: '1' },
    });
    const digest = await fileDigest(entry.path);
    if (digest !== entry.digest) {
      this.log(`[memtrace-governance] ${entry.path} changed during preview; scheduling the latest content`);
      return { ok: true, superseded: true };
    }
    const state = await this._loadState();
    state.files[entry.path] = digest;
    await this._saveState();
    this.log(`[memtrace-governance] preview complete for ${entry.path}`);
    return { ok: true };
  }

  _startDrain() {
    if (this._draining || this._stopped) return;
    this._draining = (async () => {
      while (this._pending.length && !this._stopped) {
        const entry = this._pending.shift();
        let result;
        try {
          result = await this._runPreview(entry);
        } catch (error) {
          result = { ok: false, reason: error?.message || String(error) };
          this.log(`[memtrace-governance] preview failed for ${entry.path}: ${result.reason}`);
        }
        this._entries.delete(entry.path);
        entry.resolve(result);
        if (result?.superseded) void this.schedule([entry.path], { reason: 'changed-during-preview' });
      }
    })().finally(() => {
      this._draining = null;
      if (this._pending.length && !this._stopped) this._startDrain();
    });
  }

  async schedule(paths, { reason = 'rule-file-change' } = {}) {
    if (this._stopped || !this.enabled()) return [];
    const state = await this._loadState();
    const completions = [];
    for (const candidate of Array.isArray(paths) ? paths : [paths]) {
      if (!candidate) continue;
      const filePath = resolve(candidate);
      if (!existsSync(filePath)) continue;
      let digest;
      try { digest = await fileDigest(filePath); }
      catch { continue; }
      if (state.files[filePath] === digest) {
        completions.push(Promise.resolve({ ok: true, skipped: true, reason: 'unchanged' }));
        continue;
      }
      const existing = this._entries.get(filePath);
      if (existing) {
        completions.push(existing.promise);
        continue;
      }
      let resolveCompletion;
      const promise = new Promise(resolvePromise => { resolveCompletion = resolvePromise; });
      const entry = { path: filePath, digest, reason, promise, resolve: resolveCompletion };
      this._entries.set(filePath, entry);
      this._pending.push(entry);
      completions.push(promise);
    }
    this._startDrain();
    return Promise.all(completions);
  }

  async backfill(projects) {
    if (this._stopped || !this.enabled()) return { ok: false, skipped: true };
    const state = await this._loadState();
    if (state.backfillVersion >= GOVERNANCE_BACKFILL_VERSION) {
      return { ok: true, skipped: true, paths: 0 };
    }
    const paths = normalizedRulePaths(projects);
    const results = await this.schedule(paths, { reason: 'startup-backfill' });
    if (results.length === paths.length && results.every(result => result?.ok)) {
      state.backfillVersion = GOVERNANCE_BACKFILL_VERSION;
      await this._saveState();
      this.log(`[memtrace-governance] one-time backfill complete for ${paths.length} rule file(s)`);
      return { ok: true, paths: paths.length };
    }
    return { ok: false, paths: paths.length };
  }

  watchProjects(projects) {
    if (this._stopped || this._watcher || !this.enabled()) return this._watcher;
    const paths = [];
    for (const project of Object.values(projects || {})) {
      if (!project?.path) continue;
      for (const name of managedProjectRuleFiles()) paths.push(join(project.path, name));
    }
    if (!paths.length) return null;
    this._watcher = chokidar.watch(paths, { ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 } });
    const onChanged = filePath => { void this.schedule([filePath], { reason: 'rule-file-watch' }); };
    this._watcher.on('add', onChanged);
    this._watcher.on('change', onChanged);
    this._watcher.on('error', error => this.log(`[memtrace-governance] rule-file watcher error: ${error?.message || error}`));
    return this._watcher;
  }

  watchProject(projectPath) {
    if (!projectPath || this._stopped || !this.enabled()) return;
    const paths = managedProjectRuleFiles().map(name => join(projectPath, name));
    if (this._watcher) this._watcher.add(paths);
  }

  start(projects) {
    if (this._stopped || !this.enabled()) return;
    this.watchProjects(projects);
    void this.backfill(projects).catch(error => {
      this.log(`[memtrace-governance] one-time backfill failed: ${error?.message || error}`);
    });
  }

  stop() {
    this._stopped = true;
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._idleTimer = null;
    this._idleWaitResolve?.();
    this._idleWaitResolve = null;
    for (const entry of this._pending.splice(0)) {
      this._entries.delete(entry.path);
      entry.resolve({ ok: false, reason: 'stopped' });
    }
    void this._watcher?.close?.();
    this._watcher = null;
  }
}

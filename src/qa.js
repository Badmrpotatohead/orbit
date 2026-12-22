// ============================================================
// Orbit — QA Script Infrastructure
// ============================================================
// Manages QA script execution, result storage, and mapping.
// Scripts live in {projectPath}/scripts/qa/*.mjs
// Results stored in the QA results database (SQLite).

import { execFile } from './managed-child-process.js';
import { withHeadlessNodeDescendants } from './agent-browser-runtime.js';
import { existsSync, readFileSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { qaResultsDb } from './paths.js';
import { getDatabase } from './db-driver.js';
import { log } from './logger.js';

let db = null;

// ── QA mapping cache (parsed from scripts/qa/mapping.json) ──
let qaMapping = {};

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

export function initQaDb() {
  if (db) return;
  db = getDatabase(qaResultsDb);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 3000');

  db.exec(`
    CREATE TABLE IF NOT EXISTS qa_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL,
      prompt_number TEXT,
      triggered_by TEXT,
      started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      completed_at DATETIME,
      scripts_run TEXT,
      pass_count INTEGER DEFAULT 0,
      fail_count INTEGER DEFAULT 0,
      flaky_count INTEGER DEFAULT 0,
      skipped_count INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS qa_script_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER REFERENCES qa_runs(id),
      script_name TEXT NOT NULL,
      result TEXT NOT NULL,
      checks_json TEXT,
      failed_json TEXT,
      duration_ms INTEGER,
      stderr TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Additive migration: coordinator_id column on qa_runs
  const runCols = db.prepare(`PRAGMA table_info(qa_runs)`).all().map(r => r.name);
  if (!runCols.includes('coordinator_id')) {
    db.exec(`ALTER TABLE qa_runs ADD COLUMN coordinator_id INTEGER`);
    log('[qa] Migration: added coordinator_id column to qa_runs');
  }

  // Additive migration: environment_error_count column on qa_runs (H4 — #3083)
  // Tracks how many scripts in a run resolved to 'environment_error' (setup error),
  // so the badge layer can surface "Setup error" instead of reading as clean.
  // NOTE: SQLite does NOT support `ALTER TABLE ADD COLUMN IF NOT EXISTS` — we must
  // PRAGMA-check the column first (runCols above), then run a plain ADD COLUMN.
  if (!runCols.includes('environment_error_count')) {
    db.exec(`ALTER TABLE qa_runs ADD COLUMN environment_error_count INTEGER DEFAULT 0`);
    log('[qa] Migration: added environment_error_count column to qa_runs');
  }

  // Additive migration: scope column on qa_script_results
  // 'project' = ran from {projectPath}/scripts/qa/<name>.mjs
  // 'universal' = ran from <orbit>/scripts/qa/universal/<name>.mjs against project cwd
  const scriptCols = db.prepare(`PRAGMA table_info(qa_script_results)`).all().map(r => r.name);
  if (!scriptCols.includes('scope')) {
    db.exec(`ALTER TABLE qa_script_results ADD COLUMN scope TEXT NOT NULL DEFAULT 'project'`);
    log('[qa] Migration: added scope column to qa_script_results');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS validations (
      project TEXT NOT NULL,
      prompt_number TEXT NOT NULL,
      queue_row_id INTEGER,
      validated INTEGER NOT NULL DEFAULT 0,
      validated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      validation_notes TEXT,
      validation_started_at TEXT DEFAULT NULL,
      validation_source TEXT DEFAULT NULL,
      validation_kind TEXT DEFAULT NULL,
      PRIMARY KEY (project, prompt_number)
    );
  `);

  const validationCols = db.pragma('table_info(validations)').map(c => c.name);
  if (!validationCols.includes('queue_row_id')) {
    db.exec(`ALTER TABLE validations ADD COLUMN queue_row_id INTEGER`);
    log('[qa] Migration: added queue_row_id column to validations');
  }
  if (!validationCols.includes('validation_started_at')) {
    db.exec(`ALTER TABLE validations ADD COLUMN validation_started_at TEXT DEFAULT NULL`);
    log('[qa] Migration: added validation_started_at column to validations');
  }
  if (!validationCols.includes('validation_source')) {
    db.exec(`ALTER TABLE validations ADD COLUMN validation_source TEXT DEFAULT NULL`);
    log('[qa] Migration: added validation_source column to validations');
  }
  if (!validationCols.includes('validation_kind')) {
    db.exec(`ALTER TABLE validations ADD COLUMN validation_kind TEXT DEFAULT NULL`);
    log('[qa] Migration: added validation_kind column to validations');
  }
  db.prepare(`UPDATE validations SET validation_source = 'manual' WHERE validation_source IS NULL`).run();
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_validations_project_queue_row_id ON validations(project, queue_row_id) WHERE queue_row_id IS NOT NULL`);

  // Per-script enable/disable state (M2 — #3083). Keyed by script name (the QA
  // registry is keyed by name, not per-run). Only disabled scripts need a row;
  // absence means enabled. Additive CREATE — never drops the registry.
  db.exec(`
    CREATE TABLE IF NOT EXISTS qa_script_state (
      script_name TEXT PRIMARY KEY,
      disabled INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  log('[qa] qa-results.db initialised');
}

function getDb() {
  if (!db) throw new Error('QA database not initialised — call initQaDb() first.');
  return db;
}

export function hasAutoQaRun(project, promptNumber) {
  const row = getDb().prepare(
    `SELECT id FROM qa_runs WHERE project = ? AND prompt_number = ? AND triggered_by = 'auto' LIMIT 1`,
  ).get(project, String(promptNumber));
  return !!row?.id;
}

// ---------------------------------------------------------------------------
// scripts/qa/ directory bootstrap
// ---------------------------------------------------------------------------

export function ensureQaScriptsDir(projectPath) {
  const qaDir = join(projectPath, 'scripts', 'qa');
  if (!existsSync(qaDir)) {
    mkdirSync(qaDir, { recursive: true });
    writeFileSync(join(qaDir, '.gitkeep'), '', 'utf8');
    log(`[qa] Created scripts/qa/ in ${projectPath}`);
  }
  return qaDir;
}

// ---------------------------------------------------------------------------
// Tier 1 universal script deployment
// ---------------------------------------------------------------------------

// Explicit allowlist of scripts that are safe to deploy to ALL projects.
// Orbit Meta scripts (qa-config-schema, qa-mcp-tools, qa-queue-health,
// qa-server-health, qa-cli-scroll) must NEVER appear here —
// they check Orbit-specific infrastructure and will fail on every other project.
const TIER1_UNIVERSAL = [
  'qa-git-clean.mjs',
  'qa-broken-refs.mjs',
  'qa-syntax-check.mjs',
  'qa-completion-log.mjs',
  'qa-login-skip.mjs',
  'qa-module-integrity.mjs',
];

/**
 * Deploy Tier 1 universal QA scripts to a project.
 * Creates scripts/qa/ if needed, copies each Tier 1 script that doesn't already exist.
 * Never overwrites existing scripts (user may have customized them).
 */
export function deployTier1Scripts(projectPath) {
  const orbitQaDir = resolve(dirname(fileURLToPath(import.meta.url)), '../scripts/qa');
  const targetQaDir = ensureQaScriptsDir(projectPath);
  let deployed = 0;

  for (const scriptFile of TIER1_UNIVERSAL) {
    const src = existsSync(join(orbitQaDir, scriptFile))
      ? join(orbitQaDir, scriptFile)
      : join(orbitQaDir, 'universal', scriptFile);
    const dest = join(targetQaDir, scriptFile);
    if (existsSync(dest)) continue; // never overwrite
    if (!existsSync(src)) {
      log(`[qa] Tier 1 source missing: ${src}`);
      continue;
    }
    try {
      copyFileSync(src, dest);
      deployed++;
      log(`[qa] Deployed Tier 1 script ${scriptFile} to ${projectPath}`);
    } catch (err) {
      log(`[qa] Failed to deploy ${scriptFile} to ${projectPath}: ${err.message}`);
    }
  }
  return deployed;
}

export function bootstrapProjectQa(projectSlug, projectPath) {
  const qaDir = ensureQaScriptsDir(projectPath);
  const deployed = deployTier1Scripts(projectPath);
  const scripts = TIER1_UNIVERSAL.map((scriptFile) => scriptFile.replace(/^qa-/, '').replace(/\.mjs$/, ''));

  initQaDb();
  const d = getDb();
  const tx = d.transaction(() => {
    const runId = createQaRun({
      project: projectSlug,
      prompt_number: null,
      triggered_by: 'project-registration',
      scripts_run: scripts,
      coordinator_id: null,
    });
    completeQaRun(runId, {
      pass_count: 0,
      fail_count: 0,
      flaky_count: 0,
      skipped_count: scripts.length,
    });
    return runId;
  });
  const runId = tx();

  return {
    qaDir,
    deployed,
    scripts,
    runId,
  };
}

export function removeQaProjectRows(projectSlug) {
  initQaDb();
  const d = getDb();
  const tx = d.transaction(() => {
    const runs = d.prepare(`SELECT id FROM qa_runs WHERE project = ?`).all(projectSlug).map(r => r.id);
    for (const runId of runs) {
      d.prepare(`DELETE FROM qa_script_results WHERE run_id = ?`).run(runId);
    }
    d.prepare(`DELETE FROM qa_runs WHERE project = ?`).run(projectSlug);
    d.prepare(`DELETE FROM validations WHERE project = ?`).run(projectSlug);
    return runs.length;
  });
  return tx();
}

/**
 * Deploy Tier 1 scripts to ALL registered projects.
 * Called once at server startup.
 */
export function deployTier1ScriptsToAllProjects(projects) {
  let totalDeployed = 0;
  for (const [slug, project] of Object.entries(projects || {})) {
    if (!project.path) continue;
    if (!existsSync(project.path)) {
      log(`[qa] Skipping Tier 1 deploy for '${slug}' — path not found: ${project.path}`);
      continue;
    }
    const count = deployTier1Scripts(project.path);
    totalDeployed += count;
  }
  if (totalDeployed > 0) {
    log(`[qa] Tier 1 deployment complete: ${totalDeployed} script(s) deployed across projects`);
  } else {
    log(`[qa] Tier 1 deployment: all projects already have scripts`);
  }
}

// ---------------------------------------------------------------------------
// mapping.json
// ---------------------------------------------------------------------------

export function loadQaMapping(projectPath) {
  const mappingPath = join(projectPath, 'scripts', 'qa', 'mapping.json');
  if (!existsSync(mappingPath)) {
    qaMapping = {};
    return qaMapping;
  }
  try {
    qaMapping = JSON.parse(readFileSync(mappingPath, 'utf8'));
    log(`[qa] Loaded mapping.json with ${Object.keys(qaMapping).length} categories`);
  } catch (err) {
    log(`[qa] Failed to parse mapping.json: ${err.message}`);
    qaMapping = {};
  }
  return qaMapping;
}

export function getQaMapping() {
  return qaMapping;
}

// ---------------------------------------------------------------------------
// Script execution
// ---------------------------------------------------------------------------

const SCRIPT_NAME_RE = /^[a-zA-Z0-9-]+$/;
const SCRIPT_TIMEOUT_MS = 150_000; // qa-git-clean may poll for up to 120s during grace period

// Run the script once and return a normalised result object with a `result` field.
function _runScriptOnce(scriptPath, projectPath, env = {}) {
  return new Promise((resolve) => {
    const start = Date.now();
    execFile(
      'node',
      ['--max-old-space-size=256', scriptPath],
      // #8070: hidden windows for every Node descendant of the script.
      { timeout: SCRIPT_TIMEOUT_MS, killSignal: 'SIGKILL', cwd: projectPath, maxBuffer: 5 * 1024 * 1024, env: withHeadlessNodeDescendants({ ...process.env, ...env }) },
      (err, stdout, stderr) => {
        const duration_ms = Date.now() - start;

        if (err && err.killed) {
          return resolve({ result: 'environment_error', pass: false, environment_error: `Script timed out after ${SCRIPT_TIMEOUT_MS / 1000}s`, duration_ms, stderr: stderr || '' });
        }

        let parsed;
        try {
          parsed = JSON.parse(stdout);
        } catch {
          return resolve({ result: 'environment_error', pass: false, environment_error: 'Script output was not valid JSON', raw_stdout: stdout.slice(0, 4096), duration_ms, stderr: stderr || '' });
        }

        if (parsed.environment_error) {
          return resolve({ result: 'environment_error', pass: false, environment_error: parsed.environment_error, checks: parsed.checks ?? [], failed: parsed.failed ?? [], duration_ms, stderr: stderr || '' });
        }
        if (parsed.skipped) {
          return resolve({ result: 'skipped', pass: false, checks: parsed.checks ?? [], failed: [], skipped: true, duration_ms, stderr: stderr || '' });
        }
        if (parsed.pass) {
          return resolve({ result: 'pass', pass: true, checks: parsed.checks ?? [], failed: parsed.failed ?? [], duration_ms, stderr: stderr || '' });
        }
        // exit 1 or pass=false
        return resolve({ result: 'fail', pass: false, checks: parsed.checks ?? [], failed: parsed.failed ?? [], duration_ms, stderr: stderr || '' });
      },
    );
  });
}

// Resolve the on-disk script path from scope.
// 'project'  → {projectPath}/scripts/qa/{name}.mjs (per-project, may have been deployed)
// 'universal' → <orbit>/scripts/qa/universal/{name}.mjs (single source of truth, cwd is project)
function _resolveScriptPath(scriptName, projectPath, scope) {
  if (scope === 'universal') {
    const orbitQaDir = resolve(dirname(fileURLToPath(import.meta.url)), '../scripts/qa/universal');
    return join(orbitQaDir, `${scriptName}.mjs`);
  }
  return join(projectPath, 'scripts', 'qa', `${scriptName}.mjs`);
}

// Run a QA script with automatic retry on first failure (flaky detection).
// result field: 'pass' | 'fail' | 'flaky' | 'skipped' | 'environment_error'
// options.scope: 'project' (default) | 'universal'
export function runQaScript(scriptName, projectPath, options = {}) {
  const scope = options.scope === 'universal' ? 'universal' : 'project';
  const env = options.env && typeof options.env === 'object' ? options.env : {};
  return new Promise(async (resolve) => {
    if (!SCRIPT_NAME_RE.test(scriptName)) {
      return resolve({ result: 'environment_error', pass: false, environment_error: 'Invalid script name. Only alphanumeric characters and hyphens allowed.', duration_ms: 0, scope });
    }

    const scriptPath = _resolveScriptPath(scriptName, projectPath, scope);
    if (!existsSync(scriptPath)) {
      const where = scope === 'universal' ? `scripts/qa/universal/${scriptName}.mjs` : `scripts/qa/${scriptName}.mjs`;
      return resolve({ result: 'environment_error', pass: false, environment_error: `Script not found: ${where}`, duration_ms: 0, scope });
    }

    const first = await _runScriptOnce(scriptPath, projectPath, env);
    log(`[qa] ${scope}/${scriptName} run 1: result=${first.result}`);

    if (first.result === 'fail') {
      log(`[qa] ${scope}/${scriptName} failed — retrying in 2s…`);
      await new Promise(r => setTimeout(r, 2000));
      const retry = await _runScriptOnce(scriptPath, projectPath, env);
      log(`[qa] ${scope}/${scriptName} retry: result=${retry.result}`);
      if (retry.result === 'pass') {
        log(`[qa] ${scope}/${scriptName} → FLAKY (failed first run, passed retry)`);
        return resolve({ ...retry, result: 'flaky', scope });
      }
      return resolve({ ...retry, scope });
    }

    resolve({ ...first, scope });
  });
}

// ---------------------------------------------------------------------------
// Result storage
// ---------------------------------------------------------------------------

export function createQaRun({ project, prompt_number, triggered_by, scripts_run, coordinator_id }) {
  const d = getDb();
  const stmt = d.prepare(`
    INSERT INTO qa_runs (project, prompt_number, triggered_by, scripts_run, coordinator_id)
    VALUES (?, ?, ?, ?, ?)
  `);
  const info = stmt.run(project, prompt_number || null, triggered_by || null, JSON.stringify(scripts_run || []), coordinator_id || null);
  return info.lastInsertRowid;
}

export function completeQaRun(runId, { pass_count, fail_count, flaky_count, skipped_count, environment_error_count }) {
  const d = getDb();
  d.prepare(`
    UPDATE qa_runs
    SET completed_at = CURRENT_TIMESTAMP,
        pass_count = ?, fail_count = ?, flaky_count = ?, skipped_count = ?,
        environment_error_count = ?
    WHERE id = ?
  `).run(pass_count || 0, fail_count || 0, flaky_count || 0, skipped_count || 0, environment_error_count || 0, runId);
}

export function insertScriptResult(runId, { script_name, result, checks_json, failed_json, duration_ms, stderr, scope }) {
  const d = getDb();
  d.prepare(`
    INSERT INTO qa_script_results (run_id, script_name, result, checks_json, failed_json, duration_ms, stderr, scope)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    runId,
    script_name,
    result,
    checks_json ? JSON.stringify(checks_json) : null,
    failed_json ? JSON.stringify(failed_json) : null,
    duration_ms || 0,
    stderr || null,
    scope === 'universal' ? 'universal' : 'project',
  );
}

// ---------------------------------------------------------------------------
// Badge result helpers
// ---------------------------------------------------------------------------

/**
 * Convert a qa_runs row into a badge state object.
 * Returns null if the row has no meaningful result data.
 */
// Pure badge projection shared with read-only worker consumers. Keeping the
// state mapping here prevents the /queue/all worker from drifting from the QA
// routes while allowing it to query the QA database off the request thread.
export function qaRunToBadgeState(row) {
  if (!row) return null;
  if ((row.fail_count || 0) > 0) return { state: 'fail', failCount: row.fail_count };
  if ((row.flaky_count || 0) > 0) return { state: 'flaky', failCount: 0 };
  // Setup error (H4 — #3083): a script could not run (timeout, bad JSON, missing
  // dep). Ranks above pass/skipped so a rotted safety net does NOT read as clean
  // green even when other checks pass.
  if ((row.environment_error_count || 0) > 0) return { state: 'setup_error', failCount: 0, environmentErrorCount: row.environment_error_count };
  if ((row.pass_count || 0) === 0 && (row.skipped_count || 0) > 0) return { state: 'skipped', failCount: 0 };
  if ((row.pass_count || 0) > 0) return { state: 'pass', failCount: 0 };
  return null;
}

/**
 * Get the badge state for a single prompt in a project.
 * Returns the badge state object (state, failCount) or null if no completed run exists.
 */
export function getQaResultForPrompt(project, promptNumber) {
  const d = getDb();
  const pn = String(promptNumber);
  const row = d.prepare(`
    SELECT pass_count, fail_count, flaky_count, skipped_count, environment_error_count
    FROM qa_runs
    WHERE project = ? AND prompt_number = ? AND completed_at IS NOT NULL
    ORDER BY id DESC LIMIT 1
  `).get(project, pn);
  return qaRunToBadgeState(row);
}

/**
 * Get full script-level detail for the most recent completed QA run for a prompt.
 * Returns null if no run exists, or an object with { triggered_by, completed_at, results[] }
 * where each result has { script_name, result, duration_ms, failed_json, checks_json }.
 */
export function getQaDetailForPrompt(project, promptNumber) {
  const d = getDb();
  const pn = String(promptNumber);
  const run = d.prepare(`
    SELECT id, triggered_by, completed_at, pass_count, fail_count, flaky_count, skipped_count, environment_error_count
    FROM qa_runs
    WHERE project = ? AND prompt_number = ? AND completed_at IS NOT NULL
    ORDER BY id DESC LIMIT 1
  `).get(project, pn);
  if (!run) return null;
  const results = d.prepare(`
    SELECT script_name, result, duration_ms, failed_json, checks_json, scope
    FROM qa_script_results
    WHERE run_id = ?
    ORDER BY id ASC
  `).all(run.id).map(r => ({
    script_name: r.script_name,
    result: r.result,
    duration_ms: r.duration_ms,
    failed_json: tryParse(r.failed_json),
    checks_json: tryParse(r.checks_json),
    scope: r.scope || 'project',
  }));
  return {
    triggered_by: run.triggered_by,
    completed_at: run.completed_at,
    pass_count: run.pass_count,
    fail_count: run.fail_count,
    flaky_count: run.flaky_count,
    skipped_count: run.skipped_count,
    environment_error_count: run.environment_error_count || 0,
    results,
  };
}

/**
 * Get full script-level detail for the most recent integration QA run for a coordinator.
 * Returns null if no run exists, or an object with counts and script results.
 */
export function getQaDetailForCoordinator(coordinatorId) {
  const d = getDb();
  const run = d.prepare(`
    SELECT id, triggered_by, completed_at, pass_count, fail_count, flaky_count, skipped_count, environment_error_count
    FROM qa_runs
    WHERE coordinator_id = ? AND completed_at IS NOT NULL
    ORDER BY id DESC LIMIT 1
  `).get(coordinatorId);
  if (!run) return null;
  const results = d.prepare(`
    SELECT script_name, result, duration_ms, failed_json, checks_json, scope
    FROM qa_script_results
    WHERE run_id = ?
    ORDER BY id ASC
  `).all(run.id).map(r => ({
    script_name: r.script_name,
    result: r.result,
    duration_ms: r.duration_ms,
    failed_json: tryParse(r.failed_json),
    checks_json: tryParse(r.checks_json),
    scope: r.scope || 'project',
  }));
  return {
    triggered_by: run.triggered_by,
    completed_at: run.completed_at,
    pass_count: run.pass_count,
    fail_count: run.fail_count,
    flaky_count: run.flaky_count,
    skipped_count: run.skipped_count,
    environment_error_count: run.environment_error_count || 0,
    results,
  };
}

/**
 * Batch fetch badge states for multiple prompt numbers in a project.
 * Returns a plain object mapping promptNumber (string) → badge state object.
 * Uses a single SQL query (no N+1).
 */
export function getQaBatchResults(project, promptNumbers) {
  if (!promptNumbers || promptNumbers.length === 0) return {};
  const d = getDb();
  // Validate all prompt numbers to prevent injection (only digits allowed)
  const safe = promptNumbers.map(p => String(p)).filter(p => /^\d+$/.test(p));
  if (safe.length === 0) return {};
  const placeholders = safe.map(() => '?').join(',');
  const rows = d.prepare(`
    SELECT prompt_number, pass_count, fail_count, flaky_count, skipped_count, environment_error_count, id
    FROM qa_runs
    WHERE project = ? AND prompt_number IN (${placeholders}) AND completed_at IS NOT NULL
    ORDER BY id DESC
  `).all(project, ...safe);

  // Keep only the most recent run per prompt_number
  const result = {};
  for (const row of rows) {
    const pn = String(row.prompt_number);
    if (!(pn in result)) {
      result[pn] = qaRunToBadgeState(row);
    }
  }

  // For prompts with no completed run, check for an in-flight run (pending badge ⏳).
  // Only consider runs started within the last 200s to avoid stale/stuck runs.
  const needsPendingCheck = safe.filter(pn => !(pn in result));
  if (needsPendingCheck.length > 0) {
    const pendingPlaceholders = needsPendingCheck.map(() => '?').join(',');
    const inFlightRows = d.prepare(`
      SELECT prompt_number
      FROM qa_runs
      WHERE project = ? AND prompt_number IN (${pendingPlaceholders})
        AND completed_at IS NULL
        AND started_at >= datetime('now', '-200 seconds')
    `).all(project, ...needsPendingCheck);
    for (const row of inFlightRows) {
      const pn = String(row.prompt_number);
      if (!(pn in result)) {
        result[pn] = { state: 'pending', failCount: 0 };
      }
    }
  }

  return result;
}

/**
 * Returns the ISO datetime string of the earliest completed QA run for a project,
 * or null if no runs exist. Used to determine which completion entries pre-date the
 * QA system (those get no badge at all).
 */
export function getQaEnabledDate(project) {
  const d = getDb();
  const row = d.prepare(`
    SELECT MIN(started_at) as first_run FROM qa_runs WHERE project = ? AND completed_at IS NOT NULL
  `).get(project);
  return row?.first_run || null;
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export function getQaHistory(project, limit = 50) {
  const d = getDb();
  const runs = d.prepare(`
    SELECT * FROM qa_runs
    WHERE project = ?
    ORDER BY id DESC
    LIMIT ?
  `).all(project, limit);

  const scriptStmt = d.prepare(`
    SELECT * FROM qa_script_results
    WHERE run_id = ?
    ORDER BY id ASC
  `);

  return runs.map((run) => ({
    ...run,
    scripts_run: tryParse(run.scripts_run),
    results: scriptStmt.all(run.id).map((r) => ({
      ...r,
      checks_json: tryParse(r.checks_json),
      failed_json: tryParse(r.failed_json),
    })),
  }));
}

/**
 * Get QA run history across ALL projects, merged and sorted by timestamp DESC.
 */
export function getQaHistoryAll(limit = 100) {
  const d = getDb();
  const runs = d.prepare(`
    SELECT * FROM qa_runs
    ORDER BY id DESC
    LIMIT ?
  `).all(limit);

  const scriptStmt = d.prepare(`
    SELECT * FROM qa_script_results
    WHERE run_id = ?
    ORDER BY id ASC
  `);

  return runs.map((run) => ({
    ...run,
    scripts_run: tryParse(run.scripts_run),
    results: scriptStmt.all(run.id).map((r) => ({
      ...r,
      checks_json: tryParse(r.checks_json),
      failed_json: tryParse(r.failed_json),
    })),
  }));
}

function tryParse(str) {
  if (!str) return null;
  try { return JSON.parse(str); } catch { return str; }
}

// ---------------------------------------------------------------------------
// History management
// ---------------------------------------------------------------------------

export function clearQaHistory(project) {
  const d = getDb();
  // Delete script results for runs belonging to this project, then delete the runs
  const runIds = d.prepare(`SELECT id FROM qa_runs WHERE project = ?`).all(project).map(r => r.id);
  if (runIds.length === 0) return 0;
  const placeholders = runIds.map(() => '?').join(',');
  d.prepare(`DELETE FROM qa_script_results WHERE run_id IN (${placeholders})`).run(...runIds);
  const info = d.prepare(`DELETE FROM qa_runs WHERE project = ?`).run(project);
  log(`[qa] clearQaHistory: deleted ${info.changes} runs for project '${project}'`);
  return info.changes;
}

export function clearAllQaHistory() {
  const d = getDb();
  d.prepare(`DELETE FROM qa_script_results`).run();
  const info = d.prepare(`DELETE FROM qa_runs`).run();
  log(`[qa] clearAllQaHistory: deleted ${info.changes} runs`);
  return info.changes;
}

// ---------------------------------------------------------------------------
// Validations
// ---------------------------------------------------------------------------

export function getValidations(project) {
  const d = getDb();
  return d.prepare(`
    SELECT prompt_number, queue_row_id, validated, validated_at, validation_notes,
           validation_started_at, validation_source, validation_kind
    FROM validations
    WHERE project = ?
  `).all(project);
}

export function setValidation(project, promptNumber, validated, notes) {
  const d = getDb();
  d.prepare(`
    INSERT INTO validations (project, prompt_number, validated, validated_at, validation_notes, validation_source, validation_kind)
    VALUES (?, ?, ?, datetime('now'), ?, 'manual', 'manual')
    ON CONFLICT(project, prompt_number)
    DO UPDATE SET validated = excluded.validated,
                  validated_at = excluded.validated_at,
                  validation_notes = excluded.validation_notes,
                  validation_source = 'manual',
                  validation_kind = 'manual'
  `).run(project, String(promptNumber), Number(validated) || 0, notes || null);
}

export function claimValidationSlot(project, queueRowId, promptNumber) {
  const d = getDb();
  const startedAt = new Date().toISOString();
  const rowId = queueRowId ? Number(queueRowId) : null;
  const promptLabel = String(promptNumber);

  if (rowId) {
    const existing = d.prepare(`
      SELECT prompt_number, validated, validation_started_at, validation_source
      FROM validations
      WHERE project = ? AND queue_row_id = ?
    `).get(project, rowId);

    if (existing) {
      if (existing.validation_source === 'manual') return false;
      if (existing.validation_started_at) return false;
      const info = d.prepare(`
        UPDATE validations
        SET validation_started_at = ?, validation_source = 'auto'
        WHERE project = ? AND queue_row_id = ?
          AND validation_started_at IS NULL
          AND (validation_source IS NULL OR validation_source = 'auto')
      `).run(startedAt, project, rowId);
      return info.changes > 0;
    }
  }

  const manual = d.prepare(`
    SELECT prompt_number
    FROM validations
    WHERE project = ? AND prompt_number = ? AND validation_source = 'manual'
  `).get(project, promptLabel);
  if (manual) return false;

  try {
    d.prepare(`
      INSERT INTO validations
        (project, prompt_number, queue_row_id, validated, validation_started_at, validation_source)
      VALUES (?, ?, ?, 0, ?, 'auto')
    `).run(project, promptLabel, rowId, startedAt);
    return true;
  } catch {
    return false;
  }
}

export function saveAutoValidation(project, queueRowId, promptNumber, validated, kind, notes) {
  const d = getDb();
  const validatedAt = new Date().toISOString();
  const rowId = queueRowId ? Number(queueRowId) : null;
  let saved = false;

  if (rowId) {
    const info = d.prepare(`
      UPDATE validations
      SET validated = ?, validation_notes = ?, validation_kind = ?,
          validation_source = 'auto', validated_at = ?
      WHERE project = ? AND queue_row_id = ? AND validation_source = 'auto'
    `).run(Number(validated) || 0, notes || null, kind || null, validatedAt, project, rowId);
    saved = info.changes > 0;
  }

  if (!saved) {
    const info = d.prepare(`
      UPDATE validations
      SET validated = ?, validation_notes = ?, validation_kind = ?,
          validation_source = 'auto', validated_at = ?
      WHERE project = ? AND prompt_number = ? AND validation_source = 'auto'
    `).run(Number(validated) || 0, notes || null, kind || null, validatedAt, project, String(promptNumber));
    saved = info.changes > 0;
  }

  if (!saved) {
    try {
      d.prepare(`
        INSERT INTO validations
          (project, prompt_number, queue_row_id, validated, validated_at, validation_notes, validation_source, validation_kind)
        VALUES (?, ?, ?, ?, ?, ?, 'auto', ?)
        ON CONFLICT(project, prompt_number) DO NOTHING
      `).run(project, String(promptNumber), rowId, Number(validated) || 0, validatedAt, notes || null, kind || null);
    } catch { /* manual or concurrent validation wins */ }
  }
}

// ---------------------------------------------------------------------------
// Per-script enable/disable persistence (M2 — #3083)
// ---------------------------------------------------------------------------

/**
 * Return a Set of script names currently persisted as disabled.
 * Absence of a row means enabled. Safe to call before the registry is built —
 * initialises the DB on demand.
 */
export function getDisabledQaScripts() {
  initQaDb();
  const d = getDb();
  const rows = d.prepare(`SELECT script_name FROM qa_script_state WHERE disabled = 1`).all();
  return new Set(rows.map(r => r.script_name));
}

/**
 * Persist a script's disabled flag. disabled=true writes/updates a row;
 * disabled=false clears it back to enabled (row kept with disabled=0 for audit).
 */
export function setQaScriptDisabled(scriptName, disabled) {
  initQaDb();
  const d = getDb();
  d.prepare(`
    INSERT INTO qa_script_state (script_name, disabled, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(script_name)
    DO UPDATE SET disabled = excluded.disabled, updated_at = CURRENT_TIMESTAMP
  `).run(String(scriptName), disabled ? 1 : 0);
}

export function recoverStartupQaSentinels({ warn = log } = {}) {
  const d = getDb();
  const validationRows = d.prepare(`
    SELECT project, prompt_number, queue_row_id
      FROM validations
     WHERE validation_started_at IS NOT NULL
       AND validated = 0
     ORDER BY project, prompt_number
  `).all();

  let validationsReset = 0;
  for (const row of validationRows) {
    try {
      const info = d.prepare(`
        UPDATE validations
           SET validation_started_at = NULL
         WHERE project = ?
           AND prompt_number = ?
           AND validation_started_at IS NOT NULL
           AND validated = 0
      `).run(row.project, row.prompt_number);
      if (info.changes > 0) {
        validationsReset += info.changes;
        try { warn(`[startup] WARN validation for ${row.project} prompt #${row.prompt_number} reset after restart interruption`); } catch { /* ignore logging failure */ }
      }
    } catch (err) {
      try { warn(`[startup] WARN failed to reset interrupted validation for ${row.project} prompt #${row.prompt_number}: ${err?.message || err}`); } catch { /* ignore logging failure */ }
    }
  }

  const qaRows = d.prepare(`
    SELECT id, project, prompt_number
      FROM qa_runs
     WHERE completed_at IS NULL
     ORDER BY id ASC
  `).all();

  let qaRunsCompleted = 0;
  for (const row of qaRows) {
    try {
      const info = d.prepare(`
        UPDATE qa_runs
           SET completed_at = CURRENT_TIMESTAMP,
               fail_count = CASE WHEN COALESCE(fail_count, 0) < 1 THEN 1 ELSE fail_count END
         WHERE id = ?
           AND completed_at IS NULL
      `).run(row.id);
      if (info.changes > 0) {
        qaRunsCompleted += info.changes;
        // qa_runs has no reason/status column; fail_count plus the WARN log is the durable signal.
        try { warn(`[startup] WARN QA run #${row.id} for ${row.project} prompt #${row.prompt_number || 'n/a'} completed as interrupted by restart`); } catch { /* ignore logging failure */ }
      }
    } catch (err) {
      try { warn(`[startup] WARN failed to complete interrupted QA run #${row.id} for ${row.project}: ${err?.message || err}`); } catch { /* ignore logging failure */ }
    }
  }

  return { validationsReset, qaRunsCompleted };
}

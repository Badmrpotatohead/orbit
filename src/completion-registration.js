import { deliverRunReport, reportDeliveryFromRow } from './run-report-delivery.js';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isChoreCommit, parsePromptNumber } from './completion-projection.js';
import { choosePromptNumberSuffix, parsePromptNumberLabel } from './prompt-numbering.js';
import { getDatabase } from './db-driver.js';
import {
  DATABASE_BACKUP_LIMIT,
  pruneVerifiedDatabaseBackups,
  verifyDatabaseBackup,
  verifyDatabaseBackupInWorker,
} from './database-backup-retention.js';
import { ensureGitImportEntrySchema } from './git-import-entry-store.js';
import { PUBLISH_STATES, inspectCommitPublishState, upstreamPushRequired } from './git-publish-state.js';
import { readRepoSharedPromptEvidenceAsync } from './prompt-number-repo-floor.js';
import { runGitInWorker, runWithGitLane } from './git-executor.js';
import { ensureCompletionProjectionIncrementalSchema, journalCompletionProjectionInvalidation } from './completion-projection-incremental.js';

// The lane every registration evidence Git call takes (exported for tests).
export const REGISTRATION_GIT_LANE = 'interactive';
export const COMPLETION_REGISTRATION_FLAG = 'ORBIT_COMPLETION_REGISTRATION_ENABLED';
export const COMPLETION_REGISTRATION_ALLOWLIST = 'ORBIT_COMPLETION_REGISTRATION_PROJECTS';
export const DEFAULT_COMPLETION_REGISTRATION_PROJECTS = Object.freeze(['*']);
// The collision ledger is an explicit, predeclared repair for allocator/authority
// incidents. Registration never writes it: newly observed shared-history
// collisions retain their committed number and receive the established suffix.
export const COMPLETION_COLLISION_POLICY = Object.freeze({
  predeclared_authority_repair: 'collision-ledger-renumber',
  newly_observed_shared_evidence: 'registration-suffix',
});

// Publication reconciliation must see unresolved completion rows too. Omitting
// these states created the #7673 split: Git/registration knew the commit was
// published while the owning queue row remained stranded indefinitely.
const TERMINAL_QUEUE_STATUSES = Object.freeze([
  'completed', 'failed', 'partial', 'cancelled', 'superseded', 'evidence_incomplete', 'finalizing',
]);
const backupByDatabase = new Map();
const COMPLETION_BACKUP_LIMIT = DATABASE_BACKUP_LIMIT;

export function pruneCompletionMutationBackups(backupDir, limit = COMPLETION_BACKUP_LIMIT) {
  return pruneVerifiedDatabaseBackups(backupDir, { limit, verify: verifyDatabaseBackup });
}

function normalizeLabel(value) {
  const label = String(value ?? '').trim().toLowerCase().replace(/^#/, '');
  const parsed = parsePromptNumberLabel(label);
  if (!label) {
    throw new Error('prompt_label is required. For a fix that only has a pull request, pass pr_number and its merge commit_hash to have a number assigned.');
  }
  if (!parsed || parsed.base < 1) {
    throw new Error(`Invalid prompt label '${value}'. Expected #N or #Na.`);
  }
  return `${parsed.base}${parsed.suffix}`;
}

function normalizeStatus(value) {
  const status = String(value ?? '').trim().toLowerCase();
  if (!status) throw new Error('Completion status is required.');
  if (!/^[a-z][a-z0-9_-]*$/.test(status)) {
    throw new Error(`Invalid completion status '${value}'.`);
  }
  return status;
}

function normalizeSummary(value) {
  const summary = String(value ?? '').trim();
  if (!summary) throw new Error('Completion summary is required.');
  return summary;
}

function allowlistedProjects(env) {
  const configured = String(env?.[COMPLETION_REGISTRATION_ALLOWLIST] || '').trim();
  const values = configured ? configured.split(',') : DEFAULT_COMPLETION_REGISTRATION_PROJECTS;
  return new Set(values.map((value) => String(value).trim().toLowerCase()).filter(Boolean));
}

export function completionRegistrationFeatureState(project, { env = process.env } = {}) {
  const normalizedProject = String(project || '').trim().toLowerCase();
  const enabled = /^(?:1|true|yes|on)$/i.test(String(env?.[COMPLETION_REGISTRATION_FLAG] || '').trim());
  const allowlist = allowlistedProjects(env);
  return {
    enabled,
    allowed: enabled && (allowlist.has('*') || allowlist.has(normalizedProject)),
    project: normalizedProject,
    allowlist: [...allowlist].sort(),
  };
}

function requireFeature(project, options = {}) {
  if (options.featureOverride === true) return;
  const state = completionRegistrationFeatureState(project, options);
  if (!state.enabled) {
    throw new Error(`Completion registration is disabled. Set ${COMPLETION_REGISTRATION_FLAG}=1 to enable it.`);
  }
  if (!state.allowed) {
    throw new Error(`Completion registration is not allowlisted for '${project}'. Allowed projects: ${state.allowlist.join(', ') || '(none)'}.`);
  }
}

export function ensureCompletionRegistrationSchema(db) {
  ensureCompletionProjectionIncrementalSchema(db);
  ensureGitImportEntrySchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS completion_registrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL,
      prompt_label TEXT NOT NULL,
      requested_prompt_label TEXT NOT NULL,
      queue_row_id INTEGER,
      commit_hash TEXT,
      resolved_state TEXT,
      publish_evidence TEXT,
      status TEXT NOT NULL,
      summary TEXT NOT NULL,
      notes TEXT,
      source TEXT NOT NULL,
      identity_key TEXT NOT NULL UNIQUE,
      collision_reason TEXT,
      collides_with TEXT,
      has_collision INTEGER NOT NULL DEFAULT 0,
      effective_at TEXT,
      superseded_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_completion_registrations_project_queue
      ON completion_registrations(project, queue_row_id)
      WHERE queue_row_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_completion_registrations_project_label
      ON completion_registrations(project, prompt_label);
    CREATE INDEX IF NOT EXISTS idx_completion_registrations_project_commit
      ON completion_registrations(project, commit_hash)
      WHERE commit_hash IS NOT NULL;
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(completion_registrations)').all().map((column) => column.name));
  if (!columns.has('effective_at')) db.exec('ALTER TABLE completion_registrations ADD COLUMN effective_at TEXT');
  if (!columns.has('superseded_by')) db.exec('ALTER TABLE completion_registrations ADD COLUMN superseded_by INTEGER');
  if (!columns.has('resolved_state')) db.exec('ALTER TABLE completion_registrations ADD COLUMN resolved_state TEXT');
  if (!columns.has('publish_evidence')) db.exec('ALTER TABLE completion_registrations ADD COLUMN publish_evidence TEXT');
}

function hasCompletionRegistrationSchema(db) {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'completion_registrations'`).get();
}

function sqlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function databaseIdentity(db, backupDir) {
  return `${String(db?.name || ':memory:')}|${String(backupDir || '')}`;
}

function completionBackupReady(db, backupDir) {
  return typeof backupByDatabase.get(databaseIdentity(db, backupDir)) === 'string';
}

export function ensureCompletionMutationBackupOffThread(db, { backupDir = null } = {}) {
  const key = databaseIdentity(db, backupDir);
  const existing = backupByDatabase.get(key);
  if (existing) return Promise.resolve(existing);
  const path = String(db?.name || '').trim();
  if (!path || path === ':memory:') return Promise.reject(new Error('Refusing completion mutation: queue.db backup requires a file-backed database.'));
  const pending = verifyDatabaseBackupInWorker(path, { operation: 'completion-backup', backupDir }).then(backupPath => {
    if (!backupPath) throw new Error('Refusing completion mutation: queue.db backup failed verification in worker.');
    backupByDatabase.set(key, backupPath);
    return backupPath;
  }).catch(error => {
    if (backupByDatabase.get(key) === pending) backupByDatabase.delete(key);
    throw error;
  });
  backupByDatabase.set(key, pending);
  return pending;
}

export function ensureCompletionMutationBackup(db, { backupDir = null, now = new Date() } = {}) {
  const dbPath = String(db?.name || '').trim();
  if (!dbPath || dbPath === ':memory:') {
    throw new Error('Refusing completion mutation: queue.db backup requires a file-backed database.');
  }
  const key = databaseIdentity(db, backupDir);
  if (backupByDatabase.has(key)) return backupByDatabase.get(key);

  const targetDir = backupDir || join(dirname(dbPath), 'backups');
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('.', '-');
  const backupPath = join(targetDir, `queue.db.completion-${stamp}.bak`);

  try {
    mkdirSync(targetDir, { recursive: true });
    db.exec(`VACUUM INTO ${sqlQuote(backupPath)}`);
    const verify = getDatabase(backupPath, { readonly: true, fileMustExist: true });
    try {
      const checks = verify.pragma('quick_check');
      const readable = Array.isArray(checks) && checks.length > 0
        && checks.every((row) => String(row.quick_check || Object.values(row)[0] || '').toLowerCase() === 'ok');
      if (!readable) throw new Error(`SQLite quick_check failed: ${JSON.stringify(checks)}`);
      const integrity = verify.pragma('integrity_check');
      const intact = Array.isArray(integrity) && integrity.length > 0
        && integrity.every((row) => String(row.integrity_check || Object.values(row)[0] || '').toLowerCase() === 'ok');
      if (!intact) throw new Error(`SQLite integrity_check failed: ${JSON.stringify(integrity)}`);
      verify.prepare('SELECT name FROM sqlite_master LIMIT 1').get();
    } finally {
      verify.close();
    }
    pruneCompletionMutationBackups(targetDir);
  } catch (error) {
    throw new Error(`Refusing completion mutation: queue.db backup failed verification (${error.message}).`);
  }

  backupByDatabase.set(key, backupPath);
  return backupPath;
}

export function resetCompletionBackupGuardForTests() {
  backupByDatabase.clear();
}

function runCompletionRegistrationGit(args, projectPath, options = {}) {
  return runGitInWorker(projectPath, args, {
    encoding: 'utf8',
    timeout: Math.max(100, Number(options.timeoutMs || options.timeout) || 30_000),
    maxBuffer: Number(options.maxBuffer) || 32 * 1024 * 1024,
    label: String(options.label || 'completion-registration-evidence'),
  });
}

async function runGitText(projectPath, args, {
  runGit = runCompletionRegistrationGit,
  timeoutMs = 30_000,
  label = 'completion-registration-evidence',
} = {}) {
  const result = await runGit(args, projectPath, { timeoutMs, timeout: timeoutMs, label });
  if (result.error || result.status !== 0) {
    const detail = String(result.stderr || result.error?.message || '').trim();
    throw new Error(`Git command failed in '${projectPath}': git ${args.join(' ')}${detail ? ` (${detail})` : ''}`);
  }
  return String(result.stdout || '');
}

export async function inspectCompletionCommit(projectPath, commitHash, { runGit = runCompletionRegistrationGit } = {}) {
  const requested = String(commitHash || '').trim();
  if (!requested) throw new Error('Commit hash is required for shipped completions.');
  if (!/^[0-9a-f]{7,64}$/i.test(requested)) throw new Error(`Invalid commit hash '${commitHash}'.`);
  const output = await runGitText(
    projectPath,
    ['show', '-s', '--format=%H%x00%s%x00%aI', `${requested}^{commit}`],
    { runGit, label: 'completion-registration-commit' },
  );
  const [rawHash, subject = '', rawAuthorAt = ''] = output.replace(/\r?\n$/, '').split('\0');
  const fullHash = String(rawHash || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/i.test(fullHash)) {
    throw new Error(`Git returned an invalid commit identity for '${commitHash}'.`);
  }
  const authorAt = String(rawAuthorAt || '').trim() || null;
  return { hash: fullHash, subject, author_at: authorAt, promptLabel: parsePromptNumber(subject) };
}

// The pull-request number a GitHub merge commit names: "Merge pull request #N
// from owner/branch" (merge) or "Title (#N)" (squash/rebase merge). These #N
// are PR numbers, never prompt numbers.
export function pullRequestNumberFromSubject(subject) {
  const line = String(subject || '').split(/\r?\n/)[0].trim();
  const merge = line.match(/^Merge pull request #(\d+)\b/i);
  if (merge) return Number(merge[1]);
  const squash = line.match(/\(#(\d+)\)\s*$/);
  return squash ? Number(squash[1]) : null;
}

export function isPullRequestMergeSubject(subject) {
  return /^Merge pull request #\d+\b/i.test(String(subject || '').split(/\r?\n/)[0].trim());
}

function normalizePullRequestNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(String(value).trim().replace(/^#/, ''));
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`Invalid pull request number '${value}'.`);
  return number;
}

// A fix that only has a PR is evidenced by the PR's merge commit, not by a
// prompt tag in a commit subject. Checked before a prompt number is assigned,
// so a wrong commit never consumes one.
export async function verifyPullRequestCommit(projectPath, commitHash, prNumber, { runGit = runCompletionRegistrationGit } = {}) {
  const pr = normalizePullRequestNumber(prNumber);
  if (pr == null) throw new Error('A pull request number is required.');
  if (!commitHash) throw new Error(`pr_number needs commit_hash: the merge commit of PR #${pr}.`);
  const commit = await inspectCompletionCommit(projectPath, commitHash, { runGit });
  const named = pullRequestNumberFromSubject(commit.subject);
  if (named !== pr) {
    throw new Error(`Commit ${commit.hash} is not the merge of PR #${pr}: subject '${commit.subject}'${named ? ` names PR #${named}` : ' names no pull request'}.`);
  }
  return { commit, prNumber: pr };
}

async function readSharedPromptEvidenceFailClosed(projectConfig, {
  runGit = runCompletionRegistrationGit,
} = {}) {
  return readRepoSharedPromptEvidenceAsync(projectConfig, {
    readGitHistory: async (projectRoot, ref) => {
      const result = await runGit(
        ['log', ref, '--no-merges', '--format=%H%x1f%s'],
        projectRoot,
        {
          timeoutMs: 30_000,
          timeout: 30_000,
          maxBuffer: 32 * 1024 * 1024,
          label: 'completion-registration-shared-history',
        },
      );
      if (result?.status === 0) return String(result.stdout || '');
      const detail = String(result?.stderr || result?.error?.message || `git exited ${result?.status}`).trim();
      if (/does not have any commits yet|unknown revision|bad revision|not a git repository/i.test(detail)) return '';
      throw new Error(`Shared prompt-number Git evidence is unavailable for '${projectRoot}' (${detail || 'unknown Git failure'}).`);
    },
  });
}

function assertShippedEvidence({ status, commit, publishResolution, projectConfig }) {
  if (status !== 'shipped') return;
  if (!commit || publishResolution?.local?.exists !== true || publishResolution?.local?.reachableFromHead !== true) {
    throw new Error('Shipped completion verification failed: the attributed commit is not reachable from the project canonical truth ref.');
  }
  if (upstreamPushRequired(projectConfig) && publishResolution?.state !== PUBLISH_STATES.SHIPPED) {
    throw new Error(`Shipped completion verification failed: upstream reachability is ${publishResolution?.state || 'unknown'}, not ${PUBLISH_STATES.SHIPPED}.`);
  }
}

function completionIdentity(project, { queueRowId = null, commitHash = null, requestedPromptLabel }) {
  if (queueRowId != null) return `${project}:queue:${queueRowId}`;
  return `${project}:commit:${String(commitHash || 'none').toLowerCase()}:prompt:${requestedPromptLabel}`;
}

function rowsForCollision(db, project, requestedPromptLabel, { queueRowId = null, commitHash = null } = {}) {
  const registrations = db.prepare(`
    SELECT id, prompt_label, requested_prompt_label, queue_row_id, commit_hash, identity_key, source
      FROM completion_registrations
     WHERE project = ? AND prompt_label = ?
  `).all(project, requestedPromptLabel).filter((row) => {
    if (queueRowId != null && Number(row.queue_row_id) === Number(queueRowId)) return false;
    return !(commitHash && String(row.commit_hash || '').toLowerCase() === String(commitHash).toLowerCase());
  }).map((row) => ({ ...row, evidence_type: 'registration' }));

  const prompts = db.prepare(`
    SELECT id, prompt_number, reported_commit_hash, commit_verified_hash, status
      FROM prompts
     WHERE project = ? AND lower(prompt_number) = ?
       AND status NOT IN ('cancelled', 'superseded')
  `).all(project, requestedPromptLabel).filter((row) => {
    if (queueRowId != null && Number(row.id) === Number(queueRowId)) return false;
    const rowHash = String(row.commit_verified_hash || row.reported_commit_hash || '').toLowerCase();
    return !(commitHash && rowHash && rowHash === String(commitHash).toLowerCase());
  }).map((row) => ({ ...row, evidence_type: 'queue-row', queue_row_id: row.id }));
  return [...registrations, ...prompts];
}

function allTakenLabels(db, project, base, sharedHistory = null) {
  const prefix = `${base}%`;
  const rows = db.prepare(`
    SELECT prompt_label AS label FROM completion_registrations WHERE project = ? AND prompt_label LIKE ?
    UNION
    SELECT lower(prompt_number) AS label FROM prompts WHERE project = ? AND lower(prompt_number) LIKE ?
  `).all(project, prefix, project, prefix);
  const taken = new Set(rows.map((row) => String(row.label || '').trim().toLowerCase()).filter(Boolean));
  for (const label of sharedHistory?.labels || []) {
    const parsed = parsePromptNumberLabel(String(label || '').toLowerCase());
    if (parsed?.base === base) taken.add(`${parsed.base}${parsed.suffix}`);
  }
  return taken;
}

function sharedRowsForCollision(sharedHistory, requestedPromptLabel, { queueRowId = null, commitHash = null } = {}) {
  return (sharedHistory?.observations || []).filter((observation) => {
    if (String(observation.label || '').toLowerCase() !== requestedPromptLabel) return false;
    if (queueRowId != null && observation.queue_row_id != null
        && Number(observation.queue_row_id) === Number(queueRowId)) return false;
    return !(commitHash && commitMatchesRef(commitHash, observation.commit_hash));
  }).map((observation) => ({
    prompt_label: observation.label,
    commit_hash: observation.commit_hash || null,
    queue_row_id: observation.queue_row_id || null,
    summary: observation.summary || null,
    source: (observation.sources || []).join('+') || 'shared-history',
    evidence_type: 'shared-history',
  }));
}

function existingRegistration(db, project, identityKey) {
  return db.prepare(`SELECT * FROM completion_registrations WHERE project = ? AND identity_key = ?`).get(project, identityKey) || null;
}

function decisionLogger(logFn, decision) {
  if (typeof logFn === 'function') logFn(decision);
  else console.log(`[completion-registration] ${JSON.stringify(decision)}`);
}

function planRegistration({ db, project, requestedPromptLabel, queueRowId = null, commitHash = null, reservedLabels = null, sharedHistory = null }) {
  const collisions = [
    ...rowsForCollision(db, project, requestedPromptLabel, { queueRowId, commitHash }),
    ...sharedRowsForCollision(sharedHistory, requestedPromptLabel, { queueRowId, commitHash }),
  ];
  const reservedCollision = reservedLabels?.has(requestedPromptLabel) === true;
  let promptLabel = requestedPromptLabel;
  let collisionReason = null;
  if (collisions.length > 0 || reservedCollision) {
    const base = parsePromptNumberLabel(requestedPromptLabel).base;
    const taken = allTakenLabels(db, project, base, sharedHistory);
    for (const label of reservedLabels || []) taken.add(label);
    taken.add(String(base));
    promptLabel = choosePromptNumberSuffix(base, taken);
    collisionReason = `Requested #${requestedPromptLabel} is occupied by different evidence; assigned #${promptLabel}.`;
  }
  return { promptLabel, collisions, collisionReason };
}

export async function registerCompletionRecord({
  db,
  project,
  projectPath,
  promptLabel,
  status,
  summary,
  commitHash = null,
  prNumber = null,
  queueRowId = null,
  launchAttemptId = null,
  runToken = null,
  reportText = null,
  notes = null,
  source = 'mcp',
  apply = true,
  env = process.env,
  featureOverride = false,
  backupDir = null,
  logFn = null,
  projectConfig = {},
  runGit = runCompletionRegistrationGit,
  inspectPublishState = inspectCommitPublishState,
  readSharedPromptEvidence = readSharedPromptEvidenceFailClosed,
} = {}) {
  if (Number.isSafeInteger(Number(queueRowId)) && Number(queueRowId) > 0) {
    const getRow = id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    const row = getRow(Number(queueRowId));
    if (row && ['launching', 'running', 'awaiting_input'].includes(row.status)) {
      if (!reportDeliveryFromRow(row)) return { accepted: false, reason: 'run-has-no-delivery-contract' };
      return deliverRunReport({ queueRowId: Number(queueRowId), launchAttemptId, runToken,
        project: String(project || '').trim().toLowerCase(), source, text: reportText },
      { getRow, publish: apply, log: logFn || (() => {}) });
    }
  }
  requireFeature(project, { env, featureOverride });
  const normalizedProject = String(project || '').trim().toLowerCase();
  if (!normalizedProject) throw new Error('Project is required.');
  if (!hasCompletionRegistrationSchema(db)) {
    throw new Error('Completion registration schema is not initialized. Start Orbit before registering a completion.');
  }
  const requestedPromptLabel = normalizeLabel(promptLabel);
  const normalizedStatus = normalizeStatus(status);
  const normalizedSummary = normalizeSummary(summary);
  const normalizedQueueRowId = queueRowId == null || queueRowId === '' ? null : Number(queueRowId);
  if (normalizedQueueRowId != null && (!Number.isInteger(normalizedQueueRowId) || normalizedQueueRowId < 1)) {
    throw new Error(`Invalid queue row id '${queueRowId}'.`);
  }

  // Collect collision evidence first. Commit and publication reachability are
  // deliberately the final awaited phase so an external branch movement while
  // shared history is loading cannot leave a shipped registration based on an
  // earlier, now-stale reachability result.
  // The caller (an agent's MCP call, bounded at 90 s) is waiting on every one
  // of these sequential Git calls, so they take the interactive lane. In the
  // default lane each call paid the full queue wait: on 2026-11-27 23:57-00:07
  // default-lane jobs waited 30-33 s each behind a 17-30 job backlog, and #8592's
  // registration timed out twice before it was finally inserted at 00:06:31.
  // Only this evidence phase is scoped; projection work scheduled afterwards
  // keeps its own lane.
  const normalizedPrNumber = normalizePullRequestNumber(prNumber);
  const { sharedHistory, commit, publishResolution } = await runWithGitLane(
    REGISTRATION_GIT_LANE,
    async () => {
      const history = await readSharedPromptEvidence(
        { ...projectConfig, path: projectConfig.path || projectPath },
        { runGit },
      );
      let attributed = null;
      if (normalizedPrNumber != null) {
        // PR-only fix: the PR's merge commit is the evidence; its subject carries
        // the PR number, so the prompt-tag rule does not apply.
        ({ commit: attributed } = await verifyPullRequestCommit(projectPath, commitHash, normalizedPrNumber, { runGit }));
      } else if (commitHash || normalizedStatus === 'shipped') {
        attributed = await inspectCompletionCommit(projectPath, commitHash, { runGit });
        if (attributed.promptLabel !== requestedPromptLabel) {
          throw new Error(`Commit subject tag mismatch: requested #${requestedPromptLabel}, commit ${attributed.hash} subject '${attributed.subject}' tags #${attributed.promptLabel || '(none)'}. If this fix only has a pull request, pass pr_number with its merge commit.`);
        }
      }
      const resolution = attributed
        ? await inspectPublishState({
          cwd: projectPath,
          commit: attributed.hash,
          project: projectConfig,
          runGit,
          forceRefresh: normalizedStatus === 'shipped',
        })
        : null;
      return { sharedHistory: history, commit: attributed, publishResolution: resolution };
    },
  );
  const prNote = normalizedPrNumber != null ? `PR #${normalizedPrNumber}` : null;
  const effectiveNotes = prNote
    ? [prNote, notes == null ? '' : String(notes).trim()].filter(Boolean).join(' — ')
    : notes;
  assertShippedEvidence({
    status: normalizedStatus,
    commit,
    publishResolution,
    projectConfig,
  });

  // All subprocess-backed evidence is now complete. The remaining path is one
  // uninterrupted synchronous DB decision/transaction, so neither another JS
  // turn nor slow Git can interleave before the durable registration.
  const identityKey = completionIdentity(normalizedProject, {
    queueRowId: normalizedQueueRowId,
    commitHash: commit?.hash || null,
    requestedPromptLabel,
  });
  const prior = existingRegistration(db, normalizedProject, identityKey);
  if (prior) {
    // Updating report detail is not permission to erase negative implementation
    // evidence. A different outcome needs the explicit supersession authority.
    if (normalizedStatus !== prior.status) {
      throw new Error(`Registration #${prior.prompt_label} already reports ${prior.status}; changing status requires explicit supersession.`);
    }
    const nextState = publishResolution?.state || prior.resolved_state || null;
    const nextNotes = effectiveNotes == null ? prior.notes : String(effectiveNotes).trim() || null;
    const reportChanged = normalizedSummary !== prior.summary || nextNotes !== prior.notes;
    const changed = reportChanged || Boolean(publishResolution && nextState !== prior.resolved_state);
    if (changed && !apply) {
      const decision = { action: 'propose-reconcile', reason: 'publish-state-changed', identity_key: identityKey, previous_state: prior.resolved_state || null, resolved_state: nextState };
      decisionLogger(logFn, decision);
      return { ...decision, applied: false, backupPath: null };
    }
    if (changed && apply) {
      if (!completionBackupReady(db, backupDir)) {
        await ensureCompletionMutationBackupOffThread(db, { backupDir });
        // Backup yields. Re-read collision and publication evidence before the
        // final synchronous decision; another caller may have registered meanwhile.
        return registerCompletionRecord(arguments[0]);
      }
      const backupPath = ensureCompletionMutationBackup(db, { backupDir });
      return db.transaction(() => {
        db.prepare(`
          UPDATE completion_registrations
             SET resolved_state = ?, publish_evidence = ?, summary = ?, notes = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ?
        `).run(nextState, publishResolution ? JSON.stringify(publishResolution) : prior.publish_evidence, normalizedSummary, nextNotes, prior.id);
        const registration = existingRegistration(db, normalizedProject, identityKey);
        const decision = { action: 'reconciled', reason: reportChanged ? 'report-updated' : 'publish-state-changed', identity_key: identityKey, previous_state: prior.resolved_state || null, resolved_state: nextState, registration };
        decisionLogger(logFn, decision);
        return registrationProjectionRequest(db, { ...decision, applied: true, backupPath });
      }).immediate();
    }
    const decision = { action: 'noop', reason: 'identity-already-registered', identity_key: identityKey, registration: prior };
    decisionLogger(logFn, decision);
    return apply ? registrationProjectionRequest(db, { ...decision, applied: false, backupPath: null }) : { ...decision, applied: false, backupPath: null };
  }

  const allocation = planRegistration({
    db,
    project: normalizedProject,
    requestedPromptLabel,
    queueRowId: normalizedQueueRowId,
    commitHash: commit?.hash || null,
    sharedHistory,
  });
  const { promptLabel: assignedPromptLabel, collisions, collisionReason } = allocation;

  const proposal = {
    action: 'insert',
    identity_key: identityKey,
    project: normalizedProject,
    prompt_label: assignedPromptLabel,
    requested_prompt_label: requestedPromptLabel,
    queue_row_id: normalizedQueueRowId,
    commit_hash: commit?.hash || null,
    resolved_state: publishResolution?.state || null,
    publish_evidence: publishResolution ? JSON.stringify(publishResolution) : null,
    status: normalizedStatus,
    summary: normalizedSummary,
    notes: effectiveNotes == null ? null : String(effectiveNotes).trim() || null,
    source: String(source || 'mcp'),
    collision_reason: collisionReason,
    collides_with: collisions,
    has_collision: Boolean(collisionReason),
    collision_policy: collisionReason ? COMPLETION_COLLISION_POLICY.newly_observed_shared_evidence : null,
    effective_at: commit?.author_at || null,
  };
  if (!apply) {
    decisionLogger(logFn, { ...proposal, action: 'propose' });
    return { action: 'propose', proposal, applied: false, backupPath: null };
  }

  if (!completionBackupReady(db, backupDir)) {
    await ensureCompletionMutationBackupOffThread(db, { backupDir });
    return registerCompletionRecord(arguments[0]);
  }
  const backupPath = ensureCompletionMutationBackup(db, { backupDir });
  const tx = db.transaction(() => {
    if (collisions.length > 0) {
      db.prepare(`
        UPDATE completion_registrations
           SET has_collision = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE project = ? AND prompt_label = ?
      `).run(normalizedProject, requestedPromptLabel);
    }
    const info = db.prepare(`
      INSERT INTO completion_registrations
        (project, prompt_label, requested_prompt_label, queue_row_id, commit_hash,
         resolved_state, publish_evidence, status, summary, notes, source, identity_key, collision_reason, collides_with, has_collision, effective_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      normalizedProject,
      assignedPromptLabel,
      requestedPromptLabel,
      normalizedQueueRowId,
      commit?.hash || null,
      proposal.resolved_state,
      proposal.publish_evidence,
      normalizedStatus,
      normalizedSummary,
      proposal.notes,
      proposal.source,
      identityKey,
      collisionReason,
      collisions.length ? JSON.stringify(collisions) : null,
      collisionReason ? 1 : 0,
      proposal.effective_at,
    );
    return registrationProjectionRequest(db, { registration: db.prepare('SELECT * FROM completion_registrations WHERE id = ?').get(info.lastInsertRowid) });
  });
  const saved = tx.immediate();
  const registration = saved.registration;
  const decision = {
    action: 'inserted',
    identity_key: identityKey,
    registration,
    backup_path: backupPath,
    collision_policy: proposal.collision_policy,
  };
  decisionLogger(logFn, decision);
  return { ...decision, applied: true, backupPath, reportSaved: saved.reportSaved, projection: saved.projection };
}

// The same durable journal and snapshot descriptor used by the projection
// scheduler. Identical retries also repair a prior saved-but-unprojected report.
function registrationProjectionRequest(db, result) {
  const registration = result.registration;
  if (registration.superseded_by != null) {
    return { ...result, reportSaved: true, projection: { state: 'superseded', logsCurrent: false } };
  }
  const descriptor = { project: registration.project, snapshotRefresh: true,
    reason: 'completion-registration', source: 'completion-registration' };
  const generation = journalCompletionProjectionInvalidation(db, descriptor);
  const lastPass = db.prepare('SELECT last_pass_json FROM completion_projection_state WHERE project=?').get(registration.project);
  let lastError = null;
  try { lastError = JSON.parse(lastPass?.last_pass_json || 'null')?.error || null; } catch { /* no previous pass */ }
  return { ...result, reportSaved: true, projection: { state: 'pending', logsCurrent: false,
    generation, scheduled: false, error: lastError,
    recovery: 'Retry orbit_register_completion with the same identity; inspect completion projection diagnostics if the error persists.' } };
}

async function scanTaggedCommits(projectPath, {
  since = null,
  allHistory = false,
  runGit = runCompletionRegistrationGit,
} = {}) {
  // Reconciliation is a recent-history repair operation.  Do not silently turn
  // it into a full backfill when the queue has no usable time bound.
  if (!allHistory && !since) return [];
  const args = ['log', '--format=%H%x1f%aI%x1f%s%x1e'];
  if (!allHistory && since) args.push(`--since=${since}`);
  const output = await runGitText(projectPath, args, { runGit, label: 'completion-registration-reconcile-history' });
  return output.split('\x1e').map((record) => record.trim()).filter(Boolean).map((record) => {
    const [hash, authorAt, ...subjectParts] = record.split('\x1f');
    const subject = subjectParts.join('\x1f').trim();
    return {
      hash: String(hash || '').trim().toLowerCase(),
      author_at: String(authorAt || '').trim() || null,
      subject,
      prompt_label: parsePromptNumber(subject),
    };
  }).filter((commit) => commit.hash && commit.prompt_label && !isChoreCommit(commit.subject)
    // "Merge pull request #93" names a PR, not prompt #93.
    && !isPullRequestMergeSubject(commit.subject));
}

function queueHistoryBound(db, project) {
  const columns = new Set(db.prepare('PRAGMA table_info(prompts)').all().map((column) => column.name));
  const candidates = ['created_at', 'started_at', 'completed_at', 'updated_at'].filter((column) => columns.has(column));
  if (!candidates.length) return null;
  // created_at is the queue-row boundary.  Legacy started_at values include
  // sentinel zeroes, which JavaScript reads as 1970 and would accidentally
  // re-enable a full-history scan.  Only fall back when this DB lacks a usable
  // created_at column entirely.
  for (const column of candidates) {
    const values = db.prepare(`SELECT ${column} AS value FROM prompts WHERE project = ?`).all(project).map((row) => row.value);
    const dates = values.map((value) => new Date(value)).filter((value) => !Number.isNaN(value.valueOf()));
    if (dates.length) return new Date(Math.min(...dates.map((value) => value.valueOf()))).toISOString();
  }
  return null;
}

function terminalQueueRows(db, project) {
  const placeholders = TERMINAL_QUEUE_STATUSES.map(() => '?').join(',');
  return db.prepare(`
    SELECT id, project, lower(prompt_number) AS prompt_label, status,
           lower(COALESCE(commit_verified_hash, reported_commit_hash, '')) AS commit_hash,
           report_summary, error
      FROM prompts
     WHERE project = ? AND prompt_number IS NOT NULL AND trim(prompt_number) <> ''
       AND status IN (${placeholders})
     ORDER BY id ASC
  `).all(project, ...TERMINAL_QUEUE_STATUSES);
}

function commitMatchesRef(commitHash, candidate) {
  const a = String(commitHash || '').toLowerCase();
  const b = String(candidate || '').toLowerCase();
  return !!a && !!b && (a === b || a.startsWith(b) || b.startsWith(a));
}

export async function reconcileCompletionHistory({
  db,
  project,
  projectPath,
  apply = false,
  env = process.env,
  featureOverride = false,
  backupDir = null,
  logFn = null,
  since = null,
  allHistory = false,
  projectConfig = {},
  runGit = runCompletionRegistrationGit,
  inspectPublishState = inspectCommitPublishState,
  readSharedPromptEvidence = readSharedPromptEvidenceFailClosed,
} = {}) {
  requireFeature(project, { env, featureOverride });
  const normalizedProject = String(project || '').trim().toLowerCase();
  const oldestQueueRowAt = queueHistoryBound(db, normalizedProject);
  const effectiveSince = since || (allHistory ? null : oldestQueueRowAt);
  const commits = await scanTaggedCommits(projectPath, { since: effectiveSince, allHistory, runGit });
  const sharedHistory = await readSharedPromptEvidence(
    { ...projectConfig, path: projectConfig.path || projectPath },
    { runGit },
  );
  const rows = terminalQueueRows(db, normalizedProject);
  const registrations = hasCompletionRegistrationSchema(db)
    ? db.prepare('SELECT * FROM completion_registrations WHERE project = ? ORDER BY id ASC').all(normalizedProject)
    : [];
  const decisions = [];
  const matchedRowIds = new Set();
  let reconciliationBackupPath = null;

  const record = (decision) => {
    decisions.push(decision);
    decisionLogger(logFn, decision);
  };

  const proposals = [];
  const reservedLabels = new Set();
  for (const commit of commits) {
    // A historical row can be complete even when the runner failed before it
    // persisted the row-id/hash linkage.  The prompt label is the shared,
    // subject-derived identity in that case; only use it when it identifies a
    // single completed row so duplicate labels cannot be guessed.
    const hashLinkedRow = rows.find((candidate) => candidate.prompt_label === commit.prompt_label && commitMatchesRef(commit.hash, candidate.commit_hash));
    const labelRows = rows.filter((candidate) => candidate.prompt_label === commit.prompt_label && candidate.status === 'completed');
    const row = hashLinkedRow || (labelRows.length === 1 ? labelRows[0] : null);
    const registration = registrations.find((candidate) => {
      if (candidate.queue_row_id != null && row && Number(candidate.queue_row_id) === Number(row.id)) return true;
      return candidate.requested_prompt_label === commit.prompt_label && commitMatchesRef(commit.hash, candidate.commit_hash);
    });
    if (row) matchedRowIds.add(Number(row.id));
    if (row || registration) {
      const publishResolution = await inspectPublishState({
        cwd: projectPath,
        commit: commit.hash,
        project: projectConfig,
        runGit,
      });
      if (registration && registration.resolved_state !== publishResolution.state && apply) {
        if (!completionBackupReady(db, backupDir)) {
          await ensureCompletionMutationBackupOffThread(db, { backupDir });
          return reconcileCompletionHistory(arguments[0]);
        }
        reconciliationBackupPath ||= ensureCompletionMutationBackup(db, { backupDir });
        db.prepare(`
          UPDATE completion_registrations
             SET resolved_state = ?, publish_evidence = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ?
        `).run(publishResolution.state, JSON.stringify(publishResolution), registration.id);
      }
      record({
        classification: 'matched',
        identity_key: row ? `${normalizedProject}:queue:${row.id}` : registration.identity_key,
        project: normalizedProject,
        prompt_label: commit.prompt_label,
        commit_hash: commit.hash,
        queue_row_id: row?.id || registration?.queue_row_id || null,
        resolved_state: publishResolution.state,
        publish_evidence: publishResolution,
        previous_state: registration?.resolved_state || null,
        reconciled: Boolean(registration && registration.resolved_state !== publishResolution.state && apply),
      });
      continue;
    }
    const identityKey = completionIdentity(normalizedProject, { commitHash: commit.hash, requestedPromptLabel: commit.prompt_label });
    const allocation = planRegistration({
      db,
      project: normalizedProject,
      requestedPromptLabel: commit.prompt_label,
      commitHash: commit.hash,
      reservedLabels,
      sharedHistory,
    });
    const proposal = {
      classification: 'commit-without-row',
      identity_key: identityKey,
      project: normalizedProject,
      prompt_label: allocation.promptLabel,
      requested_prompt_label: commit.prompt_label,
      commit_hash: commit.hash,
      subject: commit.subject,
      effective_at: commit.author_at,
      collision_reason: allocation.collisionReason,
      collides_with: allocation.collisions,
    };
    proposals.push(proposal);
    reservedLabels.add(allocation.promptLabel);
    record(proposal);
  }

  for (const row of rows) {
    if (matchedRowIds.has(Number(row.id))) continue;
    const registration = registrations.find((candidate) => Number(candidate.queue_row_id) === Number(row.id));
    if (registration) {
      record({
        classification: 'matched',
        identity_key: registration.identity_key,
        project: normalizedProject,
        prompt_label: registration.prompt_label,
        queue_row_id: row.id,
        commit_hash: registration.commit_hash || null,
      });
      continue;
    }
    record({
      classification: 'row-without-commit',
      identity_key: `${normalizedProject}:queue:${row.id}`,
      project: normalizedProject,
      prompt_label: row.prompt_label,
      queue_row_id: row.id,
      status: row.status,
    });
  }

  const applied = [];
  if (apply && proposals.length > 0) {
    for (const proposal of proposals) {
      const result = await registerCompletionRecord({
        db,
        project: normalizedProject,
        projectPath,
        promptLabel: proposal.requested_prompt_label,
        status: 'shipped',
        summary: proposal.subject,
        commitHash: proposal.commit_hash,
        source: 'git-reconciler',
        apply: true,
        env,
        featureOverride,
        backupDir,
        logFn,
        projectConfig,
        runGit,
        inspectPublishState,
        readSharedPromptEvidence: async () => sharedHistory,
      });
      applied.push(result);
    }
  }

  return {
    schema_version: 2,
    mode: apply ? 'apply' : 'dry-run',
    project: normalizedProject,
    date_range: {
      source: allHistory ? 'all-history' : (since ? 'explicit-since' : 'oldest-queue-row'),
      since: effectiveSince,
      until: commits[0]?.author_at || null,
      oldest_queue_row_at: oldestQueueRowAt,
    },
    classification_counts: {
      matched: decisions.filter((item) => item.classification === 'matched').length,
      commit_without_row: proposals.filter((item) => item.classification === 'commit-without-row').length,
      row_without_commit: decisions.filter((item) => item.classification === 'row-without-commit').length,
    },
    proposals: {
      commit_without_row: proposals.filter((item) => item.classification === 'commit-without-row'),
      row_without_commit: decisions.filter((item) => item.classification === 'row-without-commit'),
    },
    // Retained for callers introduced with schema v1; use `proposals` for the
    // grouped v2 shape.
    proposed_changes: proposals,
    proposal_count: proposals.length,
    applied_count: applied.filter((item) => item.applied).length + decisions.filter((item) => item.reconciled).length,
    backup_path: applied.find((item) => item.backupPath)?.backupPath || reconciliationBackupPath || null,
    classifications: {
      matched: decisions.filter((item) => item.classification === 'matched'),
      commit_without_row: decisions.filter((item) => item.classification === 'commit-without-row'),
      row_without_commit: decisions.filter((item) => item.classification === 'row-without-commit'),
    },
    decisions,
  };
}

// Repairs registrations made by the initial git backfill.  This is deliberately
// separate from discovery: it only changes rows with explicit reconciler provenance.
export async function repairGitReconcilerRegistrations({
  db,
  project,
  projectPath,
  apply = false,
  backupDir = null,
  logFn = null,
  projectConfig = {},
  runGit = runCompletionRegistrationGit,
  readSharedPromptEvidence = readSharedPromptEvidenceFailClosed,
} = {}) {
  const normalizedProject = String(project || '').trim().toLowerCase();
  const rows = db.prepare(`SELECT * FROM completion_registrations WHERE project = ? AND source = 'git-reconciler' ORDER BY id ASC`).all(normalizedProject);
  const localTaken = new Set(db.prepare(`
    SELECT prompt_label AS label FROM completion_registrations WHERE project = ? AND (source <> 'git-reconciler' OR source IS NULL)
    UNION SELECT lower(prompt_number) AS label FROM prompts WHERE project = ? AND status NOT IN ('cancelled', 'superseded')
  `).all(normalizedProject, normalizedProject).map((row) => String(row.label || '').toLowerCase()).filter(Boolean));
  const sharedHistory = await readSharedPromptEvidence(
    { ...projectConfig, path: projectConfig.path || projectPath },
    { runGit },
  );
  const taken = new Set([...localTaken, ...(sharedHistory.labels || [])]);
  const changes = [];
  const noteMerges = [];

  for (const row of rows) {
    if (!row.commit_hash) continue;
    const commit = await inspectCompletionCommit(projectPath, row.commit_hash, { runGit });
    const desired = normalizeLabel(commit.promptLabel);
    let assigned = desired;
    const sharedCollisions = sharedRowsForCollision(sharedHistory, desired, { commitHash: commit.hash });
    if (localTaken.has(desired) || sharedCollisions.length > 0) {
      const base = parsePromptNumberLabel(desired).base;
      taken.add(String(base));
      assigned = choosePromptNumberSuffix(base, taken);
    }
    localTaken.add(assigned);
    taken.add(assigned);
    if (row.prompt_label !== assigned || row.requested_prompt_label !== desired || row.effective_at !== commit.author_at) {
      changes.push({ id: row.id, old_label: row.prompt_label, new_label: assigned, requested_prompt_label: desired, old_effective_at: row.effective_at || null, effective_at: commit.author_at, commit_hash: commit.hash });
    }
  }

  // A commitless suffix entry is redundant when its base record already carries
  // the commit. Keep its evidence, but mark it superseded so projections show one run.
  for (const row of db.prepare(`SELECT * FROM completion_registrations WHERE project = ? AND superseded_by IS NULL AND commit_hash IS NULL`).all(normalizedProject)) {
    const parsed = parsePromptNumberLabel(String(row.prompt_label || '').toLowerCase());
    if (!parsed?.suffix) continue;
    const base = String(parsed.base);
    const primary = db.prepare(`SELECT * FROM completion_registrations WHERE project = ? AND prompt_label = ? AND commit_hash IS NOT NULL ORDER BY id ASC LIMIT 1`).get(normalizedProject, base);
    if (!primary) continue;
    noteMerges.push({ id: row.id, primary_id: primary.id, label: row.prompt_label, primary_label: primary.prompt_label });
  }

  const report = {
    mode: apply ? 'apply' : 'dry-run',
    project: normalizedProject,
    proposal_count: changes.length + noteMerges.length,
    label_repairs: changes,
    supersessions: noteMerges,
    collision_policy: COMPLETION_COLLISION_POLICY.newly_observed_shared_evidence,
  };
  if (!apply || report.proposal_count === 0) return report;
  if (!completionBackupReady(db, backupDir)) {
    await ensureCompletionMutationBackupOffThread(db, { backupDir });
    return repairGitReconcilerRegistrations(arguments[0]);
  }
  const backupPath = ensureCompletionMutationBackup(db, { backupDir });
  db.transaction(() => {
    for (const change of changes) {
      db.prepare(`UPDATE completion_registrations SET prompt_label = ?, requested_prompt_label = ?, effective_at = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(change.new_label, change.requested_prompt_label, change.effective_at, change.id);
    }
    for (const merge of noteMerges) {
      const duplicate = db.prepare('SELECT notes FROM completion_registrations WHERE id = ?').get(merge.id);
      if (duplicate?.notes) db.prepare(`UPDATE completion_registrations SET notes = trim(coalesce(notes || char(10) || char(10), '') || ?) WHERE id = ?`).run(`Superseded duplicate evidence from #${merge.label}: ${duplicate.notes}`, merge.primary_id);
      db.prepare(`UPDATE completion_registrations SET superseded_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`).run(merge.primary_id, merge.id);
    }
  })();
  const applied = { ...report, backup_path: backupPath, applied_count: report.proposal_count };
  decisionLogger(logFn, applied);
  return applied;
}

function projectionStatus(status) {
  const normalized = String(status || '').toLowerCase();
  if (normalized === 'shipped' || normalized === 'completed') return 'completed';
  if (['failed', 'partial', 'cancelled', 'superseded'].includes(normalized)) return normalized;
  return 'partial';
}

export function getCompletionRegistrationProjectionRows(db, project, limit = 800) {
  if (!hasCompletionRegistrationSchema(db)) return [];
  return db.prepare(`
    SELECT cr.id AS completion_registration_id,
           cr.queue_row_id AS id,
           cr.prompt_label AS prompt_number,
           cr.requested_prompt_label,
           cr.status,
           cr.summary,
           cr.notes,
           cr.commit_hash,
           cr.resolved_state,
           cr.publish_evidence,
           cr.collision_reason,
           cr.has_collision,
           COALESCE(p.completed_at, cr.effective_at, cr.created_at) AS created_at,
           COALESCE(p.updated_at, cr.updated_at) AS updated_at,
           cr.source
      FROM completion_registrations cr
      LEFT JOIN prompts p ON p.project = cr.project AND p.id = cr.queue_row_id
     WHERE cr.project = ? AND cr.superseded_by IS NULL
     ORDER BY CAST(cr.prompt_label AS INTEGER) DESC, COALESCE(p.completed_at, cr.effective_at, cr.created_at) DESC, cr.id DESC
     LIMIT ?
  `).all(String(project || '').trim().toLowerCase(), limit).map((row) => {
    const claimedStatus = projectionStatus(row.status);
    const resolvedState = String(row.resolved_state || (row.commit_hash ? PUBLISH_STATES.COMMITTED_NO_UPSTREAM : '')).toUpperCase();
    // Publication evidence describes where a commit exists; it is not a terminal
    // verdict.  In particular, a rejected/failed/partial/superseded registration
    // stays negative even when its implementation commit later becomes reachable.
    // Only an explicitly successful authoritative record may render completed.
    const claimedSuccess = claimedStatus === 'completed';
    const projectedStatus = claimedSuccess
      ? (row.commit_hash && ![PUBLISH_STATES.SHIPPED, PUBLISH_STATES.LOCAL_ONLY_COMPLETE].includes(resolvedState)
          ? 'partial'
          : 'completed')
      : claimedStatus;
    const note = [row.notes, row.collision_reason].filter(Boolean).join('\n\n');
    return {
      id: row.id,
      completion_registration_id: row.completion_registration_id,
      prompt_number: row.prompt_number,
      status: projectedStatus,
      verdict_source: 'manual',
      model: null,
      metadata: JSON.stringify({
        notes: note,
        completion_registration: true,
        completion_registration_status: row.status,
        completion_registration_source: row.source,
        requested_prompt_label: row.requested_prompt_label || null,
        completion_registration_claimed_status: row.status,
        resolved_publish_state: resolvedState || null,
        has_collision: Number(row.has_collision || 0) === 1,
      }),
      report_status: row.status,
      report_summary: row.summary,
      content: `[${project}] Prompt #${row.prompt_number} — ${row.summary}`,
      started_at: null,
      completed_at: row.created_at,
      updated_at: row.updated_at,
      expected_outcome: row.commit_hash ? 'commit' : 'none',
      outcome_paths: '[]',
      error: projectedStatus === 'failed' || projectedStatus === 'partial' ? (row.notes || '') : null,
      terminal_reason: JSON.stringify({
        state: claimedSuccess && row.commit_hash
          ? resolvedState
          : String(row.status || 'COMPLETED').toUpperCase().replace(/-/g, '_'),
        headline: row.summary,
        source: 'completion-registration',
        evidence: (() => { try { return JSON.parse(row.publish_evidence || 'null'); } catch { return null; } })(),
      }),
      reported_commit_hash: row.commit_hash || null,
      commit_verified_hash: row.commit_hash || null,
      push_confirmed_at: null,
      push_remote: null,
      push_ref: null,
      push_error: null,
      sandbox_session_id: null,
      // A commit may be genuine evidence without being evidence of a successful
      // verdict. Projection must keep those concepts separate.
      has_verified_owned_task_commit: claimedSuccess && row.commit_hash ? 1 : 0,
    };
  });
}

export function getRegisteredPromptLabels(db, project) {
  if (!hasCompletionRegistrationSchema(db)) return [];
  return db.prepare('SELECT prompt_label FROM completion_registrations WHERE project = ?')
    .all(String(project || '').trim().toLowerCase())
    .map((row) => String(row.prompt_label || '').trim().toLowerCase())
    .filter(Boolean);
}

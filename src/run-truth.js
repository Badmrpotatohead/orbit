// Run-truth facade. Git owns whether a run integrated, published and cleaned;
// the stored transaction row is only ever a cache of that answer. This module
// reads the stored rows (`readStoredRunIntegrationRows`), observes Git
// (`observeGitRunTruth`) and corrects the cache (`applyDerivedRunTruth`).
//
// The phase-00 derivation that computed those same conclusions FROM the stored
// copy is gone. It was a second authority for facts Git already answers, and it
// never had a production caller. Keep every source label honest so callers can
// distinguish a stored conclusion from an observation.

import { findCanonicalPatchEquivalents } from './canonical-patch-equivalence.js';
import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runGitInWorker } from './git-executor.js';
import {
  AUTHORITATIVE_PUBLICATION_VERDICTS,
  resolveAuthoritativePublications,
} from './authoritative-publication-resolver.js';
import { projectConfigForPublicationContract, resolvePublicationContract } from './publication-contract.js';

export const RUN_TRUTH_SOURCE_STORED = 'stored_run_integration_transaction';
export const RUN_TRUTH_SOURCE_DERIVED = 'derived_git_observation';
export const RUN_TRUTH_VALUES = Object.freeze(['yes', 'no', 'unknown']);
// Settled publication states. `publication-unknown` is terminal for the janitor
// working set but is NOT delivery — it means the check was inconclusive.
export const SETTLED_INTEGRATION_PUSH_STATES = Object.freeze([
  'pushed',
  'not-required',
  'publication-unknown',
]);
export const RUN_INTEGRATION_MUTEX_STATES = Object.freeze(['planned', 'applying']);
// Intermediate logged states that can be left parked on an otherwise finished
// run. They are the residue the reconciler is allowed to look at; no other
// state is ever a candidate.
export const RESIDUE_INTEGRATION_STATES = Object.freeze(['pushed', 'row_recorded']);
// Only non-failing terminal queue statuses. Advancing a transaction attached to
// a failed/cancelled row would read as a success claim, so those are excluded.
export const RESIDUE_TERMINAL_QUEUE_STATUSES = Object.freeze([
  'completed',
  'complete',
  'partial',
  'shipped',
  'integrated_not_published',
]);
const RUN_INTEGRATION_MUTEX_STATE_SET = new Set(RUN_INTEGRATION_MUTEX_STATES);

function tableExists(db, name) {
  try { return Boolean(db?.prepare?.("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)); }
  catch { return false; }
}

function tableColumns(db, name) {
  if (!tableExists(db, name)) return new Set();
  try { return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map(column => column.name)); }
  catch { return new Set(); }
}

function normalized(value) {
  return String(value || '').trim().toLowerCase();
}

function parsedOutcomeLog(value) {
  if (Array.isArray(value)) return value.filter(entry => entry && typeof entry === 'object');
  try {
    const parsed = JSON.parse(String(value || '[]'));
    return Array.isArray(parsed) ? parsed.filter(entry => entry && typeof entry === 'object') : [];
  } catch {
    return [];
  }
}

export function appendStoredOutcomeLog(value, outcome, details = {}) {
  const event = normalized(outcome).replace(/^logged_/, '');
  return JSON.stringify([
    ...parsedOutcomeLog(value),
    {
      event: `logged_${event}`,
      observedAt: details.observedAt || new Date().toISOString(),
      source: details.source || 'run-integration-transaction-log',
      ...Object.fromEntries(Object.entries(details).filter(([key]) => !['observedAt', 'source', 'authoritative'].includes(key))),
      authoritative: false,
    },
  ]);
}

function normalizeStoredTransactionRow(row) {
  if (!row || typeof row !== 'object') return row;
  const legacyState = normalized(row.state) || null;
  const persistedMutexState = normalized(row.mutex_state);
  const mutexState = RUN_INTEGRATION_MUTEX_STATE_SET.has(persistedMutexState)
    ? persistedMutexState
    : RUN_INTEGRATION_MUTEX_STATE_SET.has(legacyState) && row.completed_at == null
      ? legacyState
      : null;
  const loggedState = legacyState && !RUN_INTEGRATION_MUTEX_STATE_SET.has(legacyState)
    ? legacyState
    : null;
  const transactionLegacyState = normalized(row.transaction_state) || null;
  const transactionMutexState = RUN_INTEGRATION_MUTEX_STATE_SET.has(transactionLegacyState)
    ? transactionLegacyState
    : null;
  return {
    ...row,
    state: mutexState,
    mutex_state: mutexState,
    legacy_state: legacyState,
    logged_state: loggedState,
    state_authority: mutexState ? 'mutex' : 'log',
    ...(Object.hasOwn(row, 'transaction_state') ? {
      transaction_state: transactionMutexState,
      logged_transaction_state: transactionMutexState ? null : transactionLegacyState,
    } : {}),
  };
}

const COMMIT_RE = /^[0-9a-f]{7,64}$/i;

/**
 * Sole SQL read facade for run_integration_transactions. The named views keep
 * query construction here while preserving each phase-00 caller's exact row
 * shape and operational filtering.
 */
function readRawStoredRunIntegrationRows(db, view, options = {}) {
  if (!db?.prepare) return [];
  const hasTransactions = tableExists(db, 'run_integration_transactions');
  const transactionColumns = hasTransactions ? tableColumns(db, 'run_integration_transactions') : new Set();
  const mutexColumn = alias => transactionColumns.has('mutex_state')
    ? `COALESCE(${alias}mutex_state, CASE WHEN ${alias}completed_at IS NULL AND lower(${alias}state) IN ('planned','applying') THEN lower(${alias}state) END)`
    : `${alias}state`;
  // These two views read `prompts`; the transaction table is only a left join.
  const promptsOnlyViews = ['legacy-terminal-verdict-candidates', 'git-rederive-candidates'];
  if (!hasTransactions && !promptsOnlyViews.includes(view)) return [];
  switch (view) {
    case 'by-queue-row':
      return db.prepare('SELECT * FROM run_integration_transactions WHERE queue_row_id = ?').all(Number(options.queueRowId));
    case 'latest-settlement-by-queue-row':
      // Verdict settlement gate (#6357): newest transaction row for one queue
      // row, restricted to the delivery-identity columns the gate reads.
      return db.prepare(`SELECT queue_row_id, project, state, run_commit_hash,
               integrated_commit_hash, integration_method, completed_at
          FROM run_integration_transactions
         WHERE queue_row_id = ?
         ORDER BY id DESC
         LIMIT 1`).all(Number(options.queueRowId));
    case 'by-queue-rows': {
      const queueRowIds = [...new Set((options.queueRowIds || []).map(Number).filter(Number.isFinite))];
      if (queueRowIds.length === 0) return [];
      return db.prepare(`SELECT * FROM run_integration_transactions
        WHERE queue_row_id IN (${queueRowIds.map(() => '?').join(',')})
        ORDER BY id DESC`).all(...queueRowIds);
    }
    case 'blocked-candidates': { // planned/applying coordination: intentionally unchanged
      const columns = transactionColumns;
      const promptColumns = tableColumns(db, 'prompts');
      const workerPid = columns.has('worker_pid') ? 't.worker_pid' : 'NULL AS worker_pid';
      const workerStarted = columns.has('worker_process_started_at') ? 't.worker_process_started_at' : 'NULL AS worker_process_started_at';
      const promptValue = (name, alias) => promptColumns.has(name) ? `p.${name} AS ${alias}` : `NULL AS ${alias}`;
      return db.prepare(`SELECT t.*, ${workerPid}, ${workerStarted}, p.status AS queue_status, p.prompt_number,
        ${promptValue('state_entered_at', 'queue_state_entered_at')}, ${promptValue('finalizing_started_at', 'queue_finalizing_started_at')},
        ${promptValue('updated_at', 'queue_updated_at')}, ${promptValue('started_at', 'queue_started_at')}, ${promptValue('created_at', 'queue_created_at')}
        FROM run_integration_transactions t LEFT JOIN prompts p ON p.id = t.queue_row_id
        WHERE lower(${mutexColumn('t.')}) IN ('planned', 'applying') AND t.completed_at IS NULL
        ORDER BY t.id`).all();
    }
    case 'healer-candidates': {
      const promptColumns = tableColumns(db, 'prompts');
      const promptBaseline = name => promptColumns.has(name) ? `p.${name}` : `NULL AS ${name}`;
      // An operator repair scoped to one transaction passes transactionId (or,
      // failing that, queueRowId — also unique on this table) so this stays a
      // single-row lookup instead of a full-table sweep the caller then filters.
      const scopeFilter = options.transactionId != null ? 'AND t.id = ?'
        : options.queueRowId != null ? 'AND t.queue_row_id = ?' : '';
      const scopeArgs = options.transactionId != null ? [Number(options.transactionId)]
        : options.queueRowId != null ? [Number(options.queueRowId)] : [];
      return db.prepare(`SELECT t.*, p.status AS queue_status, p.error AS queue_error,
          p.stderr AS queue_stderr, p.terminal_reason,
          ${promptBaseline('baseline_commit')}, ${promptBaseline('initial_head')}, ${promptBaseline('integration_base_hash')}
        FROM run_integration_transactions t LEFT JOIN prompts p ON p.id = t.queue_row_id
        WHERE t.completed_at IS NULL AND ${mutexColumn('t.')} IN ('planned', 'applying')
          ${scopeFilter}
        ORDER BY t.created_at, t.queue_row_id`).all(...scopeArgs);
    }
    case 'project-identities':
      return db.prepare('SELECT * FROM run_integration_transactions WHERE project = ? ORDER BY id DESC').all(options.project);
    case 'operator-resources':
      return db.prepare(`SELECT t.*, p.prompt_number, p.status AS queue_status
        FROM run_integration_transactions t LEFT JOIN prompts p ON p.id=t.queue_row_id
        WHERE t.project=? AND t.completed_at IS NULL ORDER BY t.created_at, t.id`).all(options.project);
    case 'startup-unsettled':
      return db.prepare(`SELECT t.queue_row_id, t.project AS slug
        FROM run_integration_transactions t
        WHERE t.recovery_settled_at IS NULL`).all();
    case 'applying-by-row':
      return db.prepare(`SELECT * FROM run_integration_transactions WHERE queue_row_id = ? AND ${mutexColumn('')} = 'applying' LIMIT 1`).all(Number(options.queueRowId));
    case 'applying-exists':
      return db.prepare(`SELECT 1 FROM run_integration_transactions WHERE queue_row_id=? AND ${mutexColumn('')}='applying'`).all(Number(options.queueRowId));
    case 'janitor-candidates':
      return db.prepare(`SELECT t.*, p.status AS queue_status
        FROM run_integration_transactions t
        LEFT JOIN prompts p ON p.id = t.queue_row_id
        WHERE t.completed_at IS NULL
        ORDER BY t.created_at, t.queue_row_id`).all();
    case 'ordered-in-flight': {
      const columns = tableColumns(db, 'prompts');
      const completionExpr = columns.has('completed_at')
        ? 'COALESCE(p.completed_at, t.created_at)'
        : columns.has('finalizing_started_at') ? 'COALESCE(p.finalizing_started_at, t.created_at)' : 't.created_at';
      return db.prepare(`SELECT t.*, p.status AS queue_status FROM run_integration_transactions t
        LEFT JOIN prompts p ON p.id = t.queue_row_id
        WHERE t.project = ? AND t.completed_at IS NULL
          AND ${mutexColumn('t.')} IN ('planned','applying')
          AND t.worker_pid IS NOT NULL
          AND t.worker_process_started_at IS NOT NULL
        ORDER BY ${completionExpr} ASC, t.queue_row_id ASC`).all(options.project);
    }
    case 'legacy-terminal-verdict-candidates': {
      const columns = tableColumns(db, 'prompts');
      const optionalColumn = (name, fallback = 'NULL') => columns.has(name) ? name : `${fallback} AS ${name}`;
      const hasTransitions = tableExists(db, 'prompt_state_transitions');
      const liveExclusions = [
        `LOWER(TRIM(COALESCE(status, ''))) NOT IN ('running', 'finalizing')`,
        hasTransitions ? `NOT EXISTS (
          SELECT 1 FROM prompt_state_transitions s
           WHERE s.queue_row_id = prompts.id
             AND LOWER(TRIM(COALESCE(s.to_status, ''))) IN ('running', 'finalizing')
        )` : '1 = 1',
      ].join('\n       AND ');
      return db.prepare(`SELECT id, status, report_status, terminal_reason, verdict_write_seq,
             ${optionalColumn('expected_outcome', "'commit'")},
             ${optionalColumn('reported_commit_hash')},
             ${optionalColumn('commit_verified_hash')},
             ${optionalColumn('run_commit_hash')},
             ${optionalColumn('integrated_commit_hash')}
          FROM prompts
         WHERE verdict IS NULL
           AND julianday(COALESCE(created_at, '')) < julianday(?)
           AND ${liveExclusions}
           AND (status IN ('completed', 'shipped', 'integrated_not_published', 'partial', 'failed', 'evidence_incomplete', 'evidence_conflict', 'cancelled', 'superseded')
             OR LOWER(TRIM(COALESCE(report_status, ''))) IN ('shipped', 'completed', 'integrated not published', 'partial', 'failed', 'evidence incomplete', 'evidence_incomplete', 'evidence conflict', 'evidence_conflict', 'cancelled', 'superseded'))`).all(options.watermark);
    }
    case 'completed-reachability': {
      const columns = tableColumns(db, 'prompts');
      if (!columns.has('integrated_commit_hash')) return [];
      const verdictFilter = columns.has('verdict') ? "AND LOWER(COALESCE(p.verdict, '')) = 'shipped'" : '';
      const promptNumber = columns.has('prompt_number') ? 'p.prompt_number' : 'NULL';
      const metadata = columns.has('metadata') ? 'p.metadata' : 'NULL';
      const settledStates = SETTLED_INTEGRATION_PUSH_STATES.map(state => `'${state}'`).join(', ');
      const suspectFilter = options.auditAllCompletedIntegrations
        ? ''
        : `AND COALESCE(p.integration_push_state, '') NOT IN (${settledStates})`;
      return db.prepare(`SELECT p.id, p.project, ${promptNumber} AS prompt_number,
          ${metadata} AS metadata, p.integrated_commit_hash,
          p.integration_push_state, p.push_confirmed_at,
          t.canonical_ref, t.state AS transaction_state
        FROM prompts p
        LEFT JOIN run_integration_transactions t ON t.queue_row_id = p.id
        WHERE LOWER(COALESCE(p.status, '')) IN ('completed', 'complete')
          AND COALESCE(p.integrated_commit_hash, '') <> ''
          ${verdictFilter}
          ${suspectFilter}
        ORDER BY p.id
        LIMIT ${Number(options.limit)}`).all();
    }
    case 'residue-candidates': {
      // Parked integration transactions: an intermediate logged state on a row
      // whose queue status is already terminal and non-failing. These never
      // advanced to 'complete', so every sweep re-reads them forever. The view
      // is read-only and deliberately narrow: a failing/cancelled row is NOT a
      // residue candidate, because advancing its transaction would read as a
      // success claim.
      const promptColumns = tableColumns(db, 'prompts');
      if (!promptColumns.has('status')) return [];
      const states = RESIDUE_INTEGRATION_STATES.map(state => `'${state}'`).join(', ');
      const statuses = RESIDUE_TERMINAL_QUEUE_STATUSES.map(status => `'${status}'`).join(', ');
      const projectFilter = options.project ? 'AND t.project = ?' : '';
      const args = options.project ? [options.project] : [];
      const limit = Number.isFinite(Number(options.limit)) && Number(options.limit) > 0
        ? Math.floor(Number(options.limit))
        : 10;
      return db.prepare(`SELECT t.*, p.status AS queue_status, p.prompt_number
        FROM run_integration_transactions t
        JOIN prompts p ON p.id = t.queue_row_id
        WHERE t.completed_at IS NULL
          AND lower(trim(COALESCE(t.state, ''))) IN (${states})
          AND COALESCE(t.integrated_commit_hash, '') <> ''
          AND lower(trim(COALESCE(p.status, ''))) IN (${statuses})
          ${projectFilter}
        ORDER BY t.updated_at, t.queue_row_id
        LIMIT ${limit}`).all(...args);
    }
    case 'git-rederive-candidates': {
      const columns = tableColumns(db, 'prompts');
      if (!columns.has('integrated_commit_hash')) return [];
      const runBranch = hasTransactions ? 't.run_branch' : 'NULL AS run_branch';
      const canonicalRef = hasTransactions ? 't.canonical_ref' : 'NULL AS canonical_ref';
      const join = hasTransactions
        ? 'LEFT JOIN run_integration_transactions t ON t.queue_row_id = p.id'
        : '';
      const projectFilter = options.project ? 'AND p.project = ?' : '';
      const args = options.project ? [options.project] : [];
      return db.prepare(`SELECT p.id, p.project, p.prompt_number, p.status, p.verdict, p.metadata,
          p.terminal_reason, p.expected_outcome,
          p.run_commit_hash, p.integrated_commit_hash, p.commit_verified_hash, p.reported_commit_hash,
          p.integration_push_state, p.push_confirmed_at,
          ${runBranch}, ${canonicalRef}
        FROM prompts p ${join}
        WHERE p.id >= ? ${projectFilter}
        ORDER BY p.id DESC
        LIMIT ${Number(options.limit) || 500}`).all(Number(options.sinceRowId) || 0, ...args);
    }
    default:
      throw new Error(`Unknown stored run-integration read view: ${view}`);
  }
}

export function readStoredRunIntegrationRows(db, view, options = {}) {
  return readRawStoredRunIntegrationRows(db, view, options).map(normalizeStoredTransactionRow);
}

function queueRowIdFor(row) {
  const value = Number(row?.queue_row_id ?? row?.id);
  return Number.isInteger(value) && value > 0 ? value : null;
}

function observationTime(now) {
  const value = typeof now === 'function' ? now() : now;
  const parsed = value instanceof Date ? value : new Date(value ?? Date.now());
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
}

function truthResult(entry, integrated, provenance) {
  return Object.freeze({
    queueRowId: entry.queueRowId,
    project: entry.project || null,
    integrated,
    provenance: Object.freeze({
      source: RUN_TRUTH_SOURCE_DERIVED,
      commit: provenance.commit || null,
      ref: provenance.ref || null,
      check: provenance.check,
      observedAt: provenance.observedAt,
      reason: provenance.reason || null,
      equivalentCommit: provenance.equivalentCommit || null,
      attribution: provenance.attribution || null,
      baselineCommit: provenance.baselineCommit || null,
      novelty: provenance.novelty || null,
      publication: provenance.publication || null,
      candidateRefs: Object.freeze([...(provenance.candidateRefs || [])]),
      recoveryPath: provenance.recoveryPath || null,
    }),
  });
}

function attributedCommitFor(row, transaction) {
  const verified = String(row?.commit_verified_hash || row?.commitVerifiedHash || '').trim().toLowerCase();
  if (verified) {
    return COMMIT_RE.test(verified)
      ? { commit: verified, source: 'prompts.commit_verified_hash' }
      : { error: 'verified-commit-invalid', commit: verified, source: 'prompts.commit_verified_hash' };
  }
  const candidates = [
    [row?.attributed_commit_hash || row?.attributedCommitHash, 'prompts.attributed_commit_hash'],
    [transaction?.attributed_commit_hash, 'run_integration_transactions.attributed_commit_hash'],
    [transaction?.run_commit_hash, 'run_integration_transactions.run_commit_hash'],
    [row?.run_commit_hash || row?.runCommitHash, 'prompts.run_commit_hash'],
  ].map(([value, source]) => ({ commit: String(value || '').trim().toLowerCase(), source }))
    .filter(candidate => candidate.commit);
  const invalid = candidates.find(candidate => !COMMIT_RE.test(candidate.commit));
  if (invalid) return { error: 'attributed-commit-invalid', ...invalid };
  const unique = [...new Set(candidates.map(candidate => candidate.commit))];
  if (unique.length > 1) return { error: 'attributed-commit-conflict', commit: null, source: null };
  if (unique.length === 0) return { error: 'attributed-commit-unavailable', commit: null, source: null };
  return candidates.find(candidate => candidate.commit === unique[0]);
}

function baselineCommitFor(row, transaction) {
  const candidates = [
    [row?.baseline_commit ?? transaction?.baseline_commit, 'baseline_commit'],
    [row?.initial_head ?? transaction?.initial_head, 'initial_head'],
    [row?.integration_base_hash ?? transaction?.integration_base_hash, 'integration_base_hash'],
    [transaction?.observed_canonical_tip, 'run_integration_transactions.observed_canonical_tip'],
  ];
  for (const [value, source] of candidates) {
    const commit = String(value || '').trim().toLowerCase();
    if (!commit) continue;
    return COMMIT_RE.test(commit)
      ? { commit, source }
      : { error: 'run-baseline-invalid', commit, source };
  }
  return { commit: null, source: null };
}

function commitSubjects(result) {
  if (!gitSucceeded(result)) return null;
  const subjects = new Map();
  for (const line of String(result.stdout || '').split(/\r?\n/)) {
    const separator = line.indexOf('\0');
    if (separator < 1) continue;
    subjects.set(line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1));
  }
  return subjects;
}

function ownPromptTag(subject, promptNumber) {
  const number = String(promptNumber || '').trim();
  if (!number) return false;
  const escaped = number.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\W)#${escaped}(?![a-z0-9])`, 'i').test(String(subject || ''));
}

async function preservedRunWorkEvidence(entry, projectRoot, runner, timeout) {
  const metadata = parseJsonField(entry.row?.metadata) || {};
  const candidate = metadata?.worktreeRunOwnership?.worktreePath
    || metadata?.worktreeRunIsolation?.worktreePath;
  const project = resolve(projectRoot);
  const worktreePath = candidate ? resolve(candidate) : null;
  const relativeWorktree = worktreePath ? relative(project, worktreePath) : null;
  if (worktreePath && (relativeWorktree === '..' || relativeWorktree.startsWith(`..${sep}`) || isAbsolute(relativeWorktree))) {
    return { reason: 'run-worktree-evidence-outside-project' };
  }
  const reported = normalized(entry.row?.reported_commit_hash || entry.row?.reportedCommitHash);
  const copiedRepo = join(project, '.orbit', 'recovery', `q${entry.queueRowId}-commit-repo`);
  if (worktreePath) {
    const localRepo = join(resolve(worktreePath), '.orbit', 'tmp', 'commit-repo');
    if (reported && COMMIT_RE.test(reported)) {
      for (const repo of [copiedRepo, localRepo]) {
        if (!existsSync(join(repo, '.git'))) continue;
        const found = await runner(repo, ['cat-file', '-e', `${reported}^{commit}`], { timeout });
        if (gitSucceeded(found)) return { reason: 'recoverable-task-local-commit', recoveryPath: repo, commit: reported };
      }
    }
    if (existsSync(join(worktreePath, '.git'))) {
      const dirty = await runner(worktreePath, ['status', '--porcelain', '--untracked-files=normal'], { timeout });
      if (!gitSucceeded(dirty)) return { reason: 'worktree-inventory-unavailable' };
      const taskPaths = String(dirty.stdout || '').split(/\r?\n/)
        .map(line => line.slice(3).replace(/\\/g, '/'))
        .filter(path => path && !path.startsWith('.orbit/'));
      if (taskPaths.length) return { reason: 'preserved-uncommitted-work', recoveryPath: worktreePath };
    }
  }
  if (reported && COMMIT_RE.test(reported) && existsSync(join(copiedRepo, '.git'))) {
    const found = await runner(copiedRepo, ['cat-file', '-e', `${reported}^{commit}`], { timeout });
    if (gitSucceeded(found)) return { reason: 'recoverable-task-local-commit', recoveryPath: copiedRepo, commit: reported };
  }
  if (reported) return { reason: 'reported-commit-unresolved', commit: reported };
  return null;
}

function commitParentGraph(result) {
  if (!gitSucceeded(result)) return null;
  const parents = new Map();
  for (const line of String(result.stdout || '').split(/\r?\n/)) {
    const [commit, ...commitParents] = line.trim().toLowerCase().split(/\s+/);
    if (COMMIT_RE.test(commit || '')) parents.set(commit, commitParents.filter(parent => COMMIT_RE.test(parent)));
  }
  return parents;
}

function graphContainsAncestor(parents, baseline, candidate) {
  if (baseline === candidate) return true;
  const pending = [baseline];
  const seen = new Set();
  while (pending.length > 0) {
    const commit = pending.pop();
    if (!commit || seen.has(commit)) continue;
    seen.add(commit);
    for (const parent of parents.get(commit) || []) {
      if (parent === candidate) return true;
      pending.push(parent);
    }
  }
  return false;
}

function projectConfigFor(options, project) {
  return options?.projects?.[project] || options?.projectsBySlug?.[project] || null;
}

function projectRootFor(options, project) {
  const configured = projectConfigFor(options, project);
  const mapped = options?.projectRoots?.[project] ?? options?.projectRootsBySlug?.[project];
  if (typeof mapped === 'string') return mapped;
  if (mapped?.path) return mapped.path;
  if (configured?.path) return configured.path;
  return options?.projectRoot || null;
}

function publicationPolicyFor(options, project) {
  return options?.policies?.[project]
    || options?.policiesBySlug?.[project]
    || projectConfigFor(options, project)?.gitPublish
    || {};
}

function configuredCanonicalRef(options, project) {
  const configured = projectConfigFor(options, project);
  return options?.canonicalRefs?.[project]
    || options?.canonicalRefsBySlug?.[project]
    || configured?.settings?.worktree?.canonicalBranch
    || configured?.worktree?.canonicalBranch
    || configured?.canonicalBranch
    || configured?.canonical_branch
    || configured?.gitPublish?.branch
    || options?.canonicalRef
    || null;
}

function canonicalRefHintForEntries(options, project, entries) {
  const configured = configuredCanonicalRef(options, project);
  if (configured) return { ref: String(configured).trim() };
  const refs = [...new Set(entries.map(entry => String(
    entry.transaction?.canonical_ref || entry.row?.canonical_ref || '',
  ).trim()).filter(Boolean))];
  if (refs.length !== 1) return refs.length > 1 ? { conflict: true, ref: null } : null;
  return { ref: refs[0] };
}

function existingCommitMap(commits, result) {
  if (!gitSucceeded(result)) return null;
  const lines = String(result.stdout || '').split(/\r?\n/);
  const resolved = new Map();
  commits.forEach((commit, index) => {
    const [objectName, objectType] = String(lines[index] || '').trim().split(/\s+/);
    resolved.set(commit, objectType === 'commit' && COMMIT_RE.test(objectName || '')
      ? objectName.toLowerCase()
      : null);
  });
  return resolved;
}

function equivalentFor(equivalents, commit) {
  if (equivalents instanceof Map) return equivalents.get(commit) || null;
  if (equivalents && typeof equivalents === 'object') return equivalents[commit] || null;
  return null;
}

/**
 * Derive integration truth for queue rows from the authoritative canonical
 * target. Push-upstream projects query the configured remote branch directly;
 * commit-only projects use the local canonical branch. Stored transaction data contributes commit attribution and the branch
 * name only; its state/integrated fields never decide yes, no, or unknown.
 *
 * Git work is batched by project. The ancestry path uses three commands for all
 * rows in a project, while #6312 patch equivalence adds one fixed four-command
 * batch only when ancestry proves commits absent.
 */
export async function deriveRunTruth(db, rows, options = {}) {
  if (!Array.isArray(rows)) throw new TypeError('deriveRunTruth requires an array of queue rows');
  const observedAt = observationTime(options.now);
  const output = new Array(rows.length);
  const queueRowIds = rows.map(queueRowIdFor).filter(Boolean);
  const transactions = readStoredRunIntegrationRows(db, 'by-queue-rows', { queueRowIds });
  const transactionByRow = new Map();
  for (const transaction of transactions) {
    const id = Number(transaction?.queue_row_id);
    if (!transactionByRow.has(id)) transactionByRow.set(id, transaction);
  }

  const byProject = new Map();
  rows.forEach((row, index) => {
    const queueRowId = queueRowIdFor(row);
    const transaction = queueRowId ? transactionByRow.get(queueRowId) || null : null;
    const project = String(row?.project || transaction?.project || '').trim();
    const publicationContract = resolvePublicationContract({ row, projectConfig: projectConfigFor(options, project) || { gitPublish: publicationPolicyFor(options, project) } });
    const entry = { row, transaction, index, queueRowId, project, publicationContract };
    if (!queueRowId || !project) {
      output[index] = truthResult(entry, 'unknown', {
        observedAt, check: 'input-attribution', reason: !queueRowId ? 'queue-row-id-unavailable' : 'project-unavailable',
      });
      return;
    }
    entry.baseline = baselineCommitFor(row, transaction);
    if (entry.baseline.error) {
      output[index] = truthResult(entry, 'unknown', {
        observedAt,
        check: 'baseline-novelty',
        reason: entry.baseline.error,
        baselineCommit: entry.baseline.commit,
      });
      return;
    }
    entry.attribution = attributedCommitFor(row, transaction);
    if (entry.attribution.error && entry.attribution.error !== 'attributed-commit-unavailable') {
      output[index] = truthResult(entry, 'unknown', {
        observedAt,
        commit: entry.attribution.commit,
        check: 'commit-attribution',
        reason: entry.attribution.error,
        attribution: entry.attribution.source,
      });
      return;
    }
    entry.discoverCandidates = entry.attribution.error === 'attributed-commit-unavailable';
    const authorityKey = JSON.stringify([
      project,
      publicationContract.authority,
      publicationContract.remote,
      publicationContract.branch,
    ]);
    if (!byProject.has(authorityKey)) byProject.set(authorityKey, []);
    byProject.get(authorityKey).push(entry);
  });

  const runner = options.runGit || runGitInWorker;
  const findEquivalents = options.findPatchEquivalents || findCanonicalPatchEquivalents;
  const timeoutMs = Math.max(100, Number(options.timeoutMs) || 15_000);
  for (const entries of byProject.values()) {
    const project = entries[0]?.project;
    const projectRoot = projectRootFor(options, project);
    let activeEntries = [...entries];
    let canonicalHint = canonicalRefHintForEntries(options, project, activeEntries);
    const unresolved = (reason, check = 'canonical-ref') => {
      for (const entry of activeEntries) {
        if (output[entry.index]) continue;
        output[entry.index] = truthResult(entry, 'unknown', {
          observedAt,
          commit: entry.attribution?.commit,
          ref: canonicalHint?.ref,
          check,
          reason,
          attribution: entry.attribution.source,
        });
      }
    };
    if (!projectRoot) { unresolved('project-root-unavailable', 'project-resolution'); continue; }

    const discoveryEntries = activeEntries.filter(entry => entry.discoverCandidates);
    if (discoveryEntries.length > 0) {
      try {
        const branchResult = await runner(projectRoot, [
          'for-each-ref', '--format=%(refname:short)%00%(objectname)', 'refs/heads',
        ], { timeout: timeoutMs });
        const promptNumbers = [...new Set(discoveryEntries
          .map(entry => String(entry.row?.prompt_number ?? entry.row?.promptNumber ?? '').trim())
          .filter(Boolean))];
        const escapedNumbers = promptNumbers.map(number => number.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        const tagResult = await runner(projectRoot, [
          'log', '--all', '--format=%H%x00%s', '--extended-regexp',
          `--grep=#(${escapedNumbers.join('|') || 'a^'})([^a-zA-Z0-9]|$)`,
        ], { timeout: timeoutMs });
        if (!gitSucceeded(branchResult) || !gitSucceeded(tagResult)) {
          unresolved('git-candidate-discovery-failed', 'git-candidate-discovery');
        } else {
          const branches = String(branchResult.stdout || '').split(/\r?\n/).map(line => {
            const separator = line.indexOf('\0');
            return separator < 1 ? null : {
              name: line.slice(0, separator).trim(),
              commit: line.slice(separator + 1).trim().toLowerCase(),
            };
          }).filter(Boolean);
          const taggedSubjects = commitSubjects(tagResult) || new Map();
          for (const entry of discoveryEntries) {
            const identityRow = { ...entry.row, id: entry.queueRowId };
            const matchedBranches = runBranchNamesFor(identityRow, branches.map(branch => branch.name))
              .filter(name => {
                const tip = branches.find(branch => branch.name === name)?.commit || null;
                return !entry.baseline.commit || tip !== entry.baseline.commit;
              });
            const taggedCommits = [...taggedSubjects.entries()]
              .filter(([, subject]) => ownPromptTag(subject, entry.row?.prompt_number ?? entry.row?.promptNumber))
              .map(([commit]) => commit);
            if (taggedCommits.length === 1) {
              entry.attribution = { commit: taggedCommits[0], source: 'git.commit-subject-own-prompt-tag' };
              entry.discoverCandidates = false;
              continue;
            }
            const candidateRefs = matchedBranches.map(branch => `refs/heads/${branch}`);
            if (matchedBranches.length > 0 || taggedCommits.length > 0) {
              output[entry.index] = truthResult(entry, 'unknown', {
                observedAt, commit: taggedCommits.length === 1 ? taggedCommits[0] : null,
                ref: candidateRefs[0] || null, check: 'git-candidate-discovery',
                reason: taggedCommits.length > 1 ? 'multiple-prompt-tagged-work-candidates' : 'run-work-candidate-unresolved',
                attribution: taggedCommits.length ? 'git.commit-subject-own-prompt-tag' : 'git.run-branch',
                candidateRefs,
              });
            } else {
              const preserved = await preservedRunWorkEvidence(entry, projectRoot, runner, timeoutMs);
              output[entry.index] = truthResult(entry, preserved ? 'unknown' : 'no', {
                observedAt, check: 'git-candidate-discovery',
                reason: preserved?.reason || 'no-work-product',
                commit: preserved?.commit || null,
                recoveryPath: preserved?.recoveryPath || null,
                attribution: preserved ? 'preserved-run-evidence' : 'git-verified-absence', candidateRefs: [],
              });
            }
          }
        }
      } catch {
        unresolved('git-candidate-discovery-failed', 'git-candidate-discovery');
      }
      activeEntries = activeEntries.filter(entry => !output[entry.index]);
      if (activeEntries.length === 0) continue;
      canonicalHint = canonicalRefHintForEntries(options, project, activeEntries);
    }

    if (canonicalHint?.conflict) { unresolved('canonical-ref-conflict'); continue; }

    const commits = [...new Set(activeEntries.map(entry => entry.attribution.commit))];
    const baselines = [...new Set(activeEntries.map(entry => entry.baseline.commit).filter(Boolean))];
    const objects = [...new Set([...commits, ...baselines])];
    try {
      const objectResult = await runner(projectRoot, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
        timeout: timeoutMs,
        input: `${objects.join('\n')}\n`,
      });
      const resolved = existingCommitMap(objects, objectResult);
      if (resolved === null) { unresolved('commit-existence-check-failed', 'commit-existence'); continue; }

      const existing = [...new Set(commits.map(commit => resolved.get(commit)).filter(Boolean))];
      const existingBaselines = [...new Set(baselines.map(commit => resolved.get(commit)).filter(Boolean))];
      const baselineGraph = existingBaselines.length > 0
        ? commitParentGraph(await runner(projectRoot, ['rev-list', '--parents', ...existingBaselines], { timeout: timeoutMs }))
        : new Map();
      if (baselineGraph === null) { unresolved('baseline-ancestry-check-failed', 'baseline-novelty'); continue; }

      const noBaselineCommits = [...new Set(activeEntries
        .filter(entry => !entry.baseline.commit)
        .map(entry => resolved.get(entry.attribution.commit))
        .filter(Boolean))];
      const subjects = noBaselineCommits.length > 0
        ? commitSubjects(await runner(projectRoot, ['log', '--no-walk', '--format=%H%x00%s', ...noBaselineCommits], { timeout: timeoutMs }))
        : new Map();
      if (subjects === null) { unresolved('commit-subject-check-failed', 'prompt-tag-novelty'); continue; }

      const noveltyByIndex = new Map();
      for (const entry of activeEntries) {
        const attributed = entry.attribution.commit;
        const commit = resolved.get(attributed);
        if (!commit) continue;
        const verifiedRowCommit = entry.attribution.source === 'prompts.commit_verified_hash';
        if (entry.baseline.commit) {
          const baseline = resolved.get(entry.baseline.commit);
          if (!baseline) {
            output[entry.index] = truthResult(entry, 'unknown', {
              observedAt, commit, ref: canonicalHint?.ref || null, check: 'baseline-novelty',
              reason: 'run-baseline-missing', attribution: entry.attribution.source,
              baselineCommit: entry.baseline.commit,
            });
            continue;
          }
          if (graphContainsAncestor(baselineGraph, baseline, commit) && !verifiedRowCommit) {
            output[entry.index] = truthResult(entry, 'no', {
              observedAt, commit, ref: canonicalHint?.ref || null, check: 'baseline-novelty',
              reason: 'attributed-commit-predates-run', attribution: entry.attribution.source,
              baselineCommit: baseline, novelty: entry.baseline.source,
            });
            continue;
          }
          // A verified commit is already proven row-owned. A late integration
          // transaction may observe a canonical baseline that contains that
          // commit after the agent published its own work; in that case the
          // baseline is delivery evidence, not evidence that the commit belongs
          // to an earlier run. Publication ancestry below remains authoritative.
          noveltyByIndex.set(entry.index, verifiedRowCommit
            ? { kind: 'verified', baseline, source: entry.attribution.source }
            : { kind: 'baseline', baseline, source: entry.baseline.source });
          continue;
        }
        if (verifiedRowCommit) {
          noveltyByIndex.set(entry.index, { kind: 'verified', baseline: null, source: entry.attribution.source });
          continue;
        }
        if (!ownPromptTag(subjects.get(commit), entry.row?.prompt_number ?? entry.row?.promptNumber)) {
          output[entry.index] = truthResult(entry, 'unknown', {
            observedAt, commit, ref: canonicalHint?.ref || null, check: 'baseline-novelty',
            reason: 'run-baseline-unavailable-and-prompt-tag-absent', attribution: entry.attribution.source,
          });
          continue;
        }
        noveltyByIndex.set(entry.index, { kind: 'prompt-tag', baseline: null, source: 'commit-subject-own-prompt-tag' });
      }

      const publicationContract = activeEntries[0]?.publicationContract;
      const publicationPolicy = projectConfigForPublicationContract(
        { gitPublish: publicationPolicyFor(options, project) },
        publicationContract,
      ).gitPublish;
      const publicationRequired = publicationContract?.publicationRequired === true;
      const publicationBatch = await resolveAuthoritativePublications({
        projectRoot,
        candidateCommits: existing,
        canonicalRef: canonicalHint?.ref || null,
        policy: publicationPolicy,
        publicationRequired,
        runGit: runner,
        timeoutMs,
      });
      const canonicalRef = publicationBatch.target?.localRef || canonicalHint?.ref || null;
      const publicationByCommit = new Map(publicationBatch.results.map(result => [result.candidateCommit, result]));
      const missing = new Set();
      for (const entry of activeEntries) {
        const commit = resolved.get(entry.attribution.commit);
        if (!commit || !noveltyByIndex.has(entry.index)) continue;
        const publication = publicationByCommit.get(commit);
        if (!publication || publication.verdict === AUTHORITATIVE_PUBLICATION_VERDICTS.INDETERMINATE) {
          const novelty = noveltyByIndex.get(entry.index);
          output[entry.index] = truthResult(entry, 'unknown', {
            observedAt,
            commit,
            ref: publication?.evidence?.remoteTrackingRef || canonicalRef,
            check: 'authoritative-publication-ancestry',
            reason: publication?.reason || 'authoritative-publication-unavailable',
            attribution: entry.attribution.source,
            baselineCommit: novelty?.baseline || null,
            novelty: novelty?.source || null,
            publication,
          });
          continue;
        }
        if (publication.verdict === AUTHORITATIVE_PUBLICATION_VERDICTS.NOT_INTEGRATED) missing.add(commit);
      }

      const patchCandidates = [...new Set(activeEntries.filter(entry => noveltyByIndex.has(entry.index))
        .map(entry => resolved.get(entry.attribution.commit))
        .filter(commit => commit && missing.has(commit)))];
      const authoritativePatchRef = publicationRequired
        ? publicationBatch.results.find(result => result?.evidence?.remoteCanonicalOid)?.evidence?.remoteCanonicalOid || null
        : canonicalRef;
      const equivalents = patchCandidates.length > 0
        && authoritativePatchRef
        ? await findEquivalents(projectRoot, patchCandidates, authoritativePatchRef, {
          runGit: runner,
          timeoutMs,
          searchDepth: options.patchSearchDepth,
        })
        : new Map();

      for (const entry of activeEntries) {
        const attributed = entry.attribution.commit;
        const commit = resolved.get(attributed);
        if (!commit) {
          output[entry.index] = truthResult(entry, 'unknown', {
            observedAt, commit: attributed, ref: canonicalRef, check: 'commit-existence',
            reason: 'attributed-commit-missing', attribution: entry.attribution.source,
          });
          continue;
        }
        const novelty = noveltyByIndex.get(entry.index);
        if (!novelty) continue;
        if (output[entry.index]) continue;
        const publication = publicationByCommit.get(commit) || null;
        const authorityRef = publicationRequired
          ? publication?.evidence?.remoteTrackingRef || publication?.evidence?.remoteRef || canonicalRef
          : canonicalRef;
        const noveltyPrefix = novelty.kind === 'prompt-tag'
          ? 'prompt-tag-novelty'
          : novelty.kind === 'verified'
            ? 'verified-commit-attribution'
            : 'baseline-novelty';
        const provenanceNovelty = {
          baselineCommit: novelty.baseline,
          novelty: novelty.source,
        };
        if (!missing.has(commit)) {
          output[entry.index] = truthResult(entry, 'yes', {
            observedAt, commit, ref: authorityRef, check: `${noveltyPrefix}-and-authoritative-canonical-ancestry`,
            reason: novelty.kind === 'prompt-tag'
              ? 'own-prompt-tag-proves-run-novelty-and-commit-is-on-authoritative-canonical'
              : 'novel-commit-is-ancestor-of-authoritative-canonical',
            attribution: entry.attribution.source,
            publication,
            ...provenanceNovelty,
          });
          continue;
        }
        if (equivalents === null) {
          output[entry.index] = truthResult(entry, 'unknown', {
            observedAt, commit, ref: canonicalRef, check: `${noveltyPrefix}-and-canonical-patch-equivalence`,
            reason: 'patch-equivalence-check-failed', attribution: entry.attribution.source, publication, ...provenanceNovelty,
          });
          continue;
        }
        const equivalentCommit = equivalentFor(equivalents, commit);
        output[entry.index] = truthResult(entry, equivalentCommit ? 'yes' : 'no', {
          observedAt,
          commit,
          ref: authorityRef,
          check: equivalentCommit
            ? `${noveltyPrefix}-and-canonical-patch-equivalence`
            : `${noveltyPrefix}-and-canonical-ancestry-and-patch-equivalence`,
          reason: equivalentCommit ? 'novel-equivalent-patch-is-on-canonical' : 'novel-commit-and-equivalent-patch-are-absent-from-canonical',
          equivalentCommit,
          attribution: entry.attribution.source,
          publication,
          ...provenanceNovelty,
        });
      }
    } catch {
      unresolved('git-observation-failed', 'git-observation');
    }
  }
  return output;
}

export async function deriveSingleRunTruth(db, row, options = {}) {
  return (await deriveRunTruth(db, [row], options))[0];
}

// ── Phase 01: Git observation ───────────────────────────────────────────────
//
// Git owns whether a commit exists and where it is. Everything below reads Git
// and corrects the stored copy; nothing here invents a conclusion Git cannot
// support.
//
// PERFORMANCE CONTRACT. This never runs on a render path, and it never spawns
// git per row. Per project it spawns a bounded, constant number of commands:
// one branch listing, one optional fetch, and one containment query per ref
// scope, each covering EVERY row in the project at once. `resolveDisplayedOutcome`
// still reads only persisted fields; that is deliberate (see
// context/orbit-reshaping-master-plan.md) and this module does not change it.

// Terminal states that record doubt about publication rather than a delivery
// failure. Once publication is observed these are stale, not wrong-at-the-time,
// so they are re-derived instead of preserved.
export const PUBLICATION_DOUBT_STATES = Object.freeze([
  'REMOTE_STATUS_UNKNOWN',
  'COMMITTED_NOT_PUSHED',
  'COMMITTED_NO_UPSTREAM',
  'COMMITTED_LOCAL_UNPUSHED',
  'INTEGRATED_NOT_PUSHED',
  'INTEGRATED_NOT_PUBLISHED',
]);

const DOUBT_STATE_SET = new Set(PUBLICATION_DOUBT_STATES);

function parseJsonField(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value || ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

/** Every commit hash this row already names, best evidence first. */
export function namedCommitCandidates(row = {}) {
  const terminal = parseJsonField(row?.terminal_reason);
  const verdictEvidence = parseJsonField(row?.verdict_evidence);
  return [...new Set([
    row?.integrated_commit_hash,
    row?.run_commit_hash,
    row?.commit_verified_hash,
    row?.reported_commit_hash,
    terminal?.evidence?.commit,
    terminal?.evidence?.integrationCommit,
    terminal?.evidence?.integratedCommitHash,
    terminal?.evidence?.attributedCommit,
    verdictEvidence?.evidence?.commit,
  ].map(normalized).filter(value => COMMIT_RE.test(value)))];
}

/**
 * Branch names that could carry this row's work. Declared names come from the
 * transaction and the run-ownership metadata; the token match catches isolation
 * schemes the row never recorded (an Antigravity run lands on
 * `orbit/agy/q10728-...` while its metadata still says `run/q10728`).
 */
export function runBranchNamesFor(row = {}, branchNames = []) {
  const metadata = parseJsonField(row?.metadata) || {};
  const declared = [
    row?.run_branch,
    metadata?.worktreeRunOwnership?.runBranch,
    metadata?.worktreeRunIsolation?.runBranch,
    metadata?.antigravityIsolation?.runBranch,
    metadata?.antigravityIsolation?.branch,
  ].map(value => String(value || '').trim()).filter(Boolean);
  const id = Number(row?.id);
  const token = Number.isInteger(id) && id > 0 ? new RegExp(`(?:^|[/_-])q${id}(?:$|[/_-])`) : null;
  const matched = token ? branchNames.filter(name => token.test(String(name))) : [];
  return [...new Set([...declared, ...matched])];
}

function gitSucceeded(result) {
  return result?.ok === true || result?.status === 0;
}

/**
 * One batched containment query. Returns the subset of `commits` that is NOT
 * reachable from `ref`, or null when the query could not be answered — an
 * unanswered question must never read as a negative answer.
 */
export async function commitsMissingFrom(runGit, projectRoot, commits, ref, timeout) {
  if (!commits.length) return new Set();
  const verified = await runGit(projectRoot, ['rev-parse', '--verify', `${ref}^{commit}`], { timeout });
  if (!gitSucceeded(verified)) return null;
  const result = await runGit(
    projectRoot,
    ['rev-list', '--no-walk', ...commits, '--not', ref],
    { timeout },
  );
  if (!gitSucceeded(result)) return null;
  return new Set(String(result.stdout || '')
    .split(/\r?\n/)
    .map(line => line.trim().toLowerCase())
    .filter(Boolean));
}

/**
 * Observe Git for a batch of rows. Groups by project so the spawn count is a
 * function of the number of projects, never the number of rows.
 */
export async function observeGitRunTruth({
  rows = [],
  projectRoots = {},
  policies = {},
  runGit,
  fetch = true,
  timeoutMs = 15_000,
  log = () => {},
} = {}) {
  if (typeof runGit !== 'function') throw new TypeError('observeGitRunTruth requires a runGit runner');
  const byProject = new Map();
  for (const row of rows) {
    const slug = String(row?.project || '').trim();
    if (!slug) continue;
    const policy = policies?.[slug] || null;
    const contract = resolvePublicationContract({ row, projectConfig: { gitPublish: policy || {} } });
    const authorityKey = JSON.stringify([slug, contract.authority, contract.remote, contract.branch]);
    if (!byProject.has(authorityKey)) byProject.set(authorityKey, { slug, rows: [], contract });
    byProject.get(authorityKey).rows.push(row);
  }

  const observations = [];
  const spawns = { total: 0, byProject: {} };
  for (const { slug, rows: projectRows, contract } of byProject.values()) {
    const projectRoot = projectRoots?.[slug] || null;
    const policy = projectConfigForPublicationContract({ gitPublish: policies?.[slug] || {} }, contract).gitPublish;
    // Policy conditions everything. Under commit-only a local integrated commit
    // IS shipped; demanding a remote there would misreport every commit-only
    // project (currently the large majority of them).
    const publicationRequired = contract.publicationRequired === true;
    let projectSpawns = 0;
    const countedRunGit = async (...args) => {
      projectSpawns += 1;
      return runGit(...args);
    };
    if (!projectRoot) {
      for (const row of projectRows) {
        observations.push({
          queueRowId: Number(row.id), project: slug, row, publicationRequired,
          resolvable: false, reason: 'project-root-unavailable',
        });
      }
      spawns.byProject[slug] = 0;
      continue;
    }

    // 1 spawn: every local branch tip in the project.
    const listed = await countedRunGit(projectRoot, ['for-each-ref', '--format=%(refname:short)%09%(objectname)', 'refs/heads'], { timeout: timeoutMs });
    const tips = new Map();
    if (gitSucceeded(listed)) {
      for (const line of String(listed.stdout || '').split(/\r?\n/)) {
        const tab = line.indexOf('\t');
        if (tab < 1) continue;
        tips.set(line.slice(0, tab).trim(), line.slice(tab + 1).trim().toLowerCase());
      }
    }

    // Every commit any row in this project names, asked about once.
    const perRow = projectRows.map(row => {
      const branches = runBranchNamesFor(row, [...tips.keys()]);
      const named = namedCommitCandidates(row);
      const branchTips = branches
        .map(name => ({ branch: name, tip: tips.get(name) || null }))
        .filter(entry => COMMIT_RE.test(entry.tip || ''));
      // Prefer a hash the row already names and whose run branch confirms it;
      // fall back to the run-branch tip when the row named nothing at all.
      const confirmed = branchTips.find(entry => named.includes(entry.tip)) || null;
      const attribution = confirmed || (named.length === 0 ? branchTips[0] || null : null);
      return { row, branches, named, attribution };
    });

    const allCommits = [...new Set(perRow.flatMap(entry => [
      ...entry.named,
      ...(entry.attribution ? [entry.attribution.tip] : []),
    ]))];
    const publicationBatch = await resolveAuthoritativePublications({
      projectRoot,
      candidateCommits: allCommits,
      canonicalRef: projectRows[0]?.canonical_ref || null,
      policy,
      publicationRequired,
      runGit: countedRunGit,
      timeoutMs,
      observeDirtyState: false,
    });
    const canonicalRef = publicationBatch.target?.localRef || null;
    const remoteRef = publicationBatch.target?.remoteTrackingRef || null;
    const publicationByCommit = new Map(publicationBatch.results.map(result => [result.candidateCommit, result]));

    for (const { row, branches, named, attribution } of perRow) {
      const integrated = normalized(row?.integrated_commit_hash);
      const deliveryCommit = COMMIT_RE.test(integrated) ? integrated : null;
      const publication = deliveryCommit ? publicationByCommit.get(deliveryCommit) || null : null;
      const onCanonical = publication?.evidence?.ancestryResult?.local?.outcome === 'ancestor'
        ? true
        : publication?.evidence?.ancestryResult?.local?.outcome === 'not-ancestor'
          ? false
          : null;
      const onRemote = publicationRequired
        ? publication?.evidence?.ancestryResult?.authoritative?.outcome === 'ancestor'
          ? true
          : publication?.evidence?.ancestryResult?.authoritative?.outcome === 'not-ancestor'
            ? false
            : null
        : null;
      // Commit-only ships on the local canonical ref; push-upstream needs the
      // remote. Either way this is derived, never read back from the row.
      const published = publication?.verdict === AUTHORITATIVE_PUBLICATION_VERDICTS.SHIPPED
        ? true
        : publication?.verdict === AUTHORITATIVE_PUBLICATION_VERDICTS.NOT_INTEGRATED
          ? false
          : null;
      const attributedPublication = attribution?.tip ? publicationByCommit.get(attribution.tip) || null : null;
      observations.push({
        queueRowId: Number(row.id),
        project: slug,
        row,
        resolvable: true,
        publicationRequired,
        canonicalRef,
        remoteRef,
        runBranches: branches,
        namedCommits: named,
        attributedCommit: attribution?.tip || null,
        attributedBranch: attribution?.branch || null,
        // A run-branch commit that is already on canonical is integrated work,
        // not stranded work; only unintegrated commits answer "did anything
        // survive this run".
        attributionIsUnintegrated: attribution
          ? attributedPublication?.verdict === AUTHORITATIVE_PUBLICATION_VERDICTS.NOT_INTEGRATED
            ? true
            : attributedPublication?.verdict === AUTHORITATIVE_PUBLICATION_VERDICTS.SHIPPED
              ? false
              : null
          : null,
        deliveryCommit,
        onCanonical,
        onRemote,
        published,
        publicationVerdict: publication,
        source: RUN_TRUTH_SOURCE_DERIVED,
        observedAt: new Date().toISOString(),
      });
    }
    spawns.byProject[slug] = projectSpawns;
    spawns.total += projectSpawns;
    log(`[run-truth] ${slug}: observed ${projectRows.length} row(s) with ${projectSpawns} git spawn(s)`);
  }
  return { observations, spawns };
}

/**
 * Re-derive a terminal reason once publication is settled. Only a reason that
 * records publication DOUBT is rewritten; a real failure keeps its state.
 */
export function publicationSettledTerminalReason(existing, { commit, ref, publicationRequired = true } = {}) {
  const reason = parseJsonField(existing);
  const state = String(reason?.state || '').trim().toUpperCase();
  if (!reason || !DOUBT_STATE_SET.has(state)) return null;
  const shortHash = COMMIT_RE.test(String(commit || '')) ? String(commit).slice(0, 8) : null;
  return {
    ...reason,
    state: 'SHIPPED',
    headline: publicationRequired
      ? `Published${shortHash ? ` · ${shortHash}` : ''}`
      : `Integrated${shortHash ? ` · ${shortHash}` : ''}`,
    evidence: {
      ...(reason.evidence || {}),
      source: RUN_TRUTH_SOURCE_DERIVED,
      publicationDerivation: {
        confirmed: true,
        commit: commit || null,
        ref: ref || null,
        publicationRequired,
        // The pre-publication observation is kept: it was true when written.
        supersededState: state,
        supersededHeadline: reason.headline || null,
      },
    },
  };
}

function settledWithoutCommit(row) {
  const verdict = normalized(row?.verdict) || normalized(row?.status);
  if (!['failed', 'partial'].includes(verdict)) return false;
  return !COMMIT_RE.test(normalized(row?.run_commit_hash))
    && !COMMIT_RE.test(normalized(row?.integrated_commit_hash));
}

/**
 * Correct stored rows from observations. Derivation wins on disagreement; the
 * stored fields remain a cache and are rewritten to match.
 *
 * Never changes a verdict. Filling in a commit the row denied is a record
 * correction; re-judging the run is not this pass's authority.
 */
export function applyDerivedRunTruth({
  db,
  observations = [],
  now = () => new Date().toISOString(),
  dryRun = false,
  log = () => {},
} = {}) {
  const corrections = [];
  const record = (observation, field, before, after, reason) => {
    corrections.push({
      queueRowId: observation.queueRowId,
      project: observation.project,
      promptNumber: observation.row?.prompt_number || null,
      field, before: before ?? null, after: after ?? null, reason,
    });
  };

  for (const observation of observations) {
    if (!observation?.resolvable) continue;
    const { row } = observation;
    const stamp = now();

    // FIRST — a row must not settle work-free while Git holds its commit.
    if (settledWithoutCommit(row) && observation.attributedCommit && observation.attributionIsUnintegrated !== false) {
      record(observation, 'run_commit_hash', row.run_commit_hash, observation.attributedCommit,
        `attributed from run branch ${observation.attributedBranch}`);
      if (!dryRun) {
        db.prepare(`UPDATE prompts
          SET run_commit_hash = ?,
              commit_verified_hash = COALESCE(commit_verified_hash, ?)
          WHERE id = ? AND run_commit_hash IS NULL`)
          .run(observation.attributedCommit, observation.attributedCommit, observation.queueRowId);
      }
    }

    if (!observation.deliveryCommit || observation.published === null) continue;

    const storedState = normalized(row.integration_push_state);
    if (observation.published) {
      // SECOND — publication confirmed. Stamp the confirmation and re-derive the
      // frozen pre-publication reason instead of preserving it.
      const settledState = observation.publicationRequired ? 'pushed' : 'not-required';
      if (storedState !== settledState || !row.push_confirmed_at) {
        record(observation, 'integration_push_state',
          `${row.integration_push_state || 'null'} / confirmed_at=${row.push_confirmed_at || 'null'}`,
          `${settledState} / confirmed_at=${row.push_confirmed_at || stamp}`,
          `derived on ${observation.publicationRequired ? observation.remoteRef : observation.canonicalRef}`);
        if (!dryRun) {
          db.prepare(`UPDATE prompts
            SET integration_push_state = ?,
                push_confirmed_at = COALESCE(push_confirmed_at, ?),
                push_error = NULL
            WHERE id = ?`).run(settledState, stamp, observation.queueRowId);
        }
      }
      const rederived = publicationSettledTerminalReason(row.terminal_reason, {
        commit: observation.deliveryCommit,
        ref: observation.publicationRequired ? observation.remoteRef : observation.canonicalRef,
        publicationRequired: observation.publicationRequired,
      });
      if (rederived) {
        const before = parseJsonField(row.terminal_reason)?.state || null;
        record(observation, 'terminal_reason.state', before, rederived.state,
          'publication confirmed after the reason was written');
        if (!dryRun) {
          db.prepare('UPDATE prompts SET terminal_reason = ? WHERE id = ?')
            .run(JSON.stringify(rederived), observation.queueRowId);
        }
      }
      continue;
    }

    // THIRD — derivation contradicts the stored claim. Correct the cache.
    if (storedState === 'pushed' || row.push_confirmed_at) {
      record(observation, 'integration_push_state',
        `pushed / confirmed_at=${row.push_confirmed_at || 'null'}`,
        'integrated-awaiting-push / confirmed_at=null',
        `commit is not contained in ${observation.publicationRequired ? observation.remoteRef : observation.canonicalRef}`);
      if (!dryRun) {
        db.prepare(`UPDATE prompts
          SET integration_push_state = 'integrated-awaiting-push',
              push_confirmed_at = NULL
          WHERE id = ?`).run(observation.queueRowId);
      }
    }
  }
  if (corrections.length) log(`[run-truth] applied ${corrections.length} correction(s)${dryRun ? ' (dry run)' : ''}`);
  return corrections;
}

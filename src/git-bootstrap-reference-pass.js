import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { getGitBootstrapRun } from './git-bootstrap.js';
import { listGitImportEntries } from './git-import-entry-store.js';
import {
  hasGitImportSourceMarker,
  resolveReferenceDeltaPath,
  stripForeignGitImportReferenceBlocks,
  wrapGitImportReferenceBlock,
} from './reference-delta.js';
import {
  countPendingReferenceEntries,
  findLatestReferenceDoc,
  renderReferenceDeltaTemplate,
} from './reference-staleness.js';

const FULL_HASH_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TERMINAL_OUTCOMES = new Set(['survivor', 'rejected']);
const COST_UNITS = new Set(['credits', 'dollars']);

function requiredText(value, field) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`${field} is required.`);
  return text;
}

function fullHash(value, field = 'source commit hash') {
  const hash = requiredText(value, field).toLowerCase();
  if (!FULL_HASH_RE.test(hash)) throw new Error(`${field} must be a full commit hash.`);
  return hash;
}

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function parseJson(value, field) {
  try { return JSON.parse(String(value)); } catch { throw new Error(`${field} is unreadable.`); }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function positiveNumber(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${field} must be a positive number.`);
  return number;
}

function nowIso(now) {
  const value = now();
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new Error('now() must return a valid Date.');
  return value.toISOString();
}

export function ensureGitBootstrapReferencePassSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS git_bootstrap_classifier_ledger (
      project TEXT NOT NULL,
      source_commit_hash TEXT NOT NULL,
      classifier_version TEXT NOT NULL,
      bootstrap_run_id TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      billing_transaction_id TEXT,
      result TEXT NOT NULL,
      terminal INTEGER NOT NULL CHECK (terminal IN (0, 1)),
      classified_at TEXT NOT NULL,
      PRIMARY KEY (project, source_commit_hash, classifier_version)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS git_bootstrap_classifier_cursor (
      project TEXT NOT NULL,
      classifier_version TEXT NOT NULL,
      source_commit_hash TEXT,
      topological_position INTEGER,
      bootstrap_run_id TEXT NOT NULL,
      PRIMARY KEY (project, classifier_version),
      CHECK (
        (source_commit_hash IS NULL AND topological_position IS NULL)
        OR (source_commit_hash IS NOT NULL AND topological_position IS NOT NULL)
      )
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS git_bootstrap_cost_consents (
      consent_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      bootstrap_run_id TEXT NOT NULL,
      source_head TEXT NOT NULL,
      candidate_commit_hashes_json TEXT NOT NULL,
      classifier_version TEXT NOT NULL,
      classifier_model TEXT NOT NULL,
      cost_unit TEXT NOT NULL CHECK (cost_unit IN ('credits', 'dollars')),
      estimated_spend REAL NOT NULL CHECK (estimated_spend >= 0),
      maximum_spend REAL NOT NULL CHECK (maximum_spend >= 0),
      expires_at TEXT NOT NULL,
      user_identity TEXT NOT NULL,
      granted_at TEXT NOT NULL,
      consumed_at TEXT,
      invalidated_at TEXT
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS git_bootstrap_registry_drafts (
      draft_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      bootstrap_run_id TEXT NOT NULL,
      draft_path TEXT NOT NULL,
      authoritative_path TEXT NOT NULL,
      delta_path TEXT NOT NULL,
      delta_hash TEXT NOT NULL,
      registry_hash TEXT NOT NULL,
      candidate_hash TEXT NOT NULL,
      diff_text TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'rejected')),
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      reviewed_by TEXT,
      reviewed_at TEXT
    ) WITHOUT ROWID;
  `);
}

export function assertVerifiedGitBootstrapRun({ db, project, bootstrapRunId, currentHead }) {
  ensureGitBootstrapReferencePassSchema(db);
  const slug = requiredText(project, 'project').toLowerCase();
  const run = getGitBootstrapRun(db, bootstrapRunId);
  if (!run) throw new Error('Verified A2 run record was not found.');
  if (run.project !== slug) throw new Error('Verified A2 run belongs to a different project.');
  if (run.verification_status !== 'passed') throw new Error('A2 verification_status must be passed.');
  if (fullHash(run.source_head, 'A2 source_HEAD') !== fullHash(currentHead, 'current HEAD')) {
    throw new Error('A2 run is stale because repository HEAD changed.');
  }

  const evidence = parseJson(run.dry_run_evidence_json, 'A2 dry-run evidence');
  const expectedHashes = parseJson(run.entry_hashes_json, 'A2 entry hashes').map((hash) => fullHash(hash));
  if (new Set(expectedHashes).size !== expectedHashes.length) throw new Error('A2 run contains mixed or duplicate commit identities.');
  if (Number(run.persisted_entry_count) !== expectedHashes.length) throw new Error('A2 persisted entry count is partial.');
  if (fullHash(evidence.HEAD, 'dry-run evidence HEAD') !== run.source_head) throw new Error('A2 dry-run evidence is stale.');
  if (!Array.isArray(evidence.candidate_hashes)
    || canonicalJson(evidence.candidate_hashes.map((hash) => fullHash(hash))) !== canonicalJson(expectedHashes)) {
    throw new Error('A2 dry-run evidence does not match the persisted commit set.');
  }
  if (Number(evidence.counts?.unparseable) !== Number(run.unparseable_count)) {
    throw new Error('A2 unparseable count does not match dry-run evidence.');
  }

  const entries = listGitImportEntries(db, slug)
    .filter((entry) => entry.bootstrap_run_id === run.bootstrap_run_id);
  const actualHashes = entries.map((entry) => entry.source_commit_hash);
  if (entries.length !== Number(run.persisted_entry_count)
    || canonicalJson(actualHashes) !== canonicalJson(expectedHashes)) {
    throw new Error('A2 import is mixed, stale, or only partially persisted.');
  }
  if (entries.some((entry) => entry.source_commit_state === 'missing_from_current_history')) {
    throw new Error('A2 import contains commits missing from current history.');
  }
  if (entries.some((entry) => Number(entry.apollo_context_eligible) !== 0)) {
    throw new Error('A2 foreign-context exclusion constraint is not enforced.');
  }
  return { run, evidence, entries };
}

export function adaptGitImportEntryForReferenceClassifier(entry) {
  const files = parseJson(entry.files_json || '[]', 'git import files');
  const metadata = {
    source: 'git-import',
    source_commit_hash: fullHash(entry.source_commit_hash),
    parse_kind: entry.parse_kind,
    classifier_scope: 'reference-delta-only',
    apollo_context_eligible: false,
    files,
  };
  return {
    status: 'completed',
    prompt_number: entry.parse_kind === 'native-format' ? entry.imported_prompt_number : null,
    content: entry.subject,
    title: entry.description,
    completed_at: entry.committed_at,
    metadata: JSON.stringify(metadata),
    source: 'git-import',
    source_commit_hash: entry.source_commit_hash,
    parse_kind: entry.parse_kind,
  };
}

function liveLargeDiffThresholds(config) {
  const raw = config?.settings?.gitBootstrapClassifierLargeDiffThresholds;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Live gitBootstrapClassifierLargeDiffThresholds config is required.');
  }
  const thresholds = {
    fileCount: positiveNumber(raw.fileCount, 'large-diff fileCount threshold'),
    inputBytes: positiveNumber(raw.inputBytes, 'large-diff inputBytes threshold'),
    tokenEstimate: positiveNumber(raw.tokenEstimate, 'large-diff tokenEstimate threshold'),
  };
  return thresholds;
}

function costConfig(config) {
  const raw = config?.settings?.gitBootstrapClassifierCost;
  if (!raw || typeof raw !== 'object' || !COST_UNITS.has(raw.unit)) {
    throw new Error('Live gitBootstrapClassifierCost config with credits/dollars unit is required.');
  }
  return {
    unit: raw.unit,
    perThousandInputTokens: positiveNumber(raw.perThousandInputTokens, 'classifier cost rate'),
    maximumMultiplier: positiveNumber(raw.maximumMultiplier, 'classifier maximum multiplier'),
  };
}

function classifierPlan({ db, config, project, bootstrapRunId, currentHead, classifierVersion, model }) {
  const slug = requiredText(project, 'project').toLowerCase();
  const verified = assertVerifiedGitBootstrapRun({ db, project: slug, bootstrapRunId, currentHead });
  const version = requiredText(classifierVersion, 'classifierVersion');
  const classifierModel = requiredText(model, 'model');
  const thresholds = liveLargeDiffThresholds(config);
  const pricing = costConfig(config);
  const existingRows = db.prepare(`
    SELECT * FROM git_bootstrap_classifier_ledger
     WHERE project = ? AND classifier_version = ?
  `).all(slug, version);
  const existing = new Map(existingRows.map((row) => [row.source_commit_hash, row]));
  const reusable = [];
  const candidates = [];
  const flagged = [];

  for (const entry of verified.entries) {
    const input = adaptGitImportEntryForReferenceClassifier(entry);
    const inputHash = sha256(canonicalJson(input));
    const prior = existing.get(entry.source_commit_hash);
    if (prior && prior.input_hash !== inputHash) {
      throw new Error(`Commit ${entry.source_commit_hash} changed input under the same classifier_version; bump the version and request fresh consent.`);
    }
    if (prior?.terminal === 1) {
      reusable.push({ entry, input, inputHash, ledger: prior });
      continue;
    }
    const inputBytes = Buffer.byteLength(canonicalJson(input));
    const metrics = {
      metric: 'file_count_or_adapter_input_bytes_or_token_estimate',
      fileCount: JSON.parse(entry.files_json || '[]').length,
      inputBytes,
      tokenEstimate: Math.ceil(inputBytes / 4),
      diffTruncated: false,
    };
    const planned = { entry, input, inputHash, metrics, ledger: prior || null };
    if (metrics.fileCount > thresholds.fileCount
      || metrics.inputBytes > thresholds.inputBytes
      || metrics.tokenEstimate > thresholds.tokenEstimate) flagged.push(planned);
    else candidates.push(planned);
  }

  const totalTokens = candidates.reduce((sum, item) => (
    item.ledger?.billing_transaction_id ? sum : sum + item.metrics.tokenEstimate
  ), 0);
  const estimatedSpend = Number(((totalTokens / 1000) * pricing.perThousandInputTokens).toFixed(6));
  const maximumSpend = Number((estimatedSpend * pricing.maximumMultiplier).toFixed(6));
  return {
    ...verified,
    project: slug,
    classifierVersion: version,
    model: classifierModel,
    thresholds,
    pricing,
    reusable,
    candidates,
    flagged,
    estimate: {
      unit: pricing.unit,
      estimated: estimatedSpend,
      maximum: maximumSpend,
      tokenEstimate: totalTokens,
      billableCommitHashes: candidates
        .filter((item) => !item.ledger?.billing_transaction_id)
        .map((item) => item.entry.source_commit_hash),
      candidateCommitHashes: candidates.map((item) => item.entry.source_commit_hash),
    },
  };
}

export function estimateGitBootstrapReferencePass(args) {
  const plan = classifierPlan(args);
  return {
    bootstrap_run_id: plan.run.bootstrap_run_id,
    source_HEAD: plan.run.source_head,
    classifier_version: plan.classifierVersion,
    classifier_model: plan.model,
    candidate_commit_hashes: plan.estimate.candidateCommitHashes,
    reusable_commit_hashes: plan.reusable.map((item) => item.entry.source_commit_hash),
    large_diff_commits: plan.flagged.map((item) => ({
      source_commit_hash: item.entry.source_commit_hash,
      metrics: item.metrics,
      disposition: 'deferred_for_scoped_review',
    })),
    cost: {
      unit: plan.estimate.unit,
      estimated: plan.estimate.estimated,
      maximum_charge: plan.estimate.maximum,
      billable_commit_hashes: plan.estimate.billableCommitHashes,
    },
    batching: {
      batch_size: positiveNumber(args.config?.settings?.gitBootstrapClassifierBatchSize, 'classifier batch size'),
      throttle_ms: positiveNumber(args.config?.settings?.gitBootstrapClassifierThrottleMs, 'classifier throttle'),
    },
    note: 'Most historical commits are expected to be rejected by unchanged chore/docs/log-only heuristics; that is a successful import outcome.',
  };
}

export function createGitBootstrapCostConsent({
  db, config, project, bootstrapRunId, currentHead, classifierVersion, model,
  userIdentity, expiresAt, maximumSpend, consentGranted = false, now = () => new Date(),
}) {
  if (consentGranted !== true) throw new Error('Explicit scoped cost consent is required.');
  const plan = classifierPlan({ db, config, project, bootstrapRunId, currentHead, classifierVersion, model });
  const identity = requiredText(userIdentity, 'userIdentity');
  const expiry = new Date(requiredText(expiresAt, 'expiresAt'));
  const grantedAt = nowIso(now);
  if (Number.isNaN(expiry.getTime()) || expiry.getTime() <= Date.parse(grantedAt)) throw new Error('Consent expiration must be in the future.');
  const ceiling = Number(maximumSpend);
  if (!Number.isFinite(ceiling) || ceiling < plan.estimate.maximum) {
    throw new Error(`Maximum spend must cover the displayed maximum charge of ${plan.estimate.maximum} ${plan.estimate.unit}.`);
  }
  const consentId = randomUUID();
  db.prepare(`
    INSERT INTO git_bootstrap_cost_consents (
      consent_id, project, bootstrap_run_id, source_head,
      candidate_commit_hashes_json, classifier_version, classifier_model,
      cost_unit, estimated_spend, maximum_spend, expires_at,
      user_identity, granted_at, consumed_at, invalidated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
  `).run(
    consentId, plan.project, plan.run.bootstrap_run_id, plan.run.source_head,
    JSON.stringify(plan.estimate.candidateCommitHashes), plan.classifierVersion, plan.model,
    plan.estimate.unit, plan.estimate.estimated, ceiling, expiry.toISOString(),
    identity, grantedAt,
  );
  return {
    consent_id: consentId,
    bootstrap_run_id: bootstrapRunId,
    candidate_commit_hashes: plan.estimate.candidateCommitHashes,
    classifier_version: plan.classifierVersion,
    classifier_model: plan.model,
    estimated_spend: plan.estimate.estimated,
    maximum_spend: ceiling,
    cost_unit: plan.estimate.unit,
    expiration: expiry.toISOString(),
    user_identity: identity,
    source_HEAD: plan.run.source_head,
  };
}

function validateConsent({ db, consentId, plan, currentHead, userIdentity, now }) {
  const consent = db.prepare('SELECT * FROM git_bootstrap_cost_consents WHERE consent_id = ?')
    .get(requiredText(consentId, 'consentId'));
  if (!consent) throw new Error('Scoped cost consent was not found.');
  if (consent.consumed_at || consent.invalidated_at) throw new Error('Scoped cost consent is no longer active.');
  if (Date.parse(consent.expires_at) <= Date.parse(now)) throw new Error('Scoped cost consent expired.');
  const expectedHashes = plan.estimate.candidateCommitHashes;
  const scopedHashes = parseJson(consent.candidate_commit_hashes_json, 'consent candidate hashes');
  if (consent.project !== plan.project
    || consent.bootstrap_run_id !== plan.run.bootstrap_run_id
    || consent.source_head !== plan.run.source_head
    || consent.classifier_version !== plan.classifierVersion
    || consent.classifier_model !== plan.model
    || consent.user_identity !== requiredText(userIdentity, 'userIdentity')
    || canonicalJson(scopedHashes) !== canonicalJson(expectedHashes)) {
    db.prepare('UPDATE git_bootstrap_cost_consents SET invalidated_at = ? WHERE consent_id = ?').run(now, consent.consent_id);
    throw new Error('Scoped cost consent no longer matches the repository, candidates, classifier, model, or user.');
  }
  if (Number(consent.maximum_spend) < plan.estimate.maximum) throw new Error('Current maximum estimate exceeds scoped consent.');
  return consent;
}

function ledgerResult(row) {
  return row ? parseJson(row.result, 'classifier ledger result') : null;
}

function appendSurvivor({ projectPath, project, contextDir, projectName, item, result }) {
  const relativePath = resolveReferenceDeltaPath(project, contextDir);
  const path = join(projectPath, ...relativePath.split('/'));
  let content = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (hasGitImportSourceMarker(content, item.entry.source_commit_hash)) return { appended: false, path, relativePath };
  mkdirSync(dirname(path), { recursive: true });
  if (!content) {
    content = renderReferenceDeltaTemplate(projectName || project, project);
    writeFileSync(path, content, 'utf8');
  }
  const wrapped = wrapGitImportReferenceBlock(result.block, {
    sourceCommitHash: item.entry.source_commit_hash,
    parseKind: item.entry.parse_kind,
  });
  appendFileSync(path, `\n\n${wrapped}\n`, 'utf8');
  return { appended: true, path, relativePath };
}

function persistLedger(db, { project, item, classifierVersion, bootstrapRunId, result, at }) {
  const priorBilling = item.ledger?.billing_transaction_id || null;
  const nextBilling = result.billing_transaction_id ? String(result.billing_transaction_id) : null;
  if (priorBilling && nextBilling && priorBilling !== nextBilling) {
    throw new Error(`Classifier retry for ${item.entry.source_commit_hash} attempted a new billing transaction.`);
  }
  const billing = priorBilling || nextBilling;
  const terminal = TERMINAL_OUTCOMES.has(result.outcome) ? 1 : 0;
  db.prepare(`
    INSERT INTO git_bootstrap_classifier_ledger (
      project, source_commit_hash, classifier_version, bootstrap_run_id,
      input_hash, billing_transaction_id, result, terminal, classified_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project, source_commit_hash, classifier_version) DO UPDATE SET
      bootstrap_run_id = excluded.bootstrap_run_id,
      input_hash = excluded.input_hash,
      billing_transaction_id = COALESCE(git_bootstrap_classifier_ledger.billing_transaction_id, excluded.billing_transaction_id),
      result = excluded.result,
      terminal = excluded.terminal,
      classified_at = excluded.classified_at
  `).run(
    project, item.entry.source_commit_hash, classifierVersion, bootstrapRunId,
    item.inputHash, billing, JSON.stringify(result), terminal, at,
  );
}

function advanceCommitCursor(db, { project, classifierVersion, bootstrapRunId, entries }) {
  const rows = db.prepare(`
    SELECT source_commit_hash, terminal FROM git_bootstrap_classifier_ledger
     WHERE project = ? AND classifier_version = ?
  `).all(project, classifierVersion);
  const terminal = new Map(rows.map((row) => [row.source_commit_hash, Number(row.terminal) === 1]));
  let boundary = null;
  for (const entry of entries) {
    if (!terminal.get(entry.source_commit_hash)) break;
    boundary = entry;
  }
  db.prepare(`
    INSERT INTO git_bootstrap_classifier_cursor (
      project, classifier_version, source_commit_hash, topological_position, bootstrap_run_id
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(project, classifier_version) DO UPDATE SET
      source_commit_hash = excluded.source_commit_hash,
      topological_position = excluded.topological_position,
      bootstrap_run_id = excluded.bootstrap_run_id
  `).run(
    project, classifierVersion, boundary?.source_commit_hash || null,
    boundary?.topological_position ?? null, bootstrapRunId,
  );
  return boundary?.source_commit_hash || null;
}

export async function runGitBootstrapReferencePass({
  db, config, project, projectPath, projectName, contextDir = 'context', bootstrapRunId,
  currentHead, classifierVersion, model, consentId, userIdentity, classifier,
  liveReconciliationThreshold, now = () => new Date(), wait = async () => {},
}) {
  if (typeof classifier !== 'function') throw new Error('Existing reference-delta classifier callback is required.');
  const threshold = Number(liveReconciliationThreshold);
  if (!Number.isSafeInteger(threshold) || threshold <= 0) {
    throw new Error('Live reconciliation threshold is missing or unreadable; reconciliation fails closed.');
  }
  const plan = classifierPlan({ db, config, project, bootstrapRunId, currentHead, classifierVersion, model });
  const at = nowIso(now);
  const consent = plan.candidates.length > 0
    ? validateConsent({ db, consentId, plan, currentHead, userIdentity, now: at })
    : null;
  const batchSize = Math.floor(positiveNumber(config.settings?.gitBootstrapClassifierBatchSize, 'classifier batch size'));
  const throttleMs = positiveNumber(config.settings?.gitBootstrapClassifierThrottleMs, 'classifier throttle');

  for (const item of plan.flagged) {
    persistLedger(db, {
      project: plan.project, item, classifierVersion, bootstrapRunId, at,
      result: { outcome: 'deferred_large_diff', metrics: item.metrics, billing_transaction_id: null },
    });
  }

  const invoked = [];
  for (let offset = 0; offset < plan.candidates.length; offset += batchSize) {
    const batch = plan.candidates.slice(offset, offset + batchSize);
    let responses;
    try {
      responses = await classifier(batch.map((item) => item.input), {
        classifierVersion,
        model,
        billingIdempotencyKeys: batch.map((item) => `${item.entry.source_commit_hash}:${classifierVersion}:${item.inputHash}`),
        previousBillingTransactionIds: batch.map((item) => item.ledger?.billing_transaction_id || null),
      });
      if (!Array.isArray(responses) || responses.length !== batch.length) {
        throw new Error('Classifier returned a partial batch.');
      }
    } catch (error) {
      responses = batch.map(() => ({ outcome: 'failed', error: String(error?.message || error) }));
    }

    for (let index = 0; index < batch.length; index += 1) {
      const item = batch[index];
      const response = responses[index] || { outcome: 'failed', error: 'missing classifier response' };
      if (!['survivor', 'rejected', 'failed'].includes(response.outcome)) {
        response.outcome = 'failed';
        response.error = 'invalid classifier outcome';
      }
      if (response.outcome === 'survivor' && !String(response.block || '').trim()) {
        response.outcome = 'failed';
        response.error = 'classifier survivor omitted markdown block';
      }
      if (response.outcome === 'survivor') {
        appendSurvivor({ projectPath, project: plan.project, contextDir, projectName, item, result: response });
      }
      persistLedger(db, { project: plan.project, item, classifierVersion, bootstrapRunId, result: response, at });
      invoked.push(item.entry.source_commit_hash);
    }
    if (offset + batchSize < plan.candidates.length) await wait(throttleMs);
  }

  const cursor = advanceCommitCursor(db, {
    project: plan.project, classifierVersion, bootstrapRunId, entries: plan.entries,
  });
  if (consent) {
    db.prepare('UPDATE git_bootstrap_cost_consents SET consumed_at = ? WHERE consent_id = ?').run(at, consent.consent_id);
  }

  const deltaPath = join(projectPath, ...resolveReferenceDeltaPath(plan.project, contextDir).split('/'));
  const pendingEntries = existsSync(deltaPath) ? countPendingReferenceEntries(readFileSync(deltaPath, 'utf8')) : 0;
  return {
    bootstrap_run_id: bootstrapRunId,
    classifier_version: classifierVersion,
    invoked_commit_hashes: invoked,
    reused_commit_hashes: plan.reusable.map((item) => item.entry.source_commit_hash),
    deferred_large_diff_hashes: plan.flagged.map((item) => item.entry.source_commit_hash),
    contiguous_cursor_commit_hash: cursor,
    pending_delta_entries: pendingEntries,
    reconciliation: pendingEntries >= threshold
      ? { offered: true, threshold, action: 'create_draft_for_review' }
      : { offered: false, threshold },
    plain_language_result: 'High rejection is expected: unchanged heuristics discard chores, docs, logs, fixes, and already-covered capabilities. Rejection is not an import failure.',
  };
}

function simpleDiff(before, after) {
  const beforeLines = String(before || '').split(/\r?\n/);
  const afterLines = String(after || '').split(/\r?\n/);
  const beforeSet = new Set(beforeLines);
  const afterSet = new Set(afterLines);
  return [
    ...beforeLines.filter((line) => !afterSet.has(line)).map((line) => `- ${line}`),
    ...afterLines.filter((line) => !beforeSet.has(line)).map((line) => `+ ${line}`),
  ].join('\n');
}

export async function createGitBootstrapRegistryDraft({
  db, project, projectPath, projectName, contextDir = 'context', bootstrapRunId,
  userIdentity, reconcile, now = () => new Date(), liveReconciliationThreshold,
}) {
  ensureGitBootstrapReferencePassSchema(db);
  if (typeof reconcile !== 'function') throw new Error('Registry reconciliation callback is required.');
  const slug = requiredText(project, 'project').toLowerCase();
  const threshold = Number(liveReconciliationThreshold);
  if (!Number.isSafeInteger(threshold) || threshold <= 0) throw new Error('Live reconciliation threshold is missing or unreadable; reconciliation fails closed.');
  const deltaPath = join(projectPath, ...resolveReferenceDeltaPath(slug, contextDir).split('/'));
  const rawDelta = readFileSync(deltaPath, 'utf8');
  if (countPendingReferenceEntries(rawDelta) < threshold) throw new Error('Live reconciliation threshold has not been reached.');
  const safeDelta = stripForeignGitImportReferenceBlocks(rawDelta);
  const currentPath = findLatestReferenceDoc(projectPath, slug, contextDir);
  const currentRegistry = currentPath ? readFileSync(currentPath, 'utf8') : '';
  const authoritativePath = currentPath || join(projectPath, contextDir, 'core', `${slug}-reference-v1.md`);
  const candidate = String(await reconcile({
    project: slug, projectName: projectName || slug,
    currentRegistry, delta: safeDelta,
  }) || '').trim();
  if (!candidate) throw new Error('Registry reconciler returned an empty draft.');
  if (/orbit-git-import:v1[^>]*format=foreign-format/i.test(candidate)) {
    throw new Error('Foreign-format content cannot enter a registry draft.');
  }

  const draftId = randomUUID();
  const draftPath = join(projectPath, contextDir, 'review-drafts', `${basename(authoritativePath, '.md')}-draft-${draftId}.md`);
  mkdirSync(dirname(draftPath), { recursive: true });
  writeFileSync(draftPath, `${candidate}\n`, 'utf8');
  const createdAt = nowIso(now);
  const diff = simpleDiff(currentRegistry, candidate);
  db.prepare(`
    INSERT INTO git_bootstrap_registry_drafts (
      draft_id, project, bootstrap_run_id, draft_path, authoritative_path, delta_path,
      delta_hash, registry_hash, candidate_hash, diff_text, status,
      created_by, created_at, reviewed_by, reviewed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, NULL, NULL)
  `).run(
    draftId, slug, bootstrapRunId, draftPath, authoritativePath, deltaPath,
    sha256(rawDelta), sha256(currentRegistry), sha256(candidate), diff,
    requiredText(userIdentity, 'userIdentity'), createdAt,
  );
  return { draft_id: draftId, status: 'draft', draft_path: draftPath, authoritative_path: authoritativePath, diff };
}

export function reviewGitBootstrapRegistryDraft({ db, draftId, decision, userIdentity, now = () => new Date() }) {
  ensureGitBootstrapReferencePassSchema(db);
  if (!['approve', 'reject'].includes(decision)) throw new Error('decision must be approve or reject.');
  const row = db.prepare('SELECT * FROM git_bootstrap_registry_drafts WHERE draft_id = ?').get(requiredText(draftId, 'draftId'));
  if (!row || row.status !== 'draft') throw new Error('Active registry draft was not found.');
  const reviewedAt = nowIso(now);
  if (decision === 'reject') {
    db.prepare(`UPDATE git_bootstrap_registry_drafts SET status = 'rejected', reviewed_by = ?, reviewed_at = ? WHERE draft_id = ?`)
      .run(requiredText(userIdentity, 'userIdentity'), reviewedAt, draftId);
    return { draft_id: draftId, status: 'rejected', authoritative_registry_untouched: true };
  }

  const currentDelta = readFileSync(row.delta_path, 'utf8');
  const currentRegistry = existsSync(row.authoritative_path) ? readFileSync(row.authoritative_path, 'utf8') : '';
  const candidate = readFileSync(row.draft_path, 'utf8');
  if (sha256(currentDelta) !== row.delta_hash) throw new Error('Registry draft is stale because the delta changed underneath it.');
  if (sha256(currentRegistry) !== row.registry_hash) throw new Error('Registry draft is stale because the authoritative registry changed.');
  if (sha256(candidate.trim()) !== row.candidate_hash) throw new Error('Registry draft content changed after creation.');
  if (/orbit-git-import:v1[^>]*format=foreign-format/i.test(candidate)) throw new Error('Foreign-format content cannot enter the authoritative registry.');
  mkdirSync(dirname(row.authoritative_path), { recursive: true });
  writeFileSync(row.authoritative_path, candidate, 'utf8');
  db.prepare(`UPDATE git_bootstrap_registry_drafts SET status = 'approved', reviewed_by = ?, reviewed_at = ? WHERE draft_id = ?`)
    .run(requiredText(userIdentity, 'userIdentity'), reviewedAt, draftId);
  return { draft_id: draftId, status: 'approved', authoritative_path: row.authoritative_path };
}

export function getGitBootstrapClassifierLedger(db, project) {
  ensureGitBootstrapReferencePassSchema(db);
  return db.prepare(`
    SELECT * FROM git_bootstrap_classifier_ledger
     WHERE project = ? ORDER BY classifier_version, source_commit_hash
  `).all(requiredText(project, 'project').toLowerCase()).map((row) => ({ ...row, parsed_result: ledgerResult(row) }));
}

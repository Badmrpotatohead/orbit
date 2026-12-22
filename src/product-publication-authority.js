import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

import { defaultPublishRunGit } from './git-publish-state.js';

export const PRODUCT_PUBLICATION_AUTHORITY_CONTRACT = 'product-publication-authority-v1';
export const PRODUCT_PUBLICATION_AUTHORITY_STATE = 'PRODUCT_PUBLICATION_AUTHORITY_PROVEN';
export const PRODUCT_PUBLICATION_THREAT_MODEL = 'trusted-same-operator-account-v1';

const FULL_COMMIT_RE = /^[0-9a-f]{40}$/;
const REPOSITORY_ID_RE = /^git-common-dir:[0-9a-f]{64}$/;
const RECEIPT_KINDS = Object.freeze(['publication', 'completion', 'terminal_settlement']);

const stableValue = value => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value ?? null;
};
const stableJson = value => JSON.stringify(stableValue(value));
const digest = value => createHash('sha256').update(String(value)).digest('hex');
const nowIso = () => new Date().toISOString();

function requiredString(value, field) {
  const normalized = String(value || '').trim();
  if (!normalized) throw new TypeError(`${field} is required`);
  return normalized;
}

function positiveInteger(value, field) {
  const normalized = Number(value);
  if (!Number.isSafeInteger(normalized) || normalized <= 0) throw new TypeError(`${field} must be a positive integer`);
  return normalized;
}

function fullCommit(value, field) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!FULL_COMMIT_RE.test(normalized)) throw new TypeError(`${field} must be a full commit`);
  return normalized;
}

function targetRef(value) {
  const normalized = requiredString(value, 'targetRef');
  if (!normalized.startsWith('refs/heads/')) throw new TypeError('targetRef must be a full refs/heads ref');
  return normalized;
}

function normalizedPath(value, field) {
  return resolve(requiredString(value, field));
}

function comparablePath(value) {
  const normalized = normalizedPath(value, 'path').replaceAll('\\', '/').replace(/\/$/, '');
  return process.platform === 'win32' || process.platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

function normalizeClaim(input = {}) {
  const repositoryIdentity = requiredString(input.repositoryIdentity, 'repositoryIdentity');
  if (!REPOSITORY_ID_RE.test(repositoryIdentity)) throw new TypeError('repositoryIdentity must be resolved');
  return stableValue({
    schemaVersion: 1,
    repositoryIdentity,
    project: requiredString(input.project, 'project'),
    queueRowId: positiveInteger(input.queueRowId, 'queueRowId'),
    runId: requiredString(input.runId, 'runId'),
    promptNumber: positiveInteger(input.promptNumber, 'promptNumber'),
    sourceCommit: fullCommit(input.sourceCommit, 'sourceCommit'),
    targetRemote: requiredString(input.targetRemote, 'targetRemote'),
    targetRef: targetRef(input.targetRef),
    ownerIdentity: requiredString(input.ownerIdentity, 'ownerIdentity'),
    worktreePath: normalizedPath(input.worktreePath, 'worktreePath'),
  });
}

function storedLease(row) {
  if (!row) return null;
  return { ...JSON.parse(row.claim_json), leaseId: row.lease_id, createdAt: row.created_at };
}

export function ensureProductPublicationAuthoritySchema(db) {
  if (!db?.exec || !db?.prepare) throw new TypeError('SQLite database is required');
  db.exec(`
    CREATE TABLE IF NOT EXISTS product_publication_leases (
      lease_id TEXT PRIMARY KEY,
      repository_identity TEXT NOT NULL,
      project TEXT NOT NULL,
      queue_row_id INTEGER NOT NULL,
      run_id TEXT NOT NULL,
      source_commit TEXT NOT NULL,
      target_ref TEXT NOT NULL,
      owner_identity TEXT NOT NULL,
      claim_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS product_publication_lease_slots (
      repository_identity TEXT PRIMARY KEY,
      lease_id TEXT NOT NULL REFERENCES product_publication_leases(lease_id),
      claimed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS product_publication_lease_events (
      event_id TEXT PRIMARY KEY,
      lease_id TEXT NOT NULL REFERENCES product_publication_leases(lease_id),
      state TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      observed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS product_publication_receipts (
      receipt_id TEXT PRIMARY KEY,
      lease_id TEXT NOT NULL REFERENCES product_publication_leases(lease_id),
      receipt_kind TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (lease_id, receipt_kind)
    );
    CREATE TRIGGER IF NOT EXISTS trg_product_publication_leases_append_only_update
      BEFORE UPDATE ON product_publication_leases BEGIN SELECT RAISE(ABORT, 'product_publication_leases is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_product_publication_leases_append_only_delete
      BEFORE DELETE ON product_publication_leases BEGIN SELECT RAISE(ABORT, 'product_publication_leases is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_product_publication_lease_events_append_only_update
      BEFORE UPDATE ON product_publication_lease_events BEGIN SELECT RAISE(ABORT, 'product_publication_lease_events is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_product_publication_lease_events_append_only_delete
      BEFORE DELETE ON product_publication_lease_events BEGIN SELECT RAISE(ABORT, 'product_publication_lease_events is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_product_publication_receipts_append_only_update
      BEFORE UPDATE ON product_publication_receipts BEGIN SELECT RAISE(ABORT, 'product_publication_receipts is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS trg_product_publication_receipts_append_only_delete
      BEFORE DELETE ON product_publication_receipts BEGIN SELECT RAISE(ABORT, 'product_publication_receipts is append-only'); END;
  `);
}

function receiptIdentity(receipt = {}) {
  return stableValue({
    project: receipt.project,
    queueRowId: receipt.queueRowId,
    runId: receipt.runId,
    promptNumber: receipt.promptNumber,
    sourceCommit: receipt.sourceCommit,
    integratedCommit: receipt.integratedCommit,
    targetRemote: receipt.targetRemote,
    targetRef: receipt.targetRef,
    ownerIdentity: receipt.ownerIdentity,
    worktreePath: receipt.worktreePath,
    finalState: receipt.finalState,
  });
}

export function verifyProductPublicationReceiptAgreement({ lease, publication, completion, terminalSettlement } = {}) {
  const failures = [];
  if (!lease) failures.push('lease-missing');
  for (const [kind, receipt] of [['publication', publication], ['completion', completion], ['terminal-settlement', terminalSettlement]]) {
    if (!receipt || typeof receipt !== 'object') failures.push(`${kind}-receipt-missing`);
  }
  if (failures.length > 0) return { ok: false, failures };

  const expected = receiptIdentity({
    ...lease,
    integratedCommit: publication.integratedCommit,
    finalState: 'SHIPPED',
  });
  for (const [kind, receipt] of [['publication', publication], ['completion', completion], ['terminal-settlement', terminalSettlement]]) {
    let actual;
    try {
      actual = receiptIdentity({
        ...receipt,
        queueRowId: positiveInteger(receipt.queueRowId, `${kind}.queueRowId`),
        promptNumber: positiveInteger(receipt.promptNumber, `${kind}.promptNumber`),
        sourceCommit: fullCommit(receipt.sourceCommit, `${kind}.sourceCommit`),
        integratedCommit: fullCommit(receipt.integratedCommit, `${kind}.integratedCommit`),
        targetRef: targetRef(receipt.targetRef),
        worktreePath: normalizedPath(receipt.worktreePath, `${kind}.worktreePath`),
      });
    } catch (error) {
      failures.push(`${kind}-identity-invalid:${error?.message || String(error)}`);
      continue;
    }
    if (stableJson(actual) !== stableJson(expected)) failures.push(`${kind}-identity-disagrees`);
  }
  if (publication.remoteHeadCas?.verified !== true
      || publication.remoteHeadCas.expectedRemoteHead !== publication.remoteHeadCas.observedBefore
      || !FULL_COMMIT_RE.test(String(publication.remoteHeadCas.observedAfter || ''))
      || publication.remoteHeadCas.staleRejected !== true) failures.push('remote-head-cas-unproven');
  if (publication.integratedReachability?.verified !== true
      || publication.integratedReachability.containsCommit !== publication.integratedCommit
      || publication.integratedReachability.observedRemoteHead !== publication.remoteHeadCas?.observedAfter) {
    failures.push('integrated-commit-remote-reachability-unproven');
  }
  return { ok: failures.length === 0, failures: [...new Set(failures)].sort(), identity: expected };
}

export class ProductPublicationAuthorityStore {
  constructor(db, { ensureSchema = true } = {}) {
    if (ensureSchema) ensureProductPublicationAuthoritySchema(db);
    this.db = db;
  }

  lease(leaseId) {
    return storedLease(this.db.prepare('SELECT * FROM product_publication_leases WHERE lease_id = ?').get(String(leaseId || '')));
  }

  activeLease(repositoryIdentity) {
    return storedLease(this.db.prepare(`SELECT l.* FROM product_publication_lease_slots s
      JOIN product_publication_leases l ON l.lease_id = s.lease_id WHERE s.repository_identity = ?`)
      .get(String(repositoryIdentity || '')));
  }

  claim(input = {}) {
    const claim = normalizeClaim(input);
    const leaseId = `ppl_${digest(stableJson(claim))}`;
    const transact = this.db.transaction(() => {
      const current = this.activeLease(claim.repositoryIdentity);
      if (current) {
        const comparable = Object.fromEntries(Object.entries(current).filter(([key]) => !['leaseId', 'createdAt'].includes(key)));
        if (current.leaseId === leaseId && stableJson(comparable) === stableJson(claim)) {
          return { ok: true, inserted: false, replay: true, lease: current };
        }
        return { ok: false, inserted: false, replay: false, reason: 'publication-lease-held', lease: current };
      }
      const createdAt = nowIso();
      this.db.prepare(`INSERT OR IGNORE INTO product_publication_leases
        (lease_id, repository_identity, project, queue_row_id, run_id, source_commit, target_ref, owner_identity, claim_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        leaseId, claim.repositoryIdentity, claim.project, claim.queueRowId, claim.runId,
        claim.sourceCommit, claim.targetRef, claim.ownerIdentity, stableJson(claim), createdAt,
      );
      this.db.prepare(`INSERT INTO product_publication_lease_slots
        (repository_identity, lease_id, claimed_at) VALUES (?, ?, ?)`).run(claim.repositoryIdentity, leaseId, createdAt);
      const event = stableValue({ leaseId, state: 'CLAIMED', claim });
      this.db.prepare(`INSERT OR IGNORE INTO product_publication_lease_events
        (event_id, lease_id, state, evidence_json, observed_at) VALUES (?, ?, 'CLAIMED', ?, ?)`)
        .run(`pple_${digest(stableJson(event))}`, leaseId, stableJson(event), createdAt);
      return { ok: true, inserted: true, replay: false, lease: { ...claim, leaseId, createdAt } };
    });
    return transact.immediate();
  }

  authorize({ leaseId, ...claimInput } = {}) {
    let proposed;
    try { proposed = normalizeClaim(claimInput); } catch (error) {
      return { ok: false, reason: error?.message || String(error) };
    }
    const active = this.activeLease(proposed.repositoryIdentity);
    if (!active || active.leaseId !== leaseId) return { ok: false, reason: 'publication-lease-not-active' };
    const comparable = Object.fromEntries(Object.entries(active).filter(([key]) => !['leaseId', 'createdAt'].includes(key)));
    if (stableJson(comparable) !== stableJson(proposed)) return { ok: false, reason: 'publication-lease-identity-mismatch' };
    return { ok: true, lease: active };
  }

  recordReceiptSet({ leaseId, publication, completion, terminalSettlement } = {}) {
    const lease = this.lease(requiredString(leaseId, 'leaseId'));
    const active = lease ? this.activeLease(lease.repositoryIdentity) : null;
    if (!active || active.leaseId !== leaseId) {
      return { ok: false, reason: 'publication-lease-not-active', failures: ['publication-lease-not-active'] };
    }
    const agreement = verifyProductPublicationReceiptAgreement({ lease, publication, completion, terminalSettlement });
    if (!agreement.ok) return { ok: false, reason: 'publication-receipt-disagreement', failures: agreement.failures };
    const transact = this.db.transaction(() => {
      const receipts = { publication, completion, terminal_settlement: terminalSettlement };
      const stored = [];
      for (const kind of RECEIPT_KINDS) {
        const normalized = stableValue({ leaseId, kind, identity: agreement.identity, evidence: receipts[kind] });
        const receiptId = `ppr_${digest(stableJson(normalized))}`;
        const existing = this.db.prepare(`SELECT receipt_id, receipt_json FROM product_publication_receipts
          WHERE lease_id = ? AND receipt_kind = ?`).get(leaseId, kind);
        if (existing && existing.receipt_json !== stableJson(normalized)) throw new TypeError(`${kind} receipt contradicts the durable receipt`);
        if (!existing) this.db.prepare(`INSERT INTO product_publication_receipts
          (receipt_id, lease_id, receipt_kind, receipt_json, created_at) VALUES (?, ?, ?, ?, ?)`)
          .run(receiptId, leaseId, kind, stableJson(normalized), nowIso());
        stored.push({ receiptId: existing?.receipt_id || receiptId, kind, replay: Boolean(existing) });
      }
      return stored;
    });
    try { return { ok: true, receipts: transact.immediate(), identity: agreement.identity }; } catch (error) {
      return { ok: false, reason: 'publication-receipt-disagreement', failures: [error?.message || String(error)] };
    }
  }

  release({ leaseId, ...claimInput } = {}) {
    const authorization = this.authorize({ leaseId, ...claimInput });
    if (!authorization.ok) return authorization;
    const transact = this.db.transaction(() => {
      const event = stableValue({ leaseId, state: 'RELEASED', identity: receiptIdentity(authorization.lease) });
      this.db.prepare(`INSERT OR IGNORE INTO product_publication_lease_events
        (event_id, lease_id, state, evidence_json, observed_at) VALUES (?, ?, 'RELEASED', ?, ?)`)
        .run(`pple_${digest(stableJson(event))}`, leaseId, stableJson(event), nowIso());
      this.db.prepare('DELETE FROM product_publication_lease_slots WHERE repository_identity = ? AND lease_id = ?')
        .run(authorization.lease.repositoryIdentity, leaseId);
      return { ok: true, leaseId };
    });
    return transact.immediate();
  }
}

export function evaluateProductPublicationAuthorityEvidence(evidence = {}) {
  const blockers = [];
  if (evidence.contract !== PRODUCT_PUBLICATION_AUTHORITY_CONTRACT) blockers.push('product-publication-contract-missing');
  if (evidence.threatModel !== PRODUCT_PUBLICATION_THREAT_MODEL) blockers.push('product-threat-model-unapproved');
  const lease = evidence.lease || {};
  if (lease.durableDatabaseBacked !== true || !lease.project || !Number.isSafeInteger(Number(lease.queueRowId))
      || Number(lease.queueRowId) <= 0 || !lease.runId || !FULL_COMMIT_RE.test(String(lease.sourceCommit || ''))
      || !lease.targetRemote || !String(lease.targetRef || '').startsWith('refs/heads/')
      || !lease.ownerIdentity || !lease.worktreePath) blockers.push('durable-publication-lease-unproven');
  if (evidence.mutex?.serialized !== true || evidence.mutex?.repositoryIdentity !== evidence.repositoryIdentity) {
    blockers.push('serialized-integration-publication-mutex-unproven');
  }
  if (evidence.ownership?.isolatedWorktree !== true || evidence.ownership?.exactTargetIdentity !== true
      || evidence.ownership?.worktreePath !== lease.worktreePath) blockers.push('isolated-worktree-ownership-unproven');
  if (evidence.quiescence?.verified !== true || evidence.quiescence?.naturalLane !== true) blockers.push('natural-lane-quiescence-unproven');
  const cas = evidence.remoteHeadCas || {};
  if (cas.fetchedImmediatelyBeforePush !== true || !FULL_COMMIT_RE.test(String(cas.expectedRemoteHead || ''))
      || cas.expectedRemoteHead !== cas.observedBefore
      || !FULL_COMMIT_RE.test(String(cas.observedAfter || '')) || cas.staleRejected !== true) blockers.push('remote-head-cas-unproven');
  const reachability = evidence.integratedReachability || {};
  if (reachability.verified !== true || !FULL_COMMIT_RE.test(String(reachability.integratedCommit || ''))
      || reachability.containsCommit !== reachability.integratedCommit
      || reachability.observedRemoteHead !== cas.observedAfter
      || reachability.remote !== lease.targetRemote || reachability.ref !== lease.targetRef) {
    blockers.push('integrated-commit-remote-reachability-unproven');
  }
  const receipts = evidence.receipts || {};
  if (receipts.durable !== true || receipts.agree !== true || receipts.queueRowId !== lease.queueRowId
      || receipts.sourceCommit !== lease.sourceCommit || receipts.integratedCommit !== reachability.integratedCommit
      || receipts.finalState !== 'SHIPPED') blockers.push('publication-terminal-receipt-agreement-unproven');
  const rollback = evidence.rollback || {};
  if (rollback.executable !== true || rollback.pathScoped !== true || rollback.commitScoped !== true
      || rollback.preservesUnrelatedHistory !== true || rollback.preservesProductionData !== true
      || rollback.targetRef !== lease.targetRef || rollback.worktreePath !== lease.worktreePath) blockers.push('scoped-rollback-unproven');
  if (evidence.windowsExclusivityProven === true || evidence.windowsBrokerLiveCertified === true
      || evidence.state === 'WINDOWS_EXCLUSIVITY_PROVEN') blockers.push('forbidden-windows-exclusivity-product-claim');
  return stableValue({
    contract: PRODUCT_PUBLICATION_AUTHORITY_CONTRACT,
    state: blockers.length === 0 ? PRODUCT_PUBLICATION_AUTHORITY_STATE : 'PRODUCT_PUBLICATION_AUTHORITY_BLOCKED',
    proven: blockers.length === 0,
    blockers: [...new Set(blockers)].sort(),
    windowsBrokerCertification: 'DEFERRED_DEFENSE_IN_DEPTH',
  });
}

function resultOk(result) {
  return result?.ok === true || result?.status === 0;
}

function runRollbackGit(runGit, cwd, args, options = {}) {
  try {
    return runGit(cwd, args, options);
  } catch (error) {
    return { ok: false, status: -1, stdout: '', stderr: error?.message || String(error) };
  }
}

function refSnapshot(runGit, repositoryRoot) {
  const result = runRollbackGit(runGit, repositoryRoot, ['for-each-ref', '--format=%(refname)%00%(objectname)']);
  if (!resultOk(result)) return null;
  return new Map(String(result.stdout || '').split(/\r?\n/).filter(Boolean).map(line => line.split('\0')));
}

function parseWorktrees(value) {
  const records = [];
  let current = null;
  for (const line of String(value || '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current) records.push(current);
      current = { path: line.slice(9), branch: null, detached: false };
    } else if (current && line.startsWith('branch ')) current.branch = line.slice(7);
    else if (current && line === 'detached') current.detached = true;
  }
  if (current) records.push(current);
  return records;
}

export function rollbackProductPublication({
  repositoryRoot,
  worktreePath,
  targetRef: rawTargetRef,
  publishedCommit: rawPublishedCommit,
  rollbackCommit: rawRollbackCommit,
  allowedPaths = [],
  authorization = null,
  publicationTurnHeld = false,
  runGit = (cwd, args, options) => defaultPublishRunGit(cwd, args, { ...options, retainFullOutput: true }),
} = {}) {
  const root = normalizedPath(repositoryRoot, 'repositoryRoot');
  const workspace = normalizedPath(worktreePath, 'worktreePath');
  const ref = targetRef(rawTargetRef);
  const publishedCommit = fullCommit(rawPublishedCommit, 'publishedCommit');
  const rollbackCommit = fullCommit(rawRollbackCommit, 'rollbackCommit');
  const permitted = new Set((Array.isArray(allowedPaths) ? allowedPaths : []).map(path => String(path).replaceAll('\\', '/')).filter(Boolean));
  if (authorization?.ok !== true || !authorization.lease
      || comparablePath(authorization.lease.worktreePath) !== comparablePath(workspace)
      || authorization.lease.targetRef !== ref) return { ok: false, reason: 'rollback-authority-mismatch' };
  if (publicationTurnHeld !== true) return { ok: false, reason: 'rollback-publication-turn-not-held' };
  if (permitted.size === 0) return { ok: false, reason: 'rollback-path-scope-empty' };

  const worktreeList = runRollbackGit(runGit, root, ['worktree', 'list', '--porcelain']);
  if (!resultOk(worktreeList)) return { ok: false, reason: 'rollback-worktree-ownership-unreadable' };
  const worktrees = parseWorktrees(worktreeList.stdout);
  const selected = worktrees.find(item => comparablePath(item.path) === comparablePath(workspace));
  if (!selected || selected.detached !== true || worktrees.some(item => item.branch === ref)) {
    return { ok: false, reason: 'rollback-worktree-ownership-mismatch' };
  }

  const status = runRollbackGit(runGit, workspace, ['status', '--porcelain=v1', '-z'], { trimOutput: false });
  if (!resultOk(status) || String(status.stdout || '') !== '') return { ok: false, reason: 'rollback-worktree-not-clean' };
  const current = runRollbackGit(runGit, root, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (!resultOk(current) || String(current.stdout || '').trim().toLowerCase() !== publishedCommit) {
    return { ok: false, reason: 'rollback-target-stale' };
  }
  const fastForward = runRollbackGit(runGit, root, ['merge-base', '--is-ancestor', publishedCommit, rollbackCommit]);
  if (!resultOk(fastForward)) return { ok: false, reason: 'rollback-would-rewrite-history' };
  const paths = runRollbackGit(runGit, root, ['diff', '--name-only', '--no-renames', publishedCommit, rollbackCommit]);
  if (!resultOk(paths)) return { ok: false, reason: 'rollback-paths-unreadable' };
  const changedPaths = String(paths.stdout || '').split(/\r?\n/).map(path => path.trim().replaceAll('\\', '/')).filter(Boolean).sort();
  const outsideScope = changedPaths.filter(path => !permitted.has(path));
  if (outsideScope.length > 0) return { ok: false, reason: 'rollback-path-scope-violated', outsideScope, changedPaths };

  const before = refSnapshot(runGit, root);
  if (!before) return { ok: false, reason: 'rollback-ref-snapshot-unavailable' };
  const advanced = runRollbackGit(runGit, root, ['update-ref', ref, rollbackCommit, publishedCommit]);
  if (!resultOk(advanced)) return { ok: false, reason: 'rollback-target-cas-failed' };
  const after = refSnapshot(runGit, root);
  if (!after) return { ok: false, reason: 'rollback-post-ref-snapshot-unavailable' };
  const unrelatedChanged = [...new Set([...before.keys(), ...after.keys()])]
    .filter(name => name !== ref && before.get(name) !== after.get(name)).sort();
  if (unrelatedChanged.length > 0) {
    return { ok: false, reason: 'rollback-unrelated-ref-changed', unrelatedChanged };
  }
  return stableValue({
    ok: true,
    targetRef: ref,
    beforeCommit: publishedCommit,
    afterCommit: rollbackCommit,
    changedPaths,
    pathScoped: true,
    commitScoped: true,
    preservesUnrelatedHistory: true,
    preservesProductionData: true,
  });
}

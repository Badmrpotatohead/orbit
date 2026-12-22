import { randomUUID } from 'node:crypto';
import { spawnSync } from './managed-child-process.js';
import { isCompletionLogOnlyFilePath } from './reported-commit-verification.js';

const SCHEMA_READY = new WeakSet();

function runInTransaction(db, work) {
  if (typeof db?.transaction === 'function') return db.transaction(work)();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve the originating failure */ }
    throw error;
  }
}

function text(value) {
  return String(value ?? '').trim();
}

function hash(value) {
  const normalized = text(value).toLowerCase();
  return /^[a-f0-9]{7,64}$/.test(normalized) ? normalized : null;
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function parseJson(value, fallback = {}) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value || ''); } catch { return fallback; }
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function resolveCommitAttributionLaunchBoundary(db, row) {
  const fallback = text(row?.started_at || row?.created_at) || null;
  const rowId = positiveInteger(row?.id);
  if (!db?.prepare || !rowId) return { startedAt: fallback, source: fallback ? 'prompt-row' : 'unavailable' };
  try {
    const historyExists = db.prepare(`
      SELECT 1 AS present
        FROM sqlite_master
       WHERE type = 'table' AND name = 'prompt_launch_attempts'
    `).get();
    if (!historyExists) return { startedAt: fallback, source: fallback ? 'prompt-row' : 'unavailable' };
    const first = db.prepare(`
      SELECT MIN(claimed_at) AS first_claimed_at
        FROM prompt_launch_attempts
       WHERE queue_row_id = ?
         AND claimed_at IS NOT NULL
         AND TRIM(claimed_at) <> ''
    `).get(rowId)?.first_claimed_at;
    if (text(first)) return { startedAt: text(first), source: 'prompt-launch-attempt-history' };
  } catch {
    // Older or partial databases may not have launch-attempt history. The
    // durable prompt timestamp remains the compatibility fallback.
  }
  return { startedAt: fallback, source: fallback ? 'prompt-row' : 'unavailable' };
}

function defaultRunGit(projectRoot, args, { timeout = 30_000 } = {}) {
  const result = spawnSync('git', args, {
    cwd: projectRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
  });
  return {
    status: result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
    error: result.error || null,
  };
}

function refExists(runGit, projectRoot, ref) {
  return runGit(projectRoot, ['show-ref', '--verify', '--quiet', ref]).status === 0;
}

function isAncestor(runGit, projectRoot, candidate, ref) {
  return runGit(projectRoot, ['merge-base', '--is-ancestor', candidate, ref]).status === 0;
}

function commitDetails(runGit, projectRoot, candidate) {
  const resolved = runGit(projectRoot, ['rev-parse', '--verify', `${candidate}^{commit}`]);
  if (resolved.status !== 0) return null;
  const fullHash = hash(resolved.stdout);
  if (!fullHash) return null;
  const show = runGit(projectRoot, ['show', '-s', '--format=%H%x1f%ct%x1f%s', fullHash]);
  if (show.status !== 0) return null;
  const [shownHash, epoch, ...subjectParts] = show.stdout.trim().split('\x1f');
  const files = runGit(projectRoot, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', fullHash]);
  return {
    hash: hash(shownHash),
    epoch: Number(epoch),
    subject: subjectParts.join('\x1f').trim(),
    changedFiles: files.status === 0 ? files.stdout.split(/\r?\n/).map(text).filter(Boolean) : [],
  };
}

export function ensureCommitAttributionCorrectionSchema(db) {
  if (!db || SCHEMA_READY.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS commit_attribution_corrections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_key TEXT NOT NULL UNIQUE,
      queue_row_id INTEGER NOT NULL REFERENCES prompts(id),
      expected_verdict_write_seq INTEGER NOT NULL,
      previous_commit TEXT,
      corrected_commit TEXT NOT NULL,
      candidate_subject TEXT NOT NULL,
      candidate_provenance_json TEXT NOT NULL,
      previous_terminal_reason TEXT,
      previous_verdict_evidence TEXT,
      operator_id TEXT NOT NULL,
      authorization_result TEXT NOT NULL,
      corrected_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_commit_attribution_corrections_row
      ON commit_attribution_corrections(queue_row_id, id);
  `);
  SCHEMA_READY.add(db);
}

/**
 * Re-scan only sanctioned authorities: local/remote canonical refs and the
 * preserved run branch. Baselines, pre-launch commits, untagged commits, and
 * commits without implementation changes are never candidates.
 */
export function scanCommitAttribution({
  projectRoot,
  row,
  canonicalBranch = 'master',
  destination = null,
  launchBoundary = null,
  fetchRemote = false,
  runGit = defaultRunGit,
} = {}) {
  if (!projectRoot || !row) return { ok: false, reason: 'reverify-project-and-row-required', candidates: [] };
  const promptNumber = text(row.authoritative_prompt_number || row.prompt_number).replace(/^#/, '');
  if (!promptNumber) return { ok: false, reason: 'reverify-prompt-number-required', candidates: [] };
  const metadata = parseJson(row.metadata, {});
  const runBranch = text(metadata.worktreeBranch || metadata.runBranch || `run/q${row.id}`);
  // #7187 - the publication destination is resolved ONCE by the caller and
  // threaded in. `canonicalBranch` remains the compatibility fallback for
  // direct callers that have no project config to hand.
  const target = destination || {
    remote: 'origin',
    branch: canonicalBranch,
    remoteRef: `refs/remotes/origin/${canonicalBranch}`,
    localRef: `refs/heads/${canonicalBranch}`,
    label: `origin/${canonicalBranch}`,
  };
  const publicationRefs = [target.remoteRef, target.localRef];
  const refs = [...publicationRefs, `refs/heads/${runBranch}`]
    .filter((value, index, all) => value && all.indexOf(value) === index);
  if (fetchRemote) runGit(projectRoot, ['fetch', target.remote || 'origin', '--prune'], { timeout: 45_000 });
  const existingRefs = refs.filter(ref => refExists(runGit, projectRoot, ref));
  if (!existingRefs.length) return { ok: false, reason: 'reverify-authoritative-refs-unavailable', candidates: [] };

  const launchBoundaryAt = text(launchBoundary?.startedAt || launchBoundary || row.started_at || row.created_at);
  const launchBoundarySource = text(launchBoundary?.source) || (launchBoundaryAt ? 'prompt-row' : 'unavailable');
  const launchMs = Date.parse(launchBoundaryAt);
  // The launch boundary is an attribution HINT, not a filter. A retry moves the
  // first-launch-or-later line past commits an earlier attempt of the SAME row
  // already made and published - which is exactly why resolve-shipped refused
  // #7155 (98d3406b1 / 35f6f82fb), #7171 (eb70b1a0b / 1f64f6e11), #7175
  // (45b932bc3) and Cadenze API #47 (ab7fd5f). A prompt-tagged commit that is an
  // ancestor of the configured publication ref is delivered work whichever
  // attempt produced it, so --since is gone and pre-boundary commits survive
  // when, and only when, publication ancestry proves them.
  const logArgs = ['log', ...existingRefs, '--format=%H', '--regexp-ignore-case', `--grep=Prompt #${promptNumber}`, '-n', '200'];
  const logResult = runGit(projectRoot, logArgs, { timeout: 45_000 });
  if (logResult.status !== 0) {
    return { ok: false, reason: 'reverify-git-log-failed', detail: text(logResult.stderr), candidates: [] };
  }
  const baseline = hash(row.initial_head || metadata.initialHead || metadata.baselineCommit);
  const exactTag = new RegExp(`(?:^|\\s)Prompt\\s+#${escapeRegex(promptNumber)}(?:\\s|\\b)`, 'i');
  const canonicalRefs = existingRefs.filter(ref => publicationRefs.includes(ref));
  const remoteCanonicalRef = existingRefs.includes(target.remoteRef) ? target.remoteRef : null;
  const seen = new Set();
  const candidates = [];
  for (const value of logResult.stdout.split(/\r?\n/).map(text).filter(Boolean)) {
    const details = commitDetails(runGit, projectRoot, value);
    if (!details?.hash || seen.has(details.hash)) continue;
    seen.add(details.hash);
    if (baseline && details.hash === baseline) continue;
    if (!exactTag.test(details.subject) || details.changedFiles.length === 0
        || details.changedFiles.every(isCompletionLogOnlyFilePath)) continue;
    const createdAfterLaunch = !Number.isFinite(launchMs)
      || !Number.isFinite(details.epoch)
      || details.epoch * 1000 >= launchMs;
    const reachableFrom = existingRefs.filter(ref => isAncestor(runGit, projectRoot, details.hash, ref));
    const publishedRef = canonicalRefs.find(ref => reachableFrom.includes(ref)) || null;
    const ancestorOfPublicationRef = Boolean(publishedRef);
    if (!createdAfterLaunch && !ancestorOfPublicationRef) continue;
    candidates.push({
      ...details,
      createdAt: Number.isFinite(details.epoch) ? new Date(details.epoch * 1000).toISOString() : null,
      reachableFrom,
      published: Boolean(publishedRef),
      publishedRef,
      ancestorOfPublicationRef,
      createdAfterLaunch,
      remotePublished: Boolean(remoteCanonicalRef && reachableFrom.includes(remoteCanonicalRef)),
      preservedRunBranch: reachableFrom.includes(`refs/heads/${runBranch}`) ? runBranch : null,
      provenance: {
        scannedRefs: existingRefs,
        canonicalBranch: target.branch,
        publicationRef: target.remoteRef,
        publicationLabel: target.label,
        branchSource: target.branchSource || 'compatibility-fallback',
        publishedRef,
        runBranch: reachableFrom.includes(`refs/heads/${runBranch}`) ? runBranch : null,
        promptTag: `Prompt #${promptNumber}`,
        createdAfterLaunch,
        acceptedByPublicationAncestry: !createdAfterLaunch && ancestorOfPublicationRef,
        launchBoundaryAt: Number.isFinite(launchMs) ? new Date(launchMs).toISOString() : null,
        launchBoundarySource,
        differsFromBaseline: true,
      },
    });
  }
  candidates.sort((a, b) => Number(b.epoch || 0) - Number(a.epoch || 0));
  const currentCommit = hash(row.commit_verified_hash);
  const current = currentCommit ? commitDetails(runGit, projectRoot, currentCommit) : null;
  const currentAttributable = Boolean(current
    && (!baseline || current.hash !== baseline)
    && exactTag.test(current.subject)
    && current.changedFiles.length
    && canonicalRefs.some(ref => isAncestor(runGit, projectRoot, current.hash, ref)));
  return {
    ok: true,
    promptNumber,
    baseline,
    currentCommit,
    currentAttributable,
    commitFieldLocked: currentAttributable,
    launchBoundary: {
      startedAt: Number.isFinite(launchMs) ? new Date(launchMs).toISOString() : null,
      source: launchBoundarySource,
    },
    canonicalRefs,
    publicationDestination: {
      remote: target.remote || 'origin',
      branch: target.branch,
      branchSource: target.branchSource || 'compatibility-fallback',
      ref: target.remoteRef,
      localRef: target.localRef,
      label: target.label,
    },
    runBranch,
    candidates,
  };
}

/**
 * #7187 - this used to be a SECOND verdict authority: it wrote
 * status/verdict/report_status/terminal_reason straight to `prompts` with its
 * own CAS, competing with applyCanonicalVerdict. The correction is now what it
 * always should have been - an operator-approved commit attribution plus one
 * request to the single authoritative writer, injected as `applyVerdict`.
 * Without that writer no terminal verdict is produced at all.
 */
export function applyCommitAttributionCorrection(db, {
  rowId,
  scan,
  candidateHash,
  expectedCurrentCommit = null,
  expectedVerdictWriteSeq,
  operatorId,
  authorizationResult,
  applyVerdict = null,
  eventKey = randomUUID(),
  now = new Date(),
} = {}) {
  ensureCommitAttributionCorrectionSchema(db);
  const id = positiveInteger(rowId);
  const candidate = scan?.candidates?.find(item => item.hash === hash(candidateHash));
  const actor = text(operatorId);
  const publicationProven = candidate?.published === true || candidate?.ancestorOfPublicationRef === true;
  if (!id || !scan?.ok || !publicationProven || !actor || authorizationResult !== 'authorized') {
    return { ok: false, reason: 'commit-attribution-correction-not-authorized-or-unverified' };
  }
  if (typeof applyVerdict !== 'function') {
    return { ok: false, reason: 'commit-attribution-correction-requires-authoritative-writer' };
  }
  const expectedSeq = Number(expectedVerdictWriteSeq);
  if (!Number.isSafeInteger(expectedSeq) || expectedSeq < 0) {
    return { ok: false, reason: 'commit-attribution-correction-cas-required' };
  }
  const correctedAt = (now instanceof Date ? now : new Date(now)).toISOString();
  return runInTransaction(db, () => {
    const replay = db.prepare(`SELECT * FROM commit_attribution_corrections WHERE event_key = ?`).get(text(eventKey));
    if (replay) return { ok: true, idempotent: true, correction: replay };
    const row = db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(id);
    if (!row) return { ok: false, reason: 'commit-attribution-row-not-found' };
    const currentCommit = hash(row.commit_verified_hash);
    if ((currentCommit || null) !== (hash(expectedCurrentCommit) || null)
        || Number(row.verdict_write_seq || 0) !== expectedSeq) {
      return { ok: false, reason: 'commit-attribution-correction-cas-conflict', row };
    }
    const priorReason = parseJson(row.terminal_reason, null);
    const priorEvidence = parseJson(row.verdict_evidence, {});
    const supersession = {
      source: 'sanctioned_commit_reverification',
      correctionEventKey: text(eventKey),
      correctedAt,
      operatorId: actor,
      authorizationResult: 'authorized',
      commit: candidate.hash,
      commitSubject: candidate.subject,
      commitProvenance: candidate.provenance,
      previousVerifiedCommit: currentCommit,
      previousTerminalReason: priorReason,
      noteHashesAreDescriptiveOnly: true,
    };
    const nextReason = {
      state: 'SHIPPED',
      headline: `Commit attribution re-verified — ${candidate.hash.slice(0, 8)}`,
      evidence: supersession,
    };
    const nextEvidence = {
      ...priorEvidence,
      writer: 'sanctioned-commit-reverification',
      commit: candidate.hash,
      commitVerified: true,
      commitSubject: candidate.subject,
      correctionEventKey: text(eventKey),
      supersededCommitEvidence: {
        commit: currentCommit,
        terminalReason: priorReason,
        verdictEvidence: priorEvidence,
      },
    };
    // Commit attribution only. Status, verdict, report_status and
    // terminal_reason belong to the authoritative writer called below.
    const update = db.prepare(`
      UPDATE prompts SET
        commit_verified_hash = ?, commit_verified_at = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND verdict_write_seq = ?
        AND COALESCE(lower(commit_verified_hash), '') = ?
    `).run(candidate.hash, correctedAt, id, expectedSeq, currentCommit || '');
    if (update.changes !== 1) return { ok: false, reason: 'commit-attribution-correction-cas-conflict' };
    // The scan proves publication as well as attribution. Carry that same
    // exact remote fact into the one verdict writer; a Shipped label without
    // its publication receipt leaves dependencies seeing awaiting-push.
    const destination = scan.publicationDestination;
    const publicationConfirmation = candidate.remotePublished === true
      && candidate.ancestorOfPublicationRef === true
      && candidate.publishedRef === destination?.ref
      ? { confirmed: true, commit: candidate.hash, remote: destination.remote,
          remoteRef: destination.ref, checkedAt: correctedAt,
          source: 'sanctioned_commit_reverification' }
      : null;
    const verdictResult = applyVerdict(id, 'shipped', {
      publicationConfirmation,
      source: 'manual',
      verdictSource: 'manual',
      correctionReason: 'manual_override',
      terminalReason: nextReason,
      evidence: {
        ...nextEvidence,
        manualOverride: true,
        actor,
        // Distinct from the row's descriptive operatorNote, which stays history.
        correctionNote: `Sanctioned commit re-verification by ${actor}.`,
      },
    });
    if (verdictResult?.rejected || verdictResult?.dropped) {
      // Roll the attribution back with the transaction: a corrected hash beside
      // an unchanged verdict is exactly the split this consolidation removes.
      throw new Error(`commit-attribution-correction-verdict-refused:${verdictResult?.reason || 'unknown'}`);
    }
    const insert = db.prepare(`
      INSERT INTO commit_attribution_corrections (
        event_key, queue_row_id, expected_verdict_write_seq, previous_commit,
        corrected_commit, candidate_subject, candidate_provenance_json,
        previous_terminal_reason, previous_verdict_evidence,
        operator_id, authorization_result, corrected_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'authorized', ?)
    `).run(
      text(eventKey), id, expectedSeq, currentCommit, candidate.hash, candidate.subject,
      JSON.stringify(candidate.provenance), row.terminal_reason || null,
      row.verdict_evidence || null, actor, correctedAt,
    );
    return {
      ok: true,
      idempotent: false,
      correctionId: insert.lastInsertRowid,
      row: db.prepare(`SELECT * FROM prompts WHERE id = ?`).get(id),
      terminalReason: nextReason,
      verdictResult,
      candidate,
    };
  });
}

export function listCommitAttributionCorrections(db, rowId) {
  ensureCommitAttributionCorrectionSchema(db);
  const id = positiveInteger(rowId);
  if (!id) return [];
  return db.prepare(`SELECT * FROM commit_attribution_corrections WHERE queue_row_id = ? ORDER BY id`).all(id);
}

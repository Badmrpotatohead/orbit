import { basename, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { deriveRunTruth } from './run-truth.js';
import { auditStartsSeen } from './audit-visibility.js';
import { parsePromptAuditDeclaration } from './prompt-contract.js';

export const AUDIT_RECONCILER_SCHEMA_VERSION = 1;
export const DEFAULT_AUDIT_ARTIFACT_GRACE_MS = 30 * 60 * 1000;

const AUDIT_ROOT = 'context/audits/';
const ACTIVE_LINEAGE_STATUSES = new Set([
  'pending', 'queued', 'waiting', 'retrying', 'launching', 'running',
  'pending_approval', 'pending_review', 'finalizing', 'awaiting_input',
  'needs_input', 'stuck',
]);

function jsonArray(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function projectIdentity(value) {
  const normalized = String(value || '').trim().toLocaleLowerCase('en-US');
  if (!normalized) throw new Error('Audit registration requires a stable project identity.');
  return normalized;
}

/** Normalize one declared project-relative POSIX audit path. */
export function normalizeAuditRegistrationPath(value) {
  const raw = String(value || '').trim();
  if (!raw) throw new Error('Audit registration path must not be empty.');
  if (raw.includes('\\')) throw new Error(`Invalid audit registration path '${raw}': backslashes are not accepted.`);
  if (isAbsolute(raw) || posix.isAbsolute(raw) || /^[a-z]:/i.test(raw)) {
    throw new Error(`Invalid audit registration path '${raw}': absolute paths are not accepted.`);
  }
  const parts = raw.split('/');
  if (parts.includes('..')) throw new Error(`Invalid audit registration path '${raw}': traversal is not accepted.`);
  const normalized = posix.normalize(raw.replace(/^\.\//, ''));
  if (normalized === '.' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new Error(`Invalid audit registration path '${raw}': traversal is not accepted.`);
  }
  if (!normalized.toLocaleLowerCase('en-US').startsWith(AUDIT_ROOT) || !/\.md$/i.test(normalized)) {
    throw new Error(`Invalid audit registration path '${raw}': expected a Markdown path under context/audits/.`);
  }
  return normalized;
}

export function auditRegistrationKey(projectStableId, normalizedPath) {
  const identity = projectIdentity(projectStableId);
  const path = normalizeAuditRegistrationPath(normalizedPath).toLocaleLowerCase('en-US');
  return `audit:v1:${encodeURIComponent(identity)}:${encodeURIComponent(path)}`;
}

function auditPathsFromPrompt(content) {
  const paths = [];
  const pathPattern = /(?:^|[\s"'`(<])((?:\.\/)?context[\\/]audits[\\/][^\s"'`<>),;:]+\.md)/gi;
  for (const match of String(content || '').matchAll(pathPattern)) {
    paths.push(match[1]);
  }
  return paths;
}

/** Return explicit audit paths from outcome metadata or the prompt body. */
export function declaredAuditPaths(expectedOutcome, outcomePaths, promptContent = null) {
  // The declaration, not expected_outcome, is the commissioning authority.
  // Keep the first argument for API compatibility with the pre-declaration
  // helper; only paths under context/audits are admitted below.
  void expectedOutcome;
  const metadataPaths = jsonArray(outcomePaths);
  const promptPaths = promptContent == null ? [] : auditPathsFromPrompt(promptContent);
  const found = [];
  const folded = new Set();
  for (const value of [...metadataPaths, ...promptPaths]) {
    const raw = String(value || '').trim();
    if (!raw) continue;
    const auditish = raw.replace(/\\/g, '/').replace(/^\.\//, '').toLocaleLowerCase('en-US')
      .startsWith(AUDIT_ROOT);
    if (!auditish) continue;
    const normalized = normalizeAuditRegistrationPath(raw);
    const key = normalized.toLocaleLowerCase('en-US');
    if (folded.has(key)) {
      throw new Error(`Duplicate audit outcome path '${raw}' differs only by case or normalization.`);
    }
    folded.add(key);
    found.push(normalized);
  }
  return found;
}

function promptTitle(row) {
  const first = String(row?.content || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  return first.replace(/^\[[^\]]+\]\s*/, '').replace(/^Prompt\s*#[^\s]+\s*[—–-]?\s*/i, '').trim()
    || 'Commissioned audit';
}

function promptNumber(row) {
  const value = row?.authoritative_prompt_number || row?.prompt_number;
  return value == null || String(value).trim() === '' ? null : String(value).trim();
}

function selectRegistration(db, registrationKey) {
  return db.prepare('SELECT * FROM audits WHERE registration_key = ?').get(registrationKey) || null;
}

function selectRegistrationByPath(db, projectSlug, normalizedPath) {
  return db.prepare(`
    SELECT * FROM audits
    WHERE project_slug = ? AND LOWER(normalized_path) = LOWER(?)
    ORDER BY CASE WHEN origin = 'commissioned' THEN 0 ELSE 1 END, id ASC
    LIMIT 1
  `).get(projectSlug, normalizedPath) || null;
}

/** Prompt identity is project-scoped; artifact labels never establish it. */
export function existingAuditPromptNumber(db, projectSlug, value) {
  const number = value == null ? '' : String(value).trim();
  return number && db.prepare('SELECT 1 FROM prompts WHERE project = ? AND prompt_number = ? LIMIT 1').get(projectSlug, number)
    ? number : null;
}

/**
 * The sole audit upsert. Commissioned fields are owned by the declaration;
 * artifact sources may fill file/Git metadata and lifecycle state only.
 */
export function upsertAuditRegistration(db, input) {
  const projectSlug = String(input.projectSlug || input.project_slug || '').trim();
  const normalizedPath = normalizeAuditRegistrationPath(input.normalizedPath || input.normalized_path || input.filePath);
  const key = input.registrationKey || auditRegistrationKey(input.projectIdentity || projectSlug, normalizedPath);
  const existing = selectRegistration(db, key) || selectRegistrationByPath(db, projectSlug, normalizedPath);
  const source = String(input.source || input.registrationSource || 'scanner');
  const commissioned = existing?.registration_source === 'declared' || existing?.origin === 'commissioned';
  const nowIso = input.nowIso || new Date().toISOString();
  const requestedStatus = String(input.status || 'new');
  const requestedOrigin = input.origin || (source === 'declared' ? 'commissioned' : 'agent-volunteered');
  const requestedDisposition = input.disposition || 'pending';
  const nextStatus = existing?.status === 'artifact_missing' && requestedStatus === 'new'
    ? 'new'
    : existing?.status === 'pending_artifact' && requestedStatus === 'new'
      ? 'new'
      : (existing?.status || requestedStatus);
  const visibilityOrigin = existing?.origin || requestedOrigin;
  const visibilityDisposition = existing?.disposition || requestedDisposition;
  // Declarations begin before their artifact exists. Keep them unacknowledged
  // so a later commissioned artifact can become unread; every other hidden
  // classification starts acknowledged.
  const effectiveSeen = input.seen
    ? 1
    : (nextStatus === 'pending_artifact'
        ? Number(existing?.seen || 0)
        : (auditStartsSeen({ status: nextStatus, origin: visibilityOrigin, disposition: visibilityDisposition }) ? 1 : 0));

  if (!existing) {
    const info = db.prepare(`
      INSERT INTO audits (
        project_slug, project_identity, audit_number, title, file_path, normalized_path,
        source_prompt_number, extracted_fix_prompt, file_mtime_ms, file_size, completed_at,
        status, linked_fix_prompt_number, linked_fix_queue_id, reviewed_at, fix_queued_at,
        dismissed_at, is_misfiled, original_path, completion_commit, registration_key,
        origin, disposition, seen, registration_source, declared_queue_row_id,
        owner_queue_row_id, lineage_root_queue_row_id, owner_prompt_number,
        producing_row_status, canonical_exists, canonical_commit, settlement_at,
        grace_expires_at, recovered_at, missing_reason, last_reconciled_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
    `).run(
      projectSlug, projectIdentity(input.projectIdentity || projectSlug), input.auditNumber ?? null,
      input.title || null, input.filePath || null, normalizedPath,
      existingAuditPromptNumber(db, projectSlug, input.sourcePromptNumber), input.extractedFixPrompt || null,
      input.fileMtimeMs ?? null, input.fileSize ?? null, input.completedAt ?? null,
      requestedStatus, input.isMisfiled ? 1 : 0, input.originalPath || null,
      input.completionCommit || null, key, requestedOrigin,
      requestedDisposition, effectiveSeen, source,
      input.declaredQueueRowId ?? null, input.ownerQueueRowId ?? null,
      input.lineageRootQueueRowId ?? null, input.ownerPromptNumber ?? null,
      input.producingRowStatus ?? null, input.canonicalExists ? 1 : 0,
      input.canonicalCommit || null, input.settlementAt || null,
      input.graceExpiresAt || null, null, input.missingReason || null,
      input.lastReconciledAt || null,
    );
    return { id: Number(info.lastInsertRowid), inserted: true, changed: true, registrationKey: key, normalizedPath };
  }

  const recovered = existing.status === 'artifact_missing' && requestedStatus === 'new';
  const title = commissioned ? existing.title : (existing.title || input.title || null);
  const auditNumber = existing.audit_number ?? input.auditNumber ?? null;
  const sourcePromptNumber = existingAuditPromptNumber(db, projectSlug, existing.source_prompt_number)
    ?? existingAuditPromptNumber(db, projectSlug, input.sourcePromptNumber);
  const ownerQueueRowId = source === 'declared' || source === 'lineage'
    ? (input.ownerQueueRowId ?? existing.owner_queue_row_id)
    : existing.owner_queue_row_id;
  const info = db.prepare(`
    UPDATE audits SET
      audit_number = ?, title = ?, file_path = COALESCE(?, file_path),
      source_prompt_number = ?, extracted_fix_prompt = COALESCE(?, extracted_fix_prompt),
      file_mtime_ms = COALESCE(?, file_mtime_ms), file_size = COALESCE(?, file_size),
      completed_at = COALESCE(completed_at, ?), completion_commit = COALESCE(?, completion_commit),
      status = ?, canonical_exists = COALESCE(?, canonical_exists),
      canonical_commit = COALESCE(?, canonical_commit),
      declared_queue_row_id = COALESCE(declared_queue_row_id, ?),
      owner_queue_row_id = ?, lineage_root_queue_row_id = COALESCE(lineage_root_queue_row_id, ?),
      owner_prompt_number = COALESCE(?, owner_prompt_number),
      producing_row_status = COALESCE(?, producing_row_status),
      settlement_at = COALESCE(settlement_at, ?), grace_expires_at = COALESCE(grace_expires_at, ?),
      recovered_at = CASE WHEN ? THEN ? ELSE recovered_at END,
      missing_reason = CASE WHEN ? = 'new' THEN NULL ELSE COALESCE(?, missing_reason) END,
      last_reconciled_at = COALESCE(?, last_reconciled_at), seen = MAX(seen, ?),
      git_commit_iso = CASE WHEN ? IS NOT NULL AND canonical_commit IS NOT ? THEN NULL ELSE git_commit_iso END,
      git_commit_ms = CASE WHEN ? IS NOT NULL AND canonical_commit IS NOT ? THEN NULL ELSE git_commit_ms END
    WHERE id = ?
  `).run(
    auditNumber, title, input.filePath || null, sourcePromptNumber, input.extractedFixPrompt || null,
    input.fileMtimeMs ?? null, input.fileSize ?? null, input.completedAt ?? null,
    input.completionCommit || null, nextStatus,
    input.canonicalExists == null ? null : (input.canonicalExists ? 1 : 0), input.canonicalCommit || null,
    input.declaredQueueRowId ?? null, ownerQueueRowId, input.lineageRootQueueRowId ?? null,
    input.ownerPromptNumber ?? null, input.producingRowStatus ?? null,
    input.settlementAt || null, input.graceExpiresAt || null,
    recovered ? 1 : 0, nowIso, nextStatus, input.missingReason || null,
    input.lastReconciledAt || null, effectiveSeen,
    input.canonicalCommit || null, input.canonicalCommit || null,
    input.canonicalCommit || null, input.canonicalCommit || null,
    existing.id,
  );
  return { id: existing.id, inserted: false, changed: info.changes > 0, recovered, registrationKey: key, normalizedPath };
}

export function commissionDeclaredAuditRegistrations(db, row, { now = new Date() } = {}) {
  if (parsePromptAuditDeclaration(row?.content) !== true) return [];
  const paths = declaredAuditPaths(row?.expected_outcome, row?.outcome_paths, row?.content);
  const registrations = [];
  for (const normalizedPath of paths) {
    registrations.push(upsertAuditRegistration(db, {
      projectSlug: row.project,
      normalizedPath,
      auditNumber: promptNumber(row),
      title: promptTitle(row),
      sourcePromptNumber: promptNumber(row),
      status: 'pending_artifact',
      source: 'declared',
      origin: 'commissioned',
      disposition: 'pending',
      declaredQueueRowId: Number(row.id),
      ownerQueueRowId: Number(row.id),
      lineageRootQueueRowId: Number(row.root_queue_row_id || row.id),
      ownerPromptNumber: promptNumber(row),
      producingRowStatus: row.status,
      nowIso: now.toISOString(),
    }));
  }
  return registrations;
}

export function inheritAuditRegistrations(db, parentRow, childRow) {
  const info = db.prepare(`
    UPDATE audits SET
      owner_queue_row_id = ?, owner_prompt_number = COALESCE(?, owner_prompt_number),
      producing_row_status = ?, settlement_at = NULL, grace_expires_at = NULL,
      missing_reason = NULL
    WHERE owner_queue_row_id = ? AND status IN ('pending_artifact', 'artifact_missing')
  `).run(Number(childRow.id), promptNumber(childRow), childRow.status || 'pending', Number(parentRow.id));
  return info.changes;
}

export function cancelPendingAuditRegistrations(db, queueRowId, producingStatus = 'cancelled') {
  return db.prepare(`
    UPDATE audits SET status = 'resolved_cancelled', disposition = 'resolved',
      producing_row_status = ?, missing_reason = 'producing row cancelled',
      settlement_at = COALESCE(settlement_at, CURRENT_TIMESTAMP)
    WHERE owner_queue_row_id = ? AND status IN ('pending_artifact', 'artifact_missing')
  `).run(producingStatus, Number(queueRowId)).changes;
}

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function activeLineageStillPending(db, row) {
  const rootId = Number(row.lineage_root_queue_row_id || row.owner_queue_row_id || 0);
  if (rootId) {
    const active = db.prepare(`
      SELECT 1 FROM prompts
      WHERE (id = ? OR root_queue_row_id = ?)
        AND status IN (${[...ACTIVE_LINEAGE_STATUSES].map(() => '?').join(',')})
      LIMIT 1
    `).get(rootId, rootId, ...ACTIVE_LINEAGE_STATUSES);
    if (active) return true;
  }
  return false;
}

function markerFilename(path) {
  return /^audit-(?:\d+[a-z]?|tbd)(?:-|\.md$)/i.test(basename(path));
}

function markerFrontMatter(content) {
  const head = String(content || '').slice(0, 4096);
  return /^---\s*[\s\S]*?^(?:type|kind|artifact)\s*:\s*audit\s*$[\s\S]*?^---\s*$/im.test(head)
    || /^---\s*[\s\S]*?^audit\s*:\s*(?:true|yes)\s*$[\s\S]*?^---\s*$/im.test(head);
}

function titleFromMarkdown(content) {
  return String(content || '').match(/^#\s+(.+)$/m)?.[1]?.trim() || null;
}

function numberFromFilename(path) {
  return basename(path).match(/^audit-(\d+[a-z]?)(?:-|\.md$)/i)?.[1] || null;
}

function numberFromSubject(subject) {
  return String(subject || '').match(/(?:^|\W)(?:Prompt\s*)#(\d+[a-z]?)(?![a-z\d~])/i)?.[1] || null;
}

async function git(runGit, root, args, options = {}) {
  const result = await runGit(root, args, options);
  return {
    status: options.retainFullOutput && result?.stdoutTruncated ? -1 : Number(result?.status ?? result?.code ?? 1),
    stdout: String(result?.stdout || ''),
    stderr: String(result?.stderr || (result?.stdoutTruncated ? 'git data read was truncated' : '')),
  };
}

async function canonicalBlob(runGit, truth, path) {
  const exists = await git(runGit, truth.projectRoot, ['cat-file', '-e', `${truth.canonicalTip}:${path}`]);
  if (exists.status !== 0) return { exists: false, content: null, size: null };
  const [blob, size] = await Promise.all([
    git(runGit, truth.projectRoot, ['show', `${truth.canonicalTip}:${path}`], { retainFullOutput: true }),
    git(runGit, truth.projectRoot, ['cat-file', '-s', `${truth.canonicalTip}:${path}`]),
  ]);
  return {
    exists: blob.status === 0,
    content: blob.status === 0 ? blob.stdout : null,
    size: size.status === 0 && Number.isFinite(Number(size.stdout.trim())) ? Number(size.stdout.trim()) : null,
  };
}

async function touchingCommit(runGit, truth, path) {
  const result = await git(runGit, truth.projectRoot, ['log', '-1', '--format=%H%x00%s', truth.canonicalTip, '--', path], { retainFullOutput: true });
  if (result.status !== 0) return { commit: truth.canonicalTip, subject: '' };
  const [commit, subject = ''] = result.stdout.trim().split('\0');
  return { commit: commit || truth.canonicalTip, subject };
}

function logOutcome(log, { project, path, source, commit, outcome }) {
  log(`[audit-registration] project=${project} path=${path} source=${source} commit=${commit || 'none'} outcome=${outcome}`);
}

export function ensureAuditDiscoveryCursorSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_discovery_cursors (
      project_identity TEXT PRIMARY KEY,
      project_slug TEXT NOT NULL,
      last_scanned_canonical_commit TEXT,
      reconciler_schema_version INTEGER NOT NULL,
      last_scan_kind TEXT,
      updated_at TEXT NOT NULL
    )
  `);
}

/** Incremental canonical-tree audit discovery and declared artifact settlement. */
export async function reconcileProjectAuditArtifacts({
  db, projectSlug, project, truth, runGit, log = () => {}, now = new Date(),
  graceMs = DEFAULT_AUDIT_ARTIFACT_GRACE_MS, deriveTruth = deriveRunTruth,
  discoverArtifacts = true,
} = {}) {
  ensureAuditDiscoveryCursorSchema(db);
  const identity = projectIdentity(project?.stableId || project?.stable_id || projectSlug);
  const cursor = db.prepare('SELECT * FROM audit_discovery_cursors WHERE project_identity = ?').get(identity);
  let scanKind = 'incremental';
  let touched = [];
  if (!cursor?.last_scanned_canonical_commit) {
    scanKind = 'bounded-rescan';
  } else if (cursor.reconciler_schema_version !== AUDIT_RECONCILER_SCHEMA_VERSION) {
    scanKind = 'bounded-rescan';
  } else {
    const reachable = await git(runGit, truth.projectRoot, ['merge-base', '--is-ancestor', cursor.last_scanned_canonical_commit, truth.canonicalTip]);
    if (reachable.status !== 0) scanKind = 'bounded-rescan';
  }
  if (scanKind === 'bounded-rescan') {
    const tree = await git(runGit, truth.projectRoot, ['ls-tree', '-r', '--name-only', truth.canonicalTip, '--', 'context/audits'], { retainFullOutput: true });
    if (tree.status !== 0) throw new Error(`canonical audit tree scan failed: ${tree.stderr.trim() || tree.status}`);
    touched = tree.stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
    log(`[audit-registration] project=${projectSlug} path=context/audits source=discovery commit=${truth.canonicalTip} outcome=bounded-rescan`);
  } else if (cursor.last_scanned_canonical_commit !== truth.canonicalTip) {
    const range = `${cursor.last_scanned_canonical_commit}..${truth.canonicalTip}`;
    const diff = await git(runGit, truth.projectRoot, ['diff', '--name-only', range, '--', 'context/audits'], { retainFullOutput: true });
    if (diff.status !== 0) throw new Error(`incremental audit scan failed: ${diff.stderr.trim() || diff.status}`);
    touched = diff.stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  }

  const pendingRows = db.prepare(`
    SELECT * FROM audits
    WHERE project_identity = ? AND status IN ('pending_artifact', 'artifact_missing')
  `).all(identity);
  const ownerIds = [...new Set(pendingRows.map(row => Number(row.owner_queue_row_id)).filter(Number.isInteger))];
  const ownerRows = ownerIds.length > 0
    ? db.prepare(`SELECT * FROM prompts WHERE id IN (${ownerIds.map(() => '?').join(',')})`).all(...ownerIds)
    : [];
  const ownerTruths = await deriveTruth(db, ownerRows, {
    projectRoot: truth.projectRoot,
    canonicalRef: truth.canonicalRef || truth.canonicalBranch || project?.canonicalBranch || project?.canonical_branch,
    runGit,
  });
  const ownerTruthById = new Map(ownerTruths.map(runTruth => [Number(runTruth.queueRowId), runTruth]));
  const candidates = new Set([...touched, ...pendingRows.map(row => row.normalized_path)].filter(Boolean));
  let registered = 0;
  let fulfilled = 0;
  let missing = 0;
  let ignored = 0;
  const nowIso = now.toISOString();
  for (const rawPath of candidates) {
    let path;
    try { path = normalizeAuditRegistrationPath(rawPath); } catch { ignored += 1; continue; }
    const key = auditRegistrationKey(identity, path);
    const existing = selectRegistration(db, key);
    const blob = await canonicalBlob(runGit, truth, path);
    if (!blob.exists) {
      if (existing && ['pending_artifact', 'artifact_missing'].includes(existing.status)) {
        const owner = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(existing.owner_queue_row_id)) || null;
        const ownerStatus = String(owner?.status || existing.producing_row_status || 'unknown').toLowerCase();
        const ownerRunTruth = ownerTruthById.get(Number(existing.owner_queue_row_id)) || null;
        // An explicitly commissioned audit is allowed to be commitless. Its
        // terminal queue row is enough to start the artifact grace window;
        // requiring code-commit truth here would make expected_outcome=none
        // audits impossible to surface as missing.
        const commitlessAudit = parsePromptAuditDeclaration(owner?.content) === true;
        const integrationPending = !commitlessAudit && (ownerRunTruth?.integrated === 'unknown' || !ownerRunTruth);
        db.prepare('UPDATE audits SET canonical_exists = 0, producing_row_status = ?, last_reconciled_at = ? WHERE id = ?')
          .run(ownerStatus, nowIso, existing.id);
        if (integrationPending) {
          db.prepare('UPDATE audits SET missing_reason = ? WHERE id = ?').run(
            `Run truth deferred audit settlement: ${ownerRunTruth?.provenance?.reason || 'derived run truth unavailable'}.`,
            existing.id,
          );
        }
        if (existing.status === 'pending_artifact' && owner && !ACTIVE_LINEAGE_STATUSES.has(ownerStatus)
            && !activeLineageStillPending(db, existing) && !integrationPending) {
          const settlementMs = Date.parse(existing.settlement_at || owner.completed_at || owner.updated_at || '');
          const settledAt = Number.isFinite(settlementMs) ? new Date(settlementMs).toISOString() : nowIso;
          const expiresAt = new Date((Number.isFinite(settlementMs) ? settlementMs : now.getTime()) + Math.max(0, Number(graceMs))).toISOString();
          db.prepare('UPDATE audits SET settlement_at = COALESCE(settlement_at, ?), grace_expires_at = COALESCE(grace_expires_at, ?) WHERE id = ?')
            .run(settledAt, expiresAt, existing.id);
          if (now.getTime() >= Date.parse(existing.grace_expires_at || expiresAt)) {
            const finalCheck = await canonicalBlob(runGit, truth, path);
            if (!finalCheck.exists && !activeLineageStillPending(db, existing) && !integrationPending) {
              db.prepare(`UPDATE audits SET status = 'artifact_missing', missing_reason = ?, canonical_exists = 0,
                producing_row_status = ?, last_reconciled_at = ? WHERE id = ?`)
                .run(`Producing row is ${ownerStatus}; report is absent after the grace window. Run truth: ${JSON.stringify(ownerRunTruth?.provenance || null)}.`, ownerStatus, nowIso, existing.id);
              missing += 1;
              logOutcome(log, { project: projectSlug, path, source: 'declared', commit: truth.canonicalTip, outcome: 'artifact_missing' });
            }
          }
        }
      }
      continue;
    }

    const touch = await touchingCommit(runGit, truth, path);
    const declared = existing?.registration_source === 'declared' || existing?.origin === 'commissioned';
    const marker = declared || !!existing || (discoverArtifacts && (markerFilename(path) || markerFrontMatter(blob.content)));
    if (!marker) {
      ignored += 1;
      logOutcome(log, { project: projectSlug, path, source: 'discovery', commit: touch.commit, outcome: 'ignored-no-marker' });
      continue;
    }
    const result = upsertAuditRegistration(db, {
      projectSlug,
      projectIdentity: identity,
      normalizedPath: path,
      filePath: join(resolve(project.path), ...path.split('/')),
      auditNumber: existing?.audit_number ?? numberFromSubject(touch.subject) ?? numberFromFilename(path),
      title: titleFromMarkdown(blob.content),
      sourcePromptNumber: existing?.source_prompt_number ?? numberFromSubject(touch.subject),
      fileSize: blob.size,
      completionCommit: touch.commit,
      canonicalCommit: touch.commit,
      canonicalExists: true,
      status: 'new',
      source: declared ? 'declared' : 'discovery',
      origin: declared ? 'commissioned' : 'agent-volunteered',
      disposition: existing?.disposition || 'pending',
      lastReconciledAt: nowIso,
      nowIso,
    });
    if (result.inserted) registered += 1;
    if (existing && ['pending_artifact', 'artifact_missing'].includes(existing.status)) fulfilled += 1;
    logOutcome(log, {
      project: projectSlug, path, source: declared ? 'declared' : 'discovery', commit: touch.commit,
      outcome: result.recovered ? 'recovered' : result.inserted ? 'registered' : 'confirmed',
    });
  }

  db.prepare(`
    INSERT INTO audit_discovery_cursors
      (project_identity, project_slug, last_scanned_canonical_commit, reconciler_schema_version, last_scan_kind, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_identity) DO UPDATE SET
      project_slug = excluded.project_slug,
      last_scanned_canonical_commit = excluded.last_scanned_canonical_commit,
      reconciler_schema_version = excluded.reconciler_schema_version,
      last_scan_kind = excluded.last_scan_kind,
      updated_at = excluded.updated_at
  `).run(identity, projectSlug, truth.canonicalTip, AUDIT_RECONCILER_SCHEMA_VERSION, scanKind, nowIso);
  return { scanKind, touched: touched.length, registered, fulfilled, missing, ignored };
}

export function deriveLegacyAuditRegistrationInventory(rows) {
  const seen = new Map();
  return (rows || []).map(row => {
    let normalizedPath = null;
    let registrationKey = null;
    let error = null;
    try {
      const raw = row.normalized_path || row.original_path || String(row.file_path || '').replace(/\\/g, '/').match(/context\/audits\/.+$/i)?.[0];
      normalizedPath = normalizeAuditRegistrationPath(raw);
      registrationKey = auditRegistrationKey(row.project_identity || row.project_slug, normalizedPath);
    } catch (err) {
      error = err.message;
    }
    const collision = registrationKey && seen.has(registrationKey) ? seen.get(registrationKey) : null;
    if (registrationKey && !seen.has(registrationKey)) seen.set(registrationKey, row.id);
    return { id: row.id, projectSlug: row.project_slug, auditNumber: row.audit_number, normalizedPath, registrationKey, collision, error };
  });
}

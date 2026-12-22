// ============================================================
// Orbit — Audit Detection & DB Persistence
// ============================================================
// Watches for audit prompt completions, extracts the embedded
// fix prompt (if present), and writes the audit to the DB.
//
// NOTE: Auto-queueing was removed in Prompt #710.
// Fix prompts are ONLY queued when the user explicitly clicks
// "Queue Proposed Fix" in the Audit Center UI.
//
// Flow:
//   1. Completion fires → server calls handleAuditCompletion()
//   2. Checks if sessionResult references context/audits/audit-*.md
//   3. Reads that audit file, parses title + fix prompt
//   4. Calls Apollo (Gemini) to extract + clean the fix prompt block
//   5. Inserts audit into `audits` table (status='new')
//
// Also exports backfillAudits() for populating existing audit
// files on first startup after #710.

import { readFileSync, existsSync, readdirSync, statSync, watch as watchDirectory } from 'node:fs';
import { readdir as readdirAsync, stat as statAsync } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { getDb, getAuditById, insertAudit, updateAuditFixPrompt, countNewAudits, countUnseenAudits, getCompletedAuditBackfillRows, getAuditImportBaselineState, hasAuditImportBaseline, recordAuditImportBaseline, recordCompletedAuditBackfill } from './queue.js';
import { isDefaultAuditTriageRow, isDefaultAuditUnreadRow } from './audit-visibility.js';
import { runBootIoOperation } from './boot-io-context.js';
import { execGitInWorker } from './git-executor.js';
import { readCompletionLog } from './completion-log.js';
import { parsePromptAuditDeclaration } from './prompt-contract.js';
import { reconcileProjectAuditArtifacts } from './audit-registration-service.js';

const auditBroadcastTimes = new Map();
const AUDIT_BROADCAST_THROTTLE_MS = 500;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Scan sessionResult for an audit file path like context/audits/audit-NNN-*.md,
 * context/audits/audit-next-*.md, or context/audits/audit-TBD-*.md.
 * Returns the relative path string, or null if not found.
 */
function normalizeAuditFilePath(value) {
  const normalized = String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
  return /^context\/audits\/[^\s"'`\r\n/]+\.md$/i.test(normalized) && isValidAuditFile(normalized)
    ? normalized
    : null;
}

/** Resolve an audit artifact from agent text or the producing commit's file list. */
export function detectAuditFilePath(sessionResult, changedFiles = []) {
  const textMatch = String(sessionResult || '').match(/context[\\/]audits[\\/][^\s"'`\r\n]+\.md/i);
  const fromText = normalizeAuditFilePath(textMatch?.[0]);
  if (fromText) return fromText;
  for (const changedFile of Array.isArray(changedFiles) ? changedFiles : []) {
    const fromCommit = normalizeAuditFilePath(changedFile);
    if (fromCommit) return fromCommit;
  }
  return null;
}

function isValidAuditFile(auditPath) {
  const fileName = String(auditPath || '').split(/[\\/]/).pop() || '';
  if (!/\.md$/i.test(fileName)) return false;
  if (/^drift-/i.test(fileName)) return false;
  if (/-plan(?:-|\.md$)/i.test(fileName)) return false;
  if (/-handoff[^\\/]*\.md$/i.test(fileName)) return false;
  if (/^COMPLETION_LOG/i.test(fileName)) return false;
  return true;
}

function parseAuditMetadata(value) {
  if (typeof value !== 'string') return value && typeof value === 'object' ? value : null;
  try { return JSON.parse(value); } catch { return null; }
}

function auditOutcomePaths(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Derive provenance from producing-prompt intent. An artifact path is evidence
 * that an audit exists, but never evidence that the user commissioned it. Text
 * alone is deliberately not intent: submitters answer with `audit: true`.
 */
export function auditRecordOrigin(promptContent, metadata = null, {
  changedFiles = [],
  sessionResult = '',
  expectedOutcome = null,
  outcomePaths = null,
  expected_outcome = null,
  outcome_paths = null,
} = {}) {
  let meta = metadata;
  meta = parseAuditMetadata(meta);
  if (meta?.auditInjected === true || meta?.audit_injected === true || meta?.autoInjectedAudit === true) return 'auto-injected';
  const promptType = String(meta?.promptType ?? meta?.prompt_type ?? meta?.type ?? '').trim().toLowerCase();
  const metadataCommissioned = promptType === 'audit' || meta?.audit === true || meta?.isAudit === true;
  const declaredOutcome = expectedOutcome ?? expected_outcome ?? meta?.expected_outcome ?? meta?.expectedOutcome;
  const declaredPaths = outcomePaths ?? outcome_paths ?? meta?.outcome_paths ?? meta?.outcomePaths;
  const declaresAuditFile = String(declaredOutcome || '').trim().toLowerCase() === 'file_write'
    && auditOutcomePaths(declaredPaths).some(path => normalizeAuditFilePath(path));
  if (metadataCommissioned || declaresAuditFile || parsePromptAuditDeclaration(promptContent) === true) return 'commissioned';
  return detectAuditFilePath(sessionResult, changedFiles) ? 'agent-volunteered' : null;
}

/**
 * Provenance for an artifact we found WITHOUT a completion event to attach it to.
 *
 * The registration gate is deliberately row-derived: `ingestAuditFile` refuses to
 * write without an origin, so a stray markdown file cannot promote itself into the
 * Audit Center. But the two callers that discover artifacts on their own — the
 * context/audits watcher and rows settled by the stalled-run sweep — had no way to
 * produce one, which made both of them permanently inert.
 *
 * A recent terminal row for this project whose prompt text names the artifact IS
 * the producing row. `auditRecordOrigin` still makes the call; this only finds the
 * row to ask about. No match means no registration, exactly as before.
 */
function auditPromptNumberFromArtifact(relPath, artifactContent = null) {
  const fileName = String(relPath || '').split(/[\\/]/).pop() || '';
  const prefix = fileName.match(/^(?:audit-)?(\d+[a-z]?)(?:-|\.md$)/i);
  if (prefix) return { promptNumber: prefix[1], matchedBy: 'filename-prefix' };
  const firstHeading = String(artifactContent || '').split(/\r?\n/)
    .find(line => /^#\s/.test(line));
  const heading = firstHeading
    ? firstHeading.match(/^#\s+(?:Audit|Prompt)\s+#(\d+[a-z]?)(?:\b|\s|—|-)/i)
    : null;
  return heading ? { promptNumber: heading[1], matchedBy: 'first-heading' } : null;
}

const UNATTRIBUTED_AUDIT_REASON = 'no audit:true producing row matched the exact path, filename prefix, or first heading';

/**
 * Find a completed audit:true row for an artifact. Exact path remains the
 * strongest rule; numbered filenames and the artifact's first heading are
 * recovery evidence when the prompt used a different filename.
 * Ownership uses strictOwnership: only audit:true rows with exact path or
 * verified commit evidence qualify. Conflicting owners remain unresolved.
 * candidateRows lets a one-shot repair read completed project rows once.
 */
export function resolveArtifactProvenance(slug, relPath, { limit = 120, artifactContent = null, completionCommit = null, strictOwnership = false, db = getDb(), candidateRows = null } = {}) {
  const needle = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  if (!needle && !completionCommit) return null;
  const numberedArtifact = auditPromptNumberFromArtifact(relPath, artifactContent);
  const promptNumberNeedle = numberedArtifact?.promptNumber ? String(numberedArtifact.promptNumber).trim().toLowerCase() : null;
  const commitNeedle = completionCommit ? String(completionCommit).trim().toLowerCase() : null;
  const pathPatternSlash = needle ? `%${needle}%` : null;
  const pathPatternBackslash = needle ? `%${needle.replace(/\//g, '\\')}%` : null;
  const fileName = needle ? needle.split('/').pop() : null;
  const fileNamePattern = fileName ? `%${fileName}%` : null;

  let rows = [];
  try {
    if (candidateRows) {
      rows = candidateRows;
    } else {
      const conditions = [];
      const params = [String(slug || '')];

      if (commitNeedle) {
        conditions.push('LOWER(commit_verified_hash) = ?');
        params.push(commitNeedle);
      }
      if (promptNumberNeedle) {
        conditions.push('LOWER(prompt_number) = ? OR LOWER(authoritative_prompt_number) = ?');
        params.push(promptNumberNeedle, promptNumberNeedle);
      }
      if (needle) {
        conditions.push('content LIKE ? OR content LIKE ? OR outcome_paths LIKE ?');
        params.push(pathPatternSlash, pathPatternBackslash, fileNamePattern);
      }

      if (!conditions.length) return null;

      const sql = `
        SELECT project, content, metadata, prompt_number, completed_at, commit_verified_hash,
               expected_outcome, outcome_paths
          FROM prompts
         WHERE project = ? AND completed_at IS NOT NULL
           AND (${conditions.join(' OR ')})
         ORDER BY id DESC
         LIMIT ?
      `;
      params.push(strictOwnership ? -1 : (Number(limit) || 120));
      rows = db.prepare(sql).all(...params);
    }
  } catch {
    return null;
  }
  const ownershipMatches = [];
  for (const row of rows) {
    if (row.project !== String(slug || '') || row.completed_at == null) continue;
    const content = String(row?.content || '');
    const origin = auditRecordOrigin(row.content, row.metadata, {
      expectedOutcome: row.expected_outcome,
      outcomePaths: row.outcome_paths,
    });
    // Agent-volunteered artifacts remain excluded. This preserves audit:true
    // as the registration gate even when an ordinary prompt mentions a path.
    if (!origin || origin === 'agent-volunteered') continue;
    if (strictOwnership && parsePromptAuditDeclaration(content) !== true) continue;
    const exactPath = (content.replace(/\\/g, '/').toLowerCase().match(/context\/audits\/[^\s"'`<>]+\.md(?=$|[\s"'`<>),;:\]])/g) || []).includes(needle);
    const commitMatch = completionCommit && row.commit_verified_hash
      && String(completionCommit).toLowerCase() === String(row.commit_verified_hash).toLowerCase();
    const promptNumber = String(row?.prompt_number || '').trim();
    const numberedMatch = numberedArtifact
      && promptNumber.toLowerCase() === numberedArtifact.promptNumber.toLowerCase();
    if (!exactPath && !commitMatch && (strictOwnership || !numberedMatch)) continue;
    const provenance = {
      origin,
      promptNumber: row.prompt_number ?? null,
      completedAt: row.completed_at || null,
      completionCommit: row.commit_verified_hash || null,
      matchedBy: exactPath ? 'exact-path' : commitMatch ? 'completion-commit' : numberedArtifact.matchedBy,
    };
    if (!strictOwnership) return provenance;
    ownershipMatches.push({ ...provenance, commitMatch: !!commitMatch });
  }
  const commitMatches = ownershipMatches.filter(match => match.commitMatch);
  const candidates = commitMatches.length ? commitMatches : ownershipMatches;
  if (candidates.length && new Set(candidates.map(match => match.promptNumber)).size === 1) return candidates[0];
  return null;
}

/** Keep a durable, non-actionable trace for a detected audit with no owner row. */
export function recordDetectedUnattributedAudit(slug, projectConfig, fullPath, {
  reason = UNATTRIBUTED_AUDIT_REASON,
  content = null,
  log,
  broadcastDeployEvent,
} = {}) {
  try {
    const normalizedPath = resolve(String(fullPath || ''));
    const fileName = normalizedPath.split(/[\\/]/).pop() || '';
    if (!isValidAuditFile(fileName) || !projectConfig?.path) return null;
    const auditContent = content ?? readFileSync(normalizedPath, 'utf8');
    const result = insertAudit({
      projectSlug: slug,
      auditNumber: getAuditIdentifier(fileName),
      title: `detected, not attributed — ${reason}`,
      filePath: normalizedPath,
      sourcePromptNumber: null,
      extractedFixPrompt: null,
      ...getAuditFileStats(normalizedPath),
      status: 'detected',
      seen: 1,
      origin: 'detected-unattributed',
      disposition: 'unattributed',
      missingReason: reason,
    });
    const id = result?.id ?? result;
    if (result?.inserted) {
      log?.(`[audit-watch] ${relative(projectConfig.path, normalizedPath).replace(/\\/g, '/')} detected, not attributed — ${reason}`);
      broadcastDeployEvent?.({ type: 'audit-detected', auditId: id, projectSlug: slug });
    }
    return { id, inserted: !!result?.inserted, reason, content: auditContent };
  } catch (err) {
    log?.(`[audit-watch] Failed to record detected audit ${fullPath}: ${err?.message || err}`);
    return null;
  }
}

/**
 * Register the audit artifact of a row that reached 'completed' outside the main
 * completion handler.
 *
 * The audit-detection block lives in one completion path only. A run rescued by
 * the stalled-run integration settler therefore committed its audit to git and
 * never produced an Audit Center row — BLC #1159 on 2026-08-17 wrote all 322
 * lines of context/audits/portal-full-audit-2026-08-17.md, shipped it in
 * 3259548f, and left no trace in the Audit Center.
 *
 * The prompt body is used as the detection text: audit prompts name the file they
 * are told to write, and detectAndInsertAuditFast reads that path off disk, so a
 * path that was named but never written simply fails to resolve and registers
 * nothing. No git call is needed on this path.
 */
export function registerAuditForSettledRow(slug, row, projectConfig, {
  log, broadcastDeployEvent, completionCommit = null, disposition = 'pending',
} = {}) {
  try {
    if (!row?.content || !projectConfig?.path) return null;
    const origin = auditRecordOrigin(row.content, row.metadata, {
      changedFiles: [],
      sessionResult: row.content,
      expectedOutcome: row.expected_outcome,
      outcomePaths: row.outcome_paths,
    });
    if (!origin) return null;
    return detectAndInsertAuditFast(slug, row.content, projectConfig, {
      log, broadcastDeployEvent, origin, disposition, completionCommit,
      ownerPromptNumber: row.prompt_number ?? row.authoritative_prompt_number ?? null, changedFiles: [],
    });
  } catch (err) {
    try { log?.(`[audit] settled-row registration skipped for "${slug}": ${err?.message || err}`); } catch { /* ignore */ }
    return null;
  }
}

/** Only audited markdown and completion-log files are non-code audit output. */
export function auditDispositionFromCommit({ commitReachable = false, commitFiles = [] } = {}) {
  if (!commitReachable) return 'pending';
  const files = Array.isArray(commitFiles) ? commitFiles : [];
  const auditOnly = files.length > 0 && files.every(file => {
    const normalized = String(file || '').replace(/\\/g, '/').toLowerCase();
    return /^context\/audits\/.*\.md$/.test(normalized)
      || /(^|\/)completion_log(?:\.archive)?\.md$/.test(normalized)
      || /\.log$/.test(normalized);
  });
  return auditOnly ? 'pending' : 'resolved';
}

const MISFILED_AUDIT_PATH_RE = /(?:^|\/)(?:context|results)\/[^\r\n]*?(?:audit|spec|probe|diagnostic|report|gap|closeout|verdict)[^\r\n]*\.md$/i;
const MISFILED_AUDIT_CONTENT_RE = /^\s*(?:#{1,6}\s+(?:audit|probe|verdict|spec|diagnostic|gap)\b|\*\*(?:audit|probe|verdict|spec|diagnostic|gap)\b\*\*)/im;

/** Both path and first-40-lines content signals are required for a misfiled audit. */
export function detectMisfiledAuditFile(projectPath, changedFile) {
  const relPath = String(changedFile || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!MISFILED_AUDIT_PATH_RE.test(relPath) || /^context\/audits\//i.test(relPath)) return null;
  const fullPath = join(projectPath, relPath);
  try {
    const preview = readFileSync(fullPath, 'utf8').split(/\r?\n/).slice(0, 40).join('\n');
    return MISFILED_AUDIT_CONTENT_RE.test(preview) ? { relPath, fullPath } : null;
  } catch {
    return null;
  }
}

function misfiledAuditNumber(promptNumber, relPath, commit) {
  const digest = createHash('sha1').update(`${relPath}|${commit || ''}`).digest('hex').slice(0, 10);
  return `misfiled-${String(promptNumber || 'unknown').toLowerCase()}-${digest}`;
}

function registerMisfiledAudit(slug, projectConfig, { promptNumber, commit, changedFile, completedAt = null, origin = null, disposition = null, historicalImport = false }, deps = {}) {
  if (!origin) return null;
  const match = detectMisfiledAuditFile(projectConfig?.path, changedFile);
  if (!match) return null;
  const content = readFileSync(match.fullPath, 'utf8');
  const registrationKey = `${slug}|${match.relPath.toLowerCase()}|${String(commit || '').toLowerCase()}`;
  const result = insertAudit({
    projectSlug: slug,
    auditNumber: misfiledAuditNumber(promptNumber, match.relPath, commit),
    title: extractTitle(content) || `Misfiled audit: ${match.relPath.split('/').pop()}`,
    filePath: match.fullPath,
    sourcePromptNumber: promptNumber ? String(promptNumber) : null,
    ownerPromptNumber: promptNumber ? String(promptNumber) : null,
    extractedFixPrompt: extractFixPromptRaw(content),
    ...getAuditFileStats(match.fullPath),
    completedAt,
    isMisfiled: true,
    originalPath: match.relPath,
    completionCommit: commit || null,
    registrationKey,
    origin,
    disposition,
    seen: historicalImport ? 1 : 0,
  });
  const id = result?.id ?? result;
  if (result?.inserted) broadcastAuditUpdated(id, deps.broadcastDeployEvent, { inserted: true });
  logAuditInsertionClassification(deps.log, getAuditById(id), {
    classification: historicalImport ? 'initial-import' : 'live',
    inserted: !!result?.inserted,
    path: match.relPath,
  });
  deps.log?.(`[audit] misfiled artifact ${result?.inserted ? 'inserted' : 'updated'}: ${match.relPath} (prompt #${promptNumber || '?'})`);
  return { id, inserted: !!result?.inserted, relPath: match.relPath };
}

/** Register audit-like markdown from a completion's changed-files evidence. */
export function detectAndInsertMisfiledAudits(slug, completion, projectConfig, deps = {}) {
  if (!completion?.origin) return [];
  const changedFiles = Array.isArray(completion?.changedFiles) ? completion.changedFiles : [];
  return changedFiles.map(changedFile => registerMisfiledAudit(slug, projectConfig, {
    promptNumber: completion?.promptNumber,
    commit: completion?.commit,
    changedFile,
    completedAt: completion?.completedAt || null,
    origin: completion.origin,
    disposition: completion.disposition,
    historicalImport: !!completion.historicalImport,
  }, deps)).filter(Boolean);
}

/**
 * Extract the audit identifier string from an audit file path or name.
 * e.g. "context/audits/audit-693-foo.md" → "693"
 *      "context/audits/audit-next-foo.md" → "next-foo"
 */
function getAuditIdentifier(auditPath) {
  const fileName = String(auditPath || '').split(/[\\/]/).pop() || '';
  const stem = fileName.replace(/\.md$/i, '');
  const numericMatch = fileName.match(/^audit-(\d+[a-z]?)(?:-|\.md$)/i);
  if (numericMatch) return numericMatch[1];
  if (/^audit-/i.test(stem)) return stem.slice('audit-'.length);
  return stem || null;
}

function isNumericAuditIdentifier(auditIdentifier) {
  return /^\d+[a-z]?$/.test(String(auditIdentifier || ''));
}

function formatAuditLabel(auditIdentifier) {
  const id = String(auditIdentifier || '').trim();
  if (!id) return 'Unknown';
  if (isNumericAuditIdentifier(id)) return `#${id}`;
  const lower = id.toLowerCase();
  if (lower.startsWith('next')) return 'NEXT';
  if (lower.startsWith('tbd')) return 'TBD';
  return id.replace(/[-_]+/g, ' ').trim();
}

function getAuditFileStats(filePath) {
  try {
    const stat = statSync(filePath);
    return { fileMtimeMs: Math.trunc(stat.mtimeMs), fileSize: stat.size };
  } catch {
    return { fileMtimeMs: null, fileSize: null };
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function readAuditFileWithRetry(filePath, { attempts = 3, intervalMs = 100 } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      if (existsSync(filePath)) {
        const content = readFileSync(filePath, 'utf8');
        if (content && content.trim()) return content;
        lastError = new Error('audit file was empty');
      } else {
        lastError = new Error('audit file not found');
      }
    } catch (err) {
      lastError = err;
    }
    if (attempt < attempts) await sleep(intervalMs);
  }
  throw lastError || new Error('audit file could not be read');
}

function broadcastAuditUpdated(auditId, broadcastDeployEvent, { inserted = false } = {}) {
  if (!auditId || !broadcastDeployEvent) return false;
  const key = `audit-updated:${auditId}`;
  const now = Date.now();
  const last = auditBroadcastTimes.get(key) || 0;
  if (now - last < AUDIT_BROADCAST_THROTTLE_MS) return false;
  auditBroadcastTimes.set(key, now);
  try {
    const audit = getAuditById(auditId);
    const badgeEligible = audit ? isDefaultAuditUnreadRow(audit) : false;
    broadcastDeployEvent({
      type: 'audit-updated',
      auditId,
      newStatus: 'new',
      newCount: countNewAudits(),
      unseenCount: countUnseenAudits(),
      auditInserted: Boolean(inserted),
      badgeEligible,
      audit: audit ? {
        id: audit.id,
        projectSlug: audit.project_slug,
        auditNumber: audit.audit_number,
        title: audit.title,
        status: audit.status,
        seen: Number(audit.seen || 0),
        origin: audit.origin,
        disposition: audit.disposition,
      } : null,
    });
    return true;
  } catch {
    return false;
  }
}

function logAuditInsertionClassification(log, audit, { classification, inserted, path }) {
  if (!log || !audit) return;
  log(`[audit-backfill-classification] ${JSON.stringify({
    event: 'audit-backfill-insertion-classification',
    classification,
    inserted: Boolean(inserted),
    auditId: audit.id,
    projectSlug: audit.project_slug,
    path: path || audit.original_path || audit.file_path || null,
    origin: audit.origin || null,
    disposition: audit.disposition || null,
    status: audit.status || null,
    seen: Number(audit.seen || 0),
    unreadEligible: isDefaultAuditTriageRow(audit),
    badgeEligible: isDefaultAuditUnreadRow(audit),
  })}`);
}

async function _runGit(args, cwd, { signal = null } = {}) {
  try {
    if (signal?.aborted) throw Object.assign(new Error('audit backfill aborted'), { code: 'ABORT_ERR' });
    const result = await runBootIoOperation(
      `audit-backfill.git:${args[0] || 'command'}`,
      () => {
        if (signal?.aborted) throw Object.assign(new Error('audit backfill aborted'), { code: 'ABORT_ERR' });
        return execGitInWorker(cwd, args, {
          encoding: 'utf8',
          timeout: 10_000,
          windowsHide: process.platform === 'win32',
          label: 'audit-backfill',
        });
      },
    );
    return {
      ok: true,
      stdout: String(result.stdout || ''),
      stderr: String(result.stderr || ''),
      code: 0,
    };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout || ''),
      stderr: String(err?.stderr || err?.message || err),
      code: Number.isFinite(err?.code) ? err.code : -1,
    };
  }
}

/** Read an audit from disk, or from the producing integrated commit if needed. */
async function readAuditArtifact(projectPath, relPath, completionCommit = null) {
  const normalizedProject = resolve(String(projectPath || ''));
  const normalizedRelPath = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const fullPath = resolve(normalizedProject, normalizedRelPath);
  const relativePath = relative(normalizedProject, fullPath).replace(/\\/g, '/');
  if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) return null;
  if (existsSync(fullPath)) {
    return { content: readFileSync(fullPath, 'utf8'), fullPath, fromCommit: false };
  }
  const commit = String(completionCommit || '').trim();
  if (!commit || !/^[0-9a-f]{7,64}$/i.test(commit)) return null;
  const result = await _runGit(['show', `${commit}:${relativePath}`], normalizedProject);
  if (!result.ok || !result.stdout.trim()) return null;
  return { content: result.stdout, fullPath, fromCommit: true };
}

function auditRegistrationKey(slug, projectPath, fullPath, gitCommitMs = null) {
  const relPath = relative(projectPath, fullPath).replace(/\\/g, '/').toLowerCase();
  return `${slug}|audit|${relPath}|${Number.isFinite(gitCommitMs) ? gitCommitMs : 'uncommitted'}`;
}

/**
 * Last-commit time for EVERY file under a directory, in ONE history walk.
 *
 * The obvious `git log -1 -- <path>` per file is a trap: each call walks the
 * repo's history from HEAD until it finds a commit touching that one path, so
 * the cost is (files x history depth), and it pays a child-process spawn each
 * time. On this repo that measured **482ms per file**. backfillAudits runs over
 * every audit in every project at startup — 984 files across 26 projects — which
 * is where the boot went. The same data for all 723 of Orbit's audits comes back
 * from a single walk in 1.1s.
 *
 * `--name-only` prints each commit's timestamp followed by its paths, newest
 * first, so the FIRST time a path appears is its latest commit. Later (older)
 * sightings are ignored.
 *
 * Merge commits emit no file list here, so a file whose newest change arrived
 * via a merge resolves to null and the caller falls back to the per-file form
 * for it. Do NOT "fix" that with --diff-merges=first-parent: that makes a merge
 * report every file it brought in from the other side, which dates the file to
 * the merge instead of to the commit that wrote it and disagrees with
 * `git log -1`. Both cases are real in this repo — audit-931-multi-node-ui.md
 * (null without the flag) and audit-5194-reference-delta-silence.md (wrongly
 * re-dated with it). The value is baked into auditRegistrationKey, so drifting
 * it re-registers already-known audits as new.
 *
 * @returns {Promise<Map<string, number>>} repo-relative posix path -> commit ms
 */
async function getAuditGitCommitMsByPath(projectPath, relDir, signal = null) {
  const git = await _runGit(
    ['log', '--format=%ct', '--name-only', '--diff-filter=AMR', '--', relDir],
    projectPath,
    { signal },
  );
  return git.ok ? parseGitLogNameOnly(git.stdout) : new Map();
}

/**
 * Parse `git log --format=%ct --name-only` output into path -> commit ms.
 * Exported for tests. Output is a repeating block of one epoch-seconds line
 * followed by that commit's paths; merge commits contribute a bare timestamp
 * with no paths. Commits arrive newest-first, so the first sighting of a path
 * wins and older ones are ignored.
 */
export function parseGitLogNameOnly(stdout) {
  const map = new Map();
  let commitMs = null;
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^\d+$/.test(line)) {
      commitMs = Number.parseInt(line, 10) * 1000;
      continue;
    }
    if (commitMs != null && !map.has(line)) map.set(line, commitMs);
  }
  return map;
}

// Single-file form. Now only used as the fallback for paths the bulk walk
// cannot see (newest change was a merge commit) — rare enough that its cost
// no longer matters.
async function getAuditGitCommitMs(projectPath, fullPath, signal = null) {
  const relPath = relative(projectPath, fullPath).replace(/\\/g, '/');
  if (!relPath || relPath.startsWith('..')) return null;
  const git = await _runGit(['log', '-1', '--format=%ct', '--', relPath], projectPath, { signal });
  const seconds = Number.parseInt(git.stdout.trim(), 10);
  return Number.isFinite(seconds) ? seconds * 1000 : null;
}

function ingestAuditFile(slug, projectConfig, fullPath, {
  log,
  broadcastDeployEvent,
  registrationKey = null,
  initialImport = false,
  historicalImport = initialImport,
  gitCommitMs = null,
  origin = null,
  disposition = null,
  completionCommit = null,
  ownerPromptNumber = null,
  completedAt = null,
} = {}) {
  if (!origin) return null;
  const fname = String(fullPath || '').split(/[\\/]/).pop() || '';
  if (!isValidAuditFile(fname)) return null;

  const auditNumber = getAuditIdentifier(fname);
  if (!auditNumber) return null;

  const content = readFileSync(fullPath, 'utf8');
  const title = extractTitle(content);
  const extractedFixPrompt = extractFixPromptRaw(content);
  const stats = getAuditFileStats(fullPath);
  const result = insertAudit({
    projectSlug: slug,
    auditNumber,
    title,
    filePath: fullPath,
    sourcePromptNumber: ownerPromptNumber,
    ownerPromptNumber,
    extractedFixPrompt,
    ...stats,
    completedAt,
    completionCommit,
    registrationKey,
    status: historicalImport ? 'dismissed' : 'new',
    seen: historicalImport ? 1 : 0,
    origin,
    disposition,
  });
  const id = result?.id ?? result;

  const audit = getAuditById(id);
  logAuditInsertionClassification(log, audit, {
    classification: historicalImport ? 'initial-import' : 'live',
    inserted: !!result?.inserted,
    path: fullPath,
  });
  broadcastAuditUpdated(id, broadcastDeployEvent, { inserted: !!result?.inserted && !historicalImport });
  if (log) log(`[audit] ${formatAuditLabel(auditNumber)} ${historicalImport ? 'baselined' : 'ingested'} from ${fname} (id=${id})`);
  return id;
}

/**
 * Extract title from audit markdown.
 * Looks for: # Audit #NNN — Title
 */
export function extractTitle(content) {
  const m = content.match(/^#\s+Audit\s+#[\w-]+\s*[—–-]+\s*(.+)$/m);
  const heading = m || content.match(/^#\s+(.+)$/m);
  return heading ? heading[1].trim() : null;
}

/**
 * Raw extraction of fix prompt from audit file without Apollo.
 * Used for backfill (no API call needed) and as fallback.
 */
function extractFixPromptRaw(content) {
  // Match H1-H3 heading, case-insensitive
  const headingRe = /#{1,3}\s*Ready-to-Queue Fix Prompt/i;
  const headingMatch = headingRe.exec(content);
  if (!headingMatch) return null;
  const afterHeading = content.slice(headingMatch.index + headingMatch[0].length);
  // Extract the first fenced code block after the heading (any language tag)
  const blockMatch = afterHeading.match(/```(?:\w*)?\n([\s\S]*?)```/);
  if (!blockMatch) return null;
  const blockContent = blockMatch[1].trim();
  return blockContent || null;
}

/**
 * Compute the next available prompt number by scanning COMPLETION_LOG.md
 * for the highest ## PROMPT #N heading, then returning N+1.
 * Returns null if the log cannot be read or has no entries.
 */
function getNextPromptNumber(logPath) {
  try {
    const content = readCompletionLog(logPath).content;
    const matches = [...content.matchAll(/^#{1,4}\s*(?:PROMPT\s*)?#(\d+)/gim)];
    if (!matches.length) return null;
    const nums = matches.map(match => parseInt(match[1], 10)).filter(Number.isFinite);
    if (!nums.length) return null;
    return Math.max(...nums) + 1;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Main export — called on every completion
// ---------------------------------------------------------------------------

export function detectAndInsertAuditFast(slug, sessionResult, projectConfig, { log, broadcastDeployEvent, origin = null, disposition = null, completionCommit = null, ownerPromptNumber = null, changedFiles = [] } = {}) {
  try {
    if (!origin) return null; // write guard: non-AUDIT prompts cannot self-register
    const relAuditPath = detectAuditFilePath(sessionResult, changedFiles);
    if (!relAuditPath) return null;

    const auditNumber = getAuditIdentifier(relAuditPath);
    const projectPath = projectConfig?.path;
    if (!auditNumber || !projectPath) return null;

    const auditFilePath = join(projectPath, relAuditPath);
    const auditContent = readFileSync(auditFilePath, 'utf8');
    const title = extractTitle(auditContent);
    const extractedFixPrompt = extractFixPromptRaw(auditContent);
    const stats = getAuditFileStats(auditFilePath);
    const result = insertAudit({
      projectSlug: slug,
      auditNumber,
      title,
      filePath: auditFilePath,
      sourcePromptNumber: ownerPromptNumber,
      ownerPromptNumber,
      extractedFixPrompt,
      ...stats,
      completedAt: new Date().toISOString(),
      completionCommit,
      origin,
      disposition,
    });
    const id = result?.id ?? result;
    if (result?.inserted) broadcastAuditUpdated(id, broadcastDeployEvent, { inserted: true });
    log?.(`[audit] ${formatAuditLabel(auditNumber)} fast-path ${result?.inserted ? 'inserted' : 'updated'} id=${id}`);
    return { id, auditNumber, inserted: !!result?.inserted };
  } catch (err) {
    try { log?.(`[audit] fast-path skipped for "${slug}": ${err?.message || err}`); } catch { /* ignore */ }
    return null;
  }
}

/**
 * Handle an audit completion event.
 * Call this after every prompt completion — it's a no-op if the completion
 * is not an audit.
 *
 * Writes the audit to the `audits` DB table with status='new'.
 * Does NOT auto-queue the fix prompt (removed in #710).
 *
 * @param {string} slug            — project slug
 * @param {string} promptContent   — the prompt text that completed
 * @param {string} sessionResult   — stdout / notes from the session
 * @param {object} projectConfig   — config.projects[slug]
 * @param {object} deps            — { log, getSecret, callSivants }
 */
export async function handleAuditCompletion(slug, promptContent, sessionResult, projectConfig, {
  log,
  getSecret,
  callSivants,
  broadcastDeployEvent,
  origin = null,
  disposition = 'pending',
  completionCommit = null,
  ownerPromptNumber = null,
  changedFiles = [],
} = {}) {
  try {
    if (!origin) return { skipped: 'missing-origin' }; // matching guard for the delayed refinement path
    // ── Step 1: Is this an audit completion? ────────────────────────────────
    const relAuditPath = detectAuditFilePath(sessionResult, changedFiles);
    if (!relAuditPath) {
      log?.(`[audit] Audit completion for "${slug}" could not resolve an audit file path from session output or commit files — skipping`);
      return { skipped: 'missing-audit-file-path' };
    }

    const auditNumber = getAuditIdentifier(relAuditPath);
    if (!auditNumber) {
      log(`[audit] Cannot parse audit identifier from "${relAuditPath}" — skipping`);
      return;
    }

    const auditLabel = formatAuditLabel(auditNumber);
    log(`[audit] Audit completion detected: ${relAuditPath} (Audit ${auditLabel})`);

    // ── Step 2: Resolve and read the audit file ──────────────────────────────
    const projectPath = projectConfig?.path;
    if (!projectPath) {
      log(`[audit] No project path for "${slug}" — skipping`);
      return;
    }

    const artifact = await readAuditArtifact(projectPath, relAuditPath, completionCommit);
    if (!artifact) {
      log(`[audit] Audit file not found at ${join(projectPath, relAuditPath)} or integrated commit ${completionCommit || '(none)'} — skipping`);
      return;
    }

    const auditFilePath = artifact.fullPath;
    const auditContent = artifact.content;
    const title = extractTitle(auditContent);
    const stats = artifact.fromCommit ? { fileMtimeMs: null, fileSize: null } : getAuditFileStats(auditFilePath);
    if (artifact.fromCommit) log(`[audit] Read ${relAuditPath} from integrated commit ${completionCommit}`);

    // Registration is deterministic and must not depend on Gemini availability.
    // The fast path normally wins this upsert race; this recovery insert makes the
    // delayed path independently correct when the fast path missed or threw.
    const rawFixPrompt = extractFixPromptRaw(auditContent);
    const registration = insertAudit({
      projectSlug: slug,
      auditNumber,
      title,
      filePath: auditFilePath,
      sourcePromptNumber: ownerPromptNumber,
      ownerPromptNumber,
      extractedFixPrompt: rawFixPrompt,
      ...stats,
      completedAt: new Date().toISOString(),
      completionCommit,
      origin,
      disposition,
    });
    const id = registration?.id ?? registration;
    if (registration?.inserted) broadcastAuditUpdated(id, broadcastDeployEvent, { inserted: true });
    log?.(`[audit] Audit ${auditLabel} delayed-path ${registration?.inserted ? 'recovered' : 'confirmed'} id=${id || 'missing'}`);

    // Step 3: the raw extraction is the only path (audit_extraction model call removed).
    // Resolve the literal #NEXT on the first line the way the old model call did.
    let extractedFixPrompt = rawFixPrompt;
    const apolloStatus = 'raw';
    if (extractedFixPrompt) {
      const nextNum = getNextPromptNumber(join(projectPath, projectConfig.completion_log || 'COMPLETION_LOG.md'));
      if (nextNum) extractedFixPrompt = extractedFixPrompt.replace('#NEXT', '#' + nextNum);
    }

    // ── Step 4: Refine the existing fast-path audit row ──────────────────────
    const updateResult = updateAuditFixPrompt(slug, auditNumber, extractedFixPrompt, { log });
    const refinedId = updateResult?.id || id || null;

    log(`[audit] Audit ${auditLabel} Apollo refinement ${updateResult?.changed ? 'saved' : 'skipped'} for id=${refinedId || 'missing'} (fix=${extractedFixPrompt ? 'extracted' : 'none'})`);

    if (updateResult?.changed) broadcastAuditUpdated(refinedId, broadcastDeployEvent);
    return {
      id: refinedId,
      auditNumber,
      inserted: !!registration?.inserted,
      refined: !!updateResult?.changed,
      apolloStatus,
    };

  } catch (err) {
    try { log(`[audit] Unexpected error for "${slug}": ${err.message}`); } catch { /* ignore */ }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Backfill — scan all project audit dirs and populate DB for existing audits
// ---------------------------------------------------------------------------

function getAuditBackfillProducingRows(projectSlug, promptNumbers = []) {
  try {
    const numbers = [...new Set(promptNumbers.map(value => String(value || '').trim()).filter(Boolean))];
    if (!numbers.length) return [];
    const rows = [];
    for (let offset = 0; offset < numbers.length; offset += 250) {
      const page = numbers.slice(offset, offset + 250);
      rows.push(...getDb().prepare(`
         SELECT id, prompt_number, content, metadata, status, verdict, report_status,
               expected_outcome, outcome_paths,
               COALESCE(commit_verified_hash, reported_commit_hash) AS commit_hash,
               completed_at
          FROM prompts
         WHERE project = ?
           AND prompt_number IN (${page.map(() => '?').join(', ')})
          ORDER BY id DESC
      `).all(projectSlug, ...page));
    }
    return rows.sort((left, right) => Number(right.id) - Number(left.id));
  } catch {
    return [];
  }
}

async function resolveAuditBackfillEvidence(row, projectPath, cache, signal = null) {
  const commit = String(row?.commit_hash || '').trim();
  if (!commit) {
    const origin = auditRecordOrigin(row?.content, row?.metadata, {
      expectedOutcome: row?.expected_outcome,
      outcomePaths: row?.outcome_paths,
    });
    return { origin, disposition: origin ? 'pending' : null, changedFiles: [], commitReachable: false, checked: true };
  }
  if (!cache.has(commit)) {
    const [reachable, diff] = await Promise.all([
      _runGit(['merge-base', '--is-ancestor', commit, 'HEAD'], projectPath, { signal }),
      _runGit(['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', commit], projectPath, { signal }),
    ]);
    const changedFiles = diff.ok
      ? diff.stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean)
      : [];
    cache.set(commit, {
      commitReachable: reachable.ok,
      changedFiles,
      disposition: auditDispositionFromCommit({ commitReachable: reachable.ok, commitFiles: changedFiles }),
      checked: (reachable.ok || reachable.code === 1) && diff.ok,
    });
  }
  const evidence = cache.get(commit);
  const origin = auditRecordOrigin(row?.content, row?.metadata, {
    changedFiles: evidence.changedFiles,
    expectedOutcome: row?.expected_outcome,
    outcomePaths: row?.outcome_paths,
  });
  return { origin, ...evidence };
}

function auditRowRelativePath(row) {
  for (const candidate of [row?.normalized_path, row?.original_path, row?.file_path]) {
    const match = String(candidate || '').replace(/\\/g, '/').match(/context\/audits\/[^\s"'`\r\n]+\.md/i);
    if (match) return normalizeAuditFilePath(match[0]);
  }
  return null;
}

function reconcileCommissionedAuditOrigins(projectSlug, log) {
  const db = getDb();
  const audits = db.prepare(`
    SELECT id, source_prompt_number, normalized_path, original_path, file_path,
           declared_queue_row_id, owner_queue_row_id
      FROM audits
     WHERE project_slug = ? AND origin = 'commissioned'
  `).all(projectSlug);
  if (!audits.length) return 0;
  const promptById = db.prepare(`
    SELECT id, content, metadata, expected_outcome, outcome_paths
      FROM prompts WHERE project = ? AND id = ?
  `);
  const promptByNumber = db.prepare(`
    SELECT id, content, metadata, expected_outcome, outcome_paths
      FROM prompts WHERE project = ? AND prompt_number = ?
      ORDER BY id DESC LIMIT 1
  `);
  const reclassify = db.prepare(`UPDATE audits SET origin = 'agent-volunteered' WHERE id = ? AND origin = 'commissioned'`);
  let changed = 0;
  for (const audit of audits) {
    const producingRowId = audit.declared_queue_row_id ?? audit.owner_queue_row_id;
    const prompt = (producingRowId != null ? promptById.get(projectSlug, producingRowId) : null)
      || (audit.source_prompt_number != null ? promptByNumber.get(projectSlug, audit.source_prompt_number) : null);
    if (!prompt) continue;
    const origin = auditRecordOrigin(prompt.content, prompt.metadata, {
      changedFiles: [auditRowRelativePath(audit)].filter(Boolean),
      expectedOutcome: prompt.expected_outcome,
      outcomePaths: prompt.outcome_paths,
    });
    if (origin !== 'agent-volunteered') continue;
    changed += reclassify.run(audit.id).changes;
  }
  if (changed) log?.(`[audit-backfill] ${projectSlug}: reclassified ${changed} unrequested audit(s) as agent-volunteered`);
  return changed;
}

/**
 * Scan context/audits/ in each project and populate/update the audits table for
 * every markdown audit artifact. Uses raw fix-prompt extraction (no Apollo).
 *
 * Called once on server startup (fire-and-forget, never throws).
 *
 * @param {object} config — full Orbit config object (config.projects map)
 * @param {object} deps   — { log }
 */
export const AUDIT_HISTORY_BACKFILL_BOOT_LIMIT = 8;
export const AUDIT_FILE_EVIDENCE_BOOT_LIMIT = 8;

async function reconcilePendingAuditArtifacts(slug, projectConfig, signal, log) {
  const projectRoot = String(projectConfig?.path || '').trim();
  if (!projectRoot) return null;
  const canonicalRef = projectConfig?.git?.canonicalBranch
    || projectConfig?.canonicalBranch
    || projectConfig?.canonical_branch
    || projectConfig?.worktree?.canonicalBranch
    || 'HEAD';
  const tip = await _runGit(['rev-parse', '--verify', `${canonicalRef}^{commit}`], projectRoot, { signal });
  if (!tip.ok || !/^[a-f0-9]{40,64}$/i.test(tip.stdout.trim())) {
    log?.(`[audit-registration] ${slug}: canonical audit reconciliation deferred (${tip.stderr || 'canonical ref unavailable'})`);
    return null;
  }
  const runGit = async (root, args, options = {}) => {
    const result = await _runGit(args, root, { signal: options.signal || signal });
    return { status: result.code, stdout: result.stdout, stderr: result.stderr };
  };
  return reconcileProjectAuditArtifacts({
    db: getDb(),
    projectSlug: slug,
    project: { ...projectConfig, stableId: projectConfig.stableId || projectConfig.stable_id || slug },
    truth: { projectRoot, canonicalRef, canonicalTip: tip.stdout.trim().toLowerCase() },
    runGit,
    log,
    signal,
    discoverArtifacts: false,
  });
}

function throwIfAuditBackfillAborted(signal) {
  if (!signal?.aborted) return;
  throw Object.assign(new Error('audit backfill aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
}

export async function backfillAudits(config, {
  log,
  signal = null,
  historicalCompletionLimit = AUDIT_HISTORY_BACKFILL_BOOT_LIMIT,
  fileEvidenceLimit = AUDIT_FILE_EVIDENCE_BOOT_LIMIT,
} = {}) {
  try {
    const projects = Object.entries(config.projects || {});
    if (!projects.length) {
      log('[audit-backfill] No projects configured — skipping');
      return;
    }

    let total = 0;
    let historicalCommitsChecked = 0;
    let historicalRemaining = Math.max(0, Number(historicalCompletionLimit) || 0);
    let fileEvidenceCommitsChecked = 0;
    let fileEvidenceRemaining = Math.max(0, Number(fileEvidenceLimit) || 0);
    const existingRegistration = getDb().prepare('SELECT id FROM audits WHERE registration_key = ? LIMIT 1');
    for (const [slug, projectConfig] of projects) {
      throwIfAuditBackfillAborted(signal);
      const projectPath = projectConfig?.path;
      if (!projectPath) continue;

      reconcileCommissionedAuditOrigins(slug, log);

      const auditsDir = join(projectPath, 'context', 'audits');
      let files = [];
      if (existsSync(auditsDir)) {
        try { files = readdirSync(auditsDir).filter(isValidAuditFile); } catch { files = []; }
        files.sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }));
      }

      // Select the bounded commit page before fetching producing rows. The old
      // path hydrated every prompt's content and metadata in all 33 projects,
      // even after the eight-commit Git budget was already exhausted.
      const completionGroups = new Map();
      if (historicalRemaining > 0) {
        const availableCompletions = getCompletedAuditBackfillRows(slug);
        for (const completion of availableCompletions) {
          const commit = String(completion.commit_hash || '').trim().toLowerCase();
          if (!commit) continue;
          if (!completionGroups.has(commit)) {
            if (completionGroups.size >= historicalRemaining) break;
            completionGroups.set(commit, []);
          }
        }
        // A commit may settle more than one coordinated queue row. Once its Git
        // evidence is admitted, evaluate every row attached to that commit
        // before writing the commit-level checkpoint.
        for (const completion of availableCompletions) {
          const commit = String(completion.commit_hash || '').trim().toLowerCase();
          completionGroups.get(commit)?.push(completion);
        }
      }

      const producingPromptNumbers = [
        ...files.map(getAuditIdentifier),
        ...[...completionGroups.values()].flat().map(row => row.prompt_number),
      ];
      const producingRows = getAuditBackfillProducingRows(slug, producingPromptNumbers);
      const producingRowByNumber = new Map();
      for (const row of producingRows) {
        const key = String(row.prompt_number || '').trim().toLowerCase();
        if (key && !producingRowByNumber.has(key)) producingRowByNumber.set(key, row);
      }
      const evidenceByCommit = new Map();

      // A project that arrives on a node with no local audit history is an
      // import baseline, not a flood of work. Capture the files present on
      // this first scan and register them as dismissed/seen. Live completion
      // and watcher paths continue to insert new artifacts as actionable.
      const baselineState = getAuditImportBaselineState(slug);
      const initialImport = !baselineState.hasAudits && !baselineState.hasBaseline;

      if (files.length) {
        // One history walk for the whole directory, not one per file. See
        // getAuditGitCommitMsByPath — the per-file form is what made boot
        // unusable (984 walks, ~0.5s each, on the main thread).
        const commitMsByPath = files.length
          ? await getAuditGitCommitMsByPath(projectPath, 'context/audits', signal)
          : new Map();
        for (const fname of files) {
          throwIfAuditBackfillAborted(signal);
          try {
            const fullPath = join(auditsDir, fname);
            const relPath = relative(projectPath, fullPath).replace(/\\/g, '/');
            const auditNumber = getAuditIdentifier(fname);
            const producingRow = producingRowByNumber.get(String(auditNumber || '').toLowerCase()) || null;
            // Fall back only when the bulk walk could not see the path — a
            // file whose newest change came in through a merge. One spawn for
            // a handful of files, instead of one for every file.
            const gitCommitMs = commitMsByPath.has(relPath)
              ? commitMsByPath.get(relPath)
              : await getAuditGitCommitMs(projectPath, fullPath, signal);
            const registrationKey = auditRegistrationKey(slug, projectPath, fullPath, gitCommitMs);
            // Capture every file present on the initial scan before provenance
            // work is budgeted. A file deferred by the per-boot evidence cap is
            // still historical when a later restart finally processes it.
            if (initialImport) recordAuditImportBaseline({ projectSlug: slug, registrationKey, gitCommitMs });
            if (existingRegistration.get(registrationKey)) continue;
            const historicalImport = initialImport || hasAuditImportBaseline(slug, registrationKey);
            // Provenance requires two commit reads. Resolve it only for a new or
            // changed registration; unchanged files must stay at one bulk Git
            // history walk for the whole project.
            const evidenceCommit = String(producingRow?.commit_hash || '').trim();
            if (evidenceCommit && !evidenceByCommit.has(evidenceCommit)) {
              if (fileEvidenceRemaining <= 0) continue;
              fileEvidenceRemaining -= 1;
              fileEvidenceCommitsChecked += 1;
            }
            let evidence = await resolveAuditBackfillEvidence(producingRow, projectPath, evidenceByCommit, signal);
            // The filename is not always the producing row's identity. An audit
            // named for its subject rather than its prompt — say
            // portal-full-audit-2026-08-17.md — yields no prompt number, so
            // producingRow is null, origin is null, and the artifact was skipped
            // on every boot forever. Fall back to the row whose prompt text names
            // the file; BLC #1159's prompt named this exact path.
            let fallback = null;
            if (!evidence.origin) {
              fallback = resolveArtifactProvenance(slug, relPath, {
                artifactContent: readFileSync(fullPath, 'utf8'),
              });
              if (!fallback) continue;
              log?.(`[audit-backfill] ${slug}: provenance matched ${fallback.matchedBy} for ${relPath} (prompt #${fallback.promptNumber || '?'})`);
              evidence = { ...evidence, origin: fallback.origin, disposition: evidence.disposition || 'pending' };
            }
            const id = ingestAuditFile(slug, projectConfig, fullPath, {
              log,
              registrationKey,
              historicalImport,
              gitCommitMs,
              origin: evidence.origin,
              disposition: evidence.disposition,
              ownerPromptNumber: resolveArtifactProvenance(slug, relPath, {
                strictOwnership: true,
                completionCommit: evidence.changedFiles?.includes(relPath) ? producingRow?.commit_hash : null,
              })?.promptNumber ?? null,
              completionCommit: producingRow?.commit_hash || fallback?.completionCommit || null,
              completedAt: producingRow?.completed_at || fallback?.completedAt || null,
            });
            if (id) total++;
          } catch (err) {
            log?.(`[audit-backfill] ${slug}: failed to ingest ${fname}: ${err?.message || err}`);
          }
        }
      }
      await reconcilePendingAuditArtifacts(slug, projectConfig, signal, log);
      if (initialImport) {
        // Persist an empty baseline too: an audit first authored after import
        // must be actionable rather than mistaken for historical content on a
        // later restart.
        recordAuditImportBaseline({ projectSlug: slug, registrationKey: '__project_baseline__' });
      }

      // Historical completions do not retain their changed-files list. Check a
      // small global number of unique commits per boot and checkpoint every
      // conclusive result. This is legacy recovery, never permission to fan out
      // thousands of Git processes after the dashboard paints.
      for (const [commit, completions] of completionGroups) {
        throwIfAuditBackfillAborted(signal);
        historicalRemaining -= 1;
        historicalCommitsChecked += 1;
        let checked = true;
        try {
          for (const completion of completions) {
            throwIfAuditBackfillAborted(signal);
            const producingRow = producingRowByNumber.get(String(completion.prompt_number || '').trim().toLowerCase()) || null;
            const evidence = await resolveAuditBackfillEvidence(
              producingRow ? { ...completion, ...producingRow, commit_hash: commit } : completion,
              projectPath,
              evidenceByCommit,
              signal,
            );
            checked = checked && evidence.checked === true;
            if (!evidence.origin) continue;
            total += detectAndInsertMisfiledAudits(slug, {
              promptNumber: completion.prompt_number,
              commit,
              changedFiles: evidence.changedFiles,
              completedAt: completion.completed_at || null,
              origin: evidence.origin,
              disposition: evidence.disposition,
              historicalImport: true,
            }, projectConfig, { log }).filter(result => result.inserted).length;
          }
          if (checked) recordCompletedAuditBackfill(slug, commit);
        } catch (err) {
          if (signal?.aborted) throw err;
          log?.(`[audit-backfill] ${slug}: failed historical completion commit ${commit.slice(0, 8)}: ${err?.message || err}`);
        }
      }
    }

    log?.(`[audit-backfill] Complete — ${total} audit artifact(s) scanned; file_evidence_commits=${fileEvidenceCommitsChecked} file_evidence_remaining=${fileEvidenceRemaining} historical_commits=${historicalCommitsChecked} historical_remaining=${historicalRemaining}`);
  } catch (err) {
    try { log(`[audit-backfill] Error: ${err.message}`); } catch { /* ignore */ }
  }
}

let auditWatcher = null;
const auditWatchDebounceTimers = new Map();
const AUDIT_WATCH_RECONCILE_BATCH_SIZE = 32;
const AUDIT_WATCH_RECENT_EVENT_TOLERANCE_MS = 5_000;

function auditWatchDirectoryKey(directoryPath) {
  const absolutePath = resolve(String(directoryPath || ''));
  return process.platform === 'win32' ? absolutePath.toLowerCase() : absolutePath;
}

function auditWatchPaths(value) {
  return (Array.isArray(value) ? value : [value])
    .map(entry => String(entry || '').trim())
    .filter(Boolean);
}

function topLevelAuditWatchPath(auditsDir, fileName) {
  if (fileName == null) return null;
  const name = Buffer.isBuffer(fileName) ? fileName.toString('utf8') : String(fileName);
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) return null;
  const fullPath = resolve(auditsDir, name);
  const relPath = relative(resolve(auditsDir), fullPath);
  if (!relPath || relPath === '..' || relPath.startsWith(`..${sep}`) || isAbsolute(relPath)) return null;
  return fullPath;
}

function clearAuditWatchDebounces(directoryKey = null) {
  for (const [key, pending] of auditWatchDebounceTimers) {
    if (directoryKey && pending.directoryKey !== directoryKey) continue;
    clearTimeout(pending.timer);
    auditWatchDebounceTimers.delete(key);
  }
}

function auditWatchFileKey(fileName) {
  const value = String(fileName || '');
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

async function readAuditDirectorySnapshot(auditsDir) {
  const entries = await readdirAsync(auditsDir, { withFileTypes: true });
  const candidates = entries.filter(entry => isValidAuditFile(entry.name));
  const snapshot = new Map();
  for (let offset = 0; offset < candidates.length; offset += AUDIT_WATCH_RECONCILE_BATCH_SIZE) {
    const batch = candidates.slice(offset, offset + AUDIT_WATCH_RECONCILE_BATCH_SIZE);
    const records = await Promise.all(batch.map(async entry => {
      const fullPath = resolve(auditsDir, entry.name);
      try {
        const stats = await statAsync(fullPath);
        if (!stats.isFile()) return null;
        return {
          key: auditWatchFileKey(entry.name),
          fullPath,
          mtimeMs: Number(stats.mtimeMs || 0),
          size: Number(stats.size || 0),
        };
      } catch {
        return null;
      }
    }));
    for (const record of records) {
      if (record) snapshot.set(record.key, record);
    }
    if (offset + AUDIT_WATCH_RECONCILE_BATCH_SIZE < candidates.length) {
      await new Promise(resolveImmediate => setImmediate(resolveImmediate));
    }
  }
  return snapshot;
}

export function startAuditWatcher(config, {
  log,
  broadcastDeployEvent,
  watchDirectoryFn = watchDirectory,
  scheduleIngestPath = null,
} = {}) {
  if (auditWatcher) return auditWatcher;

  const projects = Object.entries(config.projects || {})
    .filter(([, projectConfig]) => projectConfig?.path)
    .map(([slug, projectConfig]) => ({
      slug,
      projectConfig,
      auditsDir: join(projectConfig.path, 'context', 'audits'),
    }))
    .filter(entry => {
      try {
        return existsSync(entry.auditsDir) && statSync(entry.auditsDir).isDirectory();
      } catch {
        return false;
      }
    });

  if (!projects.length) {
    if (log) log('[audit-watch] No context/audits directories found - skipping');
    return null;
  }

  function resolveProject(filePath) {
    if (!filePath) return null;
    const normalizedFile = resolve(String(filePath));
    return projects.find(({ auditsDir }) => {
      const relPath = relative(resolve(auditsDir), normalizedFile);
      return relPath
        && relPath !== '..'
        && !relPath.startsWith(`..${sep}`)
        && !isAbsolute(relPath)
        && !relPath.includes('/')
        && !relPath.includes('\\');
    }) || null;
  }

  function scheduleIngest(filePath) {
    if (!isValidAuditFile(filePath)) return;
    const project = resolveProject(filePath);
    if (!project) return;

    const normalizedFilePath = resolve(filePath);
    const directoryKey = auditWatchDirectoryKey(project.auditsDir);
    const key = `${project.slug}:${normalizedFilePath}`;
    const existing = auditWatchDebounceTimers.get(key);
    if (existing) clearTimeout(existing.timer);

    const timer = setTimeout(() => {
      auditWatchDebounceTimers.delete(key);
      try {
        // Native fs.watch reports both sides of an atomic rename. Chokidar's
        // former add/change subscription suppressed the removal side, so keep
        // that behavior and never try to ingest a deleted path or directory.
        if (!existsSync(normalizedFilePath) || !statSync(normalizedFilePath).isFile()) return;
        const stats = statSync(normalizedFilePath);
        const relPath = relative(project.projectConfig.path, normalizedFilePath).replace(/\\/g, '/');

        const db = getDb();
        const existingAudit = db?.prepare?.(`
          SELECT id, title, extracted_fix_prompt, file_mtime_ms, file_size, origin, disposition, status, owner_prompt_number
            FROM audits
           WHERE project_slug = ? AND (LOWER(file_path) = LOWER(?) OR LOWER(normalized_path) = LOWER(?))
           ORDER BY id DESC
           LIMIT 1
        `)?.get?.(project.slug, normalizedFilePath, relPath);

        const currentMtimeMs = Math.trunc(stats.mtimeMs);
        const currentSize = Number(stats.size || 0);

        if (existingAudit && existingAudit.owner_prompt_number && existingAudit.file_size === currentSize && Number(existingAudit.file_mtime_ms) === currentMtimeMs) {
          return;
        }

        let artifactContent = null;
        try { artifactContent = readFileSync(normalizedFilePath, 'utf8'); } catch { /* ingest reports unreadable files */ }

        if (existingAudit && existingAudit.owner_prompt_number && existingAudit.origin && existingAudit.origin !== 'detected-unattributed' && existingAudit.status !== 'pending_artifact' && existingAudit.status !== 'artifact_missing') {
          const currentTitle = extractTitle(artifactContent);
          const currentFixPrompt = extractFixPromptRaw(artifactContent);
          const titleUnchanged = (currentTitle || null) === (existingAudit.title || null);
          const fixPromptUnchanged = (currentFixPrompt || null) === (existingAudit.extracted_fix_prompt || null);
          const sizeUnchanged = existingAudit.file_size === currentSize;

          if (titleUnchanged && fixPromptUnchanged && sizeUnchanged) {
            if (Number(existingAudit.file_mtime_ms) !== currentMtimeMs) {
              db.prepare('UPDATE audits SET file_mtime_ms = ? WHERE id = ?').run(currentMtimeMs, existingAudit.id);
            }
            return;
          }
        }

        const provenance = resolveArtifactProvenance(project.slug, relPath, { artifactContent, db });
        const owner = provenance && resolveArtifactProvenance(project.slug, relPath, { strictOwnership: true, db });
        if (!provenance) {
          recordDetectedUnattributedAudit(project.slug, project.projectConfig, normalizedFilePath, {
            content: artifactContent,
            log,
            broadcastDeployEvent,
            reason: UNATTRIBUTED_AUDIT_REASON,
          });
          return;
        }
        log?.(`[audit-watch] ${relPath}: provenance matched ${provenance.matchedBy || 'exact-path'} for prompt #${provenance.promptNumber || '?'}`);
        ingestAuditFile(project.slug, project.projectConfig, normalizedFilePath, {
          log,
          broadcastDeployEvent,
          origin: provenance.origin,
          disposition: 'pending',
          completedAt: provenance.completedAt,
          completionCommit: provenance.completionCommit,
          ownerPromptNumber: owner?.promptNumber ?? null,
        });
      } catch (err) {
        if (log) log(`[audit-watch] Failed to ingest ${normalizedFilePath}: ${err?.message || err}`);
      }
    }, 500);
    timer.unref?.();
    auditWatchDebounceTimers.set(key, { timer, directoryKey });
  }

  const projectsByDirectory = new Map();
  for (const project of projects) {
    const directoryKey = auditWatchDirectoryKey(project.auditsDir);
    if (!projectsByDirectory.has(directoryKey)) projectsByDirectory.set(directoryKey, project);
  }

  const nativeWatchers = new Map();
  const directoryReconciliation = new Map();
  let closed = false;
  const dispatchIngest = typeof scheduleIngestPath === 'function'
    ? scheduleIngestPath
    : scheduleIngest;

  function createDirectoryReconciliation(project) {
    const directoryKey = auditWatchDirectoryKey(project.auditsDir);
    const state = {
      active: true,
      project,
      snapshot: new Map(),
      seedPromise: null,
      seedCompletedAt: 0,
      reconciliationRunning: false,
      reconciliationRequested: false,
      latestNullEventAt: 0,
    };
    state.seedPromise = readAuditDirectorySnapshot(project.auditsDir).then(snapshot => {
      if (state.active) {
        state.snapshot = snapshot;
        state.seedCompletedAt = Date.now();
      }
    }).catch(err => {
      if (log) log(`[audit-watch] ${project.slug}: initial shallow snapshot failed: ${err?.message || err}`);
    });
    directoryReconciliation.set(directoryKey, state);
    return state;
  }

  function refreshDirectorySnapshotEntry(project, fullPath) {
    const directoryKey = auditWatchDirectoryKey(project.auditsDir);
    const state = directoryReconciliation.get(directoryKey);
    if (!state?.active) return;
    const name = String(fullPath || '').split(/[\\/]/).pop() || '';
    const key = auditWatchFileKey(name);
    void statAsync(fullPath).then(stats => {
      if (!state.active) return;
      if (!stats.isFile() || !isValidAuditFile(name)) {
        state.snapshot.delete(key);
        return;
      }
      state.snapshot.set(key, {
        key,
        fullPath: resolve(fullPath),
        mtimeMs: Number(stats.mtimeMs || 0),
        size: Number(stats.size || 0),
      });
    }).catch(() => {
      if (state.active) state.snapshot.delete(key);
    });
  }

  function queueDirectoryReconciliation(project) {
    const directoryKey = auditWatchDirectoryKey(project.auditsDir);
    const state = directoryReconciliation.get(directoryKey);
    if (!state?.active) return;
    state.latestNullEventAt = Date.now();
    state.reconciliationRequested = true;
    if (state.reconciliationRunning) return;
    state.reconciliationRunning = true;
    setImmediate(async () => {
      try {
        await state.seedPromise;
        while (state.active && state.reconciliationRequested) {
          state.reconciliationRequested = false;
          const observedAt = state.latestNullEventAt;
          const previous = state.snapshot;
          const next = await readAuditDirectorySnapshot(project.auditsDir);
          if (!state.active) return;
          state.snapshot = next;
          const changed = [];
          for (const [key, record] of next) {
            const before = previous.get(key);
            const signatureChanged = !before
              || before.mtimeMs !== record.mtimeMs
              || before.size !== record.size;
            // The baseline scan can overlap the native event. A narrow mtime
            // window catches that file without replaying the full audit corpus.
            const seedOverlappedEvent = state.seedCompletedAt >= observedAt;
            const touchedDuringSeed = seedOverlappedEvent && record.mtimeMs
              >= observedAt - AUDIT_WATCH_RECENT_EVENT_TOLERANCE_MS;
            if (signatureChanged || touchedDuringSeed) changed.push(record.fullPath);
          }
          for (let offset = 0; offset < changed.length; offset += AUDIT_WATCH_RECONCILE_BATCH_SIZE) {
            for (const fullPath of changed.slice(offset, offset + AUDIT_WATCH_RECONCILE_BATCH_SIZE)) {
              dispatchIngest(fullPath);
            }
            if (offset + AUDIT_WATCH_RECONCILE_BATCH_SIZE < changed.length) {
              await new Promise(resolveImmediate => setImmediate(resolveImmediate));
            }
          }
        }
      } catch (err) {
        if (state.active && log) {
          log(`[audit-watch] ${project.slug}: shallow reconciliation failed: ${err?.message || err}`);
        }
      } finally {
        state.reconciliationRunning = false;
        if (state.active && state.reconciliationRequested) queueDirectoryReconciliation(project);
      }
    });
  }

  function retireDirectoryReconciliation(directoryKey) {
    const state = directoryReconciliation.get(directoryKey);
    if (!state) return;
    state.active = false;
    state.reconciliationRequested = false;
    directoryReconciliation.delete(directoryKey);
  }

  const watcherHandle = {
    add(paths) {
      if (closed) return watcherHandle;
      for (const auditsDir of auditWatchPaths(paths)) {
        const directoryKey = auditWatchDirectoryKey(auditsDir);
        const project = projectsByDirectory.get(directoryKey);
        if (!project || nativeWatchers.has(directoryKey)) continue;
        try {
          if (!existsSync(project.auditsDir) || !statSync(project.auditsDir).isDirectory()) continue;
        } catch {
          continue;
        }
        try {
          const nativeWatcher = watchDirectoryFn(project.auditsDir, {
            persistent: true,
            recursive: false,
            encoding: 'utf8',
          }, (_eventType, fileName) => {
            const fullPath = topLevelAuditWatchPath(project.auditsDir, fileName);
            if (fullPath) {
              refreshDirectorySnapshotEntry(project, fullPath);
              dispatchIngest(fullPath);
            } else if (fileName == null) {
              // ReadDirectoryChangesW is allowed to omit the filename. Reconcile
              // asynchronously against a shallow signature snapshot so the
              // event is not lost and the event loop never scans every file.
              queueDirectoryReconciliation(project);
            }
          });
          nativeWatchers.set(directoryKey, nativeWatcher);
          createDirectoryReconciliation(project);
          nativeWatcher.on?.('error', err => {
            if (nativeWatchers.get(directoryKey) === nativeWatcher) {
              nativeWatchers.delete(directoryKey);
              retireDirectoryReconciliation(directoryKey);
              try { nativeWatcher.close(); } catch { /* already closed */ }
            }
            if (log) log(`[audit-watch] ${project.slug}: ${err?.message || err}`);
          });
        } catch (err) {
          if (log) log(`[audit-watch] ${project.slug}: ${err?.message || err}`);
        }
      }
      return watcherHandle;
    },

    async unwatch(paths) {
      for (const auditsDir of auditWatchPaths(paths)) {
        const directoryKey = auditWatchDirectoryKey(auditsDir);
        clearAuditWatchDebounces(directoryKey);
        const nativeWatcher = nativeWatchers.get(directoryKey);
        if (!nativeWatcher) continue;
        nativeWatchers.delete(directoryKey);
        retireDirectoryReconciliation(directoryKey);
        try { nativeWatcher.close(); } catch { /* already closed */ }
      }
      return watcherHandle;
    },

    async ready() {
      await Promise.all([...directoryReconciliation.values()].map(state => state.seedPromise));
      return watcherHandle;
    },

    async close() {
      if (closed) return;
      closed = true;
      for (const nativeWatcher of nativeWatchers.values()) {
        try { nativeWatcher.close(); } catch { /* already closed */ }
      }
      nativeWatchers.clear();
      for (const directoryKey of directoryReconciliation.keys()) {
        retireDirectoryReconciliation(directoryKey);
      }
      clearAuditWatchDebounces();
      if (auditWatcher === watcherHandle) auditWatcher = null;
    },
  };

  auditWatcher = watcherHandle;
  watcherHandle.add(projects.map(project => project.auditsDir));
  if (log) {
    const directoryCount = nativeWatchers.size;
    log(`[audit-watch] Watching ${directoryCount} audit director${directoryCount === 1 ? 'y' : 'ies'}`);
  }

  return auditWatcher;
}

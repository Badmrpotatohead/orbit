import { createHash } from 'node:crypto';
import { parentPort } from 'node:worker_threads';
import { openNativeDatabase } from './db-driver.js';
import { dirname } from 'node:path';
import { withCompletionParseContext, recordCompletionParse } from './completion-parse-telemetry.js';
import { buildProjection } from './completion-projection.js';
import { regenerateCompletionMarkdown } from './completion-markdown.js';
import { completionProjectionInputFingerprint } from './queue.js';
import {
  invalidateCompletionEntriesCache,
  invalidateMergedCompletionEntriesCache,
  parseCompletionEntriesInWorker,
  parseCompletionLogSummaryInWorker,
} from './parser.js';
import { mergeCompletionLogSpine } from './completion-projection-log-merge.js';
import { readCompletionLog, readCompletionLogAccountingContent } from './completion-log.js';
import {
  COMPLETION_LOG_MISSING_ENTRY_CLASS,
  normalizeCompletionLogAccountingCutoff,
  normalizeCompletionPromptNumber,
  completionLogPromptNumbers,
} from './completion-log-accounting.js';

function mergeLogFamily(entries, completionLogPath) {
  if (!completionLogPath) return entries;
  const logEntries = parseCompletionEntriesInWorker(
    completionLogPath,
    0,
    undefined,
    { skipNotesSanitize: true, cache: true },
  );
  return mergeCompletionLogSpine(logEntries, entries);
}

const accountingCache = new Map(); // one bounded result/number set per family; no retained Markdown

function accountingNumbers(logPath, project) {
  const metadata = readCompletionLog(logPath, { includeContent: false, freshArchives: true });
  const signature = metadata.signature;
  const cached = accountingCache.get(logPath);
  const hit = cached?.signature === signature;
  if (hit) {
    recordCompletionParse({ caller: 'accounting', parser: 'prompt-numbers', project, revision: signature, cache: 'hit', path: logPath });
    return cached;
  }
  const next = { signature, numbers: completionLogPromptNumbers(readCompletionLogAccountingContent(logPath), {
    project, revision: signature, reason: cached?.invalidated ? 'invalidated' : cached ? 'revision-changed' : 'cold-worker',
    filesParsed: metadata.existingFiles.length, bytesParsed: metadata.existingFiles.reduce((sum, file) => sum + file.size, 0),
  }) };
  accountingCache.set(logPath, next);
  return next;
}

async function reconcileCompletionLogAccountingInWorker({ dbPath, project, logPath, cutoff, candidateRowIds, projectionRowIds = [] } = {}) {
  if (!dbPath || !project || !logPath) return { checked: 0, missingEntries: [] };
  const db = openNativeDatabase(dbPath, { readonly: true, fileMustExist: true });
  try {
    // Keep the expensive candidate query and whole-family Markdown read on the
    // long-lived projection worker. Server.js deliberately hydrates rich row
    // fields only for the returned missing-entry list before it calls #8073's
    // canonical projection funnel.
    const normalizedCutoff = normalizeCompletionLogAccountingCutoff(cutoff);
    const requestedRowIds = [...new Set((Array.isArray(candidateRowIds) ? candidateRowIds : [])
      .map(Number)
      .filter(Number.isSafeInteger))];
    const candidateClause = requestedRowIds.length
      ? `AND p.id IN (${requestedRowIds.map(() => '?').join(', ')})`
      : `AND (
            datetime(p.created_at) IS NULL
            OR datetime(p.created_at) >= datetime(?)
            OR EXISTS (
              SELECT 1
                FROM integrity_flags f
               WHERE f.queue_row_id = p.id
                 AND f.class = ?
                 AND f.resolved_at IS NULL
            )
          )`;
    const rows = db.prepare(
      `SELECT p.id, p.prompt_number, p.status, p.created_at
         FROM prompts p
        WHERE p.project = ? AND p.status IN ('completed', 'partial')
          AND p.prompt_number IS NOT NULL AND TRIM(p.prompt_number) <> ''
          ${candidateClause}`,
    ).all(project, ...(requestedRowIds.length
      ? requestedRowIds
      : [normalizedCutoff, COMPLETION_LOG_MISSING_ENTRY_CLASS]));
    const family = accountingNumbers(logPath, project);
    const rowRevision = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    const correctionRows = projectionRowIds.length ? db.prepare(
      `SELECT * FROM prompts WHERE project = ? AND status IN ('completed', 'partial', 'failed') AND id IN (${projectionRowIds.map(() => '?').join(', ')})`,
    ).all(project, ...projectionRowIds) : [];
    const revision = createHash('sha256').update(JSON.stringify([
      family.signature, rowRevision, normalizedCutoff, correctionRows.map(completionProjectionInputFingerprint),
    ])).digest('hex');
    const cacheHit = family.revision === revision;
    const missing = rows.filter(row => {
      const createdAt = Date.parse(String(row.created_at || ''));
      return (!Number.isFinite(createdAt) || createdAt >= Date.parse(`${normalizedCutoff}T00:00:00.000Z`))
        && !family.numbers.has(normalizeCompletionPromptNumber(row.prompt_number));
    });
    family.revision = revision;
    return {
      revision, cacheHit,
      checked: rows.filter(row => {
        const createdAt = Date.parse(String(row.created_at || ''));
        return !Number.isFinite(createdAt)
          || createdAt >= Date.parse(`${normalizedCutoff}T00:00:00.000Z`);
      }).length,
      missingEntries: missing.map(row => ({
        queueRowId: Number(row.id),
        promptNumber: normalizeCompletionPromptNumber(row.prompt_number),
      })),
    };
  } finally {
    db.close();
  }
}

function completionLogFamilyHasPromptInWorker({ logPath, promptNumber } = {}) {
  const normalized = normalizeCompletionPromptNumber(promptNumber);
  if (!logPath || !normalized) return false;
  return accountingNumbers(logPath).numbers.has(normalized);
}

parentPort.on('message', message => withCompletionParseContext({ caller: message.args?.caller || message.op, project: message.args?.project }, async () => {
  const started = performance.now();
  const warnings = [];
  const originalWarn = console.warn;
  try {
    let result;
    if (message?.op === 'build') {
      console.warn = (...args) => warnings.push(args.map((value) => String(value)).join(' '));
      result = buildProjection(message.args || {});
      if (message.args?.mergeCompletionLogSpine === true) {
        result = mergeLogFamily(result, message.args?.completionLogPath);
      }
    } else if (message?.op === 'regenerate-completion-markdown') {
      result = regenerateCompletionMarkdown(message.args);
    } else if (message?.op === 'merge-log-spine') {
      result = mergeLogFamily(message.args?.entries || [], message.args?.completionLogPath);
    } else if (message?.op === 'parse-completion-entries') {
      result = parseCompletionEntriesInWorker(
        message.args?.filePath,
        message.args?.count || 0,
        message.args?.number,
        message.args?.options || {},
      );
    } else if (message?.op === 'parse-completion-log-summary') {
      result = parseCompletionLogSummaryInWorker(message.args?.filePath);
    } else if (message?.op === 'reconcile-completion-log-accounting') {
      result = await reconcileCompletionLogAccountingInWorker(message.args);
    } else if (message?.op === 'completion-log-family-has-prompt') {
      result = completionLogFamilyHasPromptInWorker(message.args);
    } else if (message?.op === 'invalidate-completion-parse-cache') {
      const path = message.args?.path || null;
      for (const key of accountingCache.keys()) {
        if (!path || key === path || key.startsWith(`${path}\\`) || key.startsWith(`${path}/`)) {
          accountingCache.set(key, { invalidated: true });
        }
      }
      invalidateCompletionEntriesCache(path);
      invalidateMergedCompletionEntriesCache(path && /\.md$/i.test(path) ? dirname(path) : path);
      result = { ok: true };
    } else {
      throw new Error(`unknown completion projection worker op: ${message?.op || 'missing'}`);
    }
    console.warn = originalWarn;
    // Millisecond telemetry uses 1ms as its resolution floor. A real worker job
    // must never be reported as zero merely because a small patch rounded down.
    parentPort.postMessage({ result, warnings, workerMs: Math.max(1, Math.round(performance.now() - started)) });
  } catch (err) {
    console.warn = originalWarn;
    parentPort.postMessage({
      error: {
        name: err?.name || 'Error',
        message: err?.message || String(err),
        code: err?.code || null,
      },
    });
  }
}));

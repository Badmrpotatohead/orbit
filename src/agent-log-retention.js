import { existsSync } from 'node:fs';
import { readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { log } from './logger.js';
import { getDb, runPromptArchiveSweep } from './queue.js';
import { logsDir } from './paths.js';

const AGENT_LOG_RE = /--q(\d+)-code-.*\.log$/;
export const PROMPT_ARCHIVE_MAINTENANCE_BUDGET_MS = 2000;

// One maintenance run gets one wall-clock budget and one eligibility build.
// Remaining rows are intentionally left for the next scheduled idle window.
export async function runPromptArchiveMaintenance(overrides = {}) {
  const startedAt = Date.now();
  const requestedBudgetMs = Number(overrides.budgetMs);
  const budgetMs = Number.isFinite(requestedBudgetMs)
    ? Math.min(PROMPT_ARCHIVE_MAINTENANCE_BUDGET_MS, Math.max(10, Math.floor(requestedBudgetMs)))
    : PROMPT_ARCHIVE_MAINTENANCE_BUDGET_MS;
  log(`[queue-archive] maintenance start budgetMs=${budgetMs}`);
  try {
    const result = await runPromptArchiveSweep({
      ...overrides,
      storageMaintenance: true,
      budgetMs,
      maxBatches: overrides.maxBatches ?? 100,
    });
    const elapsedMs = Date.now() - startedAt;
    if (result.busy) {
      log(`[queue-archive] maintenance finish elapsedMs=${elapsedMs} moved=0 status=deferred reason=sqlite-busy hasMore=true`);
      return { ...result, elapsedMs, budgetMs, budgetHit: elapsedMs >= budgetMs, passes: 1 };
    }
    const budgetHit = elapsedMs >= budgetMs;
    const tableFailures = result.storageMaintenance?.tableFailures || {};
    const unmappedTables = result.storageMaintenance?.unmappedTables || [];
    const status = unmappedTables.length ? 'degraded' : Object.keys(tableFailures).length ? 'partial' : 'ok';
    log(`[queue-archive] maintenance finish elapsedMs=${elapsedMs} moved=${result.moved} batches=${result.batches} hot=${result.hotCount} archived=${result.archiveCount} total=${result.totalAfter} hasMore=${!!result.hasMore} budgetHit=${budgetHit} status=${status} unmappedTables=${JSON.stringify(unmappedTables)}`);
    if (result.storageMaintenance) {
      const storage = result.storageMaintenance;
      for (const table of unmappedTables) log(`[queue-storage] maintenance table skipped table=${table} reason=missing-retention-policy`);
      for (const [table, error] of Object.entries(tableFailures)) log(`[queue-storage] maintenance table failed table=${table} error=${error}`);
      log(`[queue-storage] maintenance finish moved=${JSON.stringify(storage.moved)} hasMore=${storage.hasMore} bytes=${storage.storage.bytes} compacted=${!!storage.compaction?.compacted} before=${storage.compaction?.bytesBefore ?? 'n/a'} after=${storage.compaction?.bytesAfter ?? 'n/a'} reason=${storage.compaction?.reason || 'none'} freePages=${storage.compaction?.freePagesBefore ?? 'n/a'}->${storage.compaction?.freePages ?? 'n/a'}`);
    }
    return { ...result, status, elapsedMs, budgetMs, budgetHit, passes: 1 };
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    log(`[queue-archive] maintenance finish elapsedMs=${elapsedMs} moved=0 status=failed error=${err?.message || err}`);
    throw err;
  }
}

function getRunningPromptIds() {
  try {
    return new Set(
      getDb()
        .prepare(`SELECT id FROM prompts WHERE status = 'running'`)
        .all()
        .map(r => String(r.id)),
    );
  } catch (err) {
    log(`[logs-retention] failed to read running prompts: ${err.message}`);
    return new Set();
  }
}

async function scanAgentLogs(maxAgeDays = 7) {
  // #2196 — read-only cold-start instrumentation: time the ~/.orbit/logs/
  // sweep and report how many files it visited. No behavior change.
  const _scanT0 = Date.now();
  if (!existsSync(logsDir)) {
    return { deleted: 0, kept: 0, skipped: 0, freedBytes: 0, candidates: [] };
  }

  const runningIds = getRunningPromptIds();
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  const files = await readdir(logsDir);
  const candidates = [];
  let kept = 0;
  let skipped = 0;

  for (const file of files) {
    const idMatch = file.match(AGENT_LOG_RE);
    if (!idMatch) continue;

    const filepath = join(logsDir, file);
    try {
      const fileStat = await stat(filepath);
      if (!fileStat.isFile()) continue;

      if (runningIds.has(idMatch[1])) {
        skipped++;
        continue;
      }

      if (fileStat.mtimeMs < cutoff) {
        candidates.push({
          file,
          filepath,
          size: fileStat.size,
          mtimeMs: fileStat.mtimeMs,
          mtime: fileStat.mtime.toISOString(),
        });
      } else {
        kept++;
      }
    } catch (err) {
      log(`[logs-retention] failed to process ${file}: ${err.message}`);
    }
  }

  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const freedBytes = candidates.reduce((sum, item) => sum + item.size, 0);
  log(`[logs-retention] scanAgentLogs: visited ${files.length} files in ${Date.now() - _scanT0}ms`);
  return { deleted: 0, kept, skipped, freedBytes, candidates };
}

export async function previewOldAgentLogCleanup(maxAgeDays = 7) {
  const result = await scanAgentLogs(maxAgeDays);
  const oldest = result.candidates[0] || null;
  const newest = result.candidates[result.candidates.length - 1] || null;
  return {
    maxAgeDays,
    wouldDelete: result.candidates.length,
    totalBytes: result.freedBytes,
    totalMB: Math.round(result.freedBytes / 1024 / 1024 * 100) / 100,
    kept: result.kept,
    skipped: result.skipped,
    oldestFile: oldest ? { file: oldest.file, mtime: oldest.mtime, size: oldest.size } : null,
    newestFile: newest ? { file: newest.file, mtime: newest.mtime, size: newest.size } : null,
  };
}

export async function cleanupOldAgentLogs(maxAgeDays = 7) {
  const result = await scanAgentLogs(maxAgeDays);
  let deleted = 0;
  let freedBytes = 0;

  for (const item of result.candidates) {
    try {
      await unlink(item.filepath);
      deleted++;
      freedBytes += item.size;
    } catch (err) {
      log(`[logs-retention] failed to delete ${item.file}: ${err.message}`);
    }
  }

  log(`[logs-retention] deleted ${deleted} files (${(freedBytes / 1024 / 1024).toFixed(1)} MB freed), kept ${result.kept}, skipped ${result.skipped} running`);
  return { deleted, kept: result.kept, skipped: result.skipped, freedBytes };
}

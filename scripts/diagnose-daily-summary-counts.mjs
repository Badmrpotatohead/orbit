#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getCompletionArchivePath } from '../src/completion-log.js';
import { loadConfig } from '../src/config.js';
import { compareEntryNumbers, dedupeCompletionEntries, parseActiveOnly, parseArchiveOnly } from '../src/parser.js';
import { getById as queueGetById } from '../src/queue.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function isDateOnly(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '').trim());
}

function localDayKeyFromMs(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function localDayStartMs(now) {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function parseCompletionEntryTime(entry) {
  const rawDate = String(entry?.date || '').trim();
  if (rawDate) {
    if (isDateOnly(rawDate)) {
      const row = getCompletionPromptRow(entry);
      const rowTime = row?.completed_at || row?.updated_at || row?.created_at || null;
      if (rowTime) {
        const rowMs = new Date(rowTime).getTime();
        if (!Number.isNaN(rowMs)) return rowMs;
      }

      const dateOnlyMs = new Date(`${rawDate}T12:00:00`).getTime();
      if (!Number.isNaN(dateOnlyMs)) return dateOnlyMs;
      return null;
    }

    const parsed = new Date(rawDate);
    if (!Number.isNaN(parsed.getTime())) return parsed.getTime();
  }

  const row = getCompletionPromptRow(entry);
  const fallback = row?.completed_at || row?.updated_at || row?.created_at || null;
  if (!fallback) return null;
  const ms = new Date(fallback).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function parseCompletionEntryTimeBeforeFix(entry) {
  const rawDate = String(entry?.date || '').trim();
  if (rawDate) {
    const parsed = isDateOnly(rawDate)
      ? new Date(`${rawDate}T23:59:59`)
      : new Date(rawDate);
    if (!Number.isNaN(parsed.getTime())) return parsed.getTime();
  }

  const row = getCompletionPromptRow(entry);
  const fallback = row?.completed_at || row?.updated_at || row?.created_at || null;
  if (!fallback) return null;
  const ms = new Date(fallback).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function getCompletionPromptRow(entry) {
  let row = null;
  if (entry?.queueRowId != null) {
    try {
      row = queueGetById(Number(entry.queueRowId));
    } catch {
      row = null;
    }
  }
  return row;
}

function completionLogIdentity(slug, proj) {
  const rawPath = proj?.path
    ? join(String(proj.path), proj.completion_log || 'COMPLETION_LOG.md')
    : `${slug}:${proj?.completion_log || 'COMPLETION_LOG.md'}`;
  try {
    return realpathSync(rawPath).toLowerCase();
  } catch {
    return resolve(rawPath).toLowerCase();
  }
}

function normalizeEntryIdentityField(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function dailySummaryEntryKey(sourceKey, entry, entryTime) {
  const queueRowId = entry?.queueRowId != null ? Number(entry.queueRowId) : null;
  if (Number.isFinite(queueRowId)) return `${sourceKey}:queue:${queueRowId}`;

  const number = normalizeEntryIdentityField(entry?.prompt_number || entry?.number);
  const description = normalizeEntryIdentityField(entry?.description);
  const status = normalizeEntryIdentityField(entry?.status);
  const timestamp = Number.isFinite(entryTime) ? String(entryTime) : '';
  return `${sourceKey}:entry:${number}:${timestamp}:${status}:${description}`;
}

function increment(map, key) {
  map.set(key, (map.get(key) || 0) + 1);
}

function countPromptHeadings(filePath) {
  if (!existsSync(filePath)) return 0;
  const content = readFileSync(filePath, 'utf8');
  return content.split(/\r?\n/).filter(line => /^##\s+/.test(line)).length;
}

function summarizeBoundary(activeEntries, archiveEntries) {
  const firstActive = activeEntries.slice(0, 10).map(e => ({
    number: e.number || null,
    queueRowId: e.queueRowId ?? null,
    date: e.date ?? null,
  }));
  const lastArchive = archiveEntries.slice(-10).map(e => ({
    number: e.number || null,
    queueRowId: e.queueRowId ?? null,
    date: e.date ?? null,
  }));
  const activeQueueIds = new Set(firstActive.map(e => e.queueRowId).filter(v => v != null));
  const overlappingQueueIds = lastArchive
    .map(e => e.queueRowId)
    .filter(v => v != null && activeQueueIds.has(v));
  return { firstActive, lastArchive, overlappingQueueIds };
}

async function main() {
  const now = Date.now();
  const config = loadConfig();
  const currentDaily = new Map();
  const proposedDaily = new Map();
  const rollingStart = now - DAY_MS;
  const todayKey = localDayKeyFromMs(now);
  const yesterdayKey = localDayKeyFromMs(now - DAY_MS);
  const seen = new Set();
  const pathOwners = new Map();
  const nullTimestampEntries = [];
  let currentWindowCount = 0;
  let proposedWindowCount = 0;
  let totalParsedEntries = 0;
  let totalProposedEntries = 0;
  let orbitBoundary = null;
  const byProject = [];

  for (const [slug, proj] of Object.entries(config.projects || {})) {
    const logPath = join(proj.path, proj.completion_log || 'COMPLETION_LOG.md');
    const archivePath = getCompletionArchivePath(logPath);
    const sourceKey = completionLogIdentity(slug, proj);
    if (!pathOwners.has(sourceKey)) pathOwners.set(sourceKey, []);
    pathOwners.get(sourceKey).push(slug);

    const activeEntries = await parseActiveOnly(logPath);
    const archiveEntries = await parseArchiveOnly(archivePath);
    const entries = dedupeCompletionEntries([...activeEntries, ...archiveEntries])
      .sort((a, b) => compareEntryNumbers(b.number, a.number));
    totalParsedEntries += entries.length;
    const projectCurrentDaily = new Map();
    const projectProposedDaily = new Map();
    let projectCurrentWindow = 0;
    let projectProposedWindow = 0;

    if (slug === 'orbit') orbitBoundary = summarizeBoundary(activeEntries, archiveEntries);

    for (const entry of entries) {
      const currentEntryTime = parseCompletionEntryTimeBeforeFix(entry);
      const proposedEntryTime = parseCompletionEntryTime(entry);
      if (currentEntryTime == null && proposedEntryTime == null) {
        nullTimestampEntries.push({
          slug,
          number: entry.number || null,
          queueRowId: entry.queueRowId ?? null,
          date: entry.date ?? null,
        });
        continue;
      }

      if (currentEntryTime != null) {
        increment(currentDaily, localDayKeyFromMs(currentEntryTime));
        increment(projectCurrentDaily, localDayKeyFromMs(currentEntryTime));
        if (currentEntryTime >= rollingStart) currentWindowCount++;
        if (currentEntryTime >= rollingStart) projectCurrentWindow++;
      }

      if (proposedEntryTime == null) continue;
      const entryKey = dailySummaryEntryKey(sourceKey, entry, proposedEntryTime);
      if (seen.has(entryKey)) continue;
      seen.add(entryKey);
      totalProposedEntries++;
      increment(proposedDaily, localDayKeyFromMs(proposedEntryTime));
      increment(projectProposedDaily, localDayKeyFromMs(proposedEntryTime));
      if (proposedEntryTime >= rollingStart) proposedWindowCount++;
      if (proposedEntryTime >= rollingStart) projectProposedWindow++;
    }

    byProject.push({
      slug,
      currentRolling24h: projectCurrentWindow,
      proposedRolling24h: projectProposedWindow,
      currentToday: projectCurrentDaily.get(todayKey) || 0,
      proposedToday: projectProposedDaily.get(todayKey) || 0,
      currentYesterday: projectCurrentDaily.get(yesterdayKey) || 0,
      proposedYesterday: projectProposedDaily.get(yesterdayKey) || 0,
    });
  }

  const collisions = [...pathOwners.entries()]
    .filter(([, slugs]) => slugs.length > 1)
    .map(([path, slugs]) => ({ path, slugs }));

  const topCurrent = [...currentDaily.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const topProposed = [...proposedDaily.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const orbit = config.projects?.orbit;
  const orbitLogPath = orbit ? join(orbit.path, orbit.completion_log || 'COMPLETION_LOG.md') : null;
  const manualOrbitActiveHeadings = orbitLogPath ? countPromptHeadings(orbitLogPath) : 0;
  const manualOrbitArchiveHeadings = orbitLogPath ? countPromptHeadings(getCompletionArchivePath(orbitLogPath)) : 0;

  console.log(JSON.stringify({
    generatedAt: new Date(now).toISOString(),
    current: {
      totalParsedEntries,
      rolling24hCount: currentWindowCount,
      today: currentDaily.get(todayKey) || 0,
      yesterday: currentDaily.get(yesterdayKey) || 0,
      topDays: topCurrent,
    },
    proposed: {
      totalParsedEntriesAfterDedup: totalProposedEntries,
      rolling24hCount: proposedWindowCount,
      today: proposedDaily.get(todayKey) || 0,
      yesterday: proposedDaily.get(yesterdayKey) || 0,
      topDays: topProposed,
    },
    delta: {
      totalEntries: totalParsedEntries - totalProposedEntries,
      rolling24h: currentWindowCount - proposedWindowCount,
      today: (currentDaily.get(todayKey) || 0) - (proposedDaily.get(todayKey) || 0),
      yesterday: (currentDaily.get(yesterdayKey) || 0) - (proposedDaily.get(yesterdayKey) || 0),
    },
    dedupeCriteria: 'completion_log_realpath + queueRowId when present; otherwise completion_log_realpath + prompt number + timestamp + status + description',
    queueRowIdScopeAssumption: 'queueRowId is treated as scoped to the completion log path, not globally unique',
    pathCollisions: collisions,
    orbitBoundary,
    nullTimestampEntries: {
      count: nullTimestampEntries.length,
      sample: nullTimestampEntries.slice(0, 20),
    },
    byProject: byProject
      .filter(p => p.currentRolling24h || p.currentToday || p.currentYesterday)
      .sort((a, b) => b.currentRolling24h - a.currentRolling24h),
    manualFileHeadingCounts: {
      orbitActive: manualOrbitActiveHeadings,
      orbitArchive: manualOrbitArchiveHeadings,
    },
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

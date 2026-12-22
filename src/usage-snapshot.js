import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { orbitDir } from './paths.js';
import { agyDisplayGroups } from './quota-agy-usage.js';

const SNAPSHOT_PATH = join(orbitDir, 'usage-snapshots.json');
const TZ = 'America/New_York';
const DAY_MS = 24 * 60 * 60 * 1000;

function etParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const byType = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return {
    year: Number(byType.year),
    month: Number(byType.month),
    day: Number(byType.day),
    hour: Number(byType.hour),
  };
}

function dateKeyFromParts(parts) {
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

export function usageSnapshotDateKey(now = new Date()) {
  const parts = etParts(now);
  if (parts.hour >= 6) return dateKeyFromParts(parts);
  const prev = new Date(Date.UTC(parts.year, parts.month - 1, parts.day) - DAY_MS);
  return prev.toISOString().slice(0, 10);
}

export function usageSnapshotCanWrite(now = new Date()) {
  return etParts(now).hour >= 6;
}

function readSnapshots(path = SNAPSHOT_PATH) {
  try {
    if (!existsSync(path)) return {};
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeSnapshots(snapshots, path = SNAPSHOT_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(snapshots, null, 2) + '\n', 'utf8');
}

function validPct(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
}

// Returns true only when the provider has a genuine connected reading.
// Disconnected / loading / error / not_configured readings must never become baselines.
function isProviderConnected(quota, provider) {
  switch (provider) {
    case 'claude': {
      const s = quota.claude?.status;
      return s === 'ok' || s === 'stale';
    }
    case 'codex': {
      const s = quota.codex?.status;
      return s === 'ok' || s === 'stale';
    }
    case 'gemini': {
      const s = quota.gemini?.status;
      return s === 'ok' || s === 'stale';
    }
    case 'agy':
      return quota.antigravity?.status === 'ok';
    default:
      return false;
  }
}

function pruneSnapshots(snapshots, todayKey) {
  const cutoff = new Date(`${todayKey}T00:00:00.000Z`).getTime() - 7 * DAY_MS;
  const pruned = {};
  for (const [key, value] of Object.entries(snapshots || {})) {
    const keyTime = new Date(`${key}T00:00:00.000Z`).getTime();
    if (Number.isFinite(keyTime) && keyTime >= cutoff) pruned[key] = value;
  }
  return pruned;
}

// #3446a — AGY daily-summary input comes from quota.antigravity ONLY. Prefer the
// `/usage` CLI groups (most-constrained group WEEKLY usedPct); fall back to the
// gRPC per-model remaining when groups are absent (the fallback path).
function agyUsedPct(antigravity = {}) {
  const groups = antigravity?.groups;
  if (groups && typeof groups === 'object') {
    const weeklies = Object.values(agyDisplayGroups(groups))
      .map(group => validPct(group?.weekly?.usedPct))
      .filter(value => value !== null);
    if (weeklies.length) return Math.max(...weeklies);
  }
  const agyModels = Array.isArray(antigravity?.models) ? antigravity.models : [];
  const agyRemaining = agyModels
    .map(model => validPct(model?.remainingPercent))
    .filter(value => value !== null);
  return agyRemaining.length ? 100 - Math.min(...agyRemaining) : null;
}

export function selectUsageSnapshotInputs(quota = {}) {
  return {
    claude: validPct(quota.claude?.sevenDay?.usedPct ?? quota.claude?.weekly?.usedPct),
    codex: validPct(quota.codex?.weekly?.usedPct ?? quota.codex?.usedPct),
    gemini: validPct(quota.gemini?.weekly?.usedPct ?? quota.gemini?.usedPct),
    agy: validPct(agyUsedPct(quota.antigravity)),
  };
}

export function ensureUsageSnapshot(quota, { now = new Date(), path = SNAPSHOT_PATH } = {}) {
  const dateKey = usageSnapshotDateKey(now);
  if (!usageSnapshotCanWrite(now)) {
    const snapshots = readSnapshots(path);
    return { dateKey, snapshot: snapshots[dateKey] || null, wrote: false };
  }

  const snapshots = readSnapshots(path);
  const existing = snapshots[dateKey] || {};
  const inputs = selectUsageSnapshotInputs(quota);
  const snapshotTime = now.getTime();

  let changed = false;
  const updated = { ...existing };

  for (const [provider, pct] of Object.entries(inputs)) {
    const existingBaseline = existing[provider]?.baselinePct;
    // A non-zero baseline already captured today is locked — do not overwrite.
    // A stored 0 is treated as a poison capture (provider was disconnected at
    // snapshot time) and may be replaced by the first genuine connected reading.
    const hasRealBaseline =
      existingBaseline !== undefined &&
      existingBaseline !== null &&
      existingBaseline !== 0;

    if (hasRealBaseline) continue;

    // Only write a baseline when the provider has a genuine connected reading.
    if (!isProviderConnected(quota, provider)) continue;

    if (pct === null) continue;

    updated[provider] = { baselinePct: pct, snapshotTime };
    changed = true;
  }

  if (!changed) {
    return { dateKey, snapshot: Object.keys(existing).length ? existing : null, wrote: false };
  }

  const next = pruneSnapshots({ ...snapshots, [dateKey]: updated }, dateKey);
  writeSnapshots(next, path);
  return { dateKey, snapshot: updated, wrote: true };
}

export function attachUsageSnapshotDeltas(quota, { now = new Date(), path = SNAPSHOT_PATH } = {}) {
  const { dateKey, snapshot } = ensureUsageSnapshot(quota, { now, path });
  const current = selectUsageSnapshotInputs(quota);

  const deltaFor = (provider) => {
    const currentPct = current[provider];
    const baselinePct = validPct(snapshot?.[provider]?.baselinePct);
    return {
      currentPct,
      todayDelta: currentPct !== null && baselinePct !== null ? Math.max(0, currentPct - baselinePct) : null,
      snapshotDate: dateKey,
      snapshotTime: snapshot?.[provider]?.snapshotTime ?? null,
    };
  };

  const providers = {
    claude: deltaFor('claude'),
    codex: deltaFor('codex'),
    gemini: deltaFor('gemini'),
    antigravity: deltaFor('agy'),
  };

  for (const [provider, data] of Object.entries(providers)) {
    if (!quota[provider] || typeof quota[provider] !== 'object') continue;
    quota[provider].currentPct = data.currentPct;
    quota[provider].todayDelta = data.todayDelta;
    quota[provider].todayDeltaPct = data.todayDelta;
    quota[provider].snapshotDate = data.snapshotDate;
    quota[provider].snapshotTime = data.snapshotTime;
  }

  return quota;
}

export const _usageSnapshotInternals = {
  etParts,
  isProviderConnected,
  readSnapshots,
  selectUsageSnapshotInputs,
  usageSnapshotCanWrite,
  usageSnapshotDateKey,
};

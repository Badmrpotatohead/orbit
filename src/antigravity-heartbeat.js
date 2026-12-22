export const AGY_HEARTBEAT_SOURCE_PROMPT_LOG = 'prompt-log';
export const AGY_HEARTBEAT_SOURCE_COMMIT = 'commit';
export const AGY_HEARTBEAT_SOURCE_RAW_PTY = 'raw-pty-bytes';

function timestampMs(value) {
  if (!value) return 0;
  const raw = String(value).trim();
  if (!raw) return 0;
  const direct = Date.parse(raw);
  if (Number.isFinite(direct)) return direct;
  const asUtc = Date.parse(`${raw.replace(' ', 'T')}Z`);
  return Number.isFinite(asUtc) ? asUtc : 0;
}

function metadataFromRow(row) {
  const metadata = row?.metadata;
  if (!metadata) return {};
  if (typeof metadata === 'object') return metadata;
  try {
    return JSON.parse(String(metadata)) || {};
  } catch {
    return {};
  }
}

function normalizeRunner(value) {
  return String(value || '').trim().toLowerCase();
}

export function isAntigravityRunner(row, entry = null) {
  const metadata = metadataFromRow(row);
  const candidates = [
    entry?.runner,
    row?.runner,
    metadata.launchRunner,
    metadata.runner,
    metadata.resolvedRunner,
  ].map(normalizeRunner);
  return candidates.some((runner) => runner === 'antigravity' || runner === 'agy' || runner === 'gemini-antigravity');
}

export function noteAntigravityRawPtyBytes(entry, chunk, nowMs = Date.now()) {
  if (!entry || entry.runner !== 'antigravity' || !entry._ptyMode) return 0;
  const bytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk || ''), 'utf8');
  if (bytes <= 0) return 0;
  entry._agyRawPtyBytes = (Number(entry._agyRawPtyBytes) || 0) + bytes;
  entry._agyRawPtyActivityMs = nowMs;
  return bytes;
}

function runStartedMs(row) {
  return timestampMs(row?.started_at)
    || timestampMs(row?.created_at)
    || timestampMs(row?.updated_at)
    || 0;
}

function statActivityMs(stat) {
  const mtimeMs = Number(stat?.mtimeMs);
  if (Number.isFinite(mtimeMs) && mtimeMs > 0) return mtimeMs;
  return timestampMs(stat?.mtime || stat?.mtimeIso || stat?.modifiedAt);
}

function commitActivityMs(commit) {
  const direct = Number(commit?.committedAtMs);
  if (Number.isFinite(direct) && direct > 0) return direct;
  return timestampMs(commit?.committedAt || commit?.date || commit?.timestamp);
}

function isRecentActivity(activityAtMs, nowMs, stallTimeoutMs) {
  return Number.isFinite(activityAtMs)
    && activityAtMs > 0
    && activityAtMs <= nowMs + 60_000
    && nowMs - activityAtMs < stallTimeoutMs;
}

export function resolveAntigravityHeartbeatActivity({
  row,
  entry = null,
  nowMs = Date.now(),
  activityMs = 0,
  stallTimeoutMs,
  promptLogStats = [],
  commits = [],
} = {}) {
  if (!isAntigravityRunner(row, entry)) return { active: false, source: null };
  const timeout = Number(stallTimeoutMs);
  if (!Number.isFinite(timeout) || timeout <= 0) return { active: false, source: null };
  const baseActivityMs = Number(activityMs) || 0;
  const startedMs = runStartedMs(row);
  const lowerBoundMs = Math.max(baseActivityMs || 0, startedMs ? startedMs - 1000 : 0);

  for (const stat of promptLogStats || []) {
    const size = Number(stat?.size) || 0;
    const previousSize = Number(stat?.previousSize);
    const changedAtMs = statActivityMs(stat);
    const grew = Number.isFinite(previousSize)
      ? size > previousSize
      : size > 0 && changedAtMs > lowerBoundMs;
    if (grew && changedAtMs > lowerBoundMs && isRecentActivity(changedAtMs, nowMs, timeout)) {
      return {
        active: true,
        source: AGY_HEARTBEAT_SOURCE_PROMPT_LOG,
        activityMs: changedAtMs,
        detail: stat?.path || null,
      };
    }
  }

  const commitWindowStartMs = startedMs || baseActivityMs || 0;
  for (const commit of commits || []) {
    const committedAtMs = commitActivityMs(commit);
    if (
      committedAtMs >= commitWindowStartMs - 60_000
      && committedAtMs > baseActivityMs
      && isRecentActivity(committedAtMs, nowMs, timeout)
    ) {
      return {
        active: true,
        source: AGY_HEARTBEAT_SOURCE_COMMIT,
        activityMs: committedAtMs,
        detail: commit?.hash || commit?.shortHash || null,
      };
    }
  }

  const rawPtyAtMs = Number(entry?._agyRawPtyActivityMs) || 0;
  if (
    Number(entry?._agyRawPtyBytes) > 0
    && rawPtyAtMs > baseActivityMs
    && isRecentActivity(rawPtyAtMs, nowMs, timeout)
  ) {
    return {
      active: true,
      source: AGY_HEARTBEAT_SOURCE_RAW_PTY,
      activityMs: rawPtyAtMs,
      detail: String(entry._agyRawPtyBytes),
    };
  }

  return { active: false, source: null };
}

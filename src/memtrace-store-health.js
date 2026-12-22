import { promises as fs } from 'node:fs';
import { basename, dirname } from 'node:path';

export const MEMTRACE_STORE_HEALTH_DEFAULTS = Object.freeze({
  sizeAnomalyMultiplier: 3,
  walSkipWarningThreshold: 3,
  logTailBytes: 256 * 1024,
});

const WAL_SKIP_RE = /\bwal\b.*\bskip(?:ped|ping)?\b|\bskip(?:ped|ping)?\b.*\bwal\b/i;

export async function loadMemtraceStoreHealthMetadata(filePath) {
  try {
    const parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.stores && typeof parsed.stores === 'object'
      ? parsed
      : { version: 1, stores: {} };
  } catch {
    return { version: 1, stores: {} };
  }
}

export async function saveMemtraceStoreHealthMetadata(filePath, metadata) {
  const next = {
    version: 1,
    stores: metadata?.stores && typeof metadata.stores === 'object' ? metadata.stores : {},
  };
  await fs.mkdir(dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(next, null, 2), 'utf8');
}

export async function readMemtraceWalWarningTail(logPaths, {
  tailBytes = MEMTRACE_STORE_HEALTH_DEFAULTS.logTailBytes,
} = {}) {
  const paths = Array.isArray(logPaths) ? logPaths : [];
  let warningCount = 0;
  let scannedPath = null;
  let newestMtimeMs = -1;

  for (const logPath of paths) {
    if (!logPath) continue;
    let stat;
    try {
      stat = await fs.stat(logPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.mtimeMs > newestMtimeMs) {
      newestMtimeMs = stat.mtimeMs;
      scannedPath = logPath;
    }

    const length = Math.min(Number(tailBytes) || MEMTRACE_STORE_HEALTH_DEFAULTS.logTailBytes, stat.size);
    const offset = Math.max(0, stat.size - length);
    const handle = await fs.open(logPath, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      const text = buffer.subarray(0, bytesRead).toString('utf8');
      warningCount += text.split(/\r?\n/).filter(line => WAL_SKIP_RE.test(line)).length;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  return {
    warningCount,
    scannedPath,
    scannedFile: scannedPath ? basename(scannedPath) : null,
  };
}

export function evaluateMemtraceStoreHealth({
  storeId,
  size,
  baselineSize,
  nodeCount,
  edgeCount,
  indexedRepoCount,
  coverageKnown = true,
  loading = false,
  walSkipWarningCount = 0,
  config = MEMTRACE_STORE_HEALTH_DEFAULTS,
} = {}) {
  const cfg = { ...MEMTRACE_STORE_HEALTH_DEFAULTS, ...(config || {}) };
  const totalSize = Number(size || 0);
  const baseline = Number(baselineSize || 0);
  const nodes = Number(nodeCount || 0);
  const edges = Number(edgeCount || 0);
  const repos = Number(indexedRepoCount || 0);
  const warnings = Number(walSkipWarningCount || 0);
  const hasIndexedRepos = repos > 0;
  const hasCoverage = nodes > 0 || edges > 0;
  const zeroCoverage = hasIndexedRepos && coverageKnown && !hasCoverage;
  const sizeAnomaly = baseline > 0
    && totalSize > baseline * Number(cfg.sizeAnomalyMultiplier || MEMTRACE_STORE_HEALTH_DEFAULTS.sizeAnomalyMultiplier)
    && zeroCoverage;
  const persistentWalCorruption = warnings >= Number(cfg.walSkipWarningThreshold || MEMTRACE_STORE_HEALTH_DEFAULTS.walSkipWarningThreshold)
    && zeroCoverage;

  if (loading) {
    return {
      healthy: true,
      quarantined: false,
      recovering: true,
      reason: null,
      storeId,
      metrics: { size: totalSize, baselineSize: baseline, nodeCount: nodes, edgeCount: edges, indexedRepoCount: repos, walSkipWarningCount: warnings },
    };
  }

  const reasons = [];
  if (sizeAnomaly) reasons.push('Size anomaly detected');
  if (persistentWalCorruption) reasons.push('Persistent WAL corruption');

  return {
    healthy: reasons.length === 0,
    quarantined: reasons.length > 0,
    recovering: false,
    reason: reasons[0] || null,
    reasons,
    storeId,
    metrics: { size: totalSize, baselineSize: baseline, nodeCount: nodes, edgeCount: edges, indexedRepoCount: repos, walSkipWarningCount: warnings },
  };
}

export function updateMemtraceStoreBaseline(metadata, storeId, { size, nodeCount, edgeCount } = {}) {
  const id = String(storeId || '').trim();
  if (!id) return metadata;
  const stores = metadata?.stores && typeof metadata.stores === 'object' ? metadata.stores : {};
  const current = stores[id] && typeof stores[id] === 'object' ? stores[id] : {};
  const totalSize = Number(size || 0);
  const hasCoverage = Number(nodeCount || 0) > 0 || Number(edgeCount || 0) > 0;
  if (!hasCoverage || totalSize <= 0) return { version: 1, stores };
  stores[id] = {
    ...current,
    baselineSize: totalSize,
    lastHealthyAt: new Date().toISOString(),
  };
  return { version: 1, stores };
}

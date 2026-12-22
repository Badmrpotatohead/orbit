import { existsSync } from 'node:fs';
import { projectDispatchBuild } from './dispatch-build-read-model.js';

import { getActiveBuild, getRecentBuilds } from './build-runner.js';
import {
  getLiveBuildStatus,
  listBuilds,
} from './modules/build-runner.js';
import {
  fetchRemoteHistory,
  getRemoteBuildNodes,
} from './modules/remote-build-client.js';

export const MOBILE_BUILD_HISTORY_DEFAULT_LIMIT = 20;
export const MOBILE_BUILD_HISTORY_MAX_LIMIT = 100;

function historyLimit(value) {
  return Math.max(1, Math.min(Number(value) || MOBILE_BUILD_HISTORY_DEFAULT_LIMIT, MOBILE_BUILD_HISTORY_MAX_LIMIT));
}

function parseArtifactManifest(value) {
  if (Array.isArray(value)) return value.filter(item => item && typeof item === 'object');
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter(item => item && typeof item === 'object') : [];
  } catch {
    return [];
  }
}

function parseSigningOutcomes(value) {
  return parseArtifactManifest(value).filter(item => item.status);
}

function rowTime(row) {
  const raw = String(row?.finished_at || row?.ended_at || row?.started_at || '').replace(' ', 'T');
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function sortMobileBuildHistory(rows) {
  return rows.slice().sort((a, b) => {
    const aRunning = a?.status === 'running' || a?.status === 'preparing' || a?.live?.running === true;
    const bRunning = b?.status === 'running' || b?.status === 'preparing' || b?.live?.running === true;
    if (aRunning !== bRunning) return aRunning ? -1 : 1;
    return rowTime(b) - rowTime(a) || String(b?.id || b?.buildId || '').localeCompare(String(a?.id || a?.buildId || ''), 'en', { numeric: true });
  });
}

export function normalizeLegacyMobileBuild(row) {
  if (!row) return null;
  const id = row.id || row.buildId;
  if (!id) return null;
  const target = String(row.target || 'android-debug');
  const rawStatus = String(row.status || '').toLowerCase();
  const running = rawStatus === 'running' || row?.live?.running === true;
  const rawExitCode = row.exit_code ?? row.exitCode;
  const succeeded = rawStatus === 'succeeded' || rawStatus === 'success'
    || (rawExitCode !== null && rawExitCode !== undefined && Number(rawExitCode) === 0);
  const artifactPath = row.artifact_path || row.artifactPath || '';
  return {
    ...row,
    id,
    target,
    platform: target.startsWith('ios') ? 'ios' : 'android',
    kind: target.startsWith('ios') ? 'ipa' : (target === 'android-release-aab' ? 'aab' : 'apk'),
    source: 'local',
    sourceNodeId: 'local',
    sourceNodeLabel: 'This machine',
    status: running ? 'running' : (succeeded ? 'succeeded' : (rawStatus || 'failed')),
    exit_code: running ? null : (row.exit_code ?? row.exitCode ?? (succeeded ? 0 : -1)),
    artifact_path: artifactPath,
    artifactExists: row.artifactExists === true || row.artifact_exists === true,
    artifact_manifest: artifactPath ? [{ path: artifactPath }] : [],
    verify_result: row.verify_result || 'not-run',
    engine: 'legacy',
    _legacyMobile: true,
    _pbKey: `local:mobile:${id}`,
  };
}

export function normalizeDispatchBuild(row, {
  live = null,
  artifactExists = existsSync,
  source = 'unknown',
  sourceNodeId = null,
  sourceNodeLabel = null,
  node = null,
  keyPrefix = null,
} = {}) {
  if (!row) return null;
  if (row.provenance === 'legacy-mobile' && row.legacy_build_id) {
    const artifactPath = row.artifact_path || '';
    let hasArtifact = false;
    if (artifactPath) {
      try { hasArtifact = artifactExists(artifactPath); } catch { hasArtifact = false; }
    }
    return normalizeLegacyMobileBuild({
      id: row.legacy_build_id,
      project_slug: row.project,
      target: row.target,
      started_at: row.started_at,
      ended_at: row.ended_at,
      exit_code: row.exit_code,
      artifact_path: artifactPath,
      duration_ms: row.duration_ms,
      error_message: row.error_message,
      version: row.version,
      build_number: row.build_number,
      upload_outcome: row.upload_outcome,
      upload_message: row.upload_message,
      source_commit: row.source_commit,
      protected_branch: row.protected_branch,
      artifactExists: hasArtifact,
    });
  }
  row = projectDispatchBuild(row, live || row.live);
  live = row.live;
  const id = row.id || row.buildId;
  if (!id) return null;
  const targetNodeId = String(row.target_node_id || row.targetNodeId || '').trim();
  const explicitSourceNodeId = String(sourceNodeId || '').trim();
  const resolvedSourceNodeId = targetNodeId || explicitSourceNodeId || null;
  const resolvedSource = targetNodeId ? 'remote' : (resolvedSourceNodeId ? source : 'unknown');
  const resolvedSourceNodeLabel = targetNodeId
    ? String(row.target_node_label || row.targetNodeLabel || row.node || targetNodeId).trim()
    : (String(sourceNodeLabel || resolvedSourceNodeId || '').trim() || 'Unknown node');
  const resolvedKeyPrefix = targetNodeId
    ? `remote:${targetNodeId}`
    : (String(keyPrefix || '').trim() || (resolvedSourceNodeId ? `${resolvedSource}:${resolvedSourceNodeId}` : 'unknown'));
  const artifactManifest = parseArtifactManifest(row.artifact_manifest);
  const artifactPath = row.artifact_path || row.artifactPath || artifactManifest[0]?.path || '';
  const rawStatus = String(row.status || '').toLowerCase();
  const running = rawStatus === 'running' || rawStatus === 'preparing' || live?.running === true || row?.live?.running === true;
  let hasArtifact = row.artifactExists === true || row.artifact_exists === true;
  if (!hasArtifact && artifactPath) {
    try { hasArtifact = artifactExists(artifactPath); } catch { hasArtifact = false; }
  }
  return {
    ...row,
    id,
    target: row.target || row.platform,
    source: resolvedSource,
    sourceNodeId: resolvedSourceNodeId,
    sourceNodeLabel: resolvedSourceNodeLabel,
    sourceOriginNodeId: String(row.source_node_id || row.sourceNodeId || '').trim() || null,
    targetNodeId: targetNodeId || null,
    node: row.node || node || resolvedSourceNodeLabel,
    status: rawStatus === 'preparing' ? 'preparing' : (running ? 'running' : row.status),
    status_message: rawStatus === 'preparing' ? 'Preparing a copy of your current project.' : (row.status_message || null),
    snapshot_digest: row.snapshot_digest || row.source_commit || null,
    exit_code: running ? null : (row.exit_code ?? row.exitCode ?? null),
    artifact_path: artifactPath,
    artifactExists: hasArtifact,
    artifact_manifest: artifactManifest,
    signing_outcomes: parseSigningOutcomes(row.signing_outcomes),
    verify_result: row.verify_result || 'not-run',
    live: live || row.live || null,
    engine: 'dispatch',
    _pbKey: `${resolvedKeyPrefix}:${id}`,
  };
}

export function normalizeRemoteDispatchBuild(row, { nodeId, nodeLabel, artifactExists } = {}) {
  const sourceNodeId = String(nodeId || '').trim();
  if (!sourceNodeId) return null;
  return normalizeDispatchBuild(row, {
    artifactExists,
    source: 'remote',
    sourceNodeId,
    sourceNodeLabel: String(nodeLabel || sourceNodeId).trim(),
    node: String(nodeLabel || sourceNodeId).trim(),
    keyPrefix: `remote:${sourceNodeId}`,
  });
}

function activeLegacyRow(active) {
  if (!active) return null;
  let state = null;
  try { state = typeof active.getState === 'function' ? active.getState() : active; } catch { return null; }
  if (!state) return null;
  const id = state.id || state.buildId || active.id || active._buildId;
  if (!id) return null;
  const started = state.started_at || state.startedAt || active._startedAt || null;
  return {
    ...state,
    id,
    target: state.target || active.target || active.strategy?.target || 'android-debug',
    status: 'running',
    started_at: typeof started === 'number' ? new Date(started).toISOString() : started,
    exit_code: null,
    artifact_path: state.artifact_path || state.artifactPath || '',
    duration_ms: state.duration_ms ?? state.durationMs ?? 0,
    live: { ...(state.live || {}), running: true },
  };
}

function sourceState(available, rows, error = null) {
  return {
    available,
    count: rows.length,
    ...(error ? { error: String(error?.message || error) } : {}),
  };
}

export function createMobileBuildHistoryReadModel({
  readLegacyBuilds,
  readLegacyActiveBuild,
  readDispatchBuilds,
  readDispatchLiveStatus = () => null,
  readRemoteBuildNodes = () => [],
  readRemoteBuildHistory = async () => ({ builds: [] }),
  artifactExists = existsSync,
} = {}) {
  if (typeof readLegacyBuilds !== 'function') throw new TypeError('readLegacyBuilds is required');
  if (typeof readLegacyActiveBuild !== 'function') throw new TypeError('readLegacyActiveBuild is required');
  if (typeof readDispatchBuilds !== 'function') throw new TypeError('readDispatchBuilds is required');

  if (typeof readRemoteBuildNodes !== 'function') throw new TypeError('readRemoteBuildNodes must be a function');
  if (typeof readRemoteBuildHistory !== 'function') throw new TypeError('readRemoteBuildHistory must be a function');

  return async function readMobileBuildHistoryForProject(project, { limit } = {}) {
    const retainedLimit = historyLimit(limit);
    const readLimit = Math.min(MOBILE_BUILD_HISTORY_MAX_LIMIT, Math.max(retainedLimit * 2, retainedLimit));
    let legacyRows = [];
    let dispatchRows = [];
    let legacyError = null;
    let dispatchError = null;
    let remoteRows = [];
    let remoteNodes = [];

    try {
      const rows = readLegacyBuilds(project, readLimit);
      legacyRows = Array.isArray(rows) ? rows.map(normalizeLegacyMobileBuild).filter(Boolean) : [];
    } catch (error) {
      legacyError = error;
      legacyRows = [];
    }

    if (!legacyError) {
      let active = null;
      try { active = normalizeLegacyMobileBuild(activeLegacyRow(readLegacyActiveBuild(project))); } catch {}
      if (active) {
        const index = legacyRows.findIndex(row => row._pbKey === active._pbKey);
        if (index >= 0) {
          const persisted = legacyRows[index];
          legacyRows[index] = {
            ...persisted,
            ...active,
            artifact_path: active.artifact_path || persisted.artifact_path,
            artifactExists: persisted.artifactExists || active.artifactExists,
            artifact_manifest: active.artifact_manifest.length ? active.artifact_manifest : persisted.artifact_manifest,
          };
        }
        else legacyRows.unshift(active);
      }
    }

    try {
      const rows = readDispatchBuilds(project, readLimit);
      const projectedLegacyKeys = new Set();
      dispatchRows = Array.isArray(rows)
        ? rows.map(row => {
          const normalized = normalizeDispatchBuild(row, {
            live: (() => {
              try { return readDispatchLiveStatus(row?.self_build_id || row?.id); } catch { return null; }
            })(),
            artifactExists,
            source: 'local',
            sourceNodeId: 'local',
            sourceNodeLabel: 'This machine',
            keyPrefix: 'local',
          });
          if (row?.provenance === 'legacy-mobile' && normalized?._pbKey) projectedLegacyKeys.add(normalized._pbKey);
          return normalized;
        }).filter(Boolean)
        : [];
      legacyRows = legacyRows.filter(row => {
        const running = row?.status === 'running' || row?.live?.running === true;
        return running || !projectedLegacyKeys.has(row?._pbKey);
      });
    } catch (error) {
      dispatchError = error;
      dispatchRows = [];
    }

    try {
      const nodes = readRemoteBuildNodes();
      remoteNodes = Array.isArray(nodes) ? nodes : [];
    } catch (error) {
      remoteNodes = [{ nodeId: 'remote', nodeLabel: 'Remote build nodes', online: false, error }];
    }

    const remoteResults = await Promise.all(remoteNodes.map(async (node) => {
      const nodeId = String(node?.nodeId || node?.id || '').trim();
      const nodeLabel = String(node?.nodeLabel || node?.label || nodeId).trim();
      if (!nodeId) return null;
      if (node?.online === false) {
        return { nodeId, nodeLabel, rows: [], error: new Error('That build machine is not connected right now.') };
      }
      try {
        const result = await readRemoteBuildHistory(nodeId, project, readLimit);
        const resolvedNode = result?.node || node;
        const resolvedNodeId = String(resolvedNode?.nodeId || resolvedNode?.id || nodeId).trim() || nodeId;
        const resolvedNodeLabel = String(resolvedNode?.nodeLabel || resolvedNode?.label || nodeLabel || resolvedNodeId).trim();
        const rows = Array.isArray(result?.builds) ? result.builds.map(row => normalizeRemoteDispatchBuild(row, {
          nodeId: resolvedNodeId,
          nodeLabel: resolvedNodeLabel,
          artifactExists,
        })).filter(Boolean) : [];
        return { nodeId: resolvedNodeId, nodeLabel: resolvedNodeLabel, rows, error: null };
      } catch (error) {
        return { nodeId, nodeLabel, rows: [], error };
      }
    }));
    const remoteNodeSources = remoteResults.filter(Boolean).map(result => {
      remoteRows.push(...result.rows);
      return { nodeId: result.nodeId, nodeLabel: result.nodeLabel, ...sourceState(!result.error, result.rows, result.error) };
    });

    const merged = new Map();
    for (const row of [...dispatchRows, ...legacyRows, ...remoteRows]) merged.set(row._pbKey, row);
    const builds = sortMobileBuildHistory(Array.from(merged.values())).slice(0, retainedLimit);
    const legacy = sourceState(!legacyError, legacyRows, legacyError);
    const dispatch = sourceState(!dispatchError, dispatchRows, dispatchError);
    const remote = {
      available: remoteNodeSources.every(node => node.available),
      count: remoteRows.length,
      nodes: remoteNodeSources,
    };

    return {
      ok: true,
      project,
      builds,
      degraded: !legacy.available || !dispatch.available || !remote.available,
      mode: legacy.available && dispatch.available ? 'two-store' : (legacy.available ? 'legacy-only' : (dispatch.available ? 'dispatch-only' : 'unavailable')),
      sources: { legacy, dispatch, remote },
      retention: {
        limit: retainedLimit,
        ordering: 'running-first, then newest timestamp, then highest id',
        activeRowsPinned: true,
      },
    };
  };
}

const defaultReadModel = createMobileBuildHistoryReadModel({
  readLegacyBuilds: getRecentBuilds,
  readLegacyActiveBuild: getActiveBuild,
  readDispatchBuilds: (project, limit) => listBuilds(project, { limit }),
  readDispatchLiveStatus: getLiveBuildStatus,
  readRemoteBuildNodes: getRemoteBuildNodes,
  readRemoteBuildHistory: fetchRemoteHistory,
});

export function readMobileBuildHistory(project, options) {
  return defaultReadModel(project, options);
}

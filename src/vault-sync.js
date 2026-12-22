function safeText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function normalizeKnownVaultSyncTargets(targets, {
  localNodeId = null,
  statusAvailable = true,
} = {}) {
  const localId = safeText(localNodeId).toLowerCase();
  const seen = new Set();
  const normalized = [];

  for (const target of Array.isArray(targets) ? targets : []) {
    const source = target && typeof target === 'object' ? target : {};
    const nodeId = safeText(source.nodeId || source.node_id || source.id);
    const nodeLabel = safeText(
      source.nodeLabel
      || source.node_label
      || source.nodeName
      || source.node_name
      || source.label
      || source.name,
    ) || 'Another Orbit computer';
    const dedupeKey = nodeId.toLowerCase() || safeText(source.rowKey || source.row_key).toLowerCase();
    if ((localId && nodeId.toLowerCase() === localId) || (dedupeKey && seen.has(dedupeKey))) continue;
    if (dedupeKey) seen.add(dedupeKey);
    normalized.push({
      nodeId,
      nodeLabel,
      online: source.online === true,
      statusKnown: source.statusKnown !== undefined
        ? source.statusKnown === true
        : statusAvailable === true,
    });
  }

  return normalized;
}

function failedResult(target, code, message) {
  return {
    nodeId: target.nodeId,
    nodeLabel: target.nodeLabel,
    status: 'failed',
    code,
    message,
  };
}

export async function syncVaultEntryAcrossTargets({
  entry,
  targets,
  localNodeId = null,
  statusAvailable = true,
  syncEntry,
}) {
  if (typeof syncEntry !== 'function') throw new TypeError('syncEntry is required');
  const knownTargets = normalizeKnownVaultSyncTargets(targets, { localNodeId, statusAvailable });

  return Promise.all(knownTargets.map(async (target) => {
    if (!target.nodeId) {
      return failedResult(
        target,
        'NODE_ID_UNAVAILABLE',
        `Couldn't update ${target.nodeLabel}. Open Orbit there, then try syncing again.`,
      );
    }
    if (target.statusKnown && !target.online) {
      return {
        nodeId: target.nodeId,
        nodeLabel: target.nodeLabel,
        status: 'offline',
        code: 'NODE_OFFLINE',
        message: `Couldn't update ${target.nodeLabel}. Try syncing again when it's online.`,
      };
    }

    try {
      const result = await syncEntry(target.nodeId, entry);
      if (result?.status === 'updated') {
        return {
          nodeId: target.nodeId,
          nodeLabel: target.nodeLabel,
          status: 'updated',
          code: null,
          message: null,
        };
      }
      return failedResult(
        target,
        safeText(result?.code) || 'SYNC_FAILED',
        `Couldn't update ${target.nodeLabel}. Open Orbit there, then try syncing again.`,
      );
    } catch {
      return failedResult(
        target,
        'SYNC_FAILED',
        `Couldn't update ${target.nodeLabel}. Open Orbit there, then try syncing again.`,
      );
    }
  }));
}

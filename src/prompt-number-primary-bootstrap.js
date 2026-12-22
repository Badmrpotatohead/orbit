function nodeId(node = {}) {
  return String(node.node_id || node.nodeId || node.id || '').trim().toLowerCase();
}

function isPrimary(node = {}) {
  return node.is_primary === true || node.isPrimary === true || node.primary === true;
}

const LEDGER_TRANSFER_CAPABILITY = 'prompt-number-authority-ledger-v1';

function supportsLedgerTransfer(node = {}) {
  return Array.isArray(node.capabilities) && node.capabilities.includes(LEDGER_TRANSFER_CAPABILITY);
}

export function promptNumberPrimaryBootstrapCandidate(nodes, localNodeId) {
  const localId = String(localNodeId || '').trim().toLowerCase();
  const roster = (Array.isArray(nodes) ? nodes : []).filter(node => nodeId(node));
  if (!localId || roster.length !== 1 || roster.some(isPrimary)) return null;
  return nodeId(roster[0]) === localId ? localId : null;
}

export function promptNumberAuthorityHandoffPreflight(accountNodes, liveNodes, targetNodeId) {
  const targetId = String(targetNodeId || '').trim().toLowerCase();
  const roster = Array.isArray(accountNodes) ? accountNodes : [];
  const current = roster.find(isPrimary);
  const currentId = nodeId(current);
  if (!targetId) return { ok: false, error: 'Missing target node ID.' };
  if (!currentId || currentId === targetId) return { ok: true, currentAuthorityNodeId: currentId || null };

  const liveById = new Map((Array.isArray(liveNodes) ? liveNodes : []).map(node => [nodeId(node), node]));
  const source = liveById.get(currentId);
  const target = liveById.get(targetId);
  if (!source || source.online !== true) {
    return {
      ok: false,
      error: 'Open Orbit on the computer that last assigned task numbers, then try again.',
    };
  }
  if (!target || target.online !== true) {
    return {
      ok: false,
      error: 'Open Orbit on the computer you selected so it can receive your earlier task numbers.',
    };
  }
  if (!supportsLedgerTransfer(source) || !supportsLedgerTransfer(target)) {
    return {
      ok: false,
      error: 'Update Orbit on both computers so they can copy your earlier task numbers, then try again.',
    };
  }
  return { ok: true, currentAuthorityNodeId: currentId };
}

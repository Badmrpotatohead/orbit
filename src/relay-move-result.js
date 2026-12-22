// Durable projections of the destination queue's accepted outcome. This module
// never calculates a verdict from prompt numbers, Git subjects or replay bytes.
export function relayMetadata(row) {
  try {
    const value = typeof row?.metadata === 'object' ? row.metadata : JSON.parse(row?.metadata || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }
  catch { return {}; }
}

export function readMovedPromptLineage(db, promptId, { sourceNodeId = null, sourceNode = null } = {}) {
  const candidates = db.prepare(`SELECT * FROM prompts WHERE json_valid(metadata)
    AND json_extract(metadata, '$.relayPromptId') = ? ORDER BY id`).all(String(promptId));
  const roots = candidates.filter(row => {
    const meta = relayMetadata(row);
    return meta.relay && meta.relayMove && !row.retry_of_queue_id;
  });
  if (roots.length !== 1) return null;
  const root = roots[0];
  const meta = relayMetadata(root);
  // A stable sender ID wins over a display label, just as it does in transport.
  if (meta.sourceNodeId ? meta.sourceNodeId !== sourceNodeId : meta.sourceNode !== sourceNode) return null;
  const rows = [];
  const seen = new Set();
  let row = root;
  while (row) {
    if (seen.has(row.id) || row.project !== root.project) return null;
    const rowMeta = relayMetadata(row);
    if (rowMeta.relayPromptId && rowMeta.relayPromptId !== promptId) return null;
    seen.add(row.id);
    rows.push(row);
    if (!row.replaced_by_queue_id) return rows;
    const successor = db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.replaced_by_queue_id);
    if (!successor || Number(successor.retry_of_queue_id) !== Number(row.id)) return null;
    row = successor;
  }
  return null;
}

export function movedResultMatchesOrigin(row, payload) {
  const move = relayMetadata(row).relayMove;
  if (!move || String(move.relayPromptId) !== String(payload.promptId)) return false;
  const identity = payload.resultIdentity;
  // Old senders have only the exact transfer ID. Keep compatibility, without
  // treating these old frames as proof of a successor's queue identity.
  if (!identity) return true;
  const lineage = payload.resultLineage;
  if (identity.transferId !== move.relayPromptId
    || Number(identity.originQueueRowId) !== Number(row.id)
    || (move.remoteQueueRowId != null && Number(identity.receiverQueueRowId) !== Number(move.remoteQueueRowId))
    || identity.project !== (move.targetProject || row.project)
    || identity.nodeId !== move.targetNodeId
    || !Array.isArray(lineage) || !lineage.length
    || Number(lineage[0].queueRowId) !== Number(identity.receiverQueueRowId)
    || Number(lineage.at(-1).queueRowId) !== Number(identity.queueRowId)
    || lineage.at(-1).launchAttemptId !== identity.launchAttemptId
    || !Number.isSafeInteger(identity.verdictWriteSeq) || identity.verdictWriteSeq < 0
    || lineage.at(-1).verdictWriteSeq !== identity.verdictWriteSeq) return false;
  const seen = new Set();
  return lineage.every((entry, index) => {
    const id = Number(entry.queueRowId);
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) return false;
    seen.add(id);
    return index === 0 || (Number(entry.retryOfQueueRowId) === Number(lineage[index - 1].queueRowId)
      && Number(lineage[index - 1].replacedByQueueRowId) === id);
  });
}

// Terminal notifications can belong to a retry whose metadata no longer carries
// the transport envelope. Follow reciprocal queue links, never a prompt number.
export function readMovedPromptLineageForRow(db, row) {
  const seen = new Set();
  let root = row;
  while (root?.retry_of_queue_id) {
    if (seen.has(root.id)) return null;
    seen.add(root.id);
    const prior = db.prepare('SELECT * FROM prompts WHERE id = ?').get(root.retry_of_queue_id);
    if (!prior || prior.project !== root.project || Number(prior.replaced_by_queue_id) !== Number(root.id)) return null;
    root = prior;
  }
  const meta = relayMetadata(root);
  return meta.relayPromptId ? readMovedPromptLineage(db, meta.relayPromptId, {
    sourceNodeId: meta.sourceNodeId, sourceNode: meta.sourceNode,
  }) : null;
}

export function isAcceptedMovedResult(move) {
  return move?.resultSource === 'remote-terminal' && !!move.verdict
    && !(move.reportedVerdict === 'shipped' && move.verdict === 'evidence_incomplete')
    && ['completed', 'partial', 'failed'].includes(move.state);
}

export function isMovedResultSuccessor(current, patch) {
  const priorId = current?.resultIdentity?.queueRowId;
  const nextId = patch?.resultIdentity?.queueRowId;
  if (!priorId || !nextId) return false;
  if (Number(priorId) === Number(nextId)) {
    return current.resultIdentity.launchAttemptId === patch.resultIdentity.launchAttemptId
      && Number(patch.resultIdentity.verdictWriteSeq) > Number(current.resultIdentity.verdictWriteSeq);
  }
  return patch.resultLineage?.slice(0, -1).some(entry => Number(entry.queueRowId) === Number(priorId)
    && entry.launchAttemptId === current.resultIdentity.launchAttemptId) === true;
}

export function isMovedResultEnrichment(current, patch) {
  return !current?.resultIdentity && !!patch?.resultIdentity
    && current?.verdict === patch.verdict
    && String(current?.commit || '') === String(patch.commit || '');
}

export const NODE_IDENTITY_VAULT_SERVICES = Object.freeze([
  'sivants-node-id',
  'sivants-node-label',
  'sivants-node-key-provisioned-for',
]);

function text(value) {
  const normalized = String(value ?? '').trim();
  return normalized || null;
}

export function nodeIdPrefix(nodeId) {
  const id = text(nodeId);
  return id ? id.slice(0, 8).toLowerCase() : null;
}

export function buildReadableNodeIdentity({ nodeId, nodeLabel, platform } = {}) {
  const id = text(nodeId)?.toLowerCase() || null;
  return {
    nodeId: id,
    nodeIdPrefix: nodeIdPrefix(id),
    nodeLabel: text(nodeLabel) || id,
    platform: text(platform) || 'unknown',
  };
}

function rosterIdentity(node) {
  if (!node || typeof node !== 'object') return null;
  return buildReadableNodeIdentity({
    nodeId: node.nodeId ?? node.node_id ?? node.id,
    nodeLabel: node.nodeLabel ?? node.node_label ?? node.label ?? node.name,
    platform: node.platform,
  });
}

/**
 * Attach server-derived provenance to a note. Direction is intentionally based
 * only on the immutable transport-authored sender ID and the bound local ID.
 * Note body text is never consulted.
 */
export function attachNodeNoteProvenance(note, { localNode, nodes = [] } = {}) {
  if (!note || typeof note !== 'object') return note;
  const local = buildReadableNodeIdentity(localNode);
  const authorId = text(note.fromNodeId ?? note.from_node_id)?.toLowerCase() || null;
  const authorRosterEntry = (nodes || []).find((node) => {
    const candidate = text(node?.nodeId ?? node?.node_id ?? node?.id)?.toLowerCase();
    return candidate && candidate === authorId;
  });
  const author = authorId === local.nodeId
    ? local
    : buildReadableNodeIdentity({ ...rosterIdentity(authorRosterEntry), nodeId: authorId });
  return {
    ...note,
    authorNode: author,
    localNode: local,
    direction: !authorId || !local.nodeId
      ? 'unknown'
      : (authorId === local.nodeId ? 'outgoing' : 'incoming'),
  };
}

export function attachNodeNoteListProvenance(result, context) {
  if (!result || typeof result !== 'object') return result;
  return {
    ...result,
    notes: Array.isArray(result.notes)
      ? result.notes.map((note) => attachNodeNoteProvenance(note, context))
      : [],
  };
}

export function attachActingNodeToToolResult(handlerResult, actingNode, { requestedNode = null } = {}) {
  if (!handlerResult || !Array.isArray(handlerResult.content)) return handlerResult;
  const identity = buildReadableNodeIdentity(actingNode);
  const missingFields = ['nodeId', 'nodeIdPrefix', 'nodeLabel', 'platform']
    .filter((field) => identity[field] == null || identity[field] === 'unknown');
  const resolution = missingFields.length > 0
    ? {
        status: 'incomplete',
        missingFields,
        message: 'The write was not blocked, but this endpoint could not resolve every acting-node identity field.',
      }
    : null;
  const normalizedRequestedNode = text(requestedNode)?.toLowerCase() || null;
  const actingAliases = new Set([
    identity.nodeId,
    identity.nodeIdPrefix,
    identity.nodeLabel,
  ].map((value) => text(value)?.toLowerCase()).filter(Boolean));
  const routing = normalizedRequestedNode && !actingAliases.has(normalizedRequestedNode)
    ? {
        requestedNode: text(requestedNode),
        matchedActingNode: false,
        message: `Requested node ${text(requestedNode)} differs from the node that actually handled this result. actingNode is authoritative.`,
      }
    : null;
  const envelope = {
    actingNode: identity,
    ...(resolution ? { actingNodeResolution: resolution } : {}),
    ...(routing ? { nodeRouting: routing } : {}),
  };
  let attachedToJsonObject = false;
  return {
    ...handlerResult,
    content: handlerResult.content.flatMap((item) => {
      if (!item || item.type !== 'text') return item;
      try {
        const parsed = JSON.parse(item.text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return item;
        attachedToJsonObject = true;
        const payload = { ...parsed };
        delete payload.actingNode;
        delete payload.actingNodeResolution;
        delete payload.nodeRouting;
        return { ...item, text: JSON.stringify({ ...payload, ...envelope }, null, 2) };
      } catch { return item; }
    }).concat(attachedToJsonObject ? [] : [{
      type: 'text',
      text: JSON.stringify(envelope, null, 2),
    }]),
  };
}

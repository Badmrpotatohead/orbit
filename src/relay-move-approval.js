// Relay transport owns this capability. HTTP bodies and sender display labels
// cannot grant it. This replaces the receiver-only project policy gate.
const capabilities = new WeakMap();

export function senderReceiptIdentity(receipt, nodeId) {
  return { receiptId: receipt.id, eventType: receipt.event_type,
    nodeId: String(nodeId || '').trim().toLowerCase(), approvedAt: receipt.approved_at };
}

export function validSenderReceipt(receipt, nodeId) {
  return !!receipt && typeof receipt.receiptId === 'string' && !!receipt.receiptId.trim()
    && ['approved', 'auto_approved_by_policy'].includes(receipt.eventType)
    && !!nodeId && receipt.nodeId === nodeId
    && typeof receipt.approvedAt === 'string' && Number.isFinite(Date.parse(receipt.approvedAt));
}

export function sameSenderReceipt(left, right) {
  return !!left && !!right && ['receiptId', 'eventType', 'nodeId', 'approvedAt'].every(key => left[key] === right[key]);
}

export function authorizeRelayMoveFrame(msg, nodes) {
  const nodeId = String(msg.sourceNodeId || '').trim().toLowerCase();
  if (msg.relayAuthenticated === false || !nodeId || !(nodes || []).some(node =>
    String(node?.nodeId || node?.node_id || '').trim().toLowerCase() === nodeId)) {
    throw Object.assign(new Error('The sending node is not authenticated in this node’s roster. Nothing was queued.'),
      { code: 'automated_approval_not_permitted' });
  }
  const move = msg.metadata?.relayMove || msg.relayMove;
  const receipt = move?.approvalReceipt ?? null;
  if (receipt && !validSenderReceipt(receipt, nodeId)) {
    throw Object.assign(new Error('The move has no valid approval receipt from the sending node. Nothing was queued.'),
      { code: 'automated_approval_not_permitted' });
  }
  const capability = Object.freeze({});
  capabilities.set(capability, Object.freeze({ nodeId, relayPromptId: String(msg.id || ''),
    project: msg.project, content: msg.content, receipt: receipt ? Object.freeze({ ...receipt }) : null }));
  return capability;
}

export function relayMoveApprovalContext(capability) {
  return capabilities.get(capability) || null;
}

export function hasRelayMoveReceiptProvenance(receipt, row) {
  try {
    const context = JSON.parse(receipt.approval_context || '{}');
    const metadata = typeof row.metadata === 'object' ? row.metadata : JSON.parse(row.metadata || '{}');
    const sender = context.senderReceipt;
    return receipt.surface === 'relay_move' && context.kind === 'relay_move'
      && validSenderReceipt(sender, receipt.node_identity) && sender.eventType === 'approved'
      && context.relayPromptId === metadata.relayPromptId
      && metadata.sourceNodeId?.toLowerCase() === receipt.node_identity
      && sameSenderReceipt(sender, metadata.relayMove?.approvalReceipt);
  } catch { return false; }
}

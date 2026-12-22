export function refreshPromptNumberAuthority({
  getRelayStatus,
  configurePromptNumberAuthority,
} = {}) {
  const relayStatus = getRelayStatus?.() || {};
  const nodes = Array.isArray(relayStatus.nodes) ? relayStatus.nodes : [];
  configurePromptNumberAuthority?.(nodes);
  return { nodeCount: nodes.length };
}

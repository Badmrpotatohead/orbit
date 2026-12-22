// #8490 — expose navigation metadata, never another machine's credentials.
export function mobileNodeUrl(node) {
  let subdomain = String(node?.tunnel_url || node?.tunnelUrl || node?.url || node?.subdomain || '').trim().toLowerCase();
  if (subdomain.includes('://')) {
    try {
      const url = new URL(subdomain);
      if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
      const match = url.hostname.match(/^([a-z0-9-]+)\.orbit\.sivants\.com$/);
      if (!match) return null;
      subdomain = match[1];
    } catch { return null; }
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) return null;
  return `https://${subdomain}.orbit.sivants.com/mobile/`;
}

export function mobileNodeList({ localNodeId, localNodeLabel, platform, relay = {}, accountNodes = [], discoveryError = null }) {
  const local = {
    nodeId: localNodeId || 'local',
    nodeLabel: localNodeLabel || 'This machine',
    platform,
    online: true,
    isLocal: true,
    mobileUrl: null,
  };
  const seen = new Set([local.nodeId]);
  const nodes = [local];
  const peers = Array.isArray(relay.nodes) ? relay.nodes : [];
  for (const record of [...accountNodes, ...peers]) {
    const node = { ...record };
    const nodeId = String(node?.nodeId || node?.node_id || node?.id || '').trim();
    if (!nodeId || seen.has(nodeId)) continue;
    const peer = peers.find((entry) => String(entry?.nodeId || entry?.node_id || entry?.id || '').trim() === nodeId);
    seen.add(nodeId);
    nodes.push({
      nodeId,
      nodeLabel: String(node.nodeLabel || node.node_label || node.node_name || node.label || node.name || node.nodeName || nodeId),
      platform: String(peer?.platform || node.platform || 'unknown'),
      online: relay.connected === true && !!peer && peer.online !== false,
      isLocal: false,
      mobileUrl: accountNodes.includes(record) ? mobileNodeUrl(node) : null,
    });
  }
  return { nodes, relayConnected: relay.connected === true, discoveryError };
}

export async function readAccountDirectory(apiKey, fetchImpl = fetch) {
  const response = await fetchImpl('https://api.sivants.com/api/nodes', {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Node directory unavailable');
  const body = await response.json();
  const source = Array.isArray(body) ? body : body?.nodes || body?.data;
  if (!source || typeof source !== 'object') throw new Error('Invalid node directory');
  return Array.isArray(source) ? source : Object.values(source);
}

// Same account-directory endpoint and deadline as desktop sivants:listNodes.
// The key stays on the server; only the allowlisted fields above leave it.
export async function readMobileNodes(state, { apiKey, fetchImpl = fetch } = {}) {
  if (!apiKey) return mobileNodeList({ ...state, discoveryError: 'Machine addresses are unavailable. Sign in to Sivants on this machine.' });
  try {
    const accountNodes = await readAccountDirectory(apiKey, fetchImpl);
    return mobileNodeList({ ...state, accountNodes });
  } catch {
    return mobileNodeList({ ...state, discoveryError: 'Could not load machine addresses. Try Refresh.' });
  }
}

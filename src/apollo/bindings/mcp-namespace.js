// Canonical Apollo external MCP namespace.
//
// Model-facing MCP tools use mcp.<server>.<tool>. The old Gemini-only
// mcp__<server>__<tool> spelling is accepted only as an inbound compatibility
// alias and must be normalized before dispatch.

export const APOLLO_MCP_NAMESPACE = 'mcp.';
export const LEGACY_APOLLO_MCP_NAMESPACE = 'mcp__';

const LEGACY_MCP_NAME_RE = /^mcp__([^_][^_]*)__([^_].*)$/;

export function isCanonicalMcpToolName(name) {
  return typeof name === 'string' && name.startsWith(APOLLO_MCP_NAMESPACE);
}

export function isLegacyMcpToolName(name) {
  return typeof name === 'string' && name.startsWith(LEGACY_APOLLO_MCP_NAMESPACE);
}

export function legacyMcpNameToCanonical(name) {
  if (!isLegacyMcpToolName(name)) return null;
  const match = String(name).match(LEGACY_MCP_NAME_RE);
  if (!match) {
    return {
      ok: false,
      name,
      error: 'legacy_mcp_namespace_invalid',
      message: `Legacy MCP tool name '${name}' is invalid. Use mcp.<server>.<tool>.`,
    };
  }
  return {
    ok: true,
    name: `mcp.${match[1]}.${match[2]}`,
    legacyName: name,
  };
}

export function normalizeApolloMcpToolName(name) {
  if (isCanonicalMcpToolName(name)) return { ok: true, name, legacyName: null };
  if (isLegacyMcpToolName(name)) return legacyMcpNameToCanonical(name);
  return { ok: true, name, legacyName: null };
}

export function mcpBindingVisibility(binding) {
  if (!binding || !isCanonicalMcpToolName(binding.name)) return 'hidden';
  return binding.enabled === false ? 'hidden' : 'model-facing';
}

export function describeMcpBindingClassification(binding) {
  if (!binding) return 'unknown';
  if (binding.destructive) return 'destructive';
  if (binding.affectsProduction) return 'write';
  const tier = String(binding.tier || '').toLowerCase();
  if (tier === 'read' || tier === 'readonly' || tier === 'read-only') return 'read';
  return 'unclassified';
}

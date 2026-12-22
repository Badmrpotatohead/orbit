// ── Apollo Phase 9a — Connections Gallery bundles (#2320) ────────────────────
// SIVANTS_GALLERY is a Sivants-curated set of pre-classified MCP server bundles.
// A bundle is NOT an auto-install: installing one creates a connection in the
// `pending_auth` state and pre-fills each tool's classification — but it never
// confirms (`classified = 0`) or enables (`enabled = 0`) anything. The user
// still reviews every classification before it reaches Apollo.
//
// All three server URLs are confirmed live official endpoints. Tool names are
// verified against each vendor's published MCP documentation. A bundle pre-fill
// applies only to a tool whose discovered name matches `toolName` exactly — any
// tool the server reports that is NOT in the bundle falls back to the Phase 8a
// unclassified + heuristic flow.

export const SIVANTS_GALLERY = [
  {
    id: 'github',
    version: '1.0.0',
    displayName: 'GitHub',
    description: 'Manage issues, pull requests, GitHub Actions, and releases across your repositories.',
    category: 'Development',
    verifiedBadge: true,
    serverName: 'github',
    serverUrl: 'https://api.githubcopilot.com/mcp/',
    authMethod: 'oauth',
    altAuthMethod: 'bearer',
    vaultKeyLabel: 'GitHub Personal Access Token (optional — or use OAuth above)',
    vaultKeyHint: 'Create at github.com/settings/tokens — needs repo, issues, pull_requests scopes. Only needed if not using OAuth.',
    // Tool names verified against GitHub MCP server documentation
    tools: [
      { toolName: 'list_issues',           tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'get_issue',             tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'create_issue',          tier: 'operate', affectsProduction: 1, destructive: 0, batchable: 0 },
      { toolName: 'update_issue',          tier: 'operate', affectsProduction: 1, destructive: 0, batchable: 0 },
      { toolName: 'close_issue',           tier: 'operate', affectsProduction: 1, destructive: 0, batchable: 0 },
      { toolName: 'list_pull_requests',    tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'get_pull_request',      tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'create_pull_request',   tier: 'operate', affectsProduction: 1, destructive: 0, batchable: 0 },
      { toolName: 'merge_pull_request',    tier: 'operate', affectsProduction: 1, destructive: 1, batchable: 0 },
      { toolName: 'list_workflows',        tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'trigger_workflow',      tier: 'operate', affectsProduction: 1, destructive: 0, batchable: 0 },
      { toolName: 'list_releases',         tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'create_release',        tier: 'operate', affectsProduction: 1, destructive: 0, batchable: 0 },
      { toolName: 'search_issues',         tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'list_repositories',     tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
    ],
  },
  {
    id: 'stripe',
    version: '1.0.0',
    displayName: 'Stripe',
    description: 'Look up customers, review charges, and manage subscriptions.',
    category: 'Payments',
    verifiedBadge: true,
    serverName: 'stripe',
    serverUrl: 'https://mcp.stripe.com',
    authMethod: 'oauth',
    altAuthMethod: 'bearer',
    vaultKeyLabel: 'Stripe Secret Key (optional — or use OAuth above)',
    vaultKeyHint: 'Create a restricted key at dashboard.stripe.com/apikeys with only the permissions you need. Avoid live secret keys.',
    // Tool names verified against docs.stripe.com/mcp
    tools: [
      { toolName: 'list_customers',        tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'get_customer',          tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'list_charges',          tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'get_charge',            tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'list_subscriptions',    tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'get_subscription',      tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'cancel_subscription',   tier: 'operate', affectsProduction: 1, destructive: 1, batchable: 0 },
      { toolName: 'create_refund',         tier: 'operate', affectsProduction: 1, destructive: 1, batchable: 0 },
      { toolName: 'list_invoices',         tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'list_payment_intents',  tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'retrieve_balance',      tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
    ],
  },
  {
    id: 'gmail',
    version: '1.0.0',
    displayName: 'Gmail',
    description: 'Search threads, read emails, create drafts, and manage labels.',
    category: 'Communication',
    verifiedBadge: true,
    serverName: 'gmail',
    serverUrl: 'https://gmailmcp.googleapis.com/mcp/v1',
    authMethod: 'oauth',
    altAuthMethod: null,
    oauthNote: 'Requires a Google Cloud project with Gmail API enabled. You\'ll need an OAuth client ID and secret from console.cloud.google.com.',
    vaultKeyLabel: null,
    vaultKeyHint: null,
    // Tool names verified against developers.google.com/workspace/gmail/api/reference/mcp
    tools: [
      { toolName: 'search_threads',        tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'get_thread',            tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'list_drafts',           tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'create_draft',          tier: 'operate', affectsProduction: 0, destructive: 0, batchable: 0 },
      { toolName: 'list_labels',           tier: 'read',    affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'label_thread',          tier: 'operate', affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'unlabel_thread',        tier: 'operate', affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'label_message',         tier: 'operate', affectsProduction: 0, destructive: 0, batchable: 1 },
      { toolName: 'unlabel_message',       tier: 'operate', affectsProduction: 0, destructive: 0, batchable: 1 },
    ],
  },
];

/** Gallery categories, in display order. */
export const GALLERY_CATEGORIES = ['Development', 'Payments', 'Communication'];

/** Look up a bundle by its id. Returns null when unknown. */
export function getBundleById(id) {
  if (!id) return null;
  return SIVANTS_GALLERY.find((b) => b.id === id) || null;
}

/** Look up a single tool definition within a bundle. Returns null when absent. */
export function getBundleTool(bundle, toolName) {
  if (!bundle || !Array.isArray(bundle.tools)) return null;
  return bundle.tools.find((t) => t.toolName === toolName) || null;
}

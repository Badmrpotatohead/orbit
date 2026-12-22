// MCP Service Registry — maps vault key names to known MCP services
import { listSecrets } from './vault.js';

const REGISTRY = [
  { key:'marketing',label:'StudioAnchor Marketing',category:'advertising',mcpUrl:null,description:'Selected advertiser incurred costs through financial-only OAuth' },
  { key: 'supabase',           label: 'Supabase',    category: 'database',       mcpUrl: 'https://mcp.supabase.com',                description: 'PostgreSQL database, auth, storage' },
  { key: 'stripe',             label: 'Stripe',      category: 'payments',       mcpUrl: 'https://mcp.stripe.com',                  description: 'Payment processing' },
  { key: 'github',             label: 'GitHub',      category: 'code',           mcpUrl: 'https://api.githubcopilot.com/mcp/',       description: 'Repositories, issues, pull requests', builtIn: true, toolPattern: 'orbit_github_*' },
  { key: 'linear',             label: 'Linear',      category: 'project',        mcpUrl: 'https://mcp.linear.app/sse',              description: 'Issue tracking' },
  { key: 'cloudflare api edit',label: 'Cloudflare',  category: 'infrastructure', mcpUrl: 'https://bindings.mcp.cloudflare.com/mcp', description: 'DNS, tunnels, Workers' },
  { key: 'cloudflare',         label: 'Cloudflare',  category: 'infrastructure', mcpUrl: null, description: 'Account billing read for Ledger (no MCP server)' },
  { key: 'neon',               label: 'Neon',        category: 'database',       mcpUrl: null, builtIn: true, toolPattern: 'orbit_neon_*',     description: 'Serverless Postgres (via built-in Orbit tools)' },
  { key: 'railway',            label: 'Railway',     category: 'infrastructure', mcpUrl: null, builtIn: true, toolPattern: 'orbit_railway_*',  description: 'Deployments, logs, env vars (via built-in Orbit tools)' },
  { key: 'vercel',             label: 'Vercel',      category: 'hosting',        mcpUrl: null, builtIn: true, toolPattern: 'orbit_vercel_*',   description: 'Hosting, deployments (via built-in Orbit tools)' },
  { key: 'sentry',             label: 'Sentry',      category: 'monitoring',     mcpUrl: null, builtIn: true, toolPattern: 'orbit_sentry_*',   description: 'Error tracking (via built-in Orbit tools)' },
  { key: 'slack',              label: 'Slack',       category: 'messaging',      mcpUrl: null, builtIn: true, toolPattern: 'orbit_slack_*',    description: 'Team messaging (via built-in Orbit tools)' },
  { key: 'discord',            label: 'Discord',     category: 'messaging',      mcpUrl: null, builtIn: true, toolPattern: 'orbit_discord_*',  description: 'Community messaging (via built-in Orbit tools)' },
  { key: 'sendgrid',           label: 'SendGrid',    category: 'email',          mcpUrl: null, builtIn: false, description: 'Transactional email (no MCP server available yet)' },
  // DanceOS — built-in proxy integration (#2240). Orbit proxies orbit_danceos_*
  // tools to the DanceOS MCP server; the mcpUrl below is where the proxy talks,
  // not a URL the user connects to directly. Vault keys are scope-split
  // (danceos::read / danceos::write / danceos::send) plus the danceos::project::danceos
  // fallback — `keyPrefix` matches any of them. `status` is pinned to 'builtin'
  // so it is reported as a built-in integration even though mcpUrl is set.
  { key: 'danceos',            label: 'DanceOS',     category: 'your-apps',      mcpUrl: 'https://www.danceos.studio/api/mcp', status: 'builtin', builtIn: true, toolPattern: 'orbit_danceos_*', keyPrefix: 'danceos', description: 'Email marketing for dance studios' },
  { key: 'google',             label: 'Google AI',   category: 'ai',             mcpUrl: null, description: 'Google AI API' },
  { key: 'anthropic',          label: 'Anthropic',   category: 'ai',             mcpUrl: null, description: 'Anthropic Claude API' },
  { key: 'openai',             label: 'OpenAI',      category: 'ai',             mcpUrl: null, description: 'OpenAI API' },
];

// Billing onboarding metadata belongs beside the canonical Vault key names.
// Metrics are approved allocation bases, never a promise of imported coverage.
const LEDGER_SETUP = {
  marketing:{keyType:'Marketing OAuth grant (PKCE)',minimumScope:'marketing:financial:read + offline_access',billingImportAvailable:true,
    whatYouGet:'Read stored advertising costs for accounts you explicitly select. Reddit only; Meta, Google and TikTok remain unavailable. Provisional incurred costs stay outside actual expenses until invoice/payment overlap is resolved.',
    setupNote:'Use the approved Marketing HTTPS /api/mcp URL. Authorize financial read access, discover accounts, then select only your business account. Provider credentials stay in Marketing. Its current contract does not expose authenticated tenant identity; verify it on the consent screen. Campaign mappings always require confirmation.',metrics:{}},
  vercel: { keyType:'Access token', minimumScope:'The team whose usage you want to read', keyUrl:'https://vercel.com/account/tokens', whatYouGet:'Connect deployment resources for future hosting statements.', metrics:{hosting:['requests','bandwidth','compute duration']}, docsUrl:'https://vercel.com/docs/rest-api' },
  railway: { keyType:'Workspace-scoped account API token', minimumScope:'Read projects and billing usage for the selected workspace; a project token cannot read workspace billing', keyUrl:'https://railway.com/account/tokens', whatYouGet:"Import estimated dollars only when the schema explicitly identifies them, otherwise price metered usage. shape verified against Railway's published query, not a recorded response", billingImportAvailable:true, setupNote:'Enter the workspace id as Account id. Multiple workspaces are separate sources, even with one token. Test introspects the live schema before imports can be enabled. estimatedValue alone is a measurement, not dollars. Unknown schema or incomplete pages cannot be imported. Metered amounts use dated CLI list rates, exclude subscription fees, credits and discounts, and are never invoices. Earlier periods without dated rates are refused. Compare one project with Railway after Refresh.', metrics:{}, docsUrl:'https://docs.railway.com/integrations/api' },
  neon: { billingUnavailableExplanation:"Orbit can see this account's projects, but cannot confirm its billed total.", keyType:'Organization API key', minimumScope:'Read projects, organization plan and consumption for the bound organization id', keyUrl:'https://console.neon.tech/app/settings/api-keys', whatYouGet:'Import project consumption priced by a dated plan rate table; amounts are metered, never invoice-confirmed.', billingImportAvailable:true, setupNote:'Enter the organization id as Account id. Use one source per organization. Test detects the plan and v2 or legacy endpoint. Free plans stay connected with billing amounts unavailable. Legacy metrics do not match invoices. Project name settings seed project attribution; unknown or ambiguous names stay Unallocated. Daily branch allowances and rounding can differ from billing; compare the month with Neon after import. Unsupported plans or undated rates cannot be imported.', metrics:{database:['compute hours','storage size']}, docsUrl:'https://neon.com/docs/guides/consumption-metrics' },
  github: { keyType:'Personal access token (classic or fine-grained)', minimumScope:'Billing read access: fine-grained user Plan read for personal accounts or organization Administration read for organizations. Classic tokens need user or read:org scopes and account billing authority. Organization approval and SSO may be required.', keyUrl:'https://github.com/settings/tokens/new', whatYouGet:'Import net billing usage by repository. Choose personal or organization on the source card; retired legacy feeds, when available, provide metered amounts only.', accountKinds:['personal','organization'], billingImportAvailable:true, setupNote:'Choose the account kind and enter its username or organization login. Test checks that exact account and the report directly: /users/{username}/settings/billing/usage for personal accounts; /organizations/{org}/settings/billing/usage for organizations. A 404 does not identify a billing platform. Reports without currency cannot be imported safely.', metrics:{actions:['runner minutes'],packages:['storage size']}, docsUrl:'https://docs.github.com/en/rest/billing/usage' },
  stripe: { keyType:'Restricted API key (read only)', minimumScope:'Read: account, balance, balance transactions, charges, refunds, invoices, Checkout Sessions, products and prices. No write permissions.', keyUrl:'https://dashboard.stripe.com/apikeys', whatYouGet:'Import gross revenue, fees, refunds and separately classified balance movements.', metrics:{payments:[]}, docsUrl:'https://docs.stripe.com/keys', billingImportAvailable:true, metadataMapping:true,
    setupNote:'In Stripe Dashboard → Developers → API keys, create a restricted key with the listed read permissions. Bind the Stripe acct_ id and choose test or live to match the key; each account and mode needs its own source. Confirm product or price mappings for that source. Product metadata.orbit_project is ignored unless you explicitly enable it for that source, and must name a registered Orbit project.' },
};
LEDGER_SETUP.cloudflare = { billingImportAvailable:true,
  billingUnavailableExplanation:"Orbit can reach this Cloudflare account, but this token can't read its billing history, so no Cloudflare total is shown.",
  keyType:'API token (account or user token)', minimumScope:'Account → Billing → Read for the bound account. Zone → Zone → Read is optional and only lists zones for mapping. No edit permission is needed.',
  keyUrl:'https://dash.cloudflare.com/profile/api-tokens', docsUrl:'https://developers.cloudflare.com/api/resources/billing/subresources/history/methods/list/',
  whatYouGet:'Read the account billing history and daily billable usage detail. Usage detail stays supplementary. Cloudflare does not document which history events are invoices, payments or refunds, so none counts as actual spending until that meaning is proven.',
  setupNote:'Bind the 32-character account ID from the Cloudflare dashboard URL or account home. Ledger checks that exact account and never switches accounts, creates tokens or widens permissions. An existing token with broader access works, but Billing Read is enough. Billing history and Billable Usage v1 are read; the restricted v2 usage endpoint has no monetary fields and is not used. Zone mappings always require your confirmation.',
  metrics:{} };
// Plain-language card and Guide copy (#8302, Ledger Mode design handoff). Kept
// beside LEDGER_SETUP, never in the renderer, so cards and Guide pages are
// generated from one manifest entry. Steps restate LEDGER_SETUP facts in plain
// words; exact scopes stay in minimumScope/setupNote.
const LEDGER_GUIDE = {
  cloudflare: { kind:'Hosting & DNS', flow:'out', column:'infra', resourceNoun:'zones',
    steps:['Open My Profile → API Tokens in Cloudflare, or reuse a suitable existing token.','The token needs Account → Billing → Read for the account you pay through. Zone Read is optional, for mapping zones to apps.',"Choose a suitable existing Vault entry and enter the account ID. Add a key in Vault only if needed.",'Press Check it works. Ledger checks the token, the account, billing history and usage detail separately.'],
    unavailableReasons:{ scope:'This token works but cannot read billing for this account. Use a token with Account → Billing → Read for the bound account.', plan:'Cloudflare did not offer the billing history feed for this account.' } },
  marketing:{kind:'Advertising',flow:'out',column:'advertising',resourceNoun:'advertiser accounts',
    steps:['Enter your approved Marketing MCP deployment and name the grant.','Open the authorization link and consent only to financial read and offline access.','Return here, discover authorized accounts and explicitly select one.','Check access, enable daily import, and refresh a period already refreshed by the Marketing operator.'],
    unavailableReasons:{scope:'Financial read consent or the selected advertiser account is unavailable.',plan:'Only Reddit has a live financial reader. Coverage and source freshness are checked separately from authentication.'}},
  vercel: { kind:'Hosting', flow:'out', column:'infra', resourceNoun:'projects',
    steps:['Open Account Settings → Tokens in Vercel.','Create a token for the team whose usage you want Ledger to read.',"Choose a suitable existing Vault entry. Add a key in Vault only if needed.",'Press Check it works. Ledger checks three things, one at a time.'],
    unavailableReasons:{ plan:"Your Vercel plan doesn't expose billing through the API. Orbit can still match your projects.", personal:"Vercel only reports billing for teams. A personal account connects and its projects are matched, but its billed total can't be read.", scope:'This token can see projects but not billing. Create one with billing read access.' } },
  railway: { kind:'Hosting', flow:'out', column:'infra', resourceNoun:'projects',
    steps:['Open Account → Tokens in Railway.',"Create an account token for the workspace you pay for. A project token can't read billing.","Choose a suitable existing Vault entry. Add a key in Vault only if needed.",'Press Check it works.'],
    unavailableReasons:{ plan:"This Railway workspace doesn't expose usage costs.", scope:"A project token can't read usage. Use an account token." } },
  neon: { kind:'Database', flow:'out', column:'infra', resourceNoun:'projects',
    steps:['Open Account settings → API keys in Neon.','Create an organization API key.',"Choose a suitable existing Vault entry. Add a key in Vault only if needed.",'Press Check it works.'],
    unavailableReasons:{ plan:"Orbit can see this account's projects, but cannot confirm its billed total.", scope:"This key can't read consumption. Create a key with organization read access." } },
  github: { kind:'Code & CI', flow:'out', column:'infra', resourceNoun:'repositories',
    accountChoice:{ label:'Which account', options:[['personal','Personal account'],['organization','An organization']], note:'Pick the account you bill through. Orbit checks that exact account when you press Check it works.' },
    steps:['Choose an existing personal access token in Vault, or open GitHub Developer settings → Personal access tokens.','Fine-grained tokens need personal Plan read or organization Administration read; classic tokens remain supported. Check the resource owner and organization approval/SSO.',"Choose a suitable existing Vault entry. Add a key in Vault only if needed.",'Press Check it works.'],
    unavailableReasons:{ plan:"This account's billing isn't readable through the API.", scope:'This token can list repositories but not billing. Add billing read access.' } },
  stripe: { kind:'Revenue', flow:'in', column:'revenue', resourceNoun:'products',
    modeChoice:{ label:'Which mode', options:[['test','Practice data (test mode)'],['live','Real payments (live mode)']], note:'Practice data is safe to try first. It never mixes with real payments.' },
    currenciesNote:'Each currency you charge in shows as its own group. Ledger never converts or adds them together.',
    steps:['Open Developers → API keys → Create restricted key in Stripe.','Allow read access only, to the items Ledger lists as the minimum access. Nothing else.',"Choose a suitable existing Vault entry. Add a key in Vault only if needed.",'Press Check it works.'],
    unavailableReasons:{ plan:'This account has no balance history yet.', scope:"This key can't read balance transactions. Add that permission." } },
};
// Sources Ledger lists as planned. No importer exists; cards stay disabled.
const LEDGER_PLANNED = [['sentry','Sentry','Monitoring'],['elevenlabs','ElevenLabs','Voice AI'],
  ['twilio','Twilio','Messaging'],['revenuecat','RevenueCat','Revenue'],['appstore','App Store','Revenue'],['play','Google Play','Revenue']];
export function getLedgerPlannedVendors() {
  return LEDGER_PLANNED.map(([id,displayName,kind])=>({id,displayName,kind,importerInstalled:false}));
}
export const LEDGER_METRIC_VERSION = 'ledger-metric-v1';
export const LEDGER_INTERNAL_CREDENTIAL = Object.freeze({vault_key:'sivants-jwt',scope:'credits:read'});

export function getLedgerVendors() {
  return Object.entries(LEDGER_SETUP).map(([id,setup])=>{
    const service=REGISTRY.find(entry=>entry.key===id);
    return {id,billingUnavailableExplanation:setup.billingUnavailableExplanation || "Orbit can see this account’s resources, but cannot confirm its billed total.",displayName:service.label,serviceRegistryKey:service.key,metricVersion:LEDGER_METRIC_VERSION,...LEDGER_GUIDE[id],...setup,
      // Available only alongside an installed poller, never from a saved key.
      billingImportAvailable:setup.billingImportAvailable===true};
  });
}

function normalize(name) {
  return (name || '').toLowerCase().trim();
}

function findEntry(vaultKeyName) {
  const norm = normalize(vaultKeyName);
  const exact = REGISTRY.find(e => normalize(e.key) === norm);
  if (exact) return exact;
  // Scope-split services (e.g. DanceOS: danceos::read / danceos::write /
  // danceos::send and the danceos::project::danceos fallback) match by prefix.
  return REGISTRY.find(e => e.keyPrefix && norm.startsWith(normalize(e.keyPrefix) + '::')) || null;
}

function statusFor(entry) {
  // An explicit `status` on the registry entry wins — lets a built-in proxy
  // (DanceOS) report 'builtin' even though it carries an mcpUrl.
  if (entry.status) return entry.status;
  if (entry.mcpUrl) return 'mcp_available';
  if (entry.builtIn) return 'builtin';
  return 'no_mcp';
}

export function getServiceConfig(vaultKeyName) {
  return findEntry(vaultKeyName);
}

export function detectServices(vaultKeys) {
  if (!vaultKeys) {
    const secrets = listSecrets();
    vaultKeys = secrets.map(s => s.service);
  }
  const normSet = new Set(vaultKeys.map(k => normalize(k)));

  const entryHasKey = (entry) => {
    if (normSet.has(normalize(entry.key))) return true;
    // Scope-split services match if any vault key starts with `<keyPrefix>::`.
    if (entry.keyPrefix) {
      const prefix = normalize(entry.keyPrefix) + '::';
      for (const k of normSet) if (k.startsWith(prefix)) return true;
    }
    return false;
  };

  return REGISTRY
    .filter(entryHasKey)
    .map(entry => ({
      service:     entry.key,
      label:       entry.label,
      category:    entry.category,
      mcpUrl:      entry.mcpUrl || null,
      status:      statusFor(entry),
      builtIn:     entry.builtIn || false,
      toolPattern: entry.toolPattern || null,
      hasKey:      true,
      description: entry.description || null,
    }));
}

export function getServiceUrl(vaultKeyName) {
  const entry = findEntry(vaultKeyName);
  if (!entry) return null;
  if (!entry.mcpUrl) return null;
  return { url: entry.mcpUrl, label: entry.label, category: entry.category, authRequired: true };
}

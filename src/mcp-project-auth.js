import { isTokenEntryActive, parseProjectTokenScope, validateHashedToken } from './auth-token-store.js';
import {
  filterSelfReferentialOrbitMcpTools,
  isSelfReferentialOrbitMcpAllowedTool,
  isSelfReferentialOrbitMcpRequest,
  ORBIT_PROJECT_MCP_HEADER,
  ORBIT_SELF_MCP_PROJECT_HEADER,
  ORBIT_SELF_MCP_SCOPE_HEADER,
} from './orbit-mcp-access.js';
import { readCanonicalNodeOwnership } from './node-ownership.js';
import { HOST_SENSITIVE_READ_TOOL_NAMES } from './mcp-host-read-tools.js';
import { isSecurityMcpTool } from './mcp-security-tool-definitions.js';

// Security posture, triage, and fix approval belong to the node operator. A
// queued project agent must never approve or suppress Security work.
function isOperatorOnlyTool(name) {
  const normalizedName = String(name || '').trim();
  return normalizedName === 'orbit_vault_delegate_exec'
    || normalizedName === 'orbit_vault_get'
    || normalizedName === 'orbit_vault_search'
    || HOST_SENSITIVE_READ_TOOL_NAMES.has(normalizedName) || isSecurityMcpTool(normalizedName);
}

const isLedgerRead = name => name === 'orbit_ledger_summary' || name === 'orbit_ledger_project' || name === 'orbit_ledger_lines';

export const MCP_AUTHORITIES = Object.freeze([
  'operator',
  'project-agent',
  'self-referential-read-only',
  'loopback-anonymous',
  'unauthenticated',
]);

// Tokenless loopback is compatibility plumbing, not operator identity. Keep
// this surface explicit and intentionally free of writes, secrets, settings,
// queue mutation, context contents, findings, and host-sensitive reads.
export const LOOPBACK_ANONYMOUS_TOOL_NAMES = new Set([
  'orbit_status',
  'orbit_status_markdown',
  'orbit_list_projects',
  'orbit_list_nodes',
  'orbit_server_status',
]);

function header(headers, name) {
  return headers?.[String(name).toLowerCase()] ?? headers?.[name];
}

function normalized(value) {
  return String(value || '').trim();
}

function requestedProjectFrom(headers, requestedProject) {
  return normalized(requestedProject)
    || normalized(header(headers, ORBIT_PROJECT_MCP_HEADER))
    || normalized(header(headers, ORBIT_SELF_MCP_PROJECT_HEADER))
    || null;
}

function result(authority, credentialKind, accountId, requestedProject, reason) {
  return { authority, credentialKind, accountId, requestedProject, reason };
}

function hasCooperativeIdentityClaim(headers) {
  return header(headers, ORBIT_PROJECT_MCP_HEADER) !== undefined
    || header(headers, ORBIT_SELF_MCP_SCOPE_HEADER) !== undefined
    || header(headers, ORBIT_SELF_MCP_PROJECT_HEADER) !== undefined;
}

export function resolveMcpSessionAuthority({
  tokenEntry = null,
  bearerPresented = false,
  bearerValidated = false,
  jwtClaims = null,
  headers = {},
  isSocketLocal = false,
  isTunneled = false,
  requestedProject = null,
  ownership = undefined,
  readOwnership = readCanonicalNodeOwnership,
  jwtCredentialKind = 'operator-jwt',
} = {}) {
  const selectedProject = requestedProjectFrom(headers, requestedProject);
  const projectScope = parseProjectTokenScope(tokenEntry?.scope);
  const cooperativeClaimed = hasCooperativeIdentityClaim(headers);
  const validSelfHeaders = isSelfReferentialOrbitMcpRequest(headers);
  const loopbackProject = normalized(header(headers, ORBIT_PROJECT_MCP_HEADER));
  const explicitCredential = bearerPresented === true || cooperativeClaimed;

  // 1. Explicit bad evidence is terminal. Never recover through loopback or a
  // weaker cooperative header after a bearer/identity claim fails validation.
  if (bearerPresented === true && bearerValidated !== true) {
    return result('unauthenticated', 'invalid-bearer', null, selectedProject, 'invalid explicit credential');
  }
  if (!bearerPresented && cooperativeClaimed && !validSelfHeaders
      && !(loopbackProject && isSocketLocal === true && isTunneled !== true)) {
    return result('unauthenticated', 'invalid-cooperative-headers', null, selectedProject, 'invalid explicit credential');
  }

  // 2. Operator credentials are bound to this node's persisted owner. A full
  // token validated from this node's own token store is locally minted. JWTs
  // additionally prove their account against the canonical ownership record.
  if (bearerValidated === true) {
    const scope = normalized(tokenEntry?.scope).toLowerCase();
    if (tokenEntry && (scope === 'full' || scope === 'local-mcp')) {
      return result('operator', scope === 'full' ? 'operator-token' : 'local-operator-token', null, selectedProject, 'validated node token');
    }
    if (jwtClaims) {
      const accountId = normalized(jwtClaims.accountId ?? jwtClaims.account_id ?? jwtClaims.sub) || null;
      const canonical = ownership === undefined ? readOwnership() : ownership;
      if (!accountId || !canonical?.accountId || accountId !== normalized(canonical.accountId)) {
        return result('unauthenticated', jwtCredentialKind, accountId, selectedProject, 'account mismatch');
      }
      return result('operator', jwtCredentialKind, accountId, selectedProject, 'owned node');
    }
  }

  // 3. Valid project token wins over weaker cooperative headers. The project
  // encoded by the token is carried as data; registration is checked later.
  if (bearerValidated === true && projectScope) {
    return result(
      'project-agent',
      projectScope.readonly ? 'project-token-readonly' : 'project-token',
      null,
      projectScope.projectSlug,
      'validated project token',
    );
  }
  if (!bearerPresented && loopbackProject && isSocketLocal === true && isTunneled !== true) {
    return result('project-agent', 'loopback-project-header', null, loopbackProject, 'trusted loopback project agent');
  }

  // 4. The cooperative self-reference shape is read-only by definition.
  if (!bearerPresented && validSelfHeaders) {
    return result('self-referential-read-only', 'cooperative-headers', null, selectedProject, 'validated self-referential headers');
  }

  // 5-6. Local transport alone receives only the narrow anonymous surface.
  if (!explicitCredential && isSocketLocal === true && isTunneled !== true) {
    return result('loopback-anonymous', 'none', null, selectedProject, 'untunneled loopback without credentials');
  }
  return result('unauthenticated', 'none', null, selectedProject, 'no validated credential');
}

// Compatibility entry point for request middleware. Identity consumers should
// use the returned canonical authority object and never re-derive a role.
export function resolveMcpRequestAuthorization(input = {}) {
  return resolveMcpSessionAuthority(input);
}

export function filterMcpToolsForAuthorization(tools, authorization = {}) {
  if (authorization.authority === 'operator') return tools;
  const withoutHostState = (Array.isArray(tools) ? tools : []).filter(tool => !isOperatorOnlyTool(tool?.name));
  if (authorization.authority === 'project-agent') {
    return authorization.credentialKind === 'project-token-readonly'
      ? withoutHostState.filter(tool => isLedgerRead(tool.name) || isSelfReferentialOrbitMcpAllowedTool(tool.name))
      : withoutHostState;
  }
  if (authorization.authority === 'self-referential-read-only') return filterSelfReferentialOrbitMcpTools(withoutHostState);
  if (authorization.authority === 'loopback-anonymous') {
    return (Array.isArray(tools) ? tools : []).filter(tool => LOOPBACK_ANONYMOUS_TOOL_NAMES.has(tool?.name));
  }
  return [];
}

export function isMcpToolAllowedForAuthorization(toolName, authorization = {}) {
  if (authorization.authority === 'operator') return true;
  if (isOperatorOnlyTool(toolName)) return false;
  if (authorization.authority === 'project-agent') {
    return authorization.credentialKind !== 'project-token-readonly' || isLedgerRead(toolName) || isSelfReferentialOrbitMcpAllowedTool(toolName);
  }
  if (authorization.authority === 'self-referential-read-only') return isSelfReferentialOrbitMcpAllowedTool(toolName);
  if (authorization.authority === 'loopback-anonymous') return LOOPBACK_ANONYMOUS_TOOL_NAMES.has(String(toolName || '').trim());
  return false;
}

// The one refusal sentence for a tool this session may not call, or null when
// it may. Direct calls and the orbit_call gateway both use it, so a refusal
// never reads as "Unknown tool" and never blames read-only on a session that
// is not read-only.
export function mcpToolRefusalMessage(toolName, authorization = {}) {
  if (isMcpToolAllowedForAuthorization(toolName, authorization)) return null;
  const name = String(toolName || '').trim();
  if (isMcpAuthorizationReadOnly(authorization)) return `${name} is not available in read-only MCP sessions.`;
  if (isOperatorOnlyTool(name)) {
    return `${name} is reserved for the node operator. Project-scoped agent sessions cannot call it, directly or through orbit_call.`;
  }
  return `${name} is not available to this MCP session.`;
}

export function isMcpAuthorizationReadOnly(authorization = {}) {
  return authorization.authority === 'self-referential-read-only'
    || authorization.authority === 'loopback-anonymous'
    || authorization.authority === 'unauthenticated'
    || authorization.credentialKind === 'project-token-readonly';
}

export function isProjectAgentAuthorization(authorization = {}) {
  return authorization.authority === 'project-agent';
}

// #8522 — a project-scoped agent may act only on its own project. Returns the
// standard project_scope_mismatch refusal body, or null when the call may go
// ahead. Operators and in-process callers (no authorization) are not limited.
export function projectAgentScopeMismatch(authorization, requestedProject) {
  if (authorization?.authority !== 'project-agent') return null;
  const bound = normalized(authorization.requestedProject);
  const requested = normalized(requestedProject);
  if (bound && requested === bound) return null;
  return {
    error: 'project_scope_mismatch',
    authority: authorization.authority,
    message: `Project-agent credential is scoped to ${bound || '(no project)'}; ${requested || '(no project)'} is not allowed.`,
  };
}

// #8522 — full secret values (unmask) belong to the node operator, like
// orbit_vault_get. A call with no authorization object is an in-process call
// the dispatcher already trusts for every tool, so it keeps that trust.
export function mayReadSecretValues(authorization) {
  if (!authorization) return true;
  return authorization.authority === 'operator';
}

export function resolveEffectiveMcpProjectSlug(args = {}, options = {}) {
  const boundProject = ['project-agent', 'self-referential-read-only'].includes(options.authorization?.authority)
    ? options.authorization.requestedProject
    : null;
  return boundProject
    || options.projectSlug
    || args?.project
    || args?.projectSlug
    || args?.project_slug
    || null;
}

export function shouldBypassMcpV2BearerAuth({ hasBearer = false, isLocal = false, isTunneled = false } = {}) {
  return hasBearer !== true && isLocal === true && isTunneled !== true;
}

export async function validateMcpV2HashedBearer(config, token) {
  const result = await validateHashedToken(config, token);
  return result.ok
    ? { ...result, httpStatus: 200 }
    : { ...result, httpStatus: 401 };
}

// Only trusted middleware/dispatcher context belongs here, never tool args.
// Loopback, account/JWT identity and possession of a session handle alone do
// not grant permission to close somebody else's session.
export function isLocalMcpOperatorRecoveryAllowed(config, context = {}, originContext = {}) {
  const auth = context.authorization;
  if (auth?.authority !== 'operator'
    || !['operator-token', 'local-operator-token'].includes(auth.credentialKind)
    || !context.authenticatedTokenId || context.isSocketLocal !== true
    || context.isTunneled !== false || context.unauthenticatedDevBypass === true
    || context.isForwarded === true
    || originContext.origin === 'relay') return false;
  const entry = config.tokens?.find(row => row.id === context.authenticatedTokenId);
  return isTokenEntryActive(entry) && ['full', 'local-mcp'].includes(entry.scope)
    && context.authenticatedScope === entry.scope
    && auth.credentialKind === (entry.scope === 'full' ? 'operator-token' : 'local-operator-token');
}

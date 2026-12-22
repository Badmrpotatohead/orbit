import express from 'express';
import jwt from 'jsonwebtoken';
import { createHash } from 'node:crypto';

import {
  NODE_SWARM_SETTINGS_CAPABILITY,
  SWARM_SETTINGS_PATH,
  validateSwarmSettingsPatch,
} from '../node-swarm-settings.js';
import { isStableNodeId } from '../project-authority.js';
import { PROJECT_OPERATION_MAX_PAYLOAD_BYTES } from '../project-operation-routing.js';

const MAX_BODY_BYTES = PROJECT_OPERATION_MAX_PAYLOAD_BYTES;
const MAX_RESULT_BYTES = 1024 * 1024;
const WORKSPACE_TOOL = 'orbit_workspace_operation';
export const NODE_WORKSPACE_CAPABILITY = 'node-workspace-v1';
const PROJECT = '[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}';
const ROW = '[0-9]+';
const OPAQUE_PROJECT_ID = /^project_[0-9a-f-]{36}$/i;
const OPAQUE_REGISTRATION_ID = /^registration_[0-9a-f-]{36}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROLLER_SETTINGS_KEYS = new Set([
  'theme', 'layout', 'pdTabConfigs', 'subTabColors', 'projectOrder',
  'pipelineFeedMode', 'pipelineProjectFilter', 'selectedWorkspace',
  'primaryNode', 'primaryNodeId', 'accountId', 'port', 'closeToTray',
  'launchAtStartup', 'devtoolsRemoteDebugging',
]);
const MACHINE_SETTINGS_KEYS = new Set([
  'nodeName', 'maxParallelSessions', 'queueRunner', 'queuePollInterval',
  'requireQueueApproval', 'defaultTier', 'deadProcessTimeout',
  'stuckSessionAlertMinutes', 'sessionWaitLoopStallMessageCount',
  'sessionWaitLoopStallWindowSeconds', 'showLocalModelTier',
  'queueWithProvisionalNumbersWhenPrimaryOffline', 'localEndpoints',
  'modelTiers', 'modelTierOverrides', 'modelTierAssignments',
  'parallelMode', 'cliOutputMode', 'promptLogRetentionCount',
  'sessionMaxCostUSD', 'sessionInactivityMinutes', 'sessionMaxRuntimeMinutes',
  'coordinatorAdvisorEnabled', 'coordinatorAdvisorModel',
  'reviewEnabled', 'reviewMode', 'reviewModel', 'reviewThreshold',
  'promptReview', 'approveAllIncludesHigh', 'providerHarnesses',
  'modelState', 'modelHideList', 'modelLists',
  'modelListsUpdatedAt', 'modelTierSettingsLastUpdated',
  'modelTierSettingsVersion', 'activeProfile',
]);
const PROJECT_FIELDS = new Set(['group', 'status', 'color', 'agent', 'claude_project_url']);
// The underlying project settings handlers accept arbitrary config keys. Keep
// remote writes to the dashboard's ordinary project preferences; authority,
// identity, integration, publication and role changes need their own controls.
const PROJECT_SETTINGS_KEYS = new Set([
  'cliOutputMode', 'defaultTier', 'findings.briefing', 'maxParallelSessions',
  'complexityTierOverride', 'tierModel_low', 'tierModel_medium', 'tierModel_high',
  'coordinator_subtask_timeout', 'coordinator_max_parallel', 'coordinator_shared_context',
  'timeouts.maxRuntimeMin', 'timeouts.inactivityMin', 'timeouts.stuckAlertMin',
  'timeouts.waitLoopCount', 'timeouts.waitLoopWindowSec',
  'heartbeat.defaultPath', 'heartbeat.notifyMin', 'heartbeat.terminateMin',
]);
const API_PROJECT_FIELDS = new Set([
  'autoExecute', 'handoffDefaultMode', 'hiddenUntilBuilt', 'memtraceRepoId', 'mobile',
]);

function validProjectSettingsWrite(path, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  if (!keys.length) return false;
  if (/^\/api\/projects\//.test(path)) {
    const pairs = body.settings != null
      ? (keys.length === 1 && typeof body.settings === 'object' && !Array.isArray(body.settings)
        ? Object.entries(body.settings) : null)
      : (keys.length === 2 && keys.includes('key') && keys.includes('value')
        ? [[body.key, body.value]] : null);
    return !!pairs?.length && pairs.every(([key]) => API_PROJECT_FIELDS.has(key));
  }
  if (keys.some((key) => !['autoExecute', 'handoffDefaultMode', 'settings'].includes(key))) return false;
  if ('autoExecute' in body && typeof body.autoExecute !== 'boolean') return false;
  if ('handoffDefaultMode' in body && !['inherit', 'override'].includes(body.handoffDefaultMode)) return false;
  if ('settings' in body && (
    !body.settings || typeof body.settings !== 'object' || Array.isArray(body.settings)
    || !Object.keys(body.settings).length
    || Object.keys(body.settings).some((key) => !PROJECT_SETTINGS_KEYS.has(key))
  )) return false;
  return true;
}

// These are existing target-local dashboard handlers. A new dashboard endpoint
// must be reviewed here before it can cross the node boundary.
const ROUTES = Object.freeze([
  ['GET', /^\/api\/devtools\/api-usage\/node-page$/],
  // #8612 — wake-on-note. Node-level, typed: the PUT body may carry only
  // swarmWakeOnNote and swarmWakeCapPerThread (validateSwarmSettingsPatch).
  ['GET', /^\/api\/swarm-settings$/],
  ['PUT', /^\/api\/swarm-settings$/],
  ['GET', /^\/status(?:\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,127}))?$/],
  ['GET', /^\/projects$/],
  ['GET', /^\/projects\/versions$/],
  ['GET', /^\/api\/project-groups$/],
  ['GET', /^\/config$/],
  ['GET', /^\/config\/settings$/],
  ['POST', /^\/config\/settings$/],
  ['GET', /^\/config\/model-tiers$/],
  ['POST', /^\/config\/model-tiers$/],
  ['PUT', new RegExp(`^/config/project-field/(${PROJECT})$`)],
  ['DELETE', new RegExp(`^/config/project/(${PROJECT})$`)],
  ['PATCH', /^\/api\/settings$/],
  ['GET', new RegExp(`^/api/projects/(${PROJECT})/settings$`)],
  ['POST', new RegExp(`^/api/projects/(${PROJECT})/settings$`)],
  ['GET', new RegExp(`^/projects/(${PROJECT})/settings$`)],
  ['POST', new RegExp(`^/projects/(${PROJECT})/settings$`)],
  ['GET', new RegExp(`^/queue/(${PROJECT})$`)],
  ['GET', /^\/queue\/all$/],
  ['GET', /^\/queue\/summary$/],
  ['GET', new RegExp(`^/queue/(${PROJECT})/(${ROW})/content$`)],
  ['POST', new RegExp(`^/prompt/(${PROJECT})$`)],
  ['POST', /^\/queue\/approve-all$/],
  ['POST', new RegExp(`^/queue/(${PROJECT})/bulk-(?:cancel|approve)$`)],
  ['DELETE', new RegExp(`^/queue/(${PROJECT})/failed$`)],
  ...['cancel', 'stop-process', 'unqueue', 'force-cancel', 'retry', 'requeue', 'approve', 'prioritize']
    .map((action) => ['POST', new RegExp(`^/queue/(${PROJECT})/(${ROW})/${action}$`)]),
  ['PATCH', new RegExp(`^/queue/(${PROJECT})/(${ROW})$`)],
  ['GET', /^\/api\/queue\/pause$/],
  ['POST', /^\/api\/queue\/pause$/],
  ['GET', new RegExp(`^/api/queue/item/(${ROW})$`)],
  ['GET', new RegExp(`^/api/prompts/(${ROW})/move-targets$`)],
  ['GET', new RegExp(`^/api/prompts/(${ROW})/move-preflight$`)],
  // Forward to the canonical sender gate: workspace delegation grants no
  // approval. The exact row still needs native receipt or project policy.
  ['POST', new RegExp(`^/api/prompts/(${ROW})/move-to-node$`)],
  ...['answer-input', 'amend', 'resume-usage', 'live-message-status', 'integration-conflict']
    .map((action) => [action === 'live-message-status' || action === 'integration-conflict' ? 'GET' : 'POST',
      new RegExp(`^/api/queue/(${ROW})/${action}$`)]),
  ...['confirm', 'accept-verification', 'live-permission', 'live-permission-restart', 'retry-integration', 'abandon-integration']
    .map((action) => ['POST', new RegExp(`^/api/queue/(${ROW})/${action}$`)]),
  ['GET', new RegExp(`^/completions/(${PROJECT})$`)],
  ['GET', new RegExp(`^/completions/(${PROJECT})/lean$`)],
  ['GET', /^\/agent\/processes$/],
  ['GET', new RegExp(`^/agent/sessions/(${PROJECT})$`)],
  ['GET', new RegExp(`^/agent/sessions/(${PROJECT})/[a-zA-Z0-9_-]+/lifecycle$`)],
  ['GET', new RegExp(`^/api/git/head/(${PROJECT})$`)],
  ['GET', new RegExp(`^/api/git/(${PROJECT})/stash-list$`)],
  ['GET', new RegExp(`^/api/git/(${PROJECT})/stash-metadata$`)],
  ['GET', new RegExp(`^/api/git/(${PROJECT})/stash-evidence$`)],
  ['GET', /^\/api\/git\/sidebar-statuses$/],
  ['GET', new RegExp(`^/git/(${PROJECT})/(?:status|log|branches)$`)],
  ['GET', new RegExp(`^/git/(${PROJECT})/diff/[0-9a-f]{7,64}$`)],
  ...['fetch', 'pull', 'checkout', 'branch', 'stage', 'ignore', 'unstage', 'commit', 'push', 'add-and-commit', 'publish-policy']
    .map((action) => ['POST', new RegExp(`^/git/(${PROJECT})/${action}$`)]),
  ['GET', new RegExp(`^/files/(${PROJECT})$`)],
  ['POST', new RegExp(`^/files/(${PROJECT})$`)],
  ['GET', new RegExp(`^/files/(${PROJECT})/(?:tree|content)$`)],
  ['GET', new RegExp(`^/files/(${PROJECT})(?:/[a-zA-Z0-9._~%-]+)+$`)],
  ['POST', new RegExp(`^/files/(${PROJECT})/create$`)],
  ['PATCH', new RegExp(`^/files/(${PROJECT})/rename$`)],
  ['DELETE', new RegExp(`^/files/(${PROJECT})/delete$`)],
  ['GET', /^\/servers$/],
  ['GET', new RegExp(`^/servers/(${PROJECT})$`)],
  ['GET', new RegExp(`^/servers/(${PROJECT})/[a-zA-Z0-9._~%-]+/logs$`)],
  ...['start', 'stop', 'restart'].map((action) => ['POST', new RegExp(`^/servers/(${PROJECT})/[a-zA-Z0-9._~%-]+/${action}$`)]),
  ['POST', new RegExp(`^/servers/(${PROJECT})/config$`)],
  ['DELETE', new RegExp(`^/servers/(${PROJECT})/config/[a-zA-Z0-9._~%-]+$`)],
  ['GET', new RegExp(`^/context/(${PROJECT})$`)],
  ['GET', new RegExp(`^/context/(${PROJECT})/(?:index|roadmap)$`)],
  ['POST', new RegExp(`^/context/(${PROJECT})/roadmap$`)],
  ['GET', new RegExp(`^/context/(${PROJECT})/[a-zA-Z0-9_.-]+$`)],
  ['GET', new RegExp(`^/api/context/(${PROJECT})$`)],
  ['GET', /^\/api\/context\/global\/(?:file|default|template)$/],
  ['POST', /^\/api\/context\/global\/file$/],
  ['DELETE', /^\/api\/context\/global\/file$/],
  ['GET', new RegExp(`^/api/context/(${PROJECT})/file$`)],
  ['POST', new RegExp(`^/api/context/(${PROJECT})/file$`)],
  ['DELETE', new RegExp(`^/api/context/(${PROJECT})/file$`)],
]);

function failure(status, code, message) {
  return { status, body: { error: code, message } };
}

function validSnapshotPayload(payload) {
  return !!payload && typeof payload === 'object' && !Array.isArray(payload)
    && new RegExp(`^${PROJECT}$`).test(String(payload.project || ''))
    && ['queueRowId', 'afterSeq', 'logOffset', 'diaryOffset'].every((key) => (
      payload[key] == null || (Number.isSafeInteger(payload[key]) && payload[key] >= 0)
    ))
    && (payload.diaryRevision == null || (Number.isFinite(payload.diaryRevision) && payload.diaryRevision >= 0))
    && (payload.includeDiaries == null || typeof payload.includeDiaries === 'boolean')
    && ['instanceId', 'logId', 'diaryRunId', 'diaryId'].every((key) => (
      payload[key] == null || (typeof payload[key] === 'string' && payload[key].length <= 128)
    ));
}

async function boundedResponseText(response) {
  const reader = response.body?.getReader?.();
  if (!reader) return '';
  const chunks = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESULT_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

export function validateWorkspaceOperation(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const method = String(input.method || '').toUpperCase();
  const path = String(input.path || '');
  if (/^\/files\/[^/]+\/raw$/.test(path)) return null;
  if (!ROUTES.some(([allowedMethod, pattern]) => allowedMethod === method && pattern.test(path))) return null;
  if (/%(?![0-9a-f]{2})/i.test(path) || path.includes('\\')) return null;
  try {
    for (const segment of path.split('/').slice(1)) {
      const decoded = decodeURIComponent(segment);
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) return null;
    }
  } catch { return null; }
  const query = input.query == null ? {} : input.query;
  if (!query || typeof query !== 'object' || Array.isArray(query)) return null;
  if (Object.entries(query).some(([key, value]) => (
    !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key)
    || !(typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
  ))) return null;
  const body = input.body == null ? null : input.body;
  if (body != null && (typeof body !== 'object' || Array.isArray(body))) return null;
  if (Buffer.byteLength(JSON.stringify({ query, body }), 'utf8') > MAX_BODY_BYTES) return null;
  if (method !== 'GET' && (path === '/config/settings' || path === '/api/settings')
    && (!body || !Object.keys(body).length
      || Object.keys(body).some((key) => CONTROLLER_SETTINGS_KEYS.has(key) || !MACHINE_SETTINGS_KEYS.has(key)))) return null;
  if (method === 'PUT' && path === SWARM_SETTINGS_PATH && !validateSwarmSettingsPatch(body).ok) return null;
  if (method === 'PUT' && path.startsWith('/config/project-field/')
    && (!body || !PROJECT_FIELDS.has(body.field) || Object.keys(body).some((key) => key !== 'field' && key !== 'value'))) return null;
  if (method === 'POST' && /^\/(?:api\/)?projects\/[^/]+\/settings$/.test(path)
    && !validProjectSettingsWrite(path, body)) return null;
  if (method === 'POST' && path === '/queue/approve-all'
    && (!body || !new RegExp(`^${PROJECT}$`).test(String(body.project || '')))) return null;
  if (method === 'POST' && /^\/queue\/[^/]+\/bulk-(?:cancel|approve)$/.test(path)
    && (!Array.isArray(body?.ids) || !body.ids.length
      || body.ids.some((id) => !Number.isSafeInteger(Number(id)) || Number(id) < 1))) return null;
  const binding = input.binding == null ? null : input.binding;
  if (binding != null && (
    typeof binding !== 'object' || Array.isArray(binding)
    || !new RegExp(`^${PROJECT}$`).test(String(binding.slug || ''))
    || !OPAQUE_PROJECT_ID.test(String(binding.projectId || ''))
    || !OPAQUE_REGISTRATION_ID.test(String(binding.registrationId || ''))
    || !Number.isSafeInteger(Number(binding.registrationRevision))
    || Number(binding.registrationRevision) < 1
  )) return null;
  const idempotencyKey = input.idempotencyKey == null ? null : String(input.idempotencyKey);
  if (method !== 'GET' && !UUID.test(idempotencyKey || '')) return null;
  return { method, path, query, body, binding, idempotencyKey };
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function projectSlugForOperation(operation) {
  const path = operation.path;
  if (path.startsWith('/api/context/global/')) return null;
  if (path === '/queue/approve-all') return String(operation.body?.project || '') || null;
  if (path === '/api/queue/pause') return String(operation.body?.project || operation.query.project || '') || null;
  if (path.startsWith('/config/project-field/')) return path.slice('/config/project-field/'.length);
  if (path.startsWith('/config/project/')) return path.slice('/config/project/'.length);
  if (/^\/api\/(?:queue\/(?:\d+|item\/\d+)|prompts\/\d+)/.test(path)) return operation.binding?.slug || null;
  const match = path.match(new RegExp(`^/(?:status|api/projects|projects|queue|prompt|completions|api/git|git|files|servers|context|api/context)/(${PROJECT})(?:/|$)`));
  return match?.[1] || null;
}

export function verifyWorkspaceRegistration(operation, { readRegistration, resolveQueueProject } = {}) {
  if (operation.method === 'GET' && !/^\/api\/prompts\/\d+\//.test(operation.path)) return null;
  const slug = projectSlugForOperation(operation);
  if (!slug) {
    if (/^\/api\/(?:queue\/(?:\d+|item\/\d+)|prompts\/\d+)/.test(operation.path)) {
      return failure(409, 'workspace_registration_required', 'The action requires a captured project registration.');
    }
    return null;
  }
  const binding = operation.binding;
  const current = readRegistration?.(slug);
  if (!binding || binding.slug !== slug || !current
    || binding.projectId !== current.projectId
    || binding.registrationId !== current.registrationId
    || Number(binding.registrationRevision) !== Number(current.registrationRevision)) {
    return failure(409, 'workspace_registration_conflict', 'The project registration changed on the selected node. Refresh its projects before acting.');
  }
  const rowId = operation.path.match(/^\/api\/(?:queue|prompts)\/(\d+)\//)?.[1]
    || operation.path.match(/^\/queue\/[^/]+\/(\d+)(?:\/|$)/)?.[1];
  if (rowId && resolveQueueProject?.(Number(rowId)) !== slug) {
    return failure(409, 'workspace_row_conflict', 'The queue row does not belong to the captured project.');
  }
  if (/^\/queue\/[^/]+\/bulk-(?:cancel|approve)$/.test(operation.path)
    && operation.body.ids.some((id) => resolveQueueProject?.(Number(id)) !== slug)) {
    return failure(409, 'workspace_row_conflict', 'The selected queue rows do not all belong to the captured project.');
  }
  return null;
}

export function createWorkspaceDelegationVerifier({
  readOwnership,
  readNodeId,
  readOauthSecret,
  now = () => Math.floor(Date.now() / 1000),
} = {}) {
  const usedJtis = new Map();
  return (originContext = {}) => {
    if (originContext.origin !== 'relay') return false;
    const token = /^Bearer\s+(.+)$/i.exec(String(originContext.forwardedCredential?.authorization || ''))?.[1];
    const ownership = readOwnership?.();
    const localNodeId = String(readNodeId?.() || '').toLowerCase();
    const sourceNodeId = String(originContext.sourceNodeId || '').toLowerCase();
    const secret = readOauthSecret?.();
    if (!token || !secret || !isStableNodeId(localNodeId) || !isStableNodeId(sourceNodeId)
      || !ownership?.accountId || ownership.nodeId !== localNodeId) return false;
    const current = now();
    let claims;
    try {
      claims = jwt.verify(token, secret, {
        algorithms: ['HS256'], issuer: 'orbit-node', audience: localNodeId, clockTolerance: 5,
        clockTimestamp: current,
      });
    } catch { return false; }
    for (const [jti, expiresAt] of usedJtis) if (expiresAt <= current) usedJtis.delete(jti);
    if (claims.scope !== 'workspace' || claims.cls !== 'operator'
      || claims.sub !== sourceNodeId || claims.act !== ownership.accountId
      || typeof claims.jti !== 'string' || !claims.jti
      || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)
      || claims.iat > current + 5 || claims.exp <= current - 5
      || claims.exp > current + 65 || claims.exp > claims.iat + 60
      || usedJtis.has(claims.jti)) return false;
    usedJtis.set(claims.jti, claims.exp);
    return true;
  };
}

export function createWorkspaceMcpDispatcher({ executeMcpTool, verifyDelegation, verifyRegistration, dispatchLocal, snapshot, journal }) {
  return async (name, args, options, originContext) => {
    if (name !== WORKSPACE_TOOL) return executeMcpTool(name, args, options, originContext);
    if (!verifyDelegation(originContext)) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure(403, 'workspace_authentication_failed', 'Node workspace authority is invalid.')) }] };
    }
    if (args?.kind === 'snapshot') {
      if (typeof snapshot !== 'function') return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure(501, 'workspace_snapshot_unavailable', 'Node snapshots are unavailable.')) }] };
      if (!validSnapshotPayload(args.payload)) return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure(400, 'workspace_snapshot_invalid', 'The snapshot request is invalid.')) }] };
      try {
        const body = await snapshot(args.payload || {});
        return { content: [{ type: 'text', text: JSON.stringify({ status: 200, body }) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure(409, error?.code || 'workspace_snapshot_failed', error?.message || 'Snapshot failed.')) }] };
      }
    }
    const operation = validateWorkspaceOperation(args);
    if (!operation) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure(501, 'workspace_operation_unsupported', 'This node workspace operation is unavailable.')) }] };
    }
    const conflict = verifyRegistration?.(operation);
    if (conflict) return { isError: true, content: [{ type: 'text', text: JSON.stringify(conflict) }] };
    try {
      let result;
      if (operation.method === 'GET') result = await dispatchLocal(operation, originContext);
      else {
        if (!journal || typeof journal.lookup !== 'function' || typeof journal.store !== 'function' || !journal.inFlight) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure(503, 'workspace_journal_unavailable', 'The node cannot safely record this action.')) }] };
        }
        const key = `workspace:${originContext.sourceNodeId}:${operation.idempotencyKey}`;
        const requestDigest = createHash('sha256').update(stableJson(operation)).digest('hex');
        const stored = journal?.lookup(key, requestDigest);
        if (stored) result = stored;
        else {
          const pending = journal?.inFlight.get(key);
          if (pending) {
            if (pending.requestDigest !== requestDigest) throw Object.assign(new Error('The action ID belongs to a different request.'), { code: 'idempotency_conflict' });
            result = await pending.promise;
          } else {
            const promise = Promise.resolve().then(() => dispatchLocal(operation, originContext))
              .then((value) => { journal?.store(key, requestDigest, value); return value; })
              .finally(() => journal?.inFlight.delete(key));
            journal?.inFlight.set(key, { requestDigest, promise, mutation: true });
            result = await promise;
          }
        }
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: result.status >= 400 };
    } catch (error) {
      const idempotencyConflict = error?.code === 'idempotency_conflict';
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure(idempotencyConflict ? 409 : 502, error?.code || 'workspace_operation_failed', error?.message || 'Node operation failed.')) }] };
    }
  };
}

function workspaceConfigProjection(config) {
  const projects = {};
  for (const [slug, project] of Object.entries(config?.projects || {})) {
    if (!new RegExp(`^${PROJECT}$`).test(slug) || !project || typeof project !== 'object') continue;
    projects[slug] = Object.fromEntries(
      ['path', 'name', 'color', 'status', 'group', 'progress', 'agent', 'claude_project_url']
        .filter((key) => project[key] != null).map((key) => [key, project[key]]),
    );
  }
  return { projects };
}

export function createLocalWorkspaceDispatcher({ port, fetchFn = fetch, readRegistration, verifyRegistration, readConfig, readLocalServers, swarmSettings, describeNode }) {
  return async (operation, originContext = null) => {
    const conflict = verifyRegistration?.(operation);
    if (conflict) return conflict;
    if (operation.path === SWARM_SETTINGS_PATH) {
      // Handled in process rather than over loopback HTTP so the requesting
      // node reaches the receiver's log with the change.
      const service = typeof swarmSettings === 'function' ? swarmSettings() : swarmSettings;
      if (!service) return failure(501, 'swarm_settings_unavailable', 'Swarm settings are unavailable on this node.');
      if (operation.method === 'GET') {
        return { status: 200, contentType: 'application/json', body: { capability: NODE_SWARM_SETTINGS_CAPABILITY, settings: service.read() } };
      }
      const remote = originContext?.origin === 'relay';
      const sourceNodeId = remote ? String(originContext.sourceNodeId || '').toLowerCase() || null : null;
      const result = await service.write(operation.body, {
        origin: remote ? 'remote' : 'local',
        sourceNodeId,
        sourceNodeLabel: sourceNodeId ? describeNode?.(sourceNodeId) || null : null,
      });
      return result.ok
        ? { status: 200, contentType: 'application/json', body: result }
        : failure(400, result.code, result.error);
    }
    if (operation.method === 'GET' && operation.path === '/config') {
      if (typeof readConfig !== 'function') return failure(501, 'workspace_config_unavailable', 'Node config projection is unavailable.');
      return { status: 200, body: workspaceConfigProjection(readConfig()) };
    }
    if (operation.method === 'GET' && (operation.path === '/servers' || new RegExp(`^/servers/${PROJECT}$`).test(operation.path))) {
      if (typeof readLocalServers !== 'function') return failure(501, 'workspace_servers_unavailable', 'Node server status is unavailable.');
      const slug = operation.path === '/servers' ? null : operation.path.slice('/servers/'.length);
      const body = await readLocalServers(slug);
      return body == null
        ? failure(404, 'workspace_project_missing', 'The project is not registered on this node.')
        : { status: 200, body };
    }
    const query = new URLSearchParams(Object.entries(operation.query).map(([key, value]) => [key, String(value)]));
    const url = `http://127.0.0.1:${port}${operation.path}${query.size ? `?${query}` : ''}`;
    const response = await fetchFn(url, {
      method: operation.method,
      headers: operation.body == null ? {} : { 'content-type': 'application/json' },
      body: operation.body == null ? undefined : JSON.stringify(operation.body),
      redirect: 'manual',
    });
    const raw = await boundedResponseText(response);
    if (raw == null) return failure(413, 'workspace_result_too_large', 'The node response exceeds the workspace transport limit.');
    const contentType = response.headers.get('content-type') || '';
    if (!/^application\/json(?:;|$)/i.test(contentType)) {
      if (!/^text\/(?:plain|markdown)(?:;|$)/i.test(contentType)) {
        return failure(502, 'workspace_result_invalid', 'The node operation returned an unsupported content type.');
      }
      return { status: response.status, contentType, body: raw };
    }
    let body;
    try { body = JSON.parse(raw); }
    catch { return failure(502, 'workspace_result_invalid', 'The node operation did not return JSON.'); }
    if (operation.path === '/projects' && Array.isArray(body?.projects)) {
      body.projects = body.projects.map((project) => ({
        ...project,
        workspaceRegistration: readRegistration?.(project.slug) || null,
      }));
    }
    return { status: response.status, contentType: 'application/json', body };
  };
}

function attributeWorkspaceRecords(operation, result, nodeId, nodeLabel) {
  if (!result || result.status >= 400 || operation?.method !== 'GET') return result;
  const path = operation.path;
  const records = path === '/status' || /^\/status\//.test(path) || /^\/queue\//.test(path)
    ? (Array.isArray(result.body) ? result.body : null)
    : /^\/completions\//.test(path) && Array.isArray(result.body?.entries) ? result.body.entries : null;
  if (!records) return result;
  const annotate = (record) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
    return {
      ...record,
      workspaceNodeId: nodeId,
      workspaceNodeLabel: nodeLabel || null,
      executionNodeId: record.executionNodeId || record.executingNodeId || nodeId,
      executionNodeLabel: record.executionNodeLabel || record.executingNodeLabel || nodeLabel || null,
    };
  };
  const body = Array.isArray(result.body)
    ? records.map(annotate)
    : { ...result.body, entries: records.map(annotate) };
  return { ...result, body };
}

export function mountWorkspaceNodeRoutes(app, {
  requireLocalhost,
  localNodeId,
  listNodes,
  mintDelegation,
  requestRemoteMcpTool,
  dispatchLocal,
  snapshot,
  authorizeController,
  localNodeLabel,
} = {}) {
  app.use('/api/workspace-nodes/v1/:nodeId', requireLocalhost, express.json({ limit: '256kb' }), async (req, res) => {
    const target = String(req.params.nodeId || '').toLowerCase();
    const snapshotRequested = req.method === 'GET' && req.path === '/api/workspace/snapshot';
    const snapshotPayload = snapshotRequested ? {
      project: req.query.project,
      queueRowId: req.query.queueRowId == null ? null : Number(req.query.queueRowId),
      afterSeq: req.query.afterSeq == null ? null : Number(req.query.afterSeq),
      instanceId: req.query.instanceId || null,
      logOffset: req.query.logOffset == null ? null : Number(req.query.logOffset),
      logId: req.query.logId || null,
      diaryRunId: req.query.diaryRunId || null,
      diaryOffset: req.query.diaryOffset == null ? null : Number(req.query.diaryOffset),
      diaryId: req.query.diaryId || null,
      diaryRevision: req.query.diaryRevision == null ? null : Number(req.query.diaryRevision),
      includeDiaries: req.query.includeDiaries === '1',
    } : null;
    const snapshotValid = snapshotRequested && validSnapshotPayload(snapshotPayload);
    const operation = snapshotRequested ? null : validateWorkspaceOperation({
      method: req.method, path: req.path, query: req.query, body: req.body,
      binding: req.headers['x-orbit-workspace-project-id'] ? {
        slug: req.headers['x-orbit-workspace-project-slug']
          || projectSlugForOperation({ path: req.path, query: req.query, body: req.body, binding: null }),
        projectId: req.headers['x-orbit-workspace-project-id'],
        registrationId: req.headers['x-orbit-workspace-registration-id'],
        registrationRevision: Number(req.headers['x-orbit-workspace-registration-revision']),
      } : null,
      idempotencyKey: req.headers['x-orbit-workspace-idempotency-key'] || null,
    });
    if (!isStableNodeId(target)) return res.status(400).json(failure(400, 'workspace_node_invalid', 'A stable node ID is required.').body);
    const swarmRequested = req.path === SWARM_SETTINGS_PATH;
    if (swarmRequested && req.method === 'PUT' && !operation) {
      const checked = validateSwarmSettingsPatch(req.body);
      if (!checked.ok) return res.status(400).json(failure(400, checked.code, checked.error).body);
    }
    if (!operation && !snapshotValid) return res.status(501).json(failure(501, 'workspace_operation_unsupported', 'This node workspace operation is unavailable.').body);
    const local = String(localNodeId?.() || '').toLowerCase();
    const node = (listNodes?.() || []).find((entry) => String(entry.nodeId || entry.node_id || '').toLowerCase() === target);
    if (target !== local && !node) return res.status(404).json(failure(404, 'workspace_node_missing', 'The selected node is unavailable.').body);
    if (swarmRequested && target !== local && node.online === false) {
      return res.status(503).json(failure(503, 'workspace_node_offline', 'The selected node is offline.').body);
    }
    if (swarmRequested && target !== local && !node.capabilities?.includes(NODE_SWARM_SETTINGS_CAPABILITY)) {
      return res.status(409).json(failure(409, 'swarm_settings_needs_update', 'This machine runs an Orbit version without swarm settings. Update Orbit there first.').body);
    }
    if (target !== local && !node.capabilities?.includes(NODE_WORKSPACE_CAPABILITY)) {
      return res.status(409).json(failure(409, 'workspace_node_incompatible', 'The selected node does not support workspace operations.').body);
    }
    try {
      if (await authorizeController?.(req, target, operation || { kind: 'snapshot', payload: snapshotPayload }) !== true) {
        return res.status(403).json(failure(403, 'workspace_controller_forbidden', 'Authenticated desktop operator authority is required.').body);
      }
      let result;
      if (target === local) result = snapshotRequested
        ? { status: 200, body: await snapshot(snapshotPayload) }
        : await dispatchLocal(operation);
      else {
        const credential = mintDelegation(target);
        if (!credential) return res.status(403).json(failure(403, 'workspace_authentication_failed', 'The controller cannot authenticate this node operation.').body);
        const response = await requestRemoteMcpTool(target, WORKSPACE_TOOL,
          snapshotRequested ? { kind: 'snapshot', payload: snapshotPayload } : operation,
          { headers: credential });
        const text = response?.content?.find((item) => item?.type === 'text')?.text;
        result = JSON.parse(text || 'null');
        if (!result || !Number.isInteger(result.status) || !('body' in result)) throw new Error('The remote node returned an invalid workspace result.');
      }
      result = attributeWorkspaceRecords(operation, result, target,
        target === local ? localNodeLabel?.() : node?.displayName || node?.nodeName || node?.name || null);
      if (result.contentType && !/^application\/json(?:;|$)/i.test(result.contentType)) {
        res.status(result.status).type(result.contentType).send(result.body);
      } else res.status(result.status).json(result.body);
    } catch (error) {
      const code = error?.code === 'RELAY_UNAVAILABLE' || error?.code === 'NODE_TIMEOUT' ? 'workspace_node_offline' : 'workspace_operation_failed';
      res.status(502).json(failure(502, code, error?.message || 'The selected node did not complete the operation.').body);
    }
  });
}

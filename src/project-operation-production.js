import { assertNoRetiredProvisionalNumberOverride } from './prompt-number-options.js';
import { validatePromptHeader } from './prompt-contract.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { basename, dirname } from 'node:path';

import { loadConfig, mutateConfig } from './config.js';
import {
  assignAndEnqueue,
  getById as getQueueById,
  markCancelledByUser,
  parseDependsOn,
  waitForPromptNumberBlockForAllocation,
} from './queue.js';
import {
  getServerLogs,
  getServerStatuses,
  restartServer,
  startServer,
  stopServer,
} from './servers.js';
import { createProjectCommandConfigurationService } from './project-command-configuration.js';
import {
  cancelReleaseBuild,
  getBuild as getReleaseBuild,
  startReleaseBuild,
} from './modules/build-runner.js';
import {
  readReleaseConfig,
} from './modules/release-config.js';
import { isVaultInitialized, listSecrets } from './vault.js';
import { redact } from './redact.js';
import { isWslNodeMode } from './runtime-mode.js';
import { readCompletionAgentLogFile } from './completion-agent-log.js';
import { managedServerEndpointAuthority } from './managed-server-endpoint-authority.js';
import {
  waitForProjectOperationAgentRegistration,
} from './project-operation-agent-registration.js';

const MAX_TEXT = 256 * 1024;
const SECRET_MATERIAL = /(?:Bearer\s+[A-Za-z0-9\-._~+/]+=*|sk-[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/i;
const SENSITIVE_FILE = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.pypirc|credentials(?:\.json)?|id_[^/]+|[^/]+\.(?:pem|key|p12|pfx|keystore))$/i;

function boundedText(value, cursor = 0, limit = 64 * 1024) {
  const text = String(value || '');
  const start = Math.max(0, Number(cursor) || 0);
  const size = Math.max(1, Math.min(Number(limit) || 64 * 1024, MAX_TEXT));
  return {
    output: redact(text.slice(start, start + size)),
    cursor: Math.min(text.length, start + size),
    complete: start + size >= text.length,
  };
}

function queueRow(authority, resourceId) {
  const id = Number(String(resourceId || '').replace(/^queue_/, ''));
  const row = Number.isSafeInteger(id) ? getQueueById(id) : null;
  return row?.project === authority.slug ? row : null;
}

function operationGeneration(slug, family, key = 'default') {
  const project = loadConfig().projects?.[slug];
  return Math.max(1, Number(project?.projectOperationGenerations?.[family]?.[key]) || 1);
}

function advanceGeneration(config, slug, family, key = 'default') {
  let generation = 1;
  const updated = mutateConfig((draft) => {
    const project = draft.projects?.[slug];
    if (!project) throw Object.assign(new Error('The authority project is no longer registered.'), { code: 'project_unregistered' });
    project.projectOperationGenerations ||= {};
    project.projectOperationGenerations[family] ||= {};
    generation = Math.max(1, Number(project.projectOperationGenerations[family][key]) || 1) + 1;
    project.projectOperationGenerations[family][key] = generation;
    return draft;
  });
  if (updated?.projects?.[slug]) config.projects[slug] = updated.projects[slug];
  return generation;
}

function fileIdentity(authority, relativePath, safePath) {
  const absolutePath = safePath(authority.canonicalPath, relativePath);
  try {
    const stat = statSync(absolutePath);
    if (!stat.isFile()) return { absolutePath, exists: false, digest: null, generation: null };
    const content = readFileSync(absolutePath);
    return {
      absolutePath,
      exists: true,
      digest: createHash('sha256').update(content).digest('hex'),
      generation: `${stat.size}:${Math.trunc(stat.mtimeMs)}`,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { absolutePath, exists: false, digest: null, generation: null };
    throw error;
  }
}

function sanitizeBuild(row) {
  if (!row) return null;
  let artifacts = [];
  try {
    const parsed = typeof row.artifact_manifest === 'string' ? JSON.parse(row.artifact_manifest) : row.artifact_manifest;
    const values = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.artifacts) ? parsed.artifacts : []);
    artifacts = values.slice(0, 100).map((entry) => ({
      name: basename(String(entry?.name || entry?.path || entry || '')).slice(0, 255),
      size: Number(entry?.size) || null,
      digest: entry?.digest || entry?.sha256 || null,
    }));
  } catch { /* omit malformed legacy manifests */ }
  return {
    resourceId: `release_${row.id}`,
    status: row.status,
    targetId: row.target || null,
    platform: row.platform || null,
    kind: row.kind || null,
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
    artifacts,
    verifyResult: row.verify_result ? String(row.verify_result).slice(0, 8_192) : null,
    error: row.error ? String(row.error).slice(0, 2_048) : null,
  };
}

export function createOrbitProjectOperationDependencies({
  config,
  activeCodeProcesses,
  safePath,
  gitExec,
  findServerConfig,
  spawnAgent,
  terminateVerifiedRunner = async () => ({ ok: false, reason: 'verified-termination-authority-unavailable' }),
  queueUpdateStatus,
  getDb,
  getLocalNodeName,
  prepareReleaseVersion = null,
  log,
}) {
  const agents = new Map();
  const ptys = new Map();
  const commandConfiguration = createProjectCommandConfigurationService({ liveConfig: config });

  const findAgent = (authority, resourceId) => {
    const resource = agents.get(String(resourceId || ''));
    const entry = resource?.sessionId ? activeCodeProcesses.get(resource.sessionId) : null;
    return entry?.slug === authority.slug ? { ...resource, entry } : null;
  };
  const findPty = (authority, resourceId) => {
    const resource = ptys.get(String(resourceId || ''));
    const found = resource?.agentResourceId ? findAgent(authority, resource.agentResourceId) : null;
    return found ? { ...found, ...resource } : null;
  };
  const safeSettingsKey = (key) => /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(String(key || ''))
    && !/(?:path|authority|slug|command|secret|token|password|credential|server)/i.test(String(key));

  return {
    routing: {
      hasActiveWork: ({ slug }) => {
        if ([...activeCodeProcesses.values()].some((entry) => (
          entry?.slug === slug && entry?.exitCode == null
        ))) return true;
        try {
          if (getServerStatuses(slug).some((entry) => (
            entry.endpoint && ['running', 'starting', 'stopping'].includes(entry.status)
          ))) return true;
        } catch {
          // A missing server configuration cannot establish active endpoint work.
        }
        try {
          const row = getDb().prepare(
            "SELECT 1 AS active FROM builds WHERE project = ? AND status = 'running' LIMIT 1",
          ).get(slug);
          if (row?.active) return true;
        } catch {
          // A missing build table means there is no durable release transition to fence.
        }
        return false;
      },
    },
    queue: {
      assign: async (...args) => {
        const options = args[5] && typeof args[5] === 'object' ? args[5] : {};
        const header = validatePromptHeader(args[1]);
        if (!header.valid) throw Object.assign(new Error(header.error), { code: 'INVALID_PROMPT_HEADER' });
        parseDependsOn(args[1]);
        assertNoRetiredProvisionalNumberOverride(options);
        const promptNumberAssignment = await waitForPromptNumberBlockForAllocation(args[0]);
        args[5] = { ...options, promptNumberAssignment };
        return assignAndEnqueue(...args);
      },
      get: getQueueById,
      output: async (authority, payload) => {
        const row = queueRow(authority, payload.resourceId);
        if (!row) return { status: 'failed', code: 'queue_not_found', message: 'The authority queue resource was not found.' };
        const entry = [...activeCodeProcesses.values()].find((candidate) => candidate?.queueRowId === row.id && candidate?.slug === authority.slug);
        let output = '';
        if (entry?._child?._ptyScrollback) output = entry._child._ptyScrollback({ includeCapturedReport: true });
        else if (entry?.logPath && existsSync(entry.logPath)) output = readCompletionAgentLogFile(entry.logPath, { preferClean: true }).buffer.toString('utf8');
        const bounded = boundedText(output, payload.cursor, payload.limit);
        return {
          resource: { type: 'queue', id: `queue_${row.id}`, generation: 1 },
          outputCursor: bounded.cursor,
          data: { output: bounded.output, complete: bounded.complete, status: row.status },
        };
      },
      cancel: async (authority, payload) => {
        const row = queueRow(authority, payload.resourceId);
        if (!row) return { status: 'failed', code: 'queue_not_found', message: 'The authority queue resource was not found.' };
        if (payload.expectedGeneration != null && payload.expectedGeneration !== 1) {
          return { status: 'failed', code: 'generation_conflict', message: 'The authority queue resource changed.' };
        }
        const entry = [...activeCodeProcesses.values()].find((candidate) => candidate?.queueRowId === row.id && candidate?.slug === authority.slug);
        if (entry?._child) {
          const termination = await terminateVerifiedRunner(entry, `project-operation queue ${row.id}`, 'project-operation-cancel');
          if (!termination.ok) return { status: 'failed', code: 'termination_refused', message: termination.reason };
        }
        markCancelledByUser(row.id);
        queueUpdateStatus(row.id, 'cancelled', 'Cancelled by the authority controller.');
        return { resource: { type: 'queue', id: `queue_${row.id}`, generation: 2 }, data: { status: 'cancelled' } };
      },
      reconcile: async (authority, payload) => {
        const row = queueRow(authority, payload.resourceId);
        if (!row) return { status: 'failed', code: 'queue_not_found', message: 'The authority queue resource was not found.' };
        return {
          resource: { type: 'queue', id: `queue_${row.id}`, generation: 1 },
          data: { status: row.status, promptNumber: row.prompt_number },
        };
      },
    },
    git: {
      head: async (authority) => String((await gitExec(authority.canonicalPath, ['rev-parse', 'HEAD'])).stdout || '').trim(),
      read: async (authority, payload) => {
        const limit = Math.max(1, Math.min(Number(payload.limit) || 100, 500));
        const actions = {
          head: ['rev-parse', 'HEAD'],
          status: ['status', '--porcelain=v1', '--branch'],
          log: ['log', `-${limit}`, '--format=%H%x09%an%x09%aI%x09%s'],
          branches: ['branch', '--format=%(refname:short)%09%(objectname)%09%(upstream:short)'],
          diff: ['diff', '--no-ext-diff', '--', payload.relativePath || '.'],
        };
        const args = actions[payload.action];
        if (!args) return { status: 'failed', code: 'protocol_incompatible', message: 'The Git read action is unsupported.' };
        const result = await gitExec(authority.canonicalPath, args, { maxBuffer: 1024 * 1024 });
        const bounded = boundedText(result.stdout, payload.cursor, 512 * 1024);
        return { outputCursor: bounded.cursor, data: { output: bounded.output, complete: bounded.complete } };
      },
      mutate: async (authority, payload) => {
        const paths = Array.isArray(payload.relativePaths) && payload.relativePaths.length
          ? payload.relativePaths.map(String)
          : ['.'];
        const actions = {
          fetch: ['fetch', '--prune', 'origin'],
          pull: ['pull', '--ff-only'],
          push: ['push'],
          checkout: ['checkout', String(payload.target || '')],
          'create-branch': ['checkout', '-b', String(payload.target || '')],
          stage: ['add', '--', ...paths],
          unstage: ['reset', 'HEAD', '--', ...paths],
          commit: ['commit', '-m', String(payload.message || '')],
        };
        const args = actions[payload.action];
        if (!args || args.some((entry) => entry === '')) {
          return { status: 'failed', code: 'protocol_incompatible', message: 'The Git mutation action is unsupported or incomplete.' };
        }
        const result = await gitExec(authority.canonicalPath, args, { maxBuffer: 1024 * 1024 });
        const head = String((await gitExec(authority.canonicalPath, ['rev-parse', 'HEAD'])).stdout || '').trim();
        return { data: { head, output: String(result.stdout || '').slice(0, MAX_TEXT) } };
      },
    },
    file: {
      identity: async (authority, relativePath) => fileIdentity(authority, relativePath, safePath),
      read: async (authority, payload) => {
        if (SENSITIVE_FILE.test(String(payload.relativePath || '').replace(/\\/g, '/'))) {
          return { status: 'failed', code: 'secret_unavailable', message: 'Secret-bearing files cannot cross the project operation boundary.' };
        }
        const identity = fileIdentity(authority, payload.relativePath, safePath);
        if (!identity.exists) return { status: 'failed', code: 'file_not_found', message: 'The authority file was not found.' };
        if (payload.expectedDigest && payload.expectedDigest !== identity.digest) {
          return { status: 'failed', code: 'file_revision_conflict', message: 'The file digest changed on the authority.' };
        }
        const content = readFileSync(identity.absolutePath);
        const maxBytes = Math.max(1, Math.min(Number(payload.maxBytes) || MAX_TEXT, 512 * 1024));
        const cursor = Math.max(0, Number(payload.cursor) || 0);
        const chunk = content.subarray(cursor, cursor + maxBytes);
        let safeChunk;
        try { safeChunk = Buffer.from(redact(new TextDecoder('utf-8', { fatal: true }).decode(chunk)), 'utf8'); }
        catch { return { status: 'failed', code: 'protocol_incompatible', message: 'Only bounded text files can cross the project operation boundary.' }; }
        return {
          outputCursor: cursor + chunk.length,
          data: {
            content: safeChunk.toString('base64'),
            encoding: 'base64',
            digest: identity.digest,
            generation: identity.generation,
            complete: cursor + chunk.length >= content.length,
          },
        };
      },
      write: async (authority, payload) => {
        if (SENSITIVE_FILE.test(String(payload.relativePath || '').replace(/\\/g, '/'))) {
          return { status: 'failed', code: 'secret_unavailable', message: 'Secret-bearing files cannot cross the project operation boundary.' };
        }
        const absolutePath = safePath(authority.canonicalPath, payload.relativePath);
        const content = payload.encoding === 'base64'
          ? Buffer.from(String(payload.content || ''), 'base64')
          : Buffer.from(String(payload.content ?? ''), 'utf8');
        if (SECRET_MATERIAL.test(content.toString('utf8'))) {
          return { status: 'failed', code: 'secret_unavailable', message: 'Secret material cannot cross the project operation boundary.' };
        }
        if (content.length > 512 * 1024) return { status: 'failed', code: 'result_too_large', message: 'The file write exceeds its bound.' };
        await fs.mkdir(dirname(absolutePath), { recursive: true });
        const tempPath = `${absolutePath}.orbit-operation-${randomUUID()}`;
        try {
          await fs.writeFile(tempPath, content, { flag: 'wx' });
          const latest = fileIdentity(authority, payload.relativePath, safePath);
          if ((payload.expectedDigest != null && latest.digest !== payload.expectedDigest)
            || (payload.expectedGeneration != null && latest.generation !== payload.expectedGeneration)) {
            return { status: 'failed', code: 'file_revision_conflict', message: 'The file changed while the authority prepared the write.' };
          }
          await fs.rename(tempPath, absolutePath);
        } finally {
          await fs.rm(tempPath, { force: true }).catch(() => {});
        }
        const identity = fileIdentity(authority, payload.relativePath, safePath);
        return { data: { digest: identity.digest, generation: identity.generation } };
      },
      delete: async (authority, payload, current) => {
        if (SENSITIVE_FILE.test(String(payload.relativePath || '').replace(/\\/g, '/'))) {
          return { status: 'failed', code: 'secret_unavailable', message: 'Secret-bearing files cannot cross the project operation boundary.' };
        }
        if (!current.exists) return { status: 'failed', code: 'file_not_found', message: 'The authority file was not found.' };
        const latest = fileIdentity(authority, payload.relativePath, safePath);
        if (latest.digest !== current.digest || latest.generation !== current.generation) {
          return { status: 'failed', code: 'file_revision_conflict', message: 'The file changed while the authority prepared the delete.' };
        }
        await fs.unlink(current.absolutePath);
        return { data: { deleted: true } };
      },
    },
    watch: {
      resnapshot: async (authority, payload) => {
        const limit = Math.max(1, Math.min(Number(payload.maxEntries) || 500, 2_000));
        const result = await gitExec(authority.canonicalPath, ['ls-files', '-z'], { maxBuffer: 2 * 1024 * 1024 });
        const all = String(result.stdout || '').split('\0').filter(Boolean);
        return { entries: all.slice(0, limit), truncated: all.length > limit };
      },
    },
    agent: {
      start: async (authority, payload) => {
        const row = queueRow(authority, payload.queueResourceId);
        if (!row) return { status: 'failed', code: 'queue_not_found', message: 'The authority queue resource was not found.' };
        await spawnAgent(authority.slug, 'project-operation', row.id);
        const session = await waitForProjectOperationAgentRegistration(activeCodeProcesses, {
          queueRowId: row.id,
          slug: authority.slug,
        });
        if (!session) return { status: 'interrupted', code: 'operation_interrupted', message: 'The authority agent did not create a resource.', retryable: true };
        const resourceId = `agent_${randomUUID()}`;
        agents.set(resourceId, { sessionId: session[0], generation: 1 });
        return { resource: { type: 'agent', id: resourceId, generation: 1 }, data: { status: 'running' } };
      },
      status: async (authority, payload) => {
        const found = findAgent(authority, payload.resourceId);
        if (!found) return { status: 'interrupted', code: 'operation_interrupted', message: 'The authority agent resource is unavailable.' };
        return {
          resource: { type: 'agent', id: payload.resourceId, generation: found.generation },
          data: { status: found.entry.exitCode == null ? 'running' : 'completed', exitCode: found.entry.exitCode },
        };
      },
      cancel: async (authority, payload) => {
        const found = findAgent(authority, payload.resourceId);
        if (!found) return { status: 'interrupted', code: 'operation_interrupted', message: 'The authority agent resource is unavailable.' };
        if (payload.expectedGeneration !== found.generation) return { status: 'failed', code: 'generation_conflict', message: 'The authority agent resource changed.' };
        const termination = await terminateVerifiedRunner(found.entry, 'project-operation agent', 'project-operation-cancel');
        if (!termination.ok) return { status: 'failed', code: 'termination_refused', message: termination.reason };
        if (found.entry.queueRowId) queueUpdateStatus(found.entry.queueRowId, 'cancelled', 'Cancelled by the authority controller.');
        found.generation += 1;
        agents.set(payload.resourceId, { sessionId: found.sessionId, generation: found.generation });
        return { resource: { type: 'agent', id: payload.resourceId, generation: found.generation }, data: { status: 'cancelled' } };
      },
    },
    pty: {
      create: async (authority, payload) => {
        const found = findAgent(authority, payload.agentResourceId);
        if (!found?.entry?._child?._ptyMode) return { status: 'failed', code: 'pty_unavailable', message: 'The authority agent has no PTY resource.' };
        found.entry._child._ptyResize?.(Number(payload.cols) || 120, Number(payload.rows) || 40);
        const resourceId = `pty_${randomUUID()}`;
        ptys.set(resourceId, { agentResourceId: payload.agentResourceId, generation: 1 });
        return { resource: { type: 'pty', id: resourceId, generation: 1 }, outputCursor: 0 };
      },
      input: async (authority, payload) => {
        const found = findPty(authority, payload.resourceId);
        if (!found?.entry?._child?._ptyChild?.write) return { status: 'interrupted', code: 'operation_interrupted', message: 'The authority PTY resource is unavailable.' };
        if (payload.expectedGeneration !== found.generation) return { status: 'failed', code: 'generation_conflict', message: 'The authority PTY resource changed.' };
        found.entry._child._ptyChild.write(String(payload.input || '').slice(0, 64 * 1024));
        found.generation += 1;
        ptys.set(payload.resourceId, { agentResourceId: found.agentResourceId, generation: found.generation });
        return { resource: { type: 'pty', id: payload.resourceId, generation: found.generation } };
      },
      resize: async (authority, payload) => {
        const found = findPty(authority, payload.resourceId);
        if (!found?.entry?._child?._ptyResize) return { status: 'interrupted', code: 'operation_interrupted', message: 'The authority PTY resource is unavailable.' };
        if (payload.expectedGeneration !== found.generation) return { status: 'failed', code: 'generation_conflict', message: 'The authority PTY resource changed.' };
        found.entry._child._ptyResize(Number(payload.cols), Number(payload.rows));
        found.generation += 1;
        ptys.set(payload.resourceId, { agentResourceId: found.agentResourceId, generation: found.generation });
        return { resource: { type: 'pty', id: payload.resourceId, generation: found.generation } };
      },
      output: async (authority, payload) => {
        const found = findPty(authority, payload.resourceId);
        if (!found?.entry?._child?._ptyScrollback) return { status: 'interrupted', code: 'operation_interrupted', message: 'The authority PTY resource is unavailable.' };
        const bounded = boundedText(found.entry._child._ptyScrollback(), payload.cursor, payload.limit);
        return {
          resource: { type: 'pty', id: payload.resourceId, generation: found.generation },
          outputCursor: bounded.cursor,
          data: { output: bounded.output, complete: bounded.complete },
        };
      },
      close: async (authority, payload) => {
        const found = findPty(authority, payload.resourceId);
        if (!found) return { status: 'interrupted', code: 'operation_interrupted', message: 'The authority PTY resource is unavailable.' };
        if (payload.expectedGeneration !== found.generation) return { status: 'failed', code: 'generation_conflict', message: 'The authority PTY resource changed.' };
        ptys.delete(payload.resourceId);
        return { resource: { type: 'pty', id: payload.resourceId, generation: found.generation + 1 }, data: { status: 'closed' } };
      },
    },
    server: {
      start: async (authority, payload) => {
        const generation = operationGeneration(authority.slug, 'servers', payload.serverName);
        if (generation !== payload.expectedGeneration) return { status: 'failed', code: 'generation_conflict', message: 'The managed server changed on the authority.' };
        const entry = findServerConfig(authority.slug, payload.serverName);
        if (!entry) return { status: 'failed', code: 'server_not_found', message: 'The managed server is not registered.' };
        const endpointAuthority = isWslNodeMode() ? {
          authenticated: true,
          authorityNodeId: authority.authorityNodeId,
          nodeLanEnabled: entry.nodeLan === true || entry.endpoint?.nodeLan === true,
          request: {
            protocol: payload.protocol || entry.protocol || 'http',
            authorityPort: payload.authorityPort ?? entry.port ?? null,
            bindClass: payload.bindClass || entry.bindClass || 'loopback',
          },
        } : null;
        const started = await startServer(authority.slug, payload.serverName, {
          ...entry,
          _authorityProjectRoot: authority.canonicalPath,
          ...(endpointAuthority ? { _endpointAuthority: endpointAuthority } : {}),
        });
        if (!started?.ok) {
          return {
            status: 'failed',
            code: started?.code || 'server_start_failed',
            message: String(started?.error || 'The managed server did not start on the authority.').slice(0, 2_048),
            data: started?.authorityPort ? { authorityPort: started.authorityPort } : undefined,
          };
        }
        const nextGeneration = advanceGeneration(config, authority.slug, 'servers', payload.serverName);
        return {
          resource: { type: 'server', id: payload.serverName, generation: nextGeneration },
          data: { status: 'running', endpoint: started.endpoint || null },
        };
      },
      stop: async (authority, payload) => {
        const generation = operationGeneration(authority.slug, 'servers', payload.serverName);
        if (generation !== payload.expectedGeneration) return { status: 'failed', code: 'generation_conflict', message: 'The managed server changed on the authority.' };
        const authenticatedCaller = authority.requesterNodeId || authority.authorityNodeId;
        if (payload.callerNodeId && payload.callerNodeId !== authenticatedCaller) {
          return { status: 'failed', code: 'authentication_failed', message: 'The stop caller does not match the authenticated routing peer.' };
        }
        const stopped = stopServer(authority.slug, payload.serverName, isWslNodeMode() ? {
          authenticated: true,
          serverId: payload.serverId,
          executionId: payload.executionId,
          processStartIdentity: payload.processStartIdentity,
          expectedEndpointGeneration: payload.expectedEndpointGeneration,
          idempotencyKey: payload.idempotencyKey,
          callerNodeId: authenticatedCaller,
        } : null);
        if (!stopped?.ok) {
          return {
            status: 'failed',
            code: stopped?.code || 'server_stop_failed',
            message: String(stopped?.error || 'The managed server did not stop on the authority.').slice(0, 2_048),
          };
        }
        const nextGeneration = advanceGeneration(config, authority.slug, 'servers', payload.serverName);
        return {
          resource: { type: 'server', id: payload.serverName, generation: nextGeneration },
          data: { status: 'stopped', endpoint: stopped.endpoint || null, terminal: stopped.terminal || null },
        };
      },
      restart: async (authority, payload) => {
        const generation = operationGeneration(authority.slug, 'servers', payload.serverName);
        if (generation !== payload.expectedGeneration) return { status: 'failed', code: 'generation_conflict', message: 'The managed server changed on the authority.' };
        const entry = findServerConfig(authority.slug, payload.serverName);
        if (!entry) return { status: 'failed', code: 'server_not_found', message: 'The managed server is not registered.' };
        const authenticatedCaller = authority.requesterNodeId || authority.authorityNodeId;
        if (payload.callerNodeId && payload.callerNodeId !== authenticatedCaller) {
          return { status: 'failed', code: 'authentication_failed', message: 'The restart caller does not match the authenticated routing peer.' };
        }
        const endpointAuthority = isWslNodeMode() ? {
          authenticated: true,
          authorityNodeId: authority.authorityNodeId,
          nodeLanEnabled: entry.nodeLan === true || entry.endpoint?.nodeLan === true,
          request: {
            protocol: payload.protocol || entry.protocol || 'http',
            authorityPort: payload.authorityPort ?? entry.port ?? null,
            bindClass: payload.bindClass || entry.bindClass || 'loopback',
          },
        } : null;
        const restarted = await restartServer(authority.slug, payload.serverName, {
          ...entry,
          _authorityProjectRoot: authority.canonicalPath,
          ...(endpointAuthority ? { _endpointAuthority: endpointAuthority } : {}),
        }, isWslNodeMode() ? {
          authenticated: true,
          serverId: payload.serverId,
          executionId: payload.executionId,
          processStartIdentity: payload.processStartIdentity,
          expectedEndpointGeneration: payload.expectedEndpointGeneration,
          idempotencyKey: payload.idempotencyKey,
          callerNodeId: authenticatedCaller,
        } : null);
        if (!restarted?.ok) {
          return {
            status: 'failed',
            code: restarted?.code || 'server_restart_failed',
            message: String(restarted?.error || 'The managed server did not restart on the authority.').slice(0, 2_048),
          };
        }
        const nextGeneration = advanceGeneration(config, authority.slug, 'servers', payload.serverName);
        return {
          resource: { type: 'server', id: payload.serverName, generation: nextGeneration },
          data: { status: 'running', endpoint: restarted.endpoint || null },
        };
      },
      status: async (authority, payload) => {
        const servers = getServerStatuses(authority.slug)
            .filter((entry) => !payload.serverName || entry.name === payload.serverName)
            .map((entry) => ({
              name: entry.name,
              status: entry.status,
              ...(entry.endpoint ? { endpoint: entry.endpoint } : { port: Number(entry.port) || null }),
              uptime: Number(entry.uptime) || null,
              lastError: entry.lastError ? String(entry.lastError).slice(0, 2_048) : null,
              failure: entry.endpointFailure || null,
            }));
        if (payload.expectedEndpointGeneration != null
            && servers.some((entry) => entry.endpoint?.endpointGeneration !== payload.expectedEndpointGeneration)) {
          return { status: 'failed', code: 'generation_conflict', message: 'The managed-server endpoint generation changed.' };
        }
        if (payload.reachabilityNonce != null) {
          if (!isWslNodeMode() || !payload.serverName) {
            return { status: 'failed', code: 'capability_unsupported', message: 'Authenticated endpoint reachability is unavailable on this authority.' };
          }
          try {
            const reachability = await managedServerEndpointAuthority.authorizeReachability(
              authority.slug,
              payload.serverName,
              payload,
            );
            return { data: { servers, reachability } };
          } catch (error) {
            return {
              status: error?.code === 'node_offline' ? 'offline' : 'failed',
              code: error?.code || 'server_unreachable',
              message: String(error?.message || 'The managed endpoint could not be reached on its authority.').slice(0, 2_048),
            };
          }
        }
        return { data: { servers } };
      },
      logs: async (authority, payload) => {
        const logs = getServerLogs(authority.slug, payload.serverName, Math.max(1, Math.min(Number(payload.limit) || 100, 500)));
        const bounded = boundedText(
          typeof logs === 'string' ? logs : (Array.isArray(logs) ? logs.join('\n') : logs?.logs),
          payload.cursor,
        );
        return { outputCursor: bounded.cursor, data: { output: bounded.output, complete: bounded.complete } };
      },
    },
    release: {
      start: async (authority, payload) => {
        const generation = operationGeneration(authority.slug, 'releases', payload.targetId);
        if (generation !== payload.expectedGeneration) return { status: 'failed', code: 'generation_conflict', message: 'The release configuration changed on the authority.' };
        const releaseState = readReleaseConfig(authority.canonicalPath, {
          projectSlug: authority.slug,
          projectMeta: authority.project,
        });
        if (!releaseState?.enabled || !releaseState.config) {
          return {
            status: 'failed',
            code: 'release_failed',
            message: releaseState?.message || 'Release config is missing or invalid.',
          };
        }
        const result = startReleaseBuild({
          project: authority.slug,
          projectRoot: authority.canonicalPath,
          projectConfig: authority.project,
          target: payload.targetId,
          uploadIntent: payload.uploadIntent,
          config: releaseState.config,
          db: getDb(),
          node: getLocalNodeName(),
          log,
          snapshotBuild: true,
          requestedVersion: payload.version,
          prepareVersion: prepareReleaseVersion,
        });
        if (!result.ok) return { status: 'failed', code: result.code || 'release_failed', message: result.error || 'The release build could not start.' };
        return {
          resource: { type: 'release', id: `release_${result.buildId}`, generation },
          data: {
            status: result.status || 'preparing',
            statusMessage: result.statusMessage || 'Preparing a copy of your current project.',
            snapshotDigest: result.snapshotDigest || null,
          },
        };
      },
      cancel: async (authority, payload) => {
        const id = String(payload.resourceId || '').replace(/^release_/, '');
        const row = getReleaseBuild(id, { db: getDb() });
        if (!row || row.project !== authority.slug) return { status: 'failed', code: 'release_not_found', message: 'The authority release resource was not found.' };
        const generation = operationGeneration(authority.slug, 'releaseResources', payload.resourceId);
        if (generation !== payload.expectedGeneration) return { status: 'failed', code: 'generation_conflict', message: 'The authority release resource changed.' };
        const result = await cancelReleaseBuild(id, { db: getDb(), log });
        if (result?.ok === false) return { status: 'failed', code: result.code || 'release_failed', message: result.error || 'The release build could not be cancelled.' };
        const nextGeneration = advanceGeneration(config, authority.slug, 'releaseResources', payload.resourceId);
        return { resource: { type: 'release', id: payload.resourceId, generation: nextGeneration }, data: { status: 'cancelled' } };
      },
      status: async (authority, payload) => {
        const id = String(payload.resourceId || '').replace(/^release_/, '');
        const row = getReleaseBuild(id, { db: getDb() });
        if (!row || row.project !== authority.slug) return { status: 'failed', code: 'release_not_found', message: 'The authority release resource was not found.' };
        return { resource: { type: 'release', id: payload.resourceId, generation: 1 }, data: sanitizeBuild(row) };
      },
      results: async (authority, payload) => {
        const id = String(payload.resourceId || '').replace(/^release_/, '');
        const row = getReleaseBuild(id, { db: getDb() });
        if (!row || row.project !== authority.slug) return { status: 'failed', code: 'release_not_found', message: 'The authority release resource was not found.' };
        return { resource: { type: 'release', id: payload.resourceId, generation: 1 }, data: sanitizeBuild(row) };
      },
    },
    vault: {
      status: async (authority, payload) => {
        const available = new Set(listSecrets()
          .filter((entry) => !entry.disabled
            && (!entry.project_id || entry.project_id === authority.slug || entry.project_id === authority.projectId))
          .map((entry) => String(entry.service || '').toLowerCase()));
        return {
          data: {
            initialized: isVaultInitialized(),
            references: (Array.isArray(payload.requiredReferences) ? payload.requiredReferences : []).slice(0, 100).map((reference) => {
              const name = String(reference || '').slice(0, 255);
              return { reference: name, available: available.has(name.toLowerCase()) };
            }),
          },
        };
      },
    },
    settings: {
      generation: async (authority) => operationGeneration(authority.slug, 'settings'),
      read: async (authority, payload) => {
        const project = loadConfig().projects?.[authority.slug] || {};
        const keys = (Array.isArray(payload.keys) ? payload.keys : []).filter(safeSettingsKey).slice(0, 100);
        return { data: { generation: operationGeneration(authority.slug, 'settings'), values: Object.fromEntries(keys.map((key) => [key, project[key]])) } };
      },
      write: async (authority, payload) => {
        const patch = payload.patch && typeof payload.patch === 'object' && !Array.isArray(payload.patch) ? payload.patch : {};
        const keys = Object.keys(patch);
        if (!keys.length || keys.some((key) => !safeSettingsKey(key))) {
          return { status: 'failed', code: 'protocol_incompatible', message: 'The project settings patch contains unsupported fields.' };
        }
        let generation = 1;
        const updated = mutateConfig((draft) => {
          const project = draft.projects?.[authority.slug];
          if (!project) throw Object.assign(new Error('The authority project is no longer registered.'), { code: 'project_unregistered' });
          const currentGeneration = Math.max(1, Number(project.projectOperationGenerations?.settings?.default) || 1);
          if (currentGeneration !== payload.expectedGeneration) {
            throw Object.assign(new Error('Project settings changed on the authority.'), { code: 'generation_conflict' });
          }
          for (const key of keys) project[key] = structuredClone(patch[key]);
          project.projectOperationGenerations ||= {};
          project.projectOperationGenerations.settings ||= {};
          generation = currentGeneration + 1;
          project.projectOperationGenerations.settings.default = generation;
          return draft;
        });
        if (updated?.projects?.[authority.slug]) config.projects[authority.slug] = updated.projects[authority.slug];
        return { data: { generation } };
      },
    },
    managedCommand: {
      generation: commandConfiguration.managedGeneration,
      read: commandConfiguration.managedRead,
      write: commandConfiguration.managedWrite,
    },
    releaseCommand: {
      generation: commandConfiguration.releaseGeneration,
      read: commandConfiguration.releaseRead,
      write: commandConfiguration.releaseWrite,
    },
  };
}

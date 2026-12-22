import { spawn as nodeSpawn } from './managed-child-process.js';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import path, { dirname, join } from 'node:path';

import { loadConfig } from './config.js';
import {
  currentProjectAuthorityContext,
  isStableNodeId,
} from './project-authority.js';
import { orbitDir } from './paths.js';
import { normalizeProjectRouting } from './project-routing.js';

export const EDITOR_AUTHORITY_CAPABILITY = 'editor-authorize-v1';
export const EDITOR_CONTROLLER_CAPABILITY = 'editor-controller-v1';
export const VSCODE_WSL_OPEN_CAPABILITY = 'vscode-wsl-open-v1';
export const EDITOR_AUTHORIZATION_VERSION = 1;
export const EDITOR_AUTHORIZATION_TTL_SECONDS = 30;
export const EDITOR_POSITION_MAX = 1_000_000;
export const EDITOR_AUDIT_PATH = join(orbitDir, 'editor-controller-audit-v1.jsonl');
export const EDITOR_SIGNING_KEY_PATH = join(orbitDir, 'editor-authorization-v1.key');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OPAQUE_PROJECT_ID_RE = /^project_[0-9a-f-]{36}$/i;
const OPAQUE_REGISTRATION_ID_RE = /^registration_[0-9a-f-]{36}$/i;
const AUTHORIZATION_ID_RE = /^editor_authorization_[0-9a-f-]{36}$/i;
const FORBIDDEN_WSL_FS_TYPES = new Set([
  0x01021997, // 9p / drvfs
  0x517b, // SMB
  0xff534d42, // CIFS
]);
const AUTHORITY_REQUEST_FIELDS = new Set([
  'requestVersion',
  'requestId',
  'projectId',
  'registrationId',
  'expectedRegistrationRevision',
  'expectedRoutingGeneration',
  'intendedAuthorityNodeId',
  'controllerNodeId',
  'requiredCapability',
  'editorCapability',
  'relativePath',
  'line',
  'column',
]);
const TOKEN_PAYLOAD_FIELDS = new Set([
  'version',
  'authorizationId',
  'projectId',
  'registrationId',
  'registrationRevision',
  'authorityNodeId',
  'routingGeneration',
  'controllerNodeId',
  'requiredCapability',
  'editorCapability',
  'relativePathDigest',
  'line',
  'column',
  'expiresAt',
]);
const TYPED_EDITOR_FAILURES = new Set([
  'editor_unavailable',
  'controller_unavailable',
  'node_offline',
  'capability_unsupported',
  'routing_conflict',
  'authorization_invalid',
  'authorization_expired',
  'authorization_consumed',
  'path_invalid',
  'path_outside_project',
  'file_unavailable',
]);

export class EditorControllerError extends Error {
  constructor(code, message, {
    retryable = false,
    reconcileRequired = false,
  } = {}) {
    super(message);
    this.name = 'EditorControllerError';
    this.code = TYPED_EDITOR_FAILURES.has(code) ? code : 'authorization_invalid';
    this.retryable = retryable;
    this.reconcileRequired = reconcileRequired;
  }
}

function fail(code, message, options) {
  throw new EditorControllerError(code, message, options);
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digest(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function boundedIdentifier(value, name) {
  const text = String(value || '').trim();
  if (!text || text.length > 256 || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/.test(text)) {
    fail('authorization_invalid', `The editor ${name} is invalid.`);
  }
  return text;
}

function clampPosition(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 1;
  return Math.max(1, Math.min(Math.trunc(numeric), EDITOR_POSITION_MAX));
}

function base64urlJson(value) {
  return Buffer.from(stableJson(value), 'utf8').toString('base64url');
}

function parseBase64urlJson(value) {
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    fail('authorization_invalid', 'The editor authorization is invalid.');
  }
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function editorResult({
  requestId = null,
  projectId = null,
  authorityNodeId = null,
  controllerNodeId = null,
  status = 'completed',
  code = null,
  message = null,
  retryable = false,
  reconcileRequired = false,
  data = null,
} = {}) {
  return {
    resultVersion: 1,
    requestId,
    projectId,
    authorityNodeId,
    controllerNodeId,
    status,
    code,
    error: code ? { code, message: String(message || 'The editor request failed.').slice(0, 1_024) } : null,
    retryable: retryable === true,
    reconcileRequired: reconcileRequired === true,
    data,
  };
}

export function editorFailure(error, context = {}) {
  return editorResult({
    ...context,
    status: 'failed',
    code: error?.code || 'authorization_invalid',
    message: error?.message,
    retryable: error?.retryable === true,
    reconcileRequired: error?.reconcileRequired === true,
  });
}

export function loadOrCreateEditorAuthorizationKey({
  filePath = EDITOR_SIGNING_KEY_PATH,
  random = randomBytes,
} = {}) {
  try {
    const existing = readFileSync(filePath);
    if (existing.length >= 32) return existing;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  mkdirSync(dirname(filePath), { recursive: true });
  const key = random(32);
  writeFileSync(filePath, key, { mode: 0o600, flag: 'wx' });
  try { chmodSync(filePath, 0o600); } catch { /* Windows ACLs are enforced by the profile. */ }
  return key;
}

export class EditorAuditJournalV1 {
  constructor({ filePath = EDITOR_AUDIT_PATH, append = appendFileSync } = {}) {
    this.filePath = filePath;
    this.append = append;
  }

  record(event) {
    const safe = {
      schemaVersion: 1,
      requestId: event?.requestId || null,
      authorizationId: event?.authorizationId || null,
      projectId: event?.projectId || null,
      registrationId: event?.registrationId || null,
      authorityNodeId: event?.authorityNodeId || null,
      controllerNodeId: event?.controllerNodeId || null,
      editorCapability: event?.editorCapability || null,
      relativePathDigest: event?.relativePathDigest || null,
      line: Number(event?.line) || null,
      column: Number(event?.column) || null,
      decision: event?.decision || null,
      outcome: event?.outcome || null,
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    this.append(this.filePath, `${JSON.stringify(safe)}\n`, { encoding: 'utf8', mode: 0o600 });
    return safe;
  }
}

export function validateEditorOpenRequestV1(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    fail('authorization_invalid', 'The editor request is invalid.');
  }
  if (Object.keys(request).some((key) => !AUTHORITY_REQUEST_FIELDS.has(key))) {
    fail('authorization_invalid', 'The editor request contains unsupported fields.');
  }
  if (request.requestVersion !== 1) fail('capability_unsupported', 'The editor request version is unsupported.');
  boundedIdentifier(request.requestId, 'request identity');
  if (!OPAQUE_PROJECT_ID_RE.test(String(request.projectId || ''))) {
    fail('authorization_invalid', 'The project identity is invalid.');
  }
  if (!OPAQUE_REGISTRATION_ID_RE.test(String(request.registrationId || ''))) {
    fail('authorization_invalid', 'The project registration identity is invalid.');
  }
  if (!Number.isSafeInteger(request.expectedRegistrationRevision) || request.expectedRegistrationRevision < 1
    || !Number.isSafeInteger(request.expectedRoutingGeneration) || request.expectedRoutingGeneration < 1) {
    fail('routing_conflict', 'The expected project generation is invalid.');
  }
  if (!isStableNodeId(request.intendedAuthorityNodeId) || !isStableNodeId(request.controllerNodeId)) {
    fail('authorization_invalid', 'The editor authority or controller identity is invalid.');
  }
  if (request.requiredCapability !== EDITOR_AUTHORITY_CAPABILITY
    || request.editorCapability !== VSCODE_WSL_OPEN_CAPABILITY) {
    fail('capability_unsupported', 'The editor capability is unsupported.');
  }
  if (typeof request.relativePath !== 'string' || Buffer.byteLength(request.relativePath, 'utf8') > 4_096) {
    fail('path_invalid', 'The requested file location is invalid.');
  }
  return {
    ...request,
    intendedAuthorityNodeId: request.intendedAuthorityNodeId.toLowerCase(),
    controllerNodeId: request.controllerNodeId.toLowerCase(),
    line: clampPosition(request.line),
    column: clampPosition(request.column),
  };
}

export function createEditorOpenRequestV1(input = {}) {
  return Object.freeze(validateEditorOpenRequestV1({
    requestVersion: 1,
    requestId: input.requestId || randomUUID(),
    projectId: input.projectId,
    registrationId: input.registrationId,
    expectedRegistrationRevision: Number(input.expectedRegistrationRevision),
    expectedRoutingGeneration: Number(input.expectedRoutingGeneration),
    intendedAuthorityNodeId: String(input.intendedAuthorityNodeId || '').trim().toLowerCase(),
    controllerNodeId: String(input.controllerNodeId || '').trim().toLowerCase(),
    requiredCapability: EDITOR_AUTHORITY_CAPABILITY,
    editorCapability: input.editorCapability || VSCODE_WSL_OPEN_CAPABILITY,
    relativePath: input.relativePath,
    line: clampPosition(input.line),
    column: clampPosition(input.column),
  }));
}

function rejectRelativePath(raw) {
  if (!raw || raw.includes('\0') || raw.includes('\\') || raw.startsWith('/')
    || raw.startsWith('//') || path.posix.isAbsolute(raw)
    || path.win32.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)
    || /^\/?mnt\/[A-Za-z](?:\/|$)/i.test(raw)
    || /^(?:drvfs|9p):/i.test(raw)) {
    fail('path_invalid', 'Only a project-relative Linux file location is allowed.');
  }
  const parts = raw.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    fail(parts.includes('..') ? 'path_outside_project' : 'path_invalid', 'The requested file location is invalid.');
  }
}

export function canonicalizeAuthorizedEditorFile(relativePath, canonicalRoot, {
  realpath = realpathSync.native,
  lstat = lstatSync,
  statfs = statfsSync,
} = {}) {
  const raw = String(relativePath || '');
  rejectRelativePath(raw);
  if (typeof canonicalRoot !== 'string' || !canonicalRoot.startsWith('/')
    || canonicalRoot.startsWith('//') || canonicalRoot.includes('\\')
    || /^\/mnt(?:\/|$)/i.test(canonicalRoot)) {
    fail('path_outside_project', 'The registered Linux project root is unavailable.');
  }
  let root;
  let candidate;
  try {
    root = realpath(canonicalRoot);
    const rootStat = lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      fail('path_outside_project', 'The registered project root is unavailable.');
    }
    candidate = realpath(path.posix.join(root, raw));
  } catch (error) {
    if (error instanceof EditorControllerError) throw error;
    fail(error?.code === 'ENOENT' ? 'file_unavailable' : 'path_invalid', 'The requested file is unavailable.');
  }
  const containment = path.posix.relative(root, candidate);
  if (!containment || containment.startsWith('../') || containment === '..' || path.posix.isAbsolute(containment)) {
    fail('path_outside_project', 'The requested file is outside the registered project.');
  }
  let file;
  try {
    file = lstat(candidate);
  } catch {
    fail('file_unavailable', 'The requested file is unavailable.');
  }
  if (!file.isFile()) fail('file_unavailable', 'The requested location is not a regular file.');
  try {
    const rootFs = Number(statfs(root)?.type);
    const fileFs = Number(statfs(candidate)?.type);
    if (FORBIDDEN_WSL_FS_TYPES.has(rootFs) || FORBIDDEN_WSL_FS_TYPES.has(fileFs)) {
      fail('path_outside_project', 'Windows-mounted project files are not allowed.');
    }
  } catch (error) {
    if (error instanceof EditorControllerError) throw error;
    fail('file_unavailable', 'The requested file storage could not be validated.');
  }
  return Object.freeze({
    relativePath: containment.split(path.posix.sep).join('/'),
    relativePathDigest: digest(containment.split(path.posix.sep).join('/')),
  });
}

function findAuthorityProject(config, projectId) {
  for (const [slug, project] of Object.entries(config?.projects || {})) {
    if (project?.authority?.projectId === projectId) return { slug, project, record: project.authority };
  }
  return null;
}

export class EditorAuthorizationAuthorityV1 {
  constructor({
    key = loadOrCreateEditorAuthorizationKey(),
    now = () => Date.now(),
    ttlSeconds = EDITOR_AUTHORIZATION_TTL_SECONDS,
    loadConfigFn = loadConfig,
    localAuthority = currentProjectAuthorityContext(),
    audit = new EditorAuditJournalV1(),
    pathValidation = {},
  } = {}) {
    this.key = Buffer.from(key);
    if (this.key.length < 32) fail('authorization_invalid', 'The editor signing key is invalid.');
    this.now = now;
    this.ttlSeconds = Math.max(1, Math.min(Number(ttlSeconds) || EDITOR_AUTHORIZATION_TTL_SECONDS, 60));
    this.loadConfig = loadConfigFn;
    this.localAuthority = localAuthority;
    this.audit = audit;
    this.pathValidation = pathValidation;
    this.authorizations = new Map();
  }

  _audit(fields) {
    try { this.audit?.record?.(fields); } catch { /* Audit failure does not disclose authorization material. */ }
  }

  _resolve(request, authentication) {
    const validated = validateEditorOpenRequestV1(request);
    if (!authentication?.authenticated
      || String(authentication.authenticatedControllerNodeId || '').trim().toLowerCase() !== validated.controllerNodeId) {
      fail('authorization_invalid', 'The editor controller is not authenticated.');
    }
    const localNodeId = String(this.localAuthority?.authorityNodeId || '').trim().toLowerCase();
    if (!UUID_RE.test(localNodeId) || localNodeId !== validated.intendedAuthorityNodeId) {
      fail('routing_conflict', 'The editor request reached the wrong project authority.', { reconcileRequired: true });
    }
    if (this.localAuthority?.platform !== 'linux' || this.localAuthority?.environment !== 'wsl2') {
      fail('capability_unsupported', 'Editor authorization is available only for a WSL project authority.');
    }
    const found = findAuthorityProject(this.loadConfig(), validated.projectId);
    if (!found) fail('file_unavailable', 'The project is not registered on this authority.');
    const routing = normalizeProjectRouting(found.record);
    if (found.record.authorityNodeId !== localNodeId
      || routing.committedAuthorityNodeId !== localNodeId
      || routing.state !== 'active') {
      fail('routing_conflict', 'The project is no longer active on this authority.', { reconcileRequired: true });
    }
    if (found.record.registrationId !== validated.registrationId
      || Number(found.record.registrationRevision) !== validated.expectedRegistrationRevision
      || routing.generation !== validated.expectedRoutingGeneration) {
      fail('routing_conflict', 'The project registration or routing generation changed.', { reconcileRequired: true });
    }
    if (found.record.availability !== 'available') fail('file_unavailable', 'The project files are unavailable.');
    if (!Array.isArray(found.record.capabilities)
      || !found.record.capabilities.includes(EDITOR_AUTHORITY_CAPABILITY)) {
      fail('capability_unsupported', 'The project authority cannot authorize editor requests.');
    }
    return { request: validated, ...found, routing, localNodeId };
  }

  _sign(payload) {
    const encoded = base64urlJson(payload);
    const signature = createHmac('sha256', this.key).update(encoded, 'utf8').digest('base64url');
    return `${encoded}.${signature}`;
  }

  _verify(token) {
    if (typeof token !== 'string' || token.length > 4_096) {
      fail('authorization_invalid', 'The editor authorization is invalid.');
    }
    const parts = token.split('.');
    if (parts.length !== 2) fail('authorization_invalid', 'The editor authorization is invalid.');
    const expected = createHmac('sha256', this.key).update(parts[0], 'utf8').digest('base64url');
    if (!safeEqual(expected, parts[1])) fail('authorization_invalid', 'The editor authorization signature is invalid.');
    const payload = parseBase64urlJson(parts[0]);
    if (!payload || Object.keys(payload).some((key) => !TOKEN_PAYLOAD_FIELDS.has(key))
      || payload.version !== EDITOR_AUTHORIZATION_VERSION
      || !AUTHORIZATION_ID_RE.test(String(payload.authorizationId || ''))) {
      fail('authorization_invalid', 'The editor authorization payload is invalid.');
    }
    return payload;
  }

  authorize(request, authentication = {}) {
    let context;
    try {
      context = this._resolve(request, authentication);
      const approved = canonicalizeAuthorizedEditorFile(
        context.request.relativePath,
        context.record.canonicalPath,
        this.pathValidation,
      );
      const authorizationId = `editor_authorization_${randomUUID()}`;
      const expiresAt = this.now() + (this.ttlSeconds * 1_000);
      const payload = {
        version: EDITOR_AUTHORIZATION_VERSION,
        authorizationId,
        projectId: context.record.projectId,
        registrationId: context.record.registrationId,
        registrationRevision: Number(context.record.registrationRevision),
        authorityNodeId: context.localNodeId,
        routingGeneration: context.routing.generation,
        controllerNodeId: context.request.controllerNodeId,
        requiredCapability: EDITOR_AUTHORITY_CAPABILITY,
        editorCapability: context.request.editorCapability,
        relativePathDigest: approved.relativePathDigest,
        line: context.request.line,
        column: context.request.column,
        expiresAt,
      };
      this.authorizations.set(authorizationId, {
        state: 'issued',
        payload,
        relativePath: approved.relativePath,
      });
      this._audit({
        requestId: context.request.requestId,
        ...payload,
        decision: 'authorized',
        outcome: 'issued',
      });
      return editorResult({
        requestId: context.request.requestId,
        projectId: payload.projectId,
        authorityNodeId: payload.authorityNodeId,
        controllerNodeId: payload.controllerNodeId,
        data: {
          controllerAction: 'open_editor',
          authorizationId,
          authorization: this._sign(payload),
          projectId: payload.projectId,
          registrationId: payload.registrationId,
          authorityNodeId: payload.authorityNodeId,
          relativePath: approved.relativePath,
          relativePathDigest: approved.relativePathDigest,
          line: payload.line,
          column: payload.column,
          editorCapability: payload.editorCapability,
          expiresAfterSeconds: this.ttlSeconds,
        },
      });
    } catch (error) {
      this._audit({
        requestId: request?.requestId || null,
        projectId: request?.projectId || null,
        registrationId: request?.registrationId || null,
        authorityNodeId: request?.intendedAuthorityNodeId || null,
        controllerNodeId: request?.controllerNodeId || null,
        editorCapability: request?.editorCapability || null,
        relativePathDigest: typeof request?.relativePath === 'string' ? digest(request.relativePath) : null,
        line: clampPosition(request?.line),
        column: clampPosition(request?.column),
        decision: 'rejected',
        outcome: error?.code || 'authorization_invalid',
      });
      return editorFailure(error, {
        requestId: request?.requestId || null,
        projectId: request?.projectId || null,
        authorityNodeId: request?.intendedAuthorityNodeId || null,
        controllerNodeId: request?.controllerNodeId || null,
      });
    }
  }

  consume({
    requestId = randomUUID(),
    authorization,
    authorizationId,
    controllerNodeId,
    editorCapability,
    relativePath,
  } = {}, authentication = {}) {
    let payload;
    try {
      payload = this._verify(authorization);
      if (payload.authorizationId !== authorizationId
        || payload.controllerNodeId !== String(controllerNodeId || '').trim().toLowerCase()
        || payload.editorCapability !== editorCapability
        || payload.relativePathDigest !== digest(relativePath)) {
        fail('authorization_invalid', 'The editor authorization binding does not match the launch.');
      }
      if (!authentication?.authenticated
        || String(authentication.authenticatedControllerNodeId || '').trim().toLowerCase() !== payload.controllerNodeId) {
        fail('authorization_invalid', 'The editor controller identity changed.');
      }
      const stored = this.authorizations.get(payload.authorizationId);
      if (!stored) fail('authorization_invalid', 'The editor authorization is unknown.');
      if (stored.state !== 'issued') fail('authorization_consumed', 'The editor authorization was already consumed.');
      if (this.now() > payload.expiresAt) {
        stored.state = 'expired';
        fail('authorization_expired', 'The editor authorization expired.');
      }
      const resolved = this._resolve({
        requestVersion: 1,
        requestId,
        projectId: payload.projectId,
        registrationId: payload.registrationId,
        expectedRegistrationRevision: payload.registrationRevision,
        expectedRoutingGeneration: payload.routingGeneration,
        intendedAuthorityNodeId: payload.authorityNodeId,
        controllerNodeId: payload.controllerNodeId,
        requiredCapability: payload.requiredCapability,
        editorCapability: payload.editorCapability,
        relativePath: stored.relativePath,
        line: payload.line,
        column: payload.column,
      }, authentication);
      const approved = canonicalizeAuthorizedEditorFile(
        stored.relativePath,
        resolved.record.canonicalPath,
        this.pathValidation,
      );
      if (approved.relativePathDigest !== payload.relativePathDigest) {
        fail('authorization_invalid', 'The approved file location changed.');
      }
      stored.state = 'launching';
      this._audit({
        requestId,
        ...payload,
        decision: 'consumed',
        outcome: 'launch_authorized',
      });
      return editorResult({
        requestId,
        projectId: payload.projectId,
        authorityNodeId: payload.authorityNodeId,
        controllerNodeId: payload.controllerNodeId,
        data: {
          authorizationId: payload.authorizationId,
          relativePath: stored.relativePath,
          relativePathDigest: payload.relativePathDigest,
          line: payload.line,
          column: payload.column,
          editorCapability: payload.editorCapability,
        },
      });
    } catch (error) {
      this._audit({
        requestId,
        authorizationId: payload?.authorizationId || authorizationId || null,
        projectId: payload?.projectId || null,
        registrationId: payload?.registrationId || null,
        authorityNodeId: payload?.authorityNodeId || null,
        controllerNodeId: controllerNodeId || null,
        editorCapability: editorCapability || null,
        relativePathDigest: typeof relativePath === 'string' ? digest(relativePath) : null,
        line: payload?.line,
        column: payload?.column,
        decision: 'rejected',
        outcome: error?.code || 'authorization_invalid',
      });
      return editorFailure(error, {
        requestId,
        projectId: payload?.projectId || null,
        authorityNodeId: payload?.authorityNodeId || null,
        controllerNodeId: controllerNodeId || null,
      });
    }
  }

  finalize({
    requestId = randomUUID(),
    authorization,
    authorizationId,
    controllerNodeId,
    outcome,
  } = {}, authentication = {}) {
    let payload;
    try {
      payload = this._verify(authorization);
      if (payload.authorizationId !== authorizationId
        || payload.controllerNodeId !== String(controllerNodeId || '').trim().toLowerCase()
        || !authentication?.authenticated
        || String(authentication.authenticatedControllerNodeId || '').trim().toLowerCase() !== payload.controllerNodeId) {
        fail('authorization_invalid', 'The editor completion binding is invalid.');
      }
      const stored = this.authorizations.get(payload.authorizationId);
      if (!stored) fail('authorization_invalid', 'The editor authorization is unknown.');
      if (stored.state !== 'launching') fail('authorization_consumed', 'The editor authorization is no longer launching.');
      stored.state = outcome === 'adapter_accepted' ? 'completed' : 'failed';
      this._audit({
        requestId,
        ...payload,
        decision: 'finalized',
        outcome: stored.state,
      });
      return editorResult({
        requestId,
        projectId: payload.projectId,
        authorityNodeId: payload.authorityNodeId,
        controllerNodeId: payload.controllerNodeId,
        data: { authorizationId: payload.authorizationId, outcome: stored.state },
      });
    } catch (error) {
      return editorFailure(error, {
        requestId,
        projectId: payload?.projectId || null,
        authorityNodeId: payload?.authorityNodeId || null,
        controllerNodeId: controllerNodeId || null,
      });
    }
  }

  hasActiveWork({ projectId } = {}) {
    for (const entry of this.authorizations.values()) {
      if (entry.payload.projectId === projectId
        && ['issued', 'launching'].includes(entry.state)
        && this.now() <= entry.payload.expiresAt) {
        return true;
      }
    }
    return false;
  }

  disconnectController(controllerNodeId) {
    const normalized = String(controllerNodeId || '').trim().toLowerCase();
    for (const entry of this.authorizations.values()) {
      if (entry.payload.controllerNodeId === normalized && entry.state === 'issued') entry.state = 'controller_disconnected';
    }
  }
}

export function vscodeWslArgv({
  distribution,
  authorityNodeId,
  projectId,
  remoteProjectRoot,
  relativePath,
  line,
  column,
}) {
  const distro = String(distribution || '').trim();
  if (!distro || distro.length > 128 || !/^[A-Za-z0-9._+-]+$/.test(distro)) {
    fail('authorization_invalid', 'The authenticated WSL distribution binding is invalid.');
  }
  if (!isStableNodeId(authorityNodeId) || !OPAQUE_PROJECT_ID_RE.test(String(projectId || ''))) {
    fail('authorization_invalid', 'The authenticated editor authority binding is invalid.');
  }
  rejectRelativePath(String(relativePath || ''));
  const root = String(remoteProjectRoot || '').replace(/\/+$/, '');
  if (!path.posix.isAbsolute(root) || root.startsWith('//') || root.includes('\\')
    || /^\/mnt(?:\/|$)/i.test(root) || root.split('/').includes('..')) {
    fail('authorization_invalid', 'The registered editor project binding is invalid.');
  }
  const remoteFile = path.posix.join(root, relativePath);
  return Object.freeze([
    '--reuse-window',
    '--remote',
    `wsl+${distro}`,
    '--goto',
    `${remoteFile}:${clampPosition(line)}:${clampPosition(column)}`,
  ]);
}

export const WINDOWS_EDITOR_ALLOWLIST = Object.freeze({
  vscode: Object.freeze({
    id: 'vscode',
    name: 'Visual Studio Code',
    capability: VSCODE_WSL_OPEN_CAPABILITY,
    candidateExecutables: Object.freeze([
      'Microsoft VS Code\\Code.exe',
      'Programs\\Microsoft VS Code\\Code.exe',
    ]),
  }),
});

export function resolveAllowlistedWindowsEditor({
  selectedEditorId,
  configuredExecutable = null,
  env = process.env,
  exists = existsSync,
} = {}) {
  const definition = WINDOWS_EDITOR_ALLOWLIST[String(selectedEditorId || '')];
  if (!definition) fail('editor_unavailable', 'The selected editor is not allowlisted.');
  const fixedCandidates = [
    env.ProgramFiles ? path.win32.join(env.ProgramFiles, definition.candidateExecutables[0]) : null,
    env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, definition.candidateExecutables[1]) : null,
  ].filter(Boolean).map((entry) => path.win32.normalize(entry));
  const configured = configuredExecutable ? path.win32.normalize(configuredExecutable) : null;
  if (configured && !fixedCandidates.some((entry) => entry.toLowerCase() === configured.toLowerCase())) {
    fail('editor_unavailable', 'The selected editor executable is not an approved fixed installation.');
  }
  const executable = configured || fixedCandidates.find((entry) => exists(entry));
  if (!executable || !exists(executable)) fail('editor_unavailable', `${definition.name} is not available on this PC.`);
  return Object.freeze({ ...definition, executable });
}

function spawnAccepted(spawnImpl, executable, argv) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(executable, argv, {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch (error) {
      reject(error);
      return;
    }
    if (!child || typeof child.once !== 'function') {
      resolve(child);
      return;
    }
    let settled = false;
    child.once('error', (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.once('spawn', () => {
      if (!settled) {
        settled = true;
        resolve(child);
      }
    });
  });
}

export class WindowsEditorControllerV1 {
  constructor({
    controllerNodeId,
    selectedEditorId = null,
    configuredExecutable = null,
    env = process.env,
    exists = existsSync,
    spawnImpl = nodeSpawn,
    authorizeRemote,
    consumeRemote,
    finalizeRemote,
    audit = new EditorAuditJournalV1(),
  } = {}) {
    this.controllerNodeId = String(controllerNodeId || '').trim().toLowerCase();
    this.selectedEditorId = selectedEditorId;
    this.configuredExecutable = configuredExecutable;
    this.env = env;
    this.exists = exists;
    this.spawn = spawnImpl;
    this.authorizeRemote = authorizeRemote;
    this.consumeRemote = consumeRemote;
    this.finalizeRemote = finalizeRemote;
    this.audit = audit;
    this.active = new Set();
  }

  selectedEditor() {
    if (!isStableNodeId(this.controllerNodeId)) fail('controller_unavailable', 'No compatible controller is connected.');
    return resolveAllowlistedWindowsEditor({
      selectedEditorId: this.selectedEditorId,
      configuredExecutable: this.configuredExecutable,
      env: this.env,
      exists: this.exists,
    });
  }

  status({ authorityBinding } = {}) {
    try {
      const editor = this.selectedEditor();
      if (!authorityBinding?.online) fail('node_offline', 'The project’s environment is offline.', { retryable: true });
      if (!Array.isArray(authorityBinding.capabilities)
        || !authorityBinding.capabilities.includes(EDITOR_AUTHORITY_CAPABILITY)) {
        fail('capability_unsupported', 'The project authority does not support editor authorization.');
      }
      vscodeWslArgv({
        distribution: authorityBinding.distribution,
        authorityNodeId: authorityBinding.authorityNodeId,
        projectId: authorityBinding.projectId,
        remoteProjectRoot: authorityBinding.remoteProjectRoot,
        relativePath: '.orbit-binding-probe',
        line: 1,
        column: 1,
      });
      return editorResult({
        authorityNodeId: authorityBinding.authorityNodeId,
        controllerNodeId: this.controllerNodeId,
        data: {
          available: true,
          editorId: editor.id,
          editorName: editor.name,
          editorCapability: editor.capability,
          controllerCapability: EDITOR_CONTROLLER_CAPABILITY,
          authorityNodeId: authorityBinding.authorityNodeId,
          authorityLabel: authorityBinding.authorityLabel || null,
        },
      });
    } catch (error) {
      return editorFailure(error, {
        authorityNodeId: authorityBinding?.authorityNodeId || null,
        controllerNodeId: this.controllerNodeId || null,
      });
    }
  }

  async open({
    projection,
    authorityBinding,
    relativePath,
    line = 1,
    column = 1,
  } = {}) {
    const activationKey = `${projection?.projectId || ''}:${relativePath || ''}`;
    if (this.active.has(activationKey)) {
      return editorFailure(new EditorControllerError('routing_conflict', 'An editor request for this file is already active.'), {
        projectId: projection?.projectId || null,
        authorityNodeId: projection?.authorityNodeId || null,
        controllerNodeId: this.controllerNodeId,
      });
    }
    this.active.add(activationKey);
    let authorized;
    try {
      const status = this.status({ authorityBinding });
      if (status.status !== 'completed') return status;
      const editor = this.selectedEditor();
      if (projection?.platform !== 'linux' || projection?.environment !== 'wsl2'
        || projection.authorityNodeId !== authorityBinding.authorityNodeId) {
        fail('routing_conflict', 'The WSL project authority binding changed.', { reconcileRequired: true });
      }
      if (typeof this.authorizeRemote !== 'function' || typeof this.consumeRemote !== 'function'
        || typeof this.finalizeRemote !== 'function') {
        fail('controller_unavailable', 'No compatible editor controller transport is connected.', { retryable: true });
      }
      const request = createEditorOpenRequestV1({
        projectId: projection.projectId,
        registrationId: projection.registrationId,
        expectedRegistrationRevision: projection.registrationRevision,
        expectedRoutingGeneration: projection.routingGeneration,
        intendedAuthorityNodeId: projection.authorityNodeId,
        controllerNodeId: this.controllerNodeId,
        editorCapability: editor.capability,
        relativePath,
        line,
        column,
      });
      authorized = await this.authorizeRemote(request);
      if (authorized?.status !== 'completed') return authorized;
      const approval = authorized.data;
      const consumed = await this.consumeRemote({
        requestId: randomUUID(),
        authorization: approval.authorization,
        authorizationId: approval.authorizationId,
        controllerNodeId: this.controllerNodeId,
        editorCapability: editor.capability,
        relativePath: approval.relativePath,
      }, projection.authorityNodeId);
      if (consumed?.status !== 'completed') return consumed;
      const argv = vscodeWslArgv({
        distribution: authorityBinding.distribution,
        authorityNodeId: projection.authorityNodeId,
        projectId: projection.projectId,
        remoteProjectRoot: authorityBinding.remoteProjectRoot,
        relativePath: consumed.data.relativePath,
        line: consumed.data.line,
        column: consumed.data.column,
      });
      await spawnAccepted(this.spawn, editor.executable, argv);
      const finalized = await this.finalizeRemote({
        requestId: randomUUID(),
        authorization: approval.authorization,
        authorizationId: approval.authorizationId,
        controllerNodeId: this.controllerNodeId,
        outcome: 'adapter_accepted',
      }, projection.authorityNodeId);
      if (finalized?.status !== 'completed') return finalized;
      this.audit?.record?.({
        requestId: consumed.requestId,
        authorizationId: consumed.data.authorizationId,
        projectId: projection.projectId,
        registrationId: projection.registrationId,
        authorityNodeId: projection.authorityNodeId,
        controllerNodeId: this.controllerNodeId,
        editorCapability: editor.capability,
        relativePathDigest: consumed.data.relativePathDigest,
        line: consumed.data.line,
        column: consumed.data.column,
        decision: 'launched',
        outcome: 'adapter_accepted',
      });
      return editorResult({
        requestId: consumed.requestId,
        projectId: projection.projectId,
        authorityNodeId: projection.authorityNodeId,
        controllerNodeId: this.controllerNodeId,
        data: {
          editorId: editor.id,
          editorName: editor.name,
          editorCapability: editor.capability,
          authorizationId: consumed.data.authorizationId,
          accepted: true,
        },
      });
    } catch (error) {
      if (authorized?.status === 'completed' && typeof this.finalizeRemote === 'function') {
        try {
          await this.finalizeRemote({
            requestId: randomUUID(),
            authorization: authorized.data.authorization,
            authorizationId: authorized.data.authorizationId,
            controllerNodeId: this.controllerNodeId,
            outcome: 'launch_failed',
          }, projection?.authorityNodeId);
        } catch { /* The authority expires abandoned launch state without cancelling Linux work. */ }
      }
      this.audit?.record?.({
        requestId: authorized?.requestId || null,
        authorizationId: authorized?.data?.authorizationId || null,
        projectId: projection?.projectId || null,
        registrationId: projection?.registrationId || null,
        authorityNodeId: projection?.authorityNodeId || null,
        controllerNodeId: this.controllerNodeId,
        editorCapability: authorized?.data?.editorCapability || null,
        relativePathDigest: typeof relativePath === 'string' ? digest(relativePath) : null,
        line: clampPosition(line),
        column: clampPosition(column),
        decision: 'launch_failed',
        outcome: error?.code || 'editor_unavailable',
      });
      const typed = error instanceof EditorControllerError
        ? error
        : new EditorControllerError('editor_unavailable', 'The selected editor did not accept the request.');
      return editorFailure(typed, {
        requestId: authorized?.requestId || null,
        projectId: projection?.projectId || null,
        authorityNodeId: projection?.authorityNodeId || null,
        controllerNodeId: this.controllerNodeId,
      });
    } finally {
      this.active.delete(activationKey);
    }
  }
}

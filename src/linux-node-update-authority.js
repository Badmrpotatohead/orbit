import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import {
  APPROVED_ORBIT_RELEASE_ORIGIN,
  NODE_UPDATE_REQUEST_VERSION,
} from './linux-node-updater.js';

export const NODE_UPDATE_RELAY_CAPABILITY = 'linux-helper-update-v1';

function nativeStateRoot(value) {
  const path = resolve(String(value || '')).replaceAll('\\', '/');
  if (process.platform !== 'linux'
    || !path.startsWith('/')
    || /^\/mnt(?:\/|$)/i.test(path)
    || path.startsWith('//')) {
    throw Object.assign(new Error('Linux update authority requires native Linux state.'), {
      code: 'platform_incompatible',
    });
  }
  return path;
}

function atomicJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

export function createNodeUpdateRequestV1(node, {
  controllerNodeId,
  idempotencyKey = `node-update:${randomUUID()}`,
} = {}) {
  const update = node?.updateStatus && typeof node.updateStatus === 'object'
    ? node.updateStatus
    : {};
  const nodeId = String(node?.nodeId || node?.stableNodeId || '').trim().toLowerCase();
  const targetVersion = String(update.availableVersion || node?.availableVersion || '').trim();
  const currentVersion = String(node?.applicationVersion || '').trim();
  const releaseSource = String(update.releaseSource || '').trim();
  const parsed = new URL(releaseSource);
  if (parsed.origin !== APPROVED_ORBIT_RELEASE_ORIGIN || parsed.protocol !== 'https:') {
    throw Object.assign(new Error('The node did not advertise an approved update source.'), {
      code: 'update_source_invalid',
    });
  }
  if (!nodeId || !controllerNodeId || !currentVersion || !targetVersion) {
    throw Object.assign(new Error('Structured update identity and version fields are required.'), {
      code: 'protocol_incompatible',
    });
  }
  return Object.freeze({
    requestVersion: NODE_UPDATE_REQUEST_VERSION,
    requestId: `node-update-request:${randomUUID()}`,
    idempotencyKey,
    controllerNodeId: String(controllerNodeId).trim().toLowerCase(),
    intendedNodeId: nodeId,
    expectedCurrentVersion: currentVersion,
    targetVersion,
    expectedUpdateGeneration: Math.max(0, Number(update.updateGeneration) || 0),
    releaseSource,
    manifestPath: String(update.manifestPath || 'manifest.json').slice(0, 256),
  });
}

export class LinuxNodeUpdateInbox {
  constructor({
    stateRoot,
    timeoutMs = 180_000,
    pollMs = 200,
  }) {
    this.stateRoot = nativeStateRoot(stateRoot);
    this.inboxRoot = join(this.stateRoot, 'update-inbox');
    this.resultsPath = join(this.stateRoot, 'update-results-v1.json');
    this.journalPath = join(this.stateRoot, 'update-journal-v1.json');
    this.timeoutMs = timeoutMs;
    this.pollMs = pollMs;
  }

  result(idempotencyKey) {
    return readJson(this.resultsPath, { results: {} }).results?.[idempotencyKey] || null;
  }

  async submit(request, authentication = {}) {
    const replay = this.result(request?.idempotencyKey);
    if (replay) return replay;
    if (authentication.authenticated !== true
      || authentication.authenticatedControllerNodeId !== request?.controllerNodeId) {
      return {
        resultVersion: 1,
        requestId: request?.requestId || null,
        idempotencyKey: request?.idempotencyKey || null,
        status: 'failed',
        code: 'authentication_failed',
        error: {
          code: 'authentication_failed',
          message: 'The update controller is not authenticated.',
        },
        retryable: false,
        reconcileRequired: false,
      };
    }
    const path = join(this.inboxRoot, `${encodeURIComponent(request.idempotencyKey)}.json`);
    atomicJson(path, {
      request,
      authentication: {
        authenticated: true,
        authenticatedControllerNodeId: authentication.authenticatedControllerNodeId,
      },
    });
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      const completed = this.result(request.idempotencyKey);
      if (completed) return completed;
      await new Promise((resolveWait) => setTimeout(resolveWait, this.pollMs));
    }
    return {
      resultVersion: 1,
      requestId: request.requestId,
      idempotencyKey: request.idempotencyKey,
      authorityNodeId: request.intendedNodeId,
      status: 'accepted',
      code: null,
      error: null,
      retryable: false,
      reconcileRequired: true,
      journalState: readJson(this.journalPath, {})?.state || 'preflight',
    };
  }
}

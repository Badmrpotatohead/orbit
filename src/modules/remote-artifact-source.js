/**
 * Serving one build's artifacts to another Orbit node, over the live relay build
 * channel (the same typed message path `requestRemoteBuild` uses — NOT the retired
 * SSE relay in src/remote-build-relay.js).
 *
 * The security property this module exists to hold: a request never names a file.
 * It names a build id, an index into that build's own manifest, and the size and
 * sha512 the requester expects. This node then resolves the absolute path from ITS
 * OWN builds row for that id. A caller cannot ask for `../../vault.json`, cannot
 * ask for a file this node did not record as an artifact of that exact build, and
 * cannot ask for an artifact whose recorded size/checksum differ from what it
 * declared it expected.
 */
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  TRANSFER_ACK_TIMEOUT_MS,
  TRANSFER_ACK_WINDOW,
  TRANSFER_CHUNK_BYTES,
  createChunkedSender,
  openPathStream,
} from './chunked-transfer.js';

// Chunking, the ack window and hashing live in chunked-transfer.js (#8622);
// this module is the build caller and keeps its build:artifact:* frames.
export const ARTIFACT_CHUNK_BYTES = TRANSFER_CHUNK_BYTES;
/** Chunks in flight before the sender waits for an acknowledgement. */
export const ARTIFACT_ACK_WINDOW = TRANSFER_ACK_WINDOW;
const ACK_TIMEOUT_MS = TRANSFER_ACK_TIMEOUT_MS;
const REQUEST_ID_RX = /^[A-Za-z0-9._:-]{6,200}$/;

export const ARTIFACT_SOURCE_ERRORS = Object.freeze({
  UNAUTHORIZED_TRANSFER: 'unauthorized_transfer',
  ARTIFACT_MISSING_ON_SOURCE: 'artifact_missing_on_source',
  PARTIAL_SOURCE_RESPONSE: 'partial_source_response',
});

function parseManifest(row) {
  const raw = row?.artifact_manifest;
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeRelative(value) {
  return String(value ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

/**
 * Decide whether this node may serve the requested artifact, and if so which file
 * on this machine it is. Pure: takes the request and this node's own build row.
 */
export function resolveAuthorizedArtifact({ msg = {}, row = null, localNodeId = '' } = {}) {
  const buildId = String(msg.buildId ?? '').trim();
  if (!buildId) return { ok: false, code: ARTIFACT_SOURCE_ERRORS.UNAUTHORIZED_TRANSFER, error: 'The artifact request carried no build identifier.' };
  if (String(msg.intendedAuthority || '').trim() !== String(localNodeId || '').trim()) {
    return { ok: false, code: ARTIFACT_SOURCE_ERRORS.UNAUTHORIZED_TRANSFER, error: 'Artifact authority does not match this node.' };
  }
  if (!row) return { ok: false, code: ARTIFACT_SOURCE_ERRORS.UNAUTHORIZED_TRANSFER, error: 'This node has no record of that build.' };
  if (String(row.id) !== buildId) {
    return { ok: false, code: ARTIFACT_SOURCE_ERRORS.UNAUTHORIZED_TRANSFER, error: 'This node has no record of that build.' };
  }
  const project = String(msg.project || '').trim();
  if (project && String(row.project || '').trim() !== project) {
    return { ok: false, code: ARTIFACT_SOURCE_ERRORS.UNAUTHORIZED_TRANSFER, error: 'The requested build belongs to a different project on this node.' };
  }

  const manifest = parseManifest(row);
  const index = Number(msg.index);
  if (!Number.isInteger(index) || index < 0 || index >= manifest.length) {
    // The requester's manifest and this node's manifest disagree about how many
    // artifacts this build has. That is a partial answer, not an attack.
    return { ok: false, code: ARTIFACT_SOURCE_ERRORS.PARTIAL_SOURCE_RESPONSE, error: 'This node records a different artifact set for that build.' };
  }
  const entry = manifest[index];
  const relativePath = normalizeRelative(entry?.relativePath || entry?.staged_relative_path || entry?.source_relative_path);
  if (!relativePath || relativePath !== normalizeRelative(msg.relativePath)) {
    return { ok: false, code: ARTIFACT_SOURCE_ERRORS.PARTIAL_SOURCE_RESPONSE, error: 'This node records a different artifact at that position for the build.' };
  }
  const expectedSize = Number(msg.expectedSize);
  const expectedSha512 = String(msg.expectedSha512 || '').trim().toLowerCase();
  if (!Number.isInteger(expectedSize) || expectedSize !== Number(entry?.size)
    || !/^[0-9a-f]{128}$/.test(expectedSha512) || expectedSha512 !== String(entry?.sha512 || '').trim().toLowerCase()) {
    return { ok: false, code: ARTIFACT_SOURCE_ERRORS.UNAUTHORIZED_TRANSFER, error: 'The requested artifact identity does not match this build.' };
  }

  // The path comes from this node's own record — never from the message.
  const path = resolve(String(entry?.path || ''));
  if (!path || !existsSync(path)) {
    return { ok: false, code: ARTIFACT_SOURCE_ERRORS.ARTIFACT_MISSING_ON_SOURCE, error: `${relativePath} is no longer on this machine.` };
  }
  let fileStat;
  try { fileStat = statSync(path); } catch {
    return { ok: false, code: ARTIFACT_SOURCE_ERRORS.ARTIFACT_MISSING_ON_SOURCE, error: `${relativePath} is no longer readable on this machine.` };
  }
  if (!fileStat.isFile()) {
    return { ok: false, code: ARTIFACT_SOURCE_ERRORS.ARTIFACT_MISSING_ON_SOURCE, error: `${relativePath} is no longer a file on this machine.` };
  }
  if (fileStat.size !== expectedSize) {
    return { ok: false, code: ARTIFACT_SOURCE_ERRORS.ARTIFACT_MISSING_ON_SOURCE, error: `${relativePath} on this machine no longer matches the size this build recorded.` };
  }
  return { ok: true, path, relativePath, size: fileStat.size };
}

/**
 * Stateful sender. `send(replyNodeId, payload)` must deliver one relay message to
 * the node that asked; it returns false when the socket is not open. The reply
 * target is carried per request so two nodes fetching at once cannot cross wires.
 */
export function createArtifactSourceHandler({
  getBuildRow,
  localNodeId,
  send,
  log = () => {},
  chunkBytes = ARTIFACT_CHUNK_BYTES,
  ackWindow = ARTIFACT_ACK_WINDOW,
  ackTimeoutMs = ACK_TIMEOUT_MS,
} = {}) {
  const sender = createChunkedSender({ chunkBytes, ackWindow, ackTimeoutMs, log });

  function runTransfer(requestId, sourceNode, msg, resolved) {
    const base = { requestId, buildId: String(msg.buildId ?? '').trim(), targetNodeId: localNodeId, index: Number(msg.index) };
    sender.start(requestId, {
      label: base.buildId,
      messages: {
        ackTimeout: `[artifact-source] ${base.buildId}: ${sourceNode} stopped acknowledging chunks; transfer abandoned.`,
        refused: `[artifact-source] ${base.buildId}: relay refused an artifact chunk; transfer abandoned.`,
      },
      open: openPathStream(resolved.path),
      sendChunk: (seq, data) => send(sourceNode, { type: 'build:artifact:chunk', ...base, seq, data }),
      sendComplete: chunks => send(sourceNode, { type: 'build:artifact:complete', ...base, chunks, size: resolved.size }),
      sendError: error => send(sourceNode, {
        type: 'build:artifact:error',
        ...base,
        errorCode: ARTIFACT_SOURCE_ERRORS.ARTIFACT_MISSING_ON_SOURCE,
        error: `${resolved.relativePath} could not be read on this machine: ${error?.message || error}`,
      }),
    });
  }

  return {
    handleRequest(msg = {}) {
      const requestId = String(msg.requestId || '').trim();
      const sourceNode = String(msg.sourceNodeId || msg.sourceNode || '').trim();
      if (!REQUEST_ID_RX.test(requestId) || !sourceNode) return;
      if (sender.has(requestId)) return;
      let row = null;
      try { row = getBuildRow(String(msg.buildId ?? '').trim()); } catch { row = null; }
      const resolved = resolveAuthorizedArtifact({ msg, row, localNodeId });
      if (!resolved.ok) {
        send(sourceNode, {
          type: 'build:artifact:error',
          requestId,
          buildId: String(msg.buildId ?? '').trim(),
          targetNodeId: localNodeId,
          index: Number(msg.index),
          errorCode: resolved.code,
          error: resolved.error,
        });
        return;
      }
      runTransfer(requestId, sourceNode, msg, resolved);
    },
    handleAck(msg = {}) {
      sender.ack(String(msg.requestId || '').trim(), msg.seq);
    },
    handleCancel(msg = {}) {
      sender.cancel(String(msg.requestId || '').trim());
    },
    activeTransfers() {
      return sender.size();
    },
  };
}

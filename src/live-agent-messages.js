import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';

import {
  observePtyPasteEcho,
  sanitizePromptAmendment,
  submitPromptToLivePty,
} from './prompt-amendments.js';
import { compactAgentPromptReference } from './agent-retained-metadata.js';
import { isPidAlive as defaultIsPidAlive } from './pid-utils.js';

export const LIVE_MESSAGE_STATES = Object.freeze({
  QUEUED: 'queued',
  WRITING: 'writing_to_session',
  DELIVERED: 'delivered_to_session',
  SUBMITTED: 'submitted_to_harness',
  ACKNOWLEDGED: 'acknowledged_by_agent',
  FAILED: 'failed',
  UNDELIVERED: 'undelivered',
});

export const LIVE_MESSAGE_LABELS = Object.freeze({
  [LIVE_MESSAGE_STATES.QUEUED]: 'Queued',
  [LIVE_MESSAGE_STATES.WRITING]: 'Writing to terminal',
  [LIVE_MESSAGE_STATES.DELIVERED]: 'Delivered to session',
  [LIVE_MESSAGE_STATES.SUBMITTED]: 'Submitted to harness',
  [LIVE_MESSAGE_STATES.ACKNOWLEDGED]: 'Acknowledged by agent',
  [LIVE_MESSAGE_STATES.FAILED]: 'Failed',
  [LIVE_MESSAGE_STATES.UNDELIVERED]: 'Undelivered',
});

const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_MESSAGE_BYTES = 25 * 1024 * 1024;
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;
const DEFAULT_STORAGE_ROOT = join(homedir(), '.orbit', 'session-messages');
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const FILE_TYPES = new Set([
  ...IMAGE_TYPES,
  'application/pdf',
  'application/json',
  'text/plain',
  'text/markdown',
  'text/csv',
]);
const UNSAFE_INPUT_STATES = new Set([
  'modal',
  'approval',
  'approval-card',
  'permission',
  'slash-menu',
  'menu',
  'picker',
  'confirm',
]);

// Status reasons the CLI pane must distinguish (#7190) instead of collapsing every
// non-accepting state into a bare "not accepting input". "status unavailable, retrying"
// is a client-side reason for a fetch failure and is never produced here.
export const LIVE_MESSAGE_STATUS_REASONS = Object.freeze({
  ACCEPTING: 'accepting',
  SESSION_ENDED: 'session-ended',
  APPROVAL_REQUIRED: 'approval-required',
  INPUT_CONNECTION_UNAVAILABLE: 'input-connection-unavailable',
});

const LIVE_MESSAGE_STATUS_REASON_LABELS = Object.freeze({
  [LIVE_MESSAGE_STATUS_REASONS.ACCEPTING]: null,
  [LIVE_MESSAGE_STATUS_REASONS.SESSION_ENDED]: 'session ended',
  [LIVE_MESSAGE_STATUS_REASONS.APPROVAL_REQUIRED]: 'approval required',
  [LIVE_MESSAGE_STATUS_REASONS.INPUT_CONNECTION_UNAVAILABLE]: 'input connection unavailable',
});

const HARNESS_CAPABILITIES = Object.freeze({
  codewhale: { attachments: true, images: false, activeTurnInput: true },
  grok: { attachments: true, images: false, activeTurnInput: true },
  claude: { attachments: true, images: true, activeTurnInput: true },
  codex: { attachments: true, images: true, activeTurnInput: true },
  opencode: { attachments: true, images: true, activeTurnInput: true },
});

function boundedString(value, max = 400) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
}

export function normalizeHarnessName(value) {
  const name = String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (name.includes('codewhale')) return 'codewhale';
  if (name.includes('opencode')) return 'opencode';
  if (name.includes('claude')) return 'claude';
  if (name.includes('codex')) return 'codex';
  if (name.includes('grok') || name.includes('xai')) return 'grok';
  return name || 'unknown';
}

export function harnessCapabilities(value) {
  const harness = normalizeHarnessName(value);
  return { harness, ...(HARNESS_CAPABILITIES[harness] || { attachments: true, images: false, activeTurnInput: false }) };
}

export function sanitizeAttachmentFilename(value) {
  const raw = basename(String(value || 'attachment'))
    .normalize('NFKC')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/g, '')
    .slice(0, 120);
  return raw || 'attachment';
}

function safeSessionPart(value) {
  return String(value || '').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 100) || 'session';
}

function assertInside(root, target) {
  const rootPath = resolve(root);
  const targetPath = resolve(target);
  if (targetPath !== rootPath && !targetPath.startsWith(`${rootPath}${sep}`)) {
    throw new Error('Attachment path escaped the managed session directory.');
  }
  return targetPath;
}

function messageHarness(entry) {
  return normalizeHarnessName(
    entry?.harness
    || entry?.runner
    || entry?.agent
    || entry?.resolvedProvider
    || entry?.provider
    || entry?._runnerName
    || 'unknown',
  );
}

function entryInputState(entry) {
  if (entry?._awaitingApproval || entry?._awaitingPermission) return 'approval';
  if (entry?._awaitingInput) return 'modal';
  return String(
    entry?._harnessInputState
    || entry?._terminalInputState
    || entry?.inputState
    || entry?._inputState
    || 'accepting',
  ).trim().toLowerCase();
}

export function inspectHarnessInput(entry) {
  if (!entry || entry._tombstoned || entry.exitCode !== null
      || entry._child?.exitCode != null || entry._child?.signalCode != null) {
    return { accepting: false, state: 'disconnected', category: 'disconnected', reason: 'The exact live agent session is unavailable.' };
  }
  const state = entryInputState(entry);
  const unsafe = [...UNSAFE_INPUT_STATES].some(value => state === value || state.includes(value));
  if (unsafe) {
    return { accepting: false, state, category: 'unsafe-input', reason: `The harness is in an unsafe ${state} input state.` };
  }
  const pty = entry?._child?._ptyChild;
  if (typeof pty?.write !== 'function') {
    return { accepting: false, state: 'input-channel-unavailable', category: 'disconnected', reason: 'The PTY input channel is unavailable.' };
  }
  return { accepting: true, state: state || 'accepting', category: 'accepting', reason: null };
}

export function buildAttachmentPrompt(attachments = []) {
  if (!attachments.length) return '';
  return [
    'Attachments (managed local paths; inspect these files as needed):',
    ...attachments.map(file => `- ${file.path} (${file.mimeType}, ${file.size} bytes, original name: ${file.originalName})`),
  ].join('\n');
}

export function createLiveAgentMessageService({
  sessions,
  getQueueRow,
  persistAmendment,
  appendTranscript = () => {},
  broadcast = () => {},
  storageRoot = DEFAULT_STORAGE_ROOT,
  maxAttachmentBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
  maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES,
  retentionMs = DEFAULT_RETENTION_MS,
  now = () => Date.now(),
  schedule = (fn, delay) => setTimeout(fn, delay),
  cancelSchedule = (timer) => clearTimeout(timer),
  isPidAlive = defaultIsPidAlive,
  log = () => {},
} = {}) {
  const messages = new Map();
  const attachmentIndex = new Map();
  const byClientId = new Map();
  let retryTimer = null;
  mkdirSync(storageRoot, { recursive: true });

  const publicAttachment = (file) => ({
    id: file.id,
    queueRowId: file.queueRowId,
    sessionId: file.sessionId,
    originalName: file.originalName,
    storedName: file.storedName,
    mimeType: file.mimeType,
    size: file.size,
    path: file.path,
    image: file.image,
    state: file.state,
  });

  const publicMessage = (message) => ({
    id: message.id,
    clientMessageId: message.clientMessageId,
    queueRowId: message.queueRowId,
    sessionId: message.sessionId || null,
    state: message.state,
    label: message.label,
    reason: message.reason || null,
    harness: message.harness || null,
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
    submittedAt: message.submittedAt || null,
    acknowledgedAt: message.acknowledgedAt || null,
    acknowledgementEvidence: message.acknowledgementEvidence || null,
    attachments: message.attachments.map(publicAttachment),
    history: message.history.slice(),
  });

  const transition = (message, state, details = {}) => {
    message.state = state;
    message.label = LIVE_MESSAGE_LABELS[state];
    message.updatedAt = new Date(now()).toISOString();
    Object.assign(message, details);
    message.history.push({ state, at: message.updatedAt, reason: details.reason || null });
    broadcast({ type: 'live-agent-message', queueRowId: message.queueRowId, message: publicMessage(message) });
    return message;
  };

  const sessionCandidatesForRow = (row) => [...sessions.values()].filter(candidate =>
      Number(candidate?.queueRowId) === Number(row.id)
      && candidate?.slug === row.project);

  const hasExited = (candidate) => candidate?._tombstoned === true
    || candidate?.exitCode !== null
    || candidate?._child?.exitCode != null
    || candidate?._child?.signalCode != null;

  const sessionHasExited = (row, expectedSessionId = null) => {
    const candidates = sessionCandidatesForRow(row);
    if (expectedSessionId && !candidates.some(candidate =>
      String(candidate?.sessionId || candidate?._sessionId || '') === String(expectedSessionId)
      && !hasExited(candidate))) return true;
    return candidates.length > 0
      ? candidates.every(hasExited)
      : !!row.metadata?.launchSessionId;
  };

  const exactSessionForRow = (row) => {
    const candidates = sessionCandidatesForRow(row).filter(candidate =>
      candidate?.exitCode === null
      && !candidate?._tombstoned
      && candidate?._child?.exitCode == null
      && candidate?._child?.signalCode == null);
    if (candidates.length === 1) return candidates[0];
    if (candidates.length === 0) return null;
    // #7190: a transient duplicate (slot-reservation placeholder overlapping the
    // spawned entry, or a launch-attempt transition) must not read as a dead
    // session. Log every candidate for diagnosis, then prefer the one whose PID
    // is verifiably alive AND matches the row's own launch attempt — never guess
    // between two live-looking entries.
    const describe = (candidate) => ({
      pid: candidate?.pid ?? null,
      sessionId: candidate?.sessionId || null,
      launchAttemptId: candidate?.launchAttemptId || null,
      exitCode: candidate?.exitCode ?? null,
      tombstoned: !!candidate?._tombstoned,
    });
    log(`[live-agent-messages] q${row.id} (${row.project}) has ${candidates.length} exact-session candidates: ${JSON.stringify(candidates.map(describe))}`);
    const rowLaunchAttemptId = String(row.launch_attempt_id || '').trim();
    const alivePidMatches = rowLaunchAttemptId ? candidates.filter((candidate) => {
      const pid = Number(candidate?.pid);
      if (!Number.isSafeInteger(pid) || pid <= 0) return false;
      if (String(candidate?.launchAttemptId || '').trim() !== rowLaunchAttemptId) return false;
      try { return isPidAlive(pid); } catch { return false; }
    }) : [];
    return alivePidMatches.length === 1 ? alivePidMatches[0] : null;
  };

  const scheduleRetry = () => {
    if (retryTimer) return;
    retryTimer = schedule(() => {
      retryTimer = null;
      void flushQueued().catch((error) => log(`[live-agent-messages] queued delivery failed: ${error?.message || error}`));
    }, 250);
    retryTimer?.unref?.();
  };

  const fail = (message, reason) => transition(message, LIVE_MESSAGE_STATES.FAILED, { reason: boundedString(reason) || 'Delivery failed.' });
  const undelivered = (message, reason) => transition(message, LIVE_MESSAGE_STATES.UNDELIVERED, { reason: boundedString(reason) || 'The live agent session ended before delivery.' });

  const deliveringMessages = new Set();
  const sessionDeliveryTails = new Map();

  const runInSessionDeliveryOrder = (entry, task) => {
    const key = String(entry?.sessionId || entry?._sessionId || entry?.pid || 'unidentified-session');
    const previous = sessionDeliveryTails.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    const settled = current.catch(() => {}).finally(() => {
      if (sessionDeliveryTails.get(key) === settled) sessionDeliveryTails.delete(key);
    });
    sessionDeliveryTails.set(key, settled);
    return current;
  };

  const submitToHarness = async (message, row, entry) => {
    const input = inspectHarnessInput(entry);
    message.inputState = input.state;
    if (!input.accepting) {
      if (input.state === 'disconnected' || input.state === 'input-channel-unavailable') {
        return fail(message, input.reason);
      }
      message.reason = input.reason;
      scheduleRetry();
      return message;
    }

    const harness = messageHarness(entry);
    const capabilities = harnessCapabilities(harness);
    if (message.attachments.some(file => file.image) && !capabilities.images) {
      return fail(message, `${harness || 'This harness'} cannot consume image attachments.`);
    }

    message.sessionId = entry.sessionId || entry._sessionId || [...sessions.entries()].find(([, value]) => value === entry)?.[0] || null;
    message.harness = harness;
    const attachmentPrompt = buildAttachmentPrompt(message.attachments);
    const submittedText = [message.text, attachmentPrompt].filter(Boolean).join('\n\n');
    const record = {
      text: submittedText,
      actor: message.actor,
      timestamp: message.createdAt,
      queueRowId: message.queueRowId,
      messageId: message.id,
      attachments: message.attachments.map(publicAttachment),
    };
    try {
      const persisted = await runInSessionDeliveryOrder(entry, async () => {
        if (exactSessionForRow(row) !== entry) {
          throw new Error('The live agent session was replaced before this message could be submitted; it was not retried to avoid duplicate delivery.');
        }
        transition(message, LIVE_MESSAGE_STATES.WRITING, { reason: 'Waiting for the terminal to echo the complete paste.' });
        let submitResult = null;
        const persistedResult = await persistAmendment(message.queueRowId, record, {
          onRecorded: async ({ block, content }) => {
            appendTranscript(entry, `\n\n[Orbit message submitted]\n${block}\n`);
            submitResult = await submitPromptToLivePty(entry, submittedText, {
              artifact: { id: message.id, body: block },
              pty: entry._child._ptyChild,
              isSessionLive: () => exactSessionForRow(row) === entry
                && entry.exitCode == null
                && entry._tombstoned !== true
                && entry._child?.exitCode == null
                && entry._child?.signalCode == null,
            });
            entry._promptContent = compactAgentPromptReference(content, entry.promptDesc);
          },
        });
        return { persisted: persistedResult, submitResult };
      });
      if (!persisted?.persisted?.ok) return fail(message, persisted?.persisted?.error || persisted?.error || 'The message was not recorded or submitted.');
      const outcome = persisted.submitResult?.outcome;
      if (outcome !== 'acknowledged') {
        return undelivered(message, 'The harness left the message in its input and did not acknowledge Enter.');
      }
      message.submittedAtMs = now();
      transition(message, LIVE_MESSAGE_STATES.ACKNOWLEDGED, {
        reason: null,
        acknowledgedAt: new Date(message.submittedAtMs).toISOString(),
        acknowledgementEvidence: 'pty-submit-observed',
      });
      return message;
    } catch (error) {
      return fail(message, error?.message || error);
    }
  };

  async function flushQueued(queueRowId = null) {
    const queued = [...messages.values()].filter(message =>
      message.state === LIVE_MESSAGE_STATES.QUEUED
      && !deliveringMessages.has(message.id)
      && (queueRowId == null || Number(message.queueRowId) === Number(queueRowId)));
    const deliveries = queued.map(async (message) => {
      deliveringMessages.add(message.id);
      try {
      const row = getQueueRow(message.queueRowId);
      if (!row || String(row.status || '').toLowerCase() !== 'running') {
        undelivered(message, `q${message.queueRowId} is no longer running.`);
        return;
      }
      const entry = exactSessionForRow(row);
      if (!entry || (message.expectedSessionId && String(entry.sessionId || entry._sessionId || '') !== message.expectedSessionId)) {
        if (sessionHasExited(row, message.expectedSessionId)) {
          undelivered(message, 'The exact live agent session exited before this message could be delivered.');
          return;
        }
        message.reason = 'Waiting for the exact live agent session.';
        scheduleRetry();
        return;
      }
      await submitToHarness(message, row, entry);
      } finally {
        deliveringMessages.delete(message.id);
      }
    });
    await Promise.all(deliveries);
    return queued.map(publicMessage);
  }

  async function enqueueMessage({ queueRowId, text, actor, clientMessageId, attachmentIds = [] } = {}) {
    const id = Number(queueRowId);
    const cleanText = sanitizePromptAmendment(text);
    const clientId = boundedString(clientMessageId, 200) || randomUUID();
    if (byClientId.has(clientId)) return publicMessage(messages.get(byClientId.get(clientId)));
    if (!Number.isSafeInteger(id) || id <= 0) throw Object.assign(new Error('A valid queue row ID is required.'), { statusCode: 400 });
    if (!cleanText && attachmentIds.length === 0) throw Object.assign(new Error('A message or attachment is required.'), { statusCode: 400 });
    const row = getQueueRow(id);
    if (!row) throw Object.assign(new Error('Queue row not found.'), { statusCode: 404 });
    if (String(row.status || '').toLowerCase() !== 'running') throw Object.assign(new Error(`q${id} is not running.`), { statusCode: 409 });
    const attachments = attachmentIds.map(attachmentId => attachmentIndex.get(String(attachmentId))).filter(Boolean);
    if (attachments.length !== attachmentIds.length) throw Object.assign(new Error('One or more attachments are unavailable or expired.'), { statusCode: 410 });
    if (attachments.some(file => Number(file.queueRowId) !== id)) throw Object.assign(new Error('An attachment belongs to a different live session.'), { statusCode: 403 });
    const entry = exactSessionForRow(row);
    if (sessionHasExited(row) && !entry) {
      throw Object.assign(new Error(`The exact live agent session for q${id} exited; no amendment was delivered.`), { statusCode: 409, state: 'disconnected' });
    }
    if (entry && inspectHarnessInput(entry).category === 'disconnected') {
      throw Object.assign(new Error(`The exact live agent session for q${id} is disconnected; no amendment was delivered.`), { statusCode: 409, state: 'disconnected' });
    }
    if (entry && attachments.some(file => file.image) && !harnessCapabilities(messageHarness(entry)).images) {
      throw Object.assign(new Error(`${messageHarness(entry)} cannot consume image attachments. Remove the image before sending.`), { statusCode: 415 });
    }
    const createdAt = new Date(now()).toISOString();
    const message = {
      id: randomUUID(),
      clientMessageId: clientId,
      queueRowId: id,
      text: cleanText,
      actor: sanitizePromptAmendment(actor).replace(/\n+/g, ' ').trim() || 'dashboard-operator',
      expectedSessionId: entry?.sessionId || entry?._sessionId || row.metadata?.launchSessionId || null,
      attachments,
      state: LIVE_MESSAGE_STATES.QUEUED,
      label: LIVE_MESSAGE_LABELS[LIVE_MESSAGE_STATES.QUEUED],
      reason: null,
      createdAt,
      updatedAt: createdAt,
      history: [{ state: LIVE_MESSAGE_STATES.QUEUED, at: createdAt, reason: null }],
    };
    messages.set(message.id, message);
    byClientId.set(clientId, message.id);
    await flushQueued(id);
    return publicMessage(message);
  }

  function observeAgentOutput({ entry, queueRowId = entry?.queueRowId, at = now(), output = null, acknowledgement = null } = {}) {
    if (!entry) return [];
    observePtyPasteEcho(entry, output);
    entry._agentOutputSequence = Number(entry._agentOutputSequence || 0) + 1;
    const acknowledged = [];
    if (!acknowledgement) return acknowledged;
    for (const message of messages.values()) {
      if (message.state !== LIVE_MESSAGE_STATES.SUBMITTED || Number(message.queueRowId) !== Number(queueRowId)) continue;
      if (message.sessionId && entry.sessionId && message.sessionId !== entry.sessionId) continue;
      if (at <= Number(message.submittedAtMs || 0)) continue;
      transition(message, LIVE_MESSAGE_STATES.ACKNOWLEDGED, {
        reason: null,
        acknowledgedAt: new Date(at).toISOString(),
        acknowledgementEvidence: boundedString(acknowledgement, 120),
      });
      acknowledged.push(publicMessage(message));
      break;
    }
    void flushQueued(queueRowId).catch((error) => log(`[live-agent-messages] queued delivery failed: ${error?.message || error}`));
    return acknowledged;
  }

  function getStatus({ queueRowId, messageId } = {}) {
    void flushQueued(queueRowId).catch((error) => log(`[live-agent-messages] queued delivery failed: ${error?.message || error}`));
    const list = [...messages.values()]
      .filter(message => !messageId || message.id === messageId)
      .filter(message => queueRowId == null || Number(message.queueRowId) === Number(queueRowId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const last = list[0] || null;
    const row = queueRowId != null ? getQueueRow(Number(queueRowId)) : null;
    const rowRunning = row != null && String(row.status || '').toLowerCase() === 'running';
    const entry = rowRunning ? exactSessionForRow(row) : null;
    const input = inspectHarnessInput(entry);
    const capabilities = harnessCapabilities(messageHarness(entry));
    // #7190: never collapse a transient state into a bare "not accepting input" —
    // the pane needs to tell a truly ended session apart from a momentary gap.
    const statusReason = !rowRunning || (!entry && sessionHasExited(row))
      ? LIVE_MESSAGE_STATUS_REASONS.SESSION_ENDED
      : input.category === 'unsafe-input'
        ? LIVE_MESSAGE_STATUS_REASONS.APPROVAL_REQUIRED
        : input.category === 'accepting'
          ? LIVE_MESSAGE_STATUS_REASONS.ACCEPTING
          : LIVE_MESSAGE_STATUS_REASONS.INPUT_CONNECTION_UNAVAILABLE;
    return {
      queueDepth: list.filter(message => message.state === LIVE_MESSAGE_STATES.QUEUED).length,
      lastMessage: last ? publicMessage(last) : null,
      terminalConnection: entry ? 'connected' : 'disconnected',
      inputChannel: input.state,
      acceptingInput: input.accepting,
      statusReason,
      statusReasonLabel: LIVE_MESSAGE_STATUS_REASON_LABELS[statusReason],
      acknowledgement: last?.state === LIVE_MESSAGE_STATES.ACKNOWLEDGED ? 'acknowledged' : last?.state === LIVE_MESSAGE_STATES.SUBMITTED ? 'pending' : last?.state === LIVE_MESSAGE_STATES.WRITING ? 'writing' : 'none',
      attachmentTransfer: list.some(message => message.attachments.length && message.state === LIVE_MESSAGE_STATES.QUEUED) ? 'queued' : 'idle',
      capabilities,
    };
  }

  function storeAttachment({ queueRowId, sessionId, originalName, mimeType, buffer } = {}) {
    const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
    const type = String(mimeType || 'application/octet-stream').toLowerCase();
    if (!FILE_TYPES.has(type)) throw Object.assign(new Error(`Attachment type ${type} is not supported.`), { statusCode: 415 });
    if (!data.length) throw Object.assign(new Error('The attachment is empty.'), { statusCode: 400 });
    if (data.length > maxAttachmentBytes) throw Object.assign(new Error(`Attachments must be ${maxAttachmentBytes} bytes or smaller.`), { statusCode: 413 });
    const sessionPart = safeSessionPart(sessionId);
    const sessionDir = assertInside(storageRoot, join(storageRoot, sessionPart));
    mkdirSync(sessionDir, { recursive: true });
    const safeName = sanitizeAttachmentFilename(originalName);
    const storedName = `${randomUUID()}-${safeName}`;
    const path = assertInside(sessionDir, join(sessionDir, storedName));
    writeFileSync(path, data, { flag: 'wx' });
    const file = {
      id: randomUUID(), queueRowId: Number(queueRowId), sessionId: String(sessionId || ''), originalName: safeName, storedName,
      mimeType: type, size: data.length, path, image: IMAGE_TYPES.has(type), state: 'stored', createdAtMs: now(),
    };
    const existingSize = [...attachmentIndex.values()].filter(item => item.sessionId === file.sessionId).reduce((sum, item) => sum + item.size, 0);
    if (existingSize + data.length > maxMessageBytes) {
      rmSync(path, { force: true });
      throw Object.assign(new Error(`Session attachments must total ${maxMessageBytes} bytes or less.`), { statusCode: 413 });
    }
    attachmentIndex.set(file.id, file);
    return publicAttachment(file);
  }

  function removeAttachment(id, { queueRowId = null } = {}) {
    const file = attachmentIndex.get(String(id));
    if (!file) return false;
    if (queueRowId != null && Number(file.queueRowId) !== Number(queueRowId)) return false;
    assertInside(storageRoot, file.path);
    rmSync(file.path, { force: true });
    attachmentIndex.delete(file.id);
    return true;
  }

  function cleanupAttachments(cutoffMs = now() - retentionMs) {
    let removed = 0;
    for (const [id, file] of attachmentIndex) {
      if (file.createdAtMs > cutoffMs) continue;
      if (removeAttachment(id)) removed += 1;
    }
    if (existsSync(storageRoot)) {
      for (const child of readdirSync(storageRoot, { withFileTypes: true })) {
        if (!child.isDirectory()) continue;
        const dir = assertInside(storageRoot, join(storageRoot, child.name));
        try {
          for (const stored of readdirSync(dir, { withFileTypes: true })) {
            if (!stored.isFile()) continue;
            const storedPath = assertInside(dir, join(dir, stored.name));
            if (statSync(storedPath).mtimeMs <= cutoffMs) rmSync(storedPath, { force: true });
          }
          if (readdirSync(dir).length === 0 && statSync(dir).mtimeMs <= cutoffMs) rmSync(dir, { recursive: true, force: true });
        } catch { /* a concurrent upload owns the directory */ }
      }
    }
    return removed;
  }

  function permissionAction({ queueRowId, action } = {}) {
    const row = getQueueRow(Number(queueRowId));
    const entry = row ? exactSessionForRow(row) : null;
    if (!entry) return { ok: false, statusCode: 409, error: 'The exact live agent session is unavailable.' };
    if (!entry._awaitingApproval && !entry._awaitingPermission) return { ok: false, statusCode: 409, error: 'The harness is not waiting for a permission decision.' };
    const normalized = String(action || '').toLowerCase();
    if (!['approve', 'deny'].includes(normalized)) return { ok: false, statusCode: 400, error: 'Use the dedicated approve or deny action.' };
    if (entry._permissionRestartRequired) {
      return { ok: false, statusCode: 409, restartRequired: true, error: 'This runtime policy is locked. Restart the harness to change it; the prompt and session record will be preserved.' };
    }
    if (typeof entry._permissionAction === 'function') entry._permissionAction(normalized);
    else {
      const pty = entry?._child?._ptyChild;
      if (typeof pty?.write !== 'function') return { ok: false, statusCode: 409, error: 'This harness does not expose a safe permission action.' };
      pty.write(normalized === 'approve' ? '\r' : '\x1b');
    }
    entry._awaitingApproval = false;
    entry._awaitingPermission = false;
    entry._harnessInputState = 'working';
    void flushQueued(queueRowId).catch((error) => log(`[live-agent-messages] queued delivery failed: ${error?.message || error}`));
    return { ok: true, action: normalized, queueRowId: Number(queueRowId) };
  }

  function restartForPermission({ queueRowId } = {}) {
    const row = getQueueRow(Number(queueRowId));
    const entry = row ? exactSessionForRow(row) : null;
    if (!entry) return { ok: false, statusCode: 409, error: 'The exact live agent session is unavailable.' };
    if (!entry._permissionRestartRequired) return { ok: false, statusCode: 409, error: 'The harness does not require a policy restart.' };
    if (typeof entry._restartWithPermission !== 'function') {
      return { ok: false, statusCode: 409, error: 'A policy-safe restart adapter is unavailable. The current prompt and session record were left untouched.' };
    }
    const result = entry._restartWithPermission({ preservePrompt: true, preserveSessionRecord: true });
    return { ok: true, queueRowId: Number(queueRowId), preservedPrompt: true, preservedSessionRecord: true, result: result ?? null };
  }

  function dispose() {
    if (retryTimer) cancelSchedule(retryTimer);
    retryTimer = null;
  }

  cleanupAttachments();
  return {
    enqueueMessage,
    flushQueued,
    observeAgentOutput,
    getStatus,
    storeAttachment,
    removeAttachment,
    cleanupAttachments,
    permissionAction,
    restartForPermission,
    dispose,
    publicMessage: (id) => messages.has(id) ? publicMessage(messages.get(id)) : null,
  };
}

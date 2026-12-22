// Dashboard Phase 3c-1: sequenced SSE infrastructure.
// Keeps replay state in memory for the current server process only.

import { randomUUID } from 'node:crypto';
import { memoryPressureMaxEntries } from './memory-pressure-bounds.js';

export const DEFAULT_SSE_REPLAY_BUFFER_SIZE = 500;
export const DEFAULT_SSE_MAX_CLIENTS = 64;
export const NON_REPLAYABLE_EVENT_TYPES = new Set([
  'queue-paused',
  'queue-unpaused',
]);

export function parseLastEventId(value, currentSeq) {
  if (value === undefined || value === null || value === '') {
    return { kind: 'missing', id: null };
  }
  const raw = String(value).trim();
  if (!/^\d+$/.test(raw)) return { kind: 'malformed', id: null, raw };
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 0) return { kind: 'malformed', id: null, raw };
  if (id > currentSeq) return { kind: 'future', id };
  return { kind: 'valid', id };
}

function sseDataLines(data) {
  return String(data).split(/\r?\n/).map((line) => `data: ${line}`).join('\n');
}

export function formatSseFrame(event, { id = event?.seq, eventName = null } = {}) {
  const lines = [];
  if (id !== undefined && id !== null) lines.push(`id: ${id}`);
  if (eventName) lines.push(`event: ${eventName}`);
  lines.push(sseDataLines(JSON.stringify(event)));
  return `${lines.join('\n')}\n\n`;
}

function boundedInstanceId(value) {
  const normalized = String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .slice(0, 64);
  return normalized || randomUUID().replace(/-/g, '').slice(0, 16);
}

function boundedCausalId(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/[^a-zA-Z0-9:._-]/g, '-')
    .slice(0, 160);
}

export class SseSequenceHub {
  constructor({
    maxBufferSize = DEFAULT_SSE_REPLAY_BUFFER_SIZE,
    maxClients = DEFAULT_SSE_MAX_CLIENTS,
    instanceId = null,
  } = {}) {
    this.maxBufferSize = maxBufferSize;
    this.maxClients = maxClients;
    this.instanceId = boundedInstanceId(instanceId);
    this.seq = 0;
    this.buffer = [];
    this.clients = new Set();
  }

  get floorSeq() {
    return this.buffer.length ? this.buffer[0].seq : this.seq + 1;
  }

  get status() {
    return {
      seq: this.seq,
      floorSeq: this.floorSeq,
      bufferSize: this.buffer.length,
      maxBufferSize: this.maxBufferSize,
      clients: this.clients.size,
    };
  }

  createEvent(payload) {
    const seq = ++this.seq;
    const publishedAtMs = Date.now();
    const suppliedEventId = boundedCausalId(payload?.eventId ?? payload?.event_id);
    const upstreamEventId = boundedCausalId(
      payload?.upstreamEventId
      ?? payload?.upstream_event_id
      ?? suppliedEventId,
    );
    // `eventId` identifies this publication, not the upstream mutation. A caller
    // may legitimately publish the same mutation more than once (for example,
    // after reconnect/reconciliation), so accepting its ID here would make two
    // distinct SSE frames indistinguishable. Keep the upstream identity below,
    // while making the transport identity process-scoped and monotonic.
    const eventId = `sse:${this.instanceId}:${seq}`;
    const causalId = boundedCausalId(
      payload?.causalId
      ?? payload?.causal_id
      ?? payload?.mutationId
      ?? payload?.mutation_id
      ?? suppliedEventId,
    ) || eventId;
    const causalStartedAtMs = Number(payload?.causalStartedAtMs ?? payload?.causal_started_at_ms);
    return {
      ...payload,
      eventId,
      ...(upstreamEventId ? { upstreamEventId } : {}),
      causalId,
      causalStartedAtMs: Number.isFinite(causalStartedAtMs) && causalStartedAtMs > 0
        ? causalStartedAtMs
        : publishedAtMs,
      causalOrigin: boundedCausalId(payload?.causalOrigin ?? payload?.causal_origin).slice(0, 64)
        || 'sse-publish',
      seq,
      ts: publishedAtMs,
    };
  }

  publish(payload) {
    const event = this.createEvent(payload);
    this.buffer.push(event);
    if (this.buffer.length > this.maxBufferSize) {
      this.buffer.splice(0, this.buffer.length - this.maxBufferSize);
    }
    for (const client of Array.from(this.clients)) {
      this.writeToClient(client, event);
    }
    return event;
  }

  writeToClient(client, event) {
    const res = client?.res || client;
    if (!res || res.writableEnded || res.destroyed) {
      this.clients.delete(client);
      return false;
    }
    const scopeProject = client?._scopeProject || res._scopeProject || null;
    if (scopeProject && (event.project || event.slug) !== scopeProject) return true;
    try {
      res.write(formatSseFrame(event));
      return true;
    } catch {
      this.clients.delete(client);
      return false;
    }
  }

  writeControl(res, type, detail = {}) {
    const event = { type, seq: this.seq, ts: Date.now(), ...detail };
    res.write(formatSseFrame(event, { id: this.seq || 0 }));
    return event;
  }

  replayAfter(res, lastId, scopeProject = null) {
    if (!this.buffer.length) return [];
    const replayable = this.buffer.filter((event) => {
      if (event.seq <= lastId) return false;
      if (NON_REPLAYABLE_EVENT_TYPES.has(event.type)) return false;
      if (scopeProject && (event.project || event.slug) !== scopeProject) return false;
      return true;
    });
    for (const event of replayable) {
      res.write(formatSseFrame(event));
    }
    return replayable;
  }

  attachClient(req, res, { scopeProject = null } = {}) {
    const parsed = parseLastEventId(req.headers?.['last-event-id'], this.seq);
    const client = { res, _scopeProject: scopeProject };
    let replayed = [];
    let needsInitialSnapshot = parsed.kind === 'missing';

    if (parsed.kind === 'valid' && parsed.id > 0) {
      if (this.buffer.length && parsed.id < this.floorSeq) {
        this.writeControl(res, 'reconcile:full', { reason: 'too_old' });
        needsInitialSnapshot = false;
      } else {
        replayed = this.replayAfter(res, parsed.id, scopeProject);
      }
    } else if (parsed.kind === 'future') {
      this.writeControl(res, 'sse:warning', { reason: 'future_last_event_id' });
    } else if (parsed.kind === 'malformed') {
      this.writeControl(res, 'sse:warning', { reason: 'malformed_last_event_id' });
    }

    res._scopeProject = scopeProject;
    this.pruneDeadClients();
    this.clients.add(client);
    const maxClients = memoryPressureMaxEntries(this.maxClients);
    while (this.clients.size > maxClients) {
      const oldest = this.clients.values().next().value;
      if (!oldest) break;
      this.clients.delete(oldest);
      try { (oldest.res || oldest).end?.(); } catch { /* best-effort */ }
    }
    const remove = () => this.clients.delete(client);
    req.on('close', remove);
    res.on?.('close', remove);

    return { client, parsed, replayed, needsInitialSnapshot };
  }

  pruneDeadClients() {
    for (const client of Array.from(this.clients)) {
      const res = client?.res || client;
      if (!res || res.writableEnded || res.destroyed) this.clients.delete(client);
    }
  }
}

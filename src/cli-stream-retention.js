import { getSharedPtyTransportBatcher } from './pty-transport-batcher.js';

const DEFAULT_EVENT_LIMIT = 256;
const DEFAULT_BYTE_LIMIT = 512 * 1024;
const DEFAULT_TTL_MS = 30 * 60 * 1000;

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/**
 * Owns the bounded, reconnect-only portion of CLI stream delivery. Persisted
 * transcripts remain the replay authority; this cache exists only to bridge a
 * short disconnect and must be retired explicitly when a session terminates.
 */
export function createCliStreamRetention({
  validateScope = () => true,
  isSessionActive = () => false,
  batcher = getSharedPtyTransportBatcher(),
  recentEventLimit = DEFAULT_EVENT_LIMIT,
  recentByteLimit = DEFAULT_BYTE_LIMIT,
  recentTtlMs = DEFAULT_TTL_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  setImmediateFn = setImmediate,
  decorateBatch = null,
  log = () => {},
} = {}) {
  const subscribers = new Map();
  const recentEvents = new Map();
  const keysBySession = new Map();
  const eventLimit = positiveInteger(recentEventLimit, DEFAULT_EVENT_LIMIT);
  const byteLimit = positiveInteger(recentByteLimit, DEFAULT_BYTE_LIMIT);
  const ttlMs = positiveInteger(recentTtlMs, DEFAULT_TTL_MS);

  const streamKey = (slug, sessionId) => `${slug}::${sessionId}`;

  function rememberKey(key, sessionId) {
    const id = String(sessionId || '');
    let keys = keysBySession.get(id);
    if (!keys) {
      keys = new Set();
      keysBySession.set(id, keys);
    }
    keys.add(key);
  }

  function forgetKeyIfUnused(key, sessionId) {
    if (subscribers.has(key) || recentEvents.has(key)) return;
    const id = String(sessionId || '');
    const keys = keysBySession.get(id);
    if (!keys) return;
    keys.delete(key);
    if (keys.size === 0) keysBySession.delete(id);
  }

  function register(slug, sessionId, response) {
    if (!validateScope(slug, sessionId)) return () => {};
    const key = streamKey(slug, sessionId);
    rememberKey(key, sessionId);
    let targets = subscribers.get(key);
    if (!targets) {
      targets = new Set();
      subscribers.set(key, targets);
    }
    targets.add(response);
    log(`[cli-stream] ${sessionId}: live subscriber registered (${targets.size} active)`);

    const recent = recentEvents.get(key);
    if (recent?.events?.length) {
      const payloads = recent.events.map(event => `data: ${JSON.stringify(event)}\n\n`);
      setImmediateFn(() => {
        if (!targets.has(response) || response.writableEnded || response.destroyed) return;
        for (const payload of payloads) {
          try { response.write(payload); }
          catch { targets.delete(response); break; }
        }
      });
    }

    let cleaned = false;
    return () => {
      if (cleaned) return;
      cleaned = true;
      const current = subscribers.get(key);
      if (!current) return;
      current.delete(response);
      if (current.size === 0) subscribers.delete(key);
      if (current.size === 0 && !isSessionActive(sessionId)) {
        const retained = recentEvents.get(key);
        if (retained?.cleanupTimer) clearTimeoutFn(retained.cleanupTimer);
        recentEvents.delete(key);
      }
      forgetKeyIfUnused(key, sessionId);
      log(`[cli-stream] ${sessionId}: live subscriber removed (${current.size} active)`);
    };
  }

  function rememberEvent(key, sessionId, event) {
    rememberKey(key, sessionId);
    let recent = recentEvents.get(key);
    if (!recent) {
      recent = { events: [], bytes: 0, cleanupTimer: null };
      recentEvents.set(key, recent);
    }
    const bytes = Buffer.byteLength(event?.data || '', 'utf8');
    recent.events.push(event);
    recent.bytes += bytes;
    while (recent.events.length > eventLimit || recent.bytes > byteLimit) {
      const dropped = recent.events.shift();
      recent.bytes -= Buffer.byteLength(dropped?.data || '', 'utf8');
    }
    if (recent.cleanupTimer) clearTimeoutFn(recent.cleanupTimer);
    recent.cleanupTimer = setTimeoutFn(() => {
      recentEvents.delete(key);
      forgetKeyIfUnused(key, sessionId);
    }, ttlMs);
    recent.cleanupTimer?.unref?.();
  }

  function publishNow(slug, sessionId, event) {
    if (!validateScope(slug, sessionId)) return 0;
    const key = streamKey(slug, sessionId);
    rememberEvent(key, sessionId, event);
    const targets = subscribers.get(key);
    if (!targets || targets.size === 0) return 0;
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    const selected = Array.from(targets);
    setImmediateFn(() => {
      for (const response of selected) {
        if (!targets.has(response)) continue;
        if (response.writableEnded || response.destroyed) {
          targets.delete(response);
          continue;
        }
        try { response.write(payload); }
        catch { targets.delete(response); }
      }
      if (targets.size === 0) subscribers.delete(key);
    });
    return selected.length;
  }

  function publish(slug, sessionId, event) {
    if (event?.type === 'cli-raw' && event?.data != null) {
      batcher.enqueue(sessionId, event.data, {
        flush: payload => {
          const batchedEvent = { ...event, data: payload.toString() };
          const decorated = typeof decorateBatch === 'function'
            ? decorateBatch({ slug, sessionId, event: batchedEvent, payload })
            : batchedEvent;
          publishNow(slug, sessionId, decorated || batchedEvent);
        },
      });
      return countSubscribers(slug, sessionId);
    }
    return publishNow(slug, sessionId, event);
  }

  function countSubscribers(slug = null, sessionId = null) {
    if (slug && sessionId) return subscribers.get(streamKey(slug, sessionId))?.size || 0;
    let count = 0;
    for (const targets of subscribers.values()) count += targets.size;
    return count;
  }

  function retire(sessionId, { endSubscribers = true } = {}) {
    const id = String(sessionId || '');
    batcher.close(id);
    const keys = [...(keysBySession.get(id) || [])];
    let retiredSubscribers = 0;
    let retiredEvents = 0;
    let retiredBytes = 0;
    for (const key of keys) {
      const recent = recentEvents.get(key);
      if (recent?.cleanupTimer) clearTimeoutFn(recent.cleanupTimer);
      retiredEvents += recent?.events?.length || 0;
      retiredBytes += recent?.bytes || 0;
      recentEvents.delete(key);
      const targets = subscribers.get(key);
      if (targets) {
        retiredSubscribers += targets.size;
        if (endSubscribers) {
          for (const response of targets) {
            try { if (!response.writableEnded && !response.destroyed) response.end(); } catch { /* best effort */ }
          }
        }
      }
      subscribers.delete(key);
    }
    keysBySession.delete(id);
    return { sessionId: id, retiredSubscribers, retiredEvents, retiredBytes };
  }

  function snapshot() {
    let subscriberCount = 0;
    let eventCount = 0;
    let eventBytes = 0;
    let cleanupTimers = 0;
    for (const targets of subscribers.values()) subscriberCount += targets.size;
    for (const recent of recentEvents.values()) {
      eventCount += recent.events.length;
      eventBytes += recent.bytes;
      if (recent.cleanupTimer) cleanupTimers += 1;
    }
    return {
      subscriberSessions: subscribers.size,
      subscriberCount,
      recentSessions: recentEvents.size,
      recentEventCount: eventCount,
      recentEventBytes: eventBytes,
      cleanupTimers,
      trackedSessionIds: keysBySession.size,
      limits: { eventsPerSession: eventLimit, bytesPerSession: byteLimit, ttlMs },
      transport: batcher.snapshot?.() || null,
    };
  }

  return Object.freeze({ register, publish, retire, countSubscribers, snapshot });
}

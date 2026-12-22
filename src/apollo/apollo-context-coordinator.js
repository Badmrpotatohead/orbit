const DEFAULT_MAX_INFLIGHT_CONTEXTS = 16;

// Keep the key explicit. Adding context-bearing state must be a deliberate
// schema change instead of accidentally sharing a build through object order.
export function createApolloContextIdentity({
  slug = null,
  conversationId = null,
  finding = null,
  mobileChat = false,
  model = null,
  personality = null,
  memoryRevision = null,
  onboardingRevision = null,
  preferenceRevision = null,
  projectRevision = null,
  traceRevision = null,
  turnRevision = null,
} = {}) {
  return JSON.stringify([
    slug || null,
    conversationId || null,
    finding || null,
    mobileChat === true,
    model || null,
    personality || null,
    memoryRevision || null,
    onboardingRevision || null,
    preferenceRevision ?? null,
    projectRevision || null,
    traceRevision || null,
    turnRevision || null,
  ]);
}

export function createApolloContextCoordinator({ maxEntries = DEFAULT_MAX_INFLIGHT_CONTEXTS } = {}) {
  const boundedMax = Math.max(1, Math.min(64, Math.floor(Number(maxEntries) || DEFAULT_MAX_INFLIGHT_CONTEXTS)));
  const inflight = new Map();

  return {
    get size() { return inflight.size; },

    run(identity, builder) {
      const key = String(identity || '');
      const existing = inflight.get(key);
      if (existing) return existing;

      // Eviction only drops the coalescing reference. It never cancels a build
      // already serving a request, and it keeps memory bounded without timers.
      if (inflight.size >= boundedMax) {
        const oldestKey = inflight.keys().next().value;
        if (oldestKey !== undefined) inflight.delete(oldestKey);
      }

      let pending;
      try { pending = Promise.resolve(builder()); }
      catch (error) { pending = Promise.reject(error); }
      inflight.set(key, pending);
      pending.finally(() => {
        if (inflight.get(key) === pending) inflight.delete(key);
      }).catch(() => {});
      return pending;
    },

    invalidate() {
      inflight.clear();
    },
  };
}

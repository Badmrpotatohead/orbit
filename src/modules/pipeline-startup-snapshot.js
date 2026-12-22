(function installOrbitPipelineStartupSnapshot(root) {
  'use strict';

  const STORAGE_KEY = 'orbit.pipeline.startup-snapshot.v1';
  const VERSION = 1;
  const MAX_ITEMS = 160;
  const MAX_BYTES = 1_500_000;
  const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

  function encode(items, { savedAt = Date.now() } = {}) {
    if (!Array.isArray(items)) return null;
    let boundedItems = items.filter(item => item && typeof item === 'object').slice(0, MAX_ITEMS);

    try {
      let serialized = JSON.stringify({ version: VERSION, savedAt, items: boundedItems });
      while (serialized.length > MAX_BYTES && boundedItems.length > 1) {
        boundedItems = boundedItems.slice(0, Math.max(1, Math.floor(boundedItems.length * 0.75)));
        serialized = JSON.stringify({ version: VERSION, savedAt, items: boundedItems });
      }
      return serialized.length <= MAX_BYTES ? serialized : null;
    } catch {
      return null;
    }
  }

  // `pipelineOutcome` is the SERVER's disposition — it decides whether a card is
  // a red actionable failure. Persisting it across a restart means a cached
  // verdict can outlive the server that produced it: after Clear All Failed and
  // a server upgrade, a row the new server calls resolved still repainted as an
  // error from this snapshot, and stayed that way until a live poll landed.
  //
  // The snapshot exists to paint layout instantly, not to assert verdicts. A
  // restored row is provisional, so it renders with no disposition until the
  // first live poll stamps one. Fewer red badges for a moment beats a wrong one
  // that survives the fix for it.
  function stripServerComputedDisposition(item) {
    if (!item || typeof item !== 'object' || item.pipelineOutcome === undefined) return item;
    const { pipelineOutcome, ...rest } = item;
    return rest;
  }

  function decode(serialized, { now = Date.now() } = {}) {
    if (typeof serialized !== 'string' || serialized.length === 0 || serialized.length > MAX_BYTES) return [];
    try {
      const snapshot = JSON.parse(serialized);
      if (snapshot?.version !== VERSION || !Array.isArray(snapshot.items)) return [];
      const savedAt = Number(snapshot.savedAt);
      if (!Number.isFinite(savedAt) || savedAt <= 0 || now - savedAt > MAX_AGE_MS) return [];
      return snapshot.items
        .filter(item => item && typeof item === 'object')
        .slice(0, MAX_ITEMS)
        .map(stripServerComputedDisposition);
    } catch {
      return [];
    }
  }

  root.OrbitPipelineStartupSnapshot = Object.freeze({
    STORAGE_KEY,
    VERSION,
    MAX_ITEMS,
    MAX_BYTES,
    MAX_AGE_MS,
    encode,
    decode,
  });
}(typeof globalThis !== 'undefined' ? globalThis : window));

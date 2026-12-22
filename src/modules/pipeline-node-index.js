// Prompt #6579 — derived index of currently mounted Pipeline reducer cards.
// Canonical row data remains in OrbitPipelineStore; this map stores DOM identity
// and section ownership only and rejects stale/duplicate entries eagerly.
(function installPipelineNodeIndex(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.OrbitPipelineNodeIndex = api;
})(typeof globalThis !== 'undefined' ? globalThis : window, function createPipelineNodeIndexApi() {
  'use strict';

  const REBUILD_REASONS = new Set([
    'initial-load', 'explicit-refresh', 'sequence-recovery', 'generation-reset', 'schema-reset', 'invariant-repair',
  ]);

  function nodeSection(node) {
    return String(node?.dataset?.rpReducerOwned || node?.parentElement?.dataset?.rpReducerCards || '');
  }

  function createPipelineNodeIndex() {
    const entries = new Map();
    let rebuilds = 0;
    let duplicates = 0;
    let rejected = 0;

    function unregister(key, node = null) {
      const normalizedKey = String(key ?? '');
      const current = entries.get(normalizedKey);
      if (!current || (node && current.node !== node)) return false;
      entries.delete(normalizedKey);
      return true;
    }

    function register(key, node, section) {
      const normalizedKey = String(key ?? '').trim();
      const normalizedSection = String(section ?? '').trim();
      if (!normalizedKey || !node || node.isConnected !== true || !normalizedSection) {
        rejected += 1;
        return false;
      }
      const actualSection = nodeSection(node);
      if (actualSection && actualSection !== normalizedSection) {
        rejected += 1;
        return false;
      }
      const existing = entries.get(normalizedKey);
      if (existing && existing.node !== node) {
        duplicates += 1;
        throw new Error(`Duplicate mounted Pipeline render key: ${normalizedKey}`);
      }
      entries.set(normalizedKey, { node, section: normalizedSection });
      return true;
    }

    function get(key, expectedSection = null) {
      const normalizedKey = String(key ?? '');
      const entry = entries.get(normalizedKey);
      if (!entry) return null;
      const actualSection = nodeSection(entry.node);
      if (entry.node.isConnected !== true || !actualSection || actualSection !== entry.section
          || (expectedSection != null && entry.section !== String(expectedSection))) {
        entries.delete(normalizedKey);
        rejected += 1;
        return null;
      }
      return entry.node;
    }

    function unregisterNode(node) {
      if (!node) return false;
      const key = String(node?.dataset?.renderKey || '');
      return key ? unregister(key, node) : false;
    }

    function clear() {
      const count = entries.size;
      entries.clear();
      return count;
    }

    function rebuild(rootElement, reason) {
      if (!REBUILD_REASONS.has(String(reason || ''))) throw new Error(`Pipeline node-index rebuild is not allowed for: ${reason || 'unspecified'}`);
      const next = new Map();
      const nodes = rootElement?.querySelectorAll?.('[data-rp-reducer-cards] > [data-render-key]') || [];
      for (const node of nodes) {
        if (node.isConnected !== true) continue;
        const key = String(node.dataset?.renderKey || '').trim();
        const section = nodeSection(node);
        if (!key || !section) continue;
        if (next.has(key) && next.get(key).node !== node) {
          duplicates += 1;
          throw new Error(`Duplicate mounted Pipeline render key during ${reason}: ${key}`);
        }
        next.set(key, { node, section });
      }
      entries.clear();
      for (const [key, value] of next) entries.set(key, value);
      rebuilds += 1;
      return entries.size;
    }

    function snapshot() {
      const invalid = [];
      const sections = {};
      for (const [key, entry] of entries) {
        const actualSection = nodeSection(entry.node);
        if (entry.node.isConnected !== true || actualSection !== entry.section) invalid.push(key);
        sections[entry.section] = (sections[entry.section] || 0) + 1;
      }
      return Object.freeze({ size: entries.size, rebuilds, duplicates, rejected, invalid: Object.freeze(invalid), sections: Object.freeze(sections) });
    }

    function mountedEntries() {
      return Object.freeze([...entries].map(([key, entry]) => Object.freeze({ key, node: entry.node, section: entry.section })));
    }

    return Object.freeze({ register, get, unregister, unregisterNode, clear, rebuild, snapshot, mountedEntries });
  }

  return Object.freeze({ REBUILD_REASONS, createPipelineNodeIndex });
});

(function installOrbitBoundedStatusPathList(root, factory) {
  'use strict';
  const api = Object.freeze(factory());
  root.OrbitBoundedStatusPathList = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
}(typeof globalThis !== 'undefined' ? globalThis : window, function createBoundedStatusPathList() {
  'use strict';

  // #7405 — operator-facing status copy may preview this many paths inline.
  // Two or three paths stay fully inline (the common dirty checkout). A fourth
  // path is the remainder case: "a, b, c, and N more". The full list is never
  // discarded; callers keep the original array for expanders and copy.
  const STATUS_INLINE_PATH_LIMIT = 3;

  function normalizeStatusPaths(paths) {
    if (!Array.isArray(paths)) return [];
    const seen = new Set();
    const list = [];
    for (const value of paths) {
      const path = String(value || '').trim();
      if (!path || seen.has(path)) continue;
      seen.add(path);
      list.push(path);
    }
    return list;
  }

  function formatBoundedPathList(paths, limit = STATUS_INLINE_PATH_LIMIT) {
    const list = normalizeStatusPaths(paths);
    const resolvedLimit = Math.max(1, Math.floor(Number(limit) || STATUS_INLINE_PATH_LIMIT));
    const shown = list.slice(0, resolvedLimit);
    const remainder = Math.max(0, list.length - shown.length);
    const preview = remainder > 0
      ? `${shown.join(', ')}, and ${remainder} more`
      : shown.join(', ');
    return Object.freeze({
      paths: Object.freeze([...list]),
      shown: Object.freeze([...shown]),
      remainder,
      preview,
      truncated: remainder > 0,
      limit: resolvedLimit,
    });
  }

  function formatBoundedPathPreview(paths, limit = STATUS_INLINE_PATH_LIMIT) {
    return formatBoundedPathList(paths, limit).preview;
  }

  return {
    STATUS_INLINE_PATH_LIMIT,
    normalizeStatusPaths,
    formatBoundedPathList,
    formatBoundedPathPreview,
  };
}));

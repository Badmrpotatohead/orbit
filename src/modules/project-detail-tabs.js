(function (root) {
  const REMOVED_PREVIEW_TAB_TYPES = new Set(['preview', 'browser']);

  function isRemovedPreviewTabType(type) {
    return REMOVED_PREVIEW_TAB_TYPES.has(String(type || ''));
  }

  function normalizeRemovedPreviewTabId(instanceId) {
    const raw = String(instanceId || '');
    const type = raw.replace(/_\d+$/, '');
    return isRemovedPreviewTabType(type) ? 'servers_1' : raw;
  }

  function normalizeProjectDetailTabConfig(config) {
    const source = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
    const rawOrder = Array.isArray(source.order) ? source.order : [];
    const rawClosed = Array.isArray(source.closed) ? source.closed : [];

    const order = [];
    const closed = [];
    const seenOrder = new Set();
    const seenClosed = new Set();
    let orderChanged = false;
    let closedChanged = false;

    for (const id of rawOrder) {
      const normalized = normalizeRemovedPreviewTabId(id);
      if (normalized !== id) orderChanged = true;
      if (seenOrder.has(normalized)) {
        orderChanged = true;
        continue;
      }
      seenOrder.add(normalized);
      order.push(normalized);
    }

    for (const id of rawClosed) {
      const normalized = normalizeRemovedPreviewTabId(id);
      if (normalized !== id) closedChanged = true;
      if (seenClosed.has(normalized)) {
        closedChanged = true;
        continue;
      }
      seenClosed.add(normalized);
      closed.push(normalized);
    }

    return {
      order,
      closed,
      orderChanged,
      closedChanged,
      changed: orderChanged || closedChanged,
    };
  }

  root.orbitProjectDetailTabs = {
    isRemovedPreviewTabType,
    normalizeRemovedPreviewTabId,
    normalizeProjectDetailTabConfig,
  };
})(typeof window !== 'undefined' ? window : globalThis);

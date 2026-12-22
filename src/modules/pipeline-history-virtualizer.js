// Prompt #6579 — variable-height Pipeline History virtualization authority.
// The model owns numeric measurements and render keys only. It never retains
// card nodes, listeners, observers, or any other renderer resource.
(function installPipelineHistoryVirtualizer(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.OrbitPipelineHistoryVirtualizer = api;
})(typeof globalThis !== 'undefined' ? globalThis : window, function createPipelineHistoryVirtualizerApi() {
  'use strict';

  const DEFAULT_ESTIMATED_HEIGHT = 176;
  const DEFAULT_OVERSCAN = 8;
  const DEFAULT_MAX_MOUNTED = 100;

  function finite(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function createHistoryVirtualizer(options = {}) {
    const estimatedHeight = Math.max(1, finite(options.estimatedHeight, DEFAULT_ESTIMATED_HEIGHT));
    const overscan = Math.max(0, Math.floor(finite(options.overscan, DEFAULT_OVERSCAN)));
    const maxMounted = Math.min(DEFAULT_MAX_MOUNTED, Math.max(1, Math.floor(finite(options.maxMounted, DEFAULT_MAX_MOUNTED))));
    const heights = new Map();
    let models = [];
    let keys = [];
    let keyToIndex = new Map();
    let offsets = [0];

    function keyOf(model) {
      return String(model?.renderKey ?? '');
    }

    function rebuildOffsets(fromIndex = 0) {
      const start = Math.max(0, Math.min(keys.length, Math.floor(finite(fromIndex, 0))));
      if (start === 0 || offsets.length !== keys.length + 1) offsets = new Array(keys.length + 1).fill(0);
      for (let index = start; index < keys.length; index += 1) {
        offsets[index + 1] = offsets[index] + (heights.get(keys[index]) || estimatedHeight);
      }
      offsets.length = keys.length + 1;
    }

    function setModels(nextModels) {
      models = Array.isArray(nextModels) ? nextModels.slice() : [];
      keys = models.map(keyOf);
      keyToIndex = new Map();
      keys.forEach((key, index) => {
        if (!key) throw new TypeError(`Pipeline History row at index ${index} has no canonical render key`);
        if (keyToIndex.has(key)) throw new Error(`Duplicate Pipeline History render key: ${key}`);
        keyToIndex.set(key, index);
      });
      rebuildOffsets(0);
      return models.length;
    }

    function firstIndexAfter(offset) {
      let low = 0;
      let high = keys.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (offsets[middle + 1] <= offset) low = middle + 1;
        else high = middle;
      }
      return Math.min(keys.length, low);
    }

    function boundedRange(visibleStart, visibleEnd) {
      let start = Math.max(0, visibleStart - overscan);
      let end = Math.min(keys.length, visibleEnd + overscan);
      if (end - start > maxMounted) {
        const visibleCount = Math.max(1, visibleEnd - visibleStart);
        const spare = Math.max(0, maxMounted - visibleCount);
        start = Math.max(0, visibleStart - Math.floor(spare / 2));
        end = Math.min(keys.length, start + maxMounted);
        start = Math.max(0, end - maxMounted);
      }
      return { start, end };
    }

    function calculateWindow(input = {}) {
      const viewportHeight = Math.max(1, finite(input.viewportHeight, 1));
      const localScrollTop = Math.max(0, finite(input.scrollTop, 0) - finite(input.sectionTop, 0));
      const visibleStart = firstIndexAfter(localScrollTop);
      const visibleEnd = Math.max(visibleStart + (visibleStart < keys.length ? 1 : 0), firstIndexAfter(localScrollTop + viewportHeight) + 1);
      const range = boundedRange(visibleStart, Math.min(keys.length, visibleEnd));
      return Object.freeze({
        ...range,
        visibleStart,
        visibleEnd: Math.min(keys.length, visibleEnd),
        topSpacer: offsets[range.start] || 0,
        bottomSpacer: Math.max(0, offsets[keys.length] - (offsets[range.end] || 0)),
        totalHeight: offsets[keys.length] || 0,
        models: Object.freeze(models.slice(range.start, range.end)),
        keys: Object.freeze(keys.slice(range.start, range.end)),
        mountedCount: range.end - range.start,
      });
    }

    function captureAnchor(localScrollTop) {
      if (!keys.length) return null;
      const index = Math.min(keys.length - 1, firstIndexAfter(Math.max(0, finite(localScrollTop, 0))));
      return Object.freeze({ key: keys[index], index, inset: Math.max(0, finite(localScrollTop, 0) - offsets[index]) });
    }

    function restoreAnchor(anchor) {
      if (!anchor || !keys.length) return 0;
      const exact = keyToIndex.get(String(anchor.key));
      const index = exact == null ? Math.min(keys.length - 1, Math.max(0, Math.floor(finite(anchor.index, 0)))) : exact;
      return Math.max(0, offsets[index] + Math.max(0, finite(anchor.inset, 0)));
    }

    function measure(key, height, anchor = null) {
      const normalizedKey = String(key ?? '');
      const index = keyToIndex.get(normalizedKey);
      const nextHeight = Math.max(1, finite(height, 0));
      if (index == null || !nextHeight) return Object.freeze({ changed: false, scrollCorrection: 0 });
      const previous = heights.get(normalizedKey) || estimatedHeight;
      if (Math.abs(previous - nextHeight) < 0.5) return Object.freeze({ changed: false, scrollCorrection: 0 });
      const anchorIndex = anchor ? keyToIndex.get(String(anchor.key)) : null;
      heights.set(normalizedKey, nextHeight);
      rebuildOffsets(index);
      return Object.freeze({
        changed: true,
        previous,
        height: nextHeight,
        delta: nextHeight - previous,
        scrollCorrection: anchorIndex != null && index < anchorIndex ? nextHeight - previous : 0,
      });
    }

    function positionForKey(key, input = {}) {
      const index = keyToIndex.get(String(key ?? ''));
      if (index == null) return null;
      const viewportHeight = Math.max(1, finite(input.viewportHeight, 1));
      const rowHeight = offsets[index + 1] - offsets[index];
      const align = input.align || 'center';
      let localScrollTop = offsets[index];
      if (align === 'center') localScrollTop = offsets[index] - Math.max(0, (viewportHeight - rowHeight) / 2);
      if (align === 'end') localScrollTop = offsets[index + 1] - viewportHeight;
      return Object.freeze({
        key: keys[index],
        index,
        localScrollTop: Math.max(0, Math.min(localScrollTop, Math.max(0, offsets[keys.length] - viewportHeight))),
        offsetTop: offsets[index],
        height: rowHeight,
      });
    }

    function windowForKey(key) {
      const index = keyToIndex.get(String(key ?? ''));
      if (index == null) return null;
      const half = Math.floor((maxMounted - 1) / 2);
      let start = Math.max(0, index - half);
      let end = Math.min(keys.length, start + maxMounted);
      start = Math.max(0, end - maxMounted);
      return Object.freeze({
        start,
        end,
        topSpacer: offsets[start] || 0,
        bottomSpacer: Math.max(0, offsets[keys.length] - (offsets[end] || 0)),
        totalHeight: offsets[keys.length] || 0,
        models: Object.freeze(models.slice(start, end)),
        keys: Object.freeze(keys.slice(start, end)),
        mountedCount: end - start,
      });
    }

    function windowRange(startValue, endValue) {
      const start = Math.max(0, Math.min(keys.length, Math.floor(finite(startValue, 0))));
      const end = Math.max(start, Math.min(keys.length, Math.floor(finite(endValue, start))));
      if (end - start > maxMounted) throw new RangeError(`Pipeline History mounted range exceeds hard bound ${maxMounted}`);
      return Object.freeze({
        start,
        end,
        topSpacer: offsets[start] || 0,
        bottomSpacer: Math.max(0, offsets[keys.length] - (offsets[end] || 0)),
        totalHeight: offsets[keys.length] || 0,
        models: Object.freeze(models.slice(start, end)),
        keys: Object.freeze(keys.slice(start, end)),
        mountedCount: end - start,
      });
    }

    function snapshot() {
      return Object.freeze({ rowCount: keys.length, measuredCount: heights.size, totalHeight: offsets[keys.length] || 0, overscan, maxMounted });
    }

    return Object.freeze({
      setModels,
      calculateWindow,
      captureAnchor,
      restoreAnchor,
      measure,
      positionForKey,
      windowForKey,
      windowRange,
      indexOf: (key) => keyToIndex.get(String(key ?? '')) ?? -1,
      heightForKey: (key) => heights.get(String(key ?? '')) || estimatedHeight,
      snapshot,
    });
  }

  return Object.freeze({ DEFAULT_ESTIMATED_HEIGHT, DEFAULT_OVERSCAN, DEFAULT_MAX_MOUNTED, createHistoryVirtualizer });
});

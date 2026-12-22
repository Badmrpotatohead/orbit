// Prompt #5502 — default-off pipeline viewport instrumentation.
// Enable from DevTools with:
//   window.__rpViewportAudit = true; window.rpViewportAuditStart();
(function installPipelineViewportAudit() {
  'use strict';

  const state = {
    active: false,
    sequence: 0,
    records: [],
    mutationTotal: 0,
    mutationObserver: null,
    mutationTimer: null,
    layoutShiftObserver: null,
    innerHtmlDescriptor: null,
    innerHtmlSetter: null,
  };

  const wrappedEntries = new Map();
  const entryKinds = new Map([
    ['rpPipelineRender', 'full-render'],
    ['rpPipelinePatchSingleCard', 'in-place-card-patch'],
    ['_rpUpdateSingleCard', 'fingerprint-card-patch'],
    ['_rpReplaceObservedCard', 'card-node-replacement'],
    ['_rpInsertPipelineCard', 'direct-card-insert'],
    ['_rpRemovePipelineItemFromUi', 'direct-card-remove'],
    ['_rpPatchPipelineContent', 'keyed-list-reconcile'],
    ['_rpFlushLayoutNow', 'layout-flush'],
    ['_rpFreezeRefreshDataOnly', 'freeze-data-only'],
    ['_rpFreezeRenderNewSectionButtons', 'freeze-button-insert-remove'],
    ['_rpFreezeFlushNewBucket', 'freeze-user-reveal'],
    ['_rpNormalizePipelineSections', 'section-divider-reconcile'],
    ['rpPipelineRefresh', 'poll-refresh'],
    ['rpPipelineForceRefresh', 'force-refresh'],
    ['_rpRestorePipelineViewport', 'scroll-restore'],
    ['rpSetFeedFilter', 'filter-change'],
    ['rpSetFeedMode', 'feed-mode-change'],
  ]);

  function isEnabled() {
    return window.__rpViewportAudit === true;
  }

  function now() {
    return window.performance?.now?.() ?? Date.now();
  }

  function selectorFor(node) {
    if (!node || node.nodeType !== 1) return null;
    if (node.id) return `#${node.id}`;
    const parts = [];
    let cursor = node;
    while (cursor && cursor.nodeType === 1 && parts.length < 4) {
      let part = String(cursor.tagName || 'node').toLowerCase();
      const classes = Array.from(cursor.classList || []).slice(0, 2);
      if (classes.length) part += `.${classes.join('.')}`;
      const parent = cursor.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children || []).filter(child => child.tagName === cursor.tagName);
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(cursor) + 1})`;
      }
      parts.unshift(part);
      cursor = parent;
      if (cursor?.id) {
        parts.unshift(`#${cursor.id}`);
        break;
      }
    }
    return parts.join(' > ');
  }

  function rectSnapshot(rect) {
    if (!rect) return null;
    return {
      x: Math.round(rect.x ?? rect.left ?? 0),
      y: Math.round(rect.y ?? rect.top ?? 0),
      width: Math.round(rect.width ?? 0),
      height: Math.round(rect.height ?? 0),
    };
  }

  function pipelineMetrics() {
    const list = document.getElementById('rp-pipeline-list');
    const content = document.getElementById('rp-pipeline-content');
    if (!list) return { present: false };
    const cards = Array.from(list.querySelectorAll('.rp-pipeline-card, .rp-coordinator-card')).slice(0, 40);
    const widths = cards.map(card => Math.round(card.getBoundingClientRect?.().width || card.clientWidth || 0));
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(list) : null;
    return {
      present: true,
      scrollTop: Math.round(list.scrollTop || 0),
      scrollLeft: Math.round(list.scrollLeft || 0),
      clientWidth: Math.round(list.clientWidth || 0),
      scrollWidth: Math.round(list.scrollWidth || 0),
      clientHeight: Math.round(list.clientHeight || 0),
      scrollHeight: Math.round(list.scrollHeight || 0),
      verticalScrollbar: (list.scrollHeight || 0) > (list.clientHeight || 0),
      horizontalScrollbar: (list.scrollWidth || 0) > (list.clientWidth || 0),
      scrollbarGutter: style?.scrollbarGutter || '',
      listRect: rectSnapshot(list.getBoundingClientRect?.()),
      contentRect: rectSnapshot(content?.getBoundingClientRect?.()),
      cardCount: cards.length,
      cardWidthMin: widths.length ? Math.min(...widths) : 0,
      cardWidthMax: widths.length ? Math.max(...widths) : 0,
    };
  }

  function stackTop() {
    const lines = String(new Error().stack || '').split('\n').map(line => line.trim());
    return lines.find(line => line && !line.includes('pipeline-viewport-audit') && !/^Error$/.test(line)) || '';
  }

  function appendRecord(record) {
    if (!isEnabled()) return record;
    state.records.push(record);
    if (state.records.length > 10000) state.records.splice(0, state.records.length - 10000);
    window.__rpViewportAuditLog = state.records;
    try { console.info('[rp-viewport-audit]', record); } catch {}
    return record;
  }

  function begin(name, kind, detail = {}) {
    if (!isEnabled()) return null;
    ensureRuntime();
    return {
      id: ++state.sequence,
      name,
      kind,
      detail,
      startedAt: now(),
      stackTop: stackTop(),
      mutationStart: state.mutationTotal,
      before: pipelineMetrics(),
    };
  }

  function end(token, outcome = {}) {
    if (!token || !isEnabled()) return;
    const after = pipelineMetrics();
    const before = token.before || {};
    const delta = {
      scrollTop: (after.scrollTop || 0) - (before.scrollTop || 0),
      scrollLeft: (after.scrollLeft || 0) - (before.scrollLeft || 0),
      clientWidth: (after.clientWidth || 0) - (before.clientWidth || 0),
      scrollWidth: (after.scrollWidth || 0) - (before.scrollWidth || 0),
      clientHeight: (after.clientHeight || 0) - (before.clientHeight || 0),
      scrollHeight: (after.scrollHeight || 0) - (before.scrollHeight || 0),
      listX: (after.listRect?.x || 0) - (before.listRect?.x || 0),
      contentX: (after.contentRect?.x || 0) - (before.contentRect?.x || 0),
      cardWidthMin: (after.cardWidthMin || 0) - (before.cardWidthMin || 0),
      cardWidthMax: (after.cardWidthMax || 0) - (before.cardWidthMax || 0),
    };
    const vertical = delta.scrollTop !== 0 || delta.clientHeight !== 0 || delta.scrollHeight !== 0;
    const horizontal = delta.scrollLeft !== 0 || delta.clientWidth !== 0 || delta.scrollWidth !== 0
      || delta.listX !== 0 || delta.contentX !== 0 || delta.cardWidthMin !== 0 || delta.cardWidthMax !== 0;
    appendRecord({
      type: 'entry',
      id: token.id,
      at: Math.round(token.startedAt),
      durationMs: Math.round((now() - token.startedAt) * 10) / 10,
      caller: token.name,
      kind: token.kind,
      stackTop: token.stackTop,
      detail: token.detail,
      before,
      after,
      delta,
      axis: vertical && horizontal ? 'both' : vertical ? 'vertical' : horizontal ? 'horizontal' : 'none',
      mutations: state.mutationTotal - token.mutationStart,
      ...outcome,
    });
  }

  function span(name, kind, detail, callback) {
    if (!isEnabled()) return callback();
    const token = begin(name, kind, detail);
    let result;
    try {
      result = callback();
    } catch (error) {
      end(token, { threw: true, error: String(error?.message || error) });
      throw error;
    }
    if (result && typeof result.then === 'function') {
      return Promise.resolve(result).then(
        value => { end(token, { async: true }); return value; },
        error => { end(token, { async: true, threw: true, error: String(error?.message || error) }); throw error; },
      );
    }
    end(token, { async: false });
    return result;
  }

  function entryDetail(name, args) {
    const options = args?.[name === 'rpPipelinePatchSingleCard' ? 2 : 0] || {};
    if (name === 'rpPipelinePatchSingleCard') {
      const updates = args?.[1] || {};
      return {
        promptNumber: args?.[0] ?? null,
        queueRowId: updates.queueRowId ?? updates.queue_row_id ?? updates.id ?? null,
        status: updates.status ?? null,
        force: options.force === true,
        rebuild: false,
      };
    }
    if (name === '_rpPatchPipelineContent') {
      return {
        target: selectorFor(args?.[0]),
        htmlLength: typeof args?.[1] === 'string' ? args[1].length : null,
        rebuild: false,
      };
    }
    if (name === '_rpReplaceObservedCard') {
      return {
        target: selectorFor(args?.[0]),
        replacement: selectorFor(args?.[1]),
        rebuild: false,
      };
    }
    if (name === '_rpInsertPipelineCard' || name === '_rpRemovePipelineItemFromUi') {
      return { itemId: args?.[0]?.id ?? args?.[0] ?? null, rebuild: false };
    }
    if (name === 'rpSetFeedFilter' || name === 'rpSetFeedMode' || name === '_rpFreezeFlushNewBucket') {
      return { value: args?.[0] ?? null, rebuild: true };
    }
    return {
      force: options.force === true,
      resetScroll: options.resetScroll === true,
      flushReason: options.flushReason || null,
      rebuild: name === 'rpPipelineRender' || name === '_rpFlushLayoutNow' || name === 'rpPipelineForceRefresh',
    };
  }

  function wrapEntry(name, kind) {
    const original = window[name];
    if (typeof original !== 'function' || original.__rpViewportAuditWrapped) return false;
    const wrapped = function(...args) {
      return span(name, kind, entryDetail(name, args), () => original.apply(this, args));
    };
    wrapped.__rpViewportAuditWrapped = true;
    wrapped.__rpViewportAuditOriginal = original;
    wrappedEntries.set(name, wrapped);
    window[name] = wrapped;
    return true;
  }

  function installEntryWrappers() {
    for (const [name, kind] of entryKinds) wrapEntry(name, kind);
  }

  function installMutationObserver() {
    if (state.mutationObserver || typeof MutationObserver !== 'function') return;
    const list = document.getElementById('rp-pipeline-list');
    if (!list) return;
    let bucket = { added: 0, removed: 0, attributes: 0, batches: 0, targets: new Set() };
    state.mutationObserver = new MutationObserver(mutations => {
      for (const mutation of mutations) {
        bucket.batches += 1;
        bucket.added += mutation.addedNodes?.length || 0;
        bucket.removed += mutation.removedNodes?.length || 0;
        if (mutation.type === 'attributes') bucket.attributes += 1;
        const selector = selectorFor(mutation.target);
        if (selector) bucket.targets.add(selector);
      }
      state.mutationTotal += mutations.length;
    });
    state.mutationObserver.observe(list, { childList: true, subtree: true, attributes: true, characterData: true });
    state.mutationTimer = setInterval(() => {
      if (!isEnabled()) return;
      if (bucket.batches || bucket.added || bucket.removed || bucket.attributes) {
        appendRecord({
          type: 'mutations-per-second',
          at: Math.round(now()),
          batches: bucket.batches,
          added: bucket.added,
          removed: bucket.removed,
          replacements: Math.min(bucket.added, bucket.removed),
          attributes: bucket.attributes,
          targets: Array.from(bucket.targets).slice(0, 12),
        });
      }
      bucket = { added: 0, removed: 0, attributes: 0, batches: 0, targets: new Set() };
    }, 1000);
  }

  function installLayoutShiftObserver() {
    if (state.layoutShiftObserver || typeof PerformanceObserver !== 'function') return;
    try {
      state.layoutShiftObserver = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          const sources = Array.from(entry.sources || []).map(source => {
            const previous = rectSnapshot(source.previousRect);
            const current = rectSnapshot(source.currentRect);
            return {
              selector: selectorFor(source.node),
              previous,
              current,
              dx: (current?.x || 0) - (previous?.x || 0),
              dy: (current?.y || 0) - (previous?.y || 0),
              dw: (current?.width || 0) - (previous?.width || 0),
              dh: (current?.height || 0) - (previous?.height || 0),
            };
          });
          const horizontal = sources.some(source => source.dx || source.dw);
          const vertical = sources.some(source => source.dy || source.dh);
          appendRecord({
            type: 'layout-shift',
            at: Math.round(entry.startTime),
            value: entry.value,
            hadRecentInput: entry.hadRecentInput,
            axis: horizontal && vertical ? 'both' : horizontal ? 'horizontal' : vertical ? 'vertical' : 'unknown',
            sources,
          });
        }
      });
      state.layoutShiftObserver.observe({ type: 'layout-shift', buffered: true });
    } catch (error) {
      appendRecord({ type: 'observer-error', observer: 'layout-shift', error: String(error?.message || error) });
    }
  }

  function installInnerHtmlProbe() {
    if (state.innerHtmlSetter || typeof Element === 'undefined') return;
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
    if (!descriptor?.get || !descriptor?.set) return;
    const auditedSetter = function(value) {
      const isPipelineTarget = this?.id === 'rp-pipeline-list' || this?.id === 'rp-pipeline-content';
      if (!isEnabled() || !isPipelineTarget) return descriptor.set.call(this, value);
      return span('innerHTML', 'list-innerHTML', {
        target: selectorFor(this),
        htmlLength: typeof value === 'string' ? value.length : null,
        rebuild: true,
      }, () => descriptor.set.call(this, value));
    };
    Object.defineProperty(Element.prototype, 'innerHTML', { ...descriptor, set: auditedSetter });
    state.innerHtmlDescriptor = descriptor;
    state.innerHtmlSetter = auditedSetter;
  }

  function ensureRuntime() {
    if (!isEnabled()) return false;
    state.active = true;
    installEntryWrappers();
    installMutationObserver();
    installLayoutShiftObserver();
    installInnerHtmlProbe();
    return true;
  }

  function stop() {
    state.mutationObserver?.disconnect();
    state.mutationObserver = null;
    if (state.mutationTimer) clearInterval(state.mutationTimer);
    state.mutationTimer = null;
    state.layoutShiftObserver?.disconnect();
    state.layoutShiftObserver = null;
    if (state.innerHtmlSetter && state.innerHtmlDescriptor) {
      const current = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
      if (current?.set === state.innerHtmlSetter) Object.defineProperty(Element.prototype, 'innerHTML', state.innerHtmlDescriptor);
    }
    state.innerHtmlDescriptor = null;
    state.innerHtmlSetter = null;
    state.active = false;
    window.__rpViewportAudit = false;
  }

  window.rpViewportAuditStart = function() {
    window.__rpViewportAudit = true;
    ensureRuntime();
    appendRecord({ type: 'control', action: 'start', at: Math.round(now()), metrics: pipelineMetrics() });
    return state.records;
  };
  window.rpViewportAuditStop = function() {
    appendRecord({ type: 'control', action: 'stop', at: Math.round(now()), metrics: pipelineMetrics() });
    stop();
    return state.records;
  };
  window.rpViewportAuditClear = function() {
    state.records.length = 0;
    state.mutationTotal = 0;
    window.__rpViewportAuditLog = state.records;
  };
  window.rpViewportAuditExport = function() {
    return JSON.stringify(state.records, null, 2);
  };
  window.rpViewportAuditSpan = span;
  window.rpViewportAuditMetrics = pipelineMetrics;
  window.__rpViewportAuditLog = state.records;

  // Install lightweight wrappers while the flag is OFF. Their disabled path
  // returns the original value directly and does not install observers.
  installEntryWrappers();
})();

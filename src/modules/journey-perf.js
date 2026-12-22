// User-action-to-paint measurements for the desktop dashboard. Request spans
// are unioned so parallel HTTP work is not counted twice.
(function () {
  const active = new Map();
  let clickAt = null;
  let nextGeneration = 1;
  document.addEventListener('click', () => {
    clickAt = performance.now();
    queueMicrotask(() => { clickAt = null; });
  }, true);

  // Backstop for a journey whose paint check is still false after the data
  // request that feeds it. COMPLETIONS_REQUEST_TIMEOUT_MS in the dashboard is
  // 10000; queue and pause fetches use 5000. 12000 covers that completions
  // timeout plus the two paint frames and the pause fetches that follow a
  // queue submit. The timer only drops the sample. A later finish still records
  // if the paint lands first. setTimeout is read off globalThis so the vm
  // renderer test, which has no timer, keeps the entry for its second finish.
  const PAINT_ABANDON_MS = 12000;

  function keyFor(journey, key) { return `${journey}:${key}`; }
  function logger() { return globalThis.console; }
  function warnDrop(journey, reason) {
    const log = logger();
    if (log && typeof log.warn === 'function') log.warn(`[journey-perf] dropped ${journey}: ${reason}`);
  }
  function clearAbandon(entry) {
    if (entry && entry.abandonTimer != null && typeof globalThis.clearTimeout === 'function') {
      globalThis.clearTimeout(entry.abandonTimer);
      entry.abandonTimer = null;
    }
  }
  function begin(journey, key) {
    if (clickAt === null) {
      const log = logger();
      if (log && typeof log.debug === 'function') log.debug(`[journey-perf] ${journey} not started: no click`);
      return false;
    }
    if (!window.orbit?.perf?.record) {
      warnDrop(journey, 'orbit.perf.record is missing');
      return false;
    }
    const previous = active.get(keyFor(journey, key));
    if (previous) clearAbandon(previous);
    active.set(keyFor(journey, key), {
      startedAt: clickAt,
      spans: [],
      expectedRowId: null,
      lastBlocker: null,
      abandonTimer: null,
      generation: nextGeneration++,
    });
    return true;
  }
  function generation(journey, key) {
    return active.get(keyFor(journey, key))?.generation ?? null;
  }
  function drop(journey, key, reason) {
    const mapKey = keyFor(journey, key);
    const entry = active.get(mapKey);
    if (!entry) return false;
    clearAbandon(entry);
    active.delete(mapKey);
    warnDrop(journey, reason || 'abandoned');
    return true;
  }
  function dropIfGeneration(journey, key, entryGeneration, reason) {
    const entry = active.get(keyFor(journey, key));
    if (!entry || entryGeneration == null || entry.generation !== entryGeneration) return false;
    return drop(journey, key, reason);
  }
  function requestStart() { return performance.now(); }
  function requestEnd(journey, key, startedAt) {
    const entry = active.get(keyFor(journey, key));
    const endedAt = performance.now();
    if (entry && Number.isFinite(startedAt) && endedAt >= startedAt) {
      entry.spans.push([Math.max(entry.startedAt, startedAt), endedAt]);
    }
  }
  function requestEndForProjectAndCompletions(slug, completionKey, startedAt) {
    requestEnd('open_project', slug, startedAt);
    requestEnd('load_completions', completionKey, startedAt);
  }
  function expectedQueueRow(key, id) {
    const entry = active.get(keyFor('queue_prompt', key));
    if (entry && Number.isSafeInteger(Number(id)) && Number(id) > 0) entry.expectedRowId = Number(id);
  }
  function requestBusyMs(spans, end) {
    const sorted = spans.map(([from, to]) => [from, Math.min(to, end)])
      .filter(([from, to]) => to > from).sort((a, b) => a[0] - b[0]);
    let busy = 0;
    let current = null;
    for (const span of sorted) {
      if (!current) current = span.slice();
      else if (span[0] <= current[1]) current[1] = Math.max(current[1], span[1]);
      else { busy += current[1] - current[0]; current = span.slice(); }
    }
    if (current) busy += current[1] - current[0];
    return busy;
  }
  function startupServerBusyMs(end) {
    const entries = performance.getEntriesByType('resource') || [];
    return requestBusyMs(entries.filter(item => item.responseEnd > item.startTime)
      .map(item => [item.startTime, item.responseEnd]), end);
  }
  function paintBlocker(stillRendered) {
    try {
      const result = stillRendered();
      if (result === true) return null;
      if (typeof result === 'string' && result) return result;
      return 'not painted';
    } catch (error) {
      return `paint check failed: ${error && error.message ? error.message : 'unknown'}`;
    }
  }
  function scheduleAbandon(journey, key, entry) {
    if (entry.abandonTimer != null || typeof globalThis.setTimeout !== 'function') return;
    const mapKey = keyFor(journey, key);
    entry.abandonTimer = globalThis.setTimeout(() => {
      if (active.get(mapKey) !== entry) return;
      active.delete(mapKey);
      warnDrop(journey, entry.lastBlocker || 'not painted before timeout');
    }, PAINT_ABANDON_MS);
  }
  function finishAfterPaint(journey, key, stillRendered) {
    const mapKey = keyFor(journey, key);
    const entry = active.get(mapKey);
    if (!entry) return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (active.get(mapKey) !== entry) return;
      const blocker = paintBlocker(stillRendered);
      if (blocker) {
        entry.lastBlocker = blocker;
        scheduleAbandon(journey, key, entry);
        return;
      }
      clearAbandon(entry);
      active.delete(mapKey);
      const paintedAt = performance.now();
      const totalMs = Math.max(0, paintedAt - entry.startedAt);
      const spans = entry.spans.length ? entry.spans : journey === 'open_project'
        ? performance.getEntriesByType('resource')
          .filter(item => item.initiatorType === 'fetch' && item.startTime >= entry.startedAt && item.responseEnd <= paintedAt)
          .map(item => [item.startTime, item.responseEnd])
        : [];
      const serverIpcMs = Math.min(totalMs, requestBusyMs(spans, paintedAt));
      window.orbit.perf.record({ journey, totalMs, clientMs: totalMs - serverIpcMs, serverIpcMs });
    }));
  }
  function finishProject(slug, element) {
    finishAfterPaint('open_project', slug, () => element?.isConnected
      && !!element.getClientRects().length
      && !element.textContent?.trim().startsWith('Loading…'));
  }
  function cssEscape(value) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(String(value));
    return String(value).replace(/["\\]/g, '\\$&');
  }
  function openProjectElements(slug) {
    if (typeof document.querySelectorAll !== 'function') return [];
    return Array.from(document.querySelectorAll(`[id^="pd-content-"][data-project="${cssEscape(slug)}"]`));
  }
  function isLoadingPlaceholderText(value) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    return text === 'Loading…' || text === 'progress_activity Loading…';
  }
  function completionsFeedBlocker(feed) {
    if (!feed) return 'completions feed missing';
    const loading = feed.querySelector?.('.bold-completions-__row.is-loading');
    const ready = feed.querySelector?.('.bold-completions-__row:not(.is-loading)');
    if (loading && !ready) return 'completions feed still skeleton';
    return null;
  }
  function openProjectElementBlocker(element) {
    if (!element?.isConnected || !element.getClientRects?.().length) return 'not on screen';
    const feed = element.querySelector?.('.bold-completions-__feed');
    if (feed) return completionsFeedBlocker(feed);
    const queueList = element.querySelector?.('[id^="pd-queue-list-"]');
    if (queueList) {
      const hasRow = !!queueList.querySelector?.('[id^="pd-queue-row-"], [data-queue-row-id]');
      if (!hasRow && isLoadingPlaceholderText(queueList.textContent)) return 'still the loading placeholder';
      return null;
    }
    if (isLoadingPlaceholderText(element.textContent)) return 'still the loading placeholder';
    return null;
  }
  function finishOpenProject(slug) {
    finishAfterPaint('open_project', slug, () => {
      const nodes = openProjectElements(slug);
      if (!nodes.length) return 'project content missing';
      let blocker = 'not on screen';
      for (const element of nodes) {
        const reason = openProjectElementBlocker(element);
        if (!reason) return true;
        if (reason !== 'not on screen') blocker = reason;
      }
      return blocker;
    });
  }
  function completionsRendered(element) {
    if (!element?.isConnected || !element.getClientRects?.().length) return 'not on screen';
    return completionsFeedBlocker(element.querySelector?.('.bold-completions-__feed')) || true;
  }
  function finishCompletions(slug, completionKey, element) {
    const rendered = () => completionsRendered(element);
    finishAfterPaint('open_project', slug, rendered);
    finishAfterPaint('load_completions', completionKey, rendered);
  }
  function finishQueue(key, container) {
    const entry = active.get(keyFor('queue_prompt', key));
    if (!entry?.expectedRowId) return;
    const rowId = entry.expectedRowId;
    finishAfterPaint('queue_prompt', key, () => {
      const row = container?.querySelector?.(`#pd-queue-row-${rowId}, [data-queue-row-id="${rowId}"]`);
      if (!container?.isConnected) return 'queue container missing';
      if (!row) return 'assigned queue row missing';
      if (!row.getClientRects?.().length) return 'assigned queue row not on screen';
      return true;
    });
  }
  function finishRemoteQueue(key, promptId) {
    finishAfterPaint('queue_prompt', key, () => {
      const card = document.querySelector?.(
        `.rp-pipeline-card[data-item-id="outbound-${CSS.escape(String(promptId))}"]`);
      return card ? true : 'outbound pipeline card missing';
    });
  }
  window.OrbitJourneyPerf = { begin, requestStart, requestEnd, startupServerBusyMs,
    requestEndForProjectAndCompletions, expectedQueueRow, finishProject, finishCompletions,
    finishQueue, finishRemoteQueue, finishOpenProject, drop, dropIfGeneration, generation };
})();

// Prompt #5511 — one viewport transaction owns every structural pipeline mutation.
(function installPipelineViewportTransaction(global) {
  'use strict';

  const NAVIGATION_RESET_REASONS = new Set(['user-refresh', 'jump-to-top']);
  const KNOWN_REASONS = new Set([
    ...NAVIGATION_RESET_REASONS,
    // The header Refresh button. Deliberately NOT a navigation reset: Refresh is
    // now the single "show me what's being held" action (it replaced the separate
    // Apply updates button), so pressing it must not throw the reader to the top
    // of the list. 'user-refresh' keeps its reset behaviour for the callers that
    // really are navigation — e.g. after clearing every failed prompt.
    'user-refresh-hold',
    'sse',
    'freeze-refresh',
    'poll',
    'filter',
    'optimistic',
    'layout-flush',
    'render',
  ]);
  let activeTransaction = null;

  function _rpNormalizeViewportReason(reason) {
    const normalized = String(reason || '').trim().toLowerCase();
    return KNOWN_REASONS.has(normalized) ? normalized : 'render';
  }

  function _rpViewportReasonResetsScroll(reason) {
    return NAVIGATION_RESET_REASONS.has(_rpNormalizeViewportReason(reason));
  }

  function _rpViewportTransactionIsActive() {
    return activeTransaction !== null;
  }

  function _rpViewportTransactionRequire(helperName) {
    if (!activeTransaction) {
      throw new Error(`[pipeline-viewport] ${helperName || 'structural mutation'} called outside _rpRunViewportTransaction`);
    }
    return activeTransaction.context;
  }

  function _rpViewportTransactionMarkMutation(helperName) {
    _rpViewportTransactionRequire(helperName);
    activeTransaction.changed = true;
    activeTransaction.mutationCount += 1;
    const normalized = String(helperName || 'structural-mutation');
    if (!activeTransaction.mutationHelpers.includes(normalized)) {
      activeTransaction.mutationHelpers.push(normalized);
    }
  }

  function _rpViewportTransactionAfterRestore(callback) {
    _rpViewportTransactionRequire('_rpViewportTransactionAfterRestore');
    if (typeof callback === 'function') activeTransaction.afterRestore.push(callback);
  }

  function _rpRunViewportTransaction(options, mutate) {
    if (typeof mutate !== 'function') throw new TypeError('Viewport transaction mutate callback is required');
    const request = options && typeof options === 'object' ? options : {};
    const reason = _rpNormalizeViewportReason(request.reason);
    const resetScroll = _rpViewportReasonResetsScroll(reason);
    // A scroll-driven History virtual-window update owns neither a structural
    // viewport restore nor an anchor correction: its virtualizer has already
    // chosen the next window from the current scroll position.  Capturing and
    // restoring the outer viewport here used to synchronously measure every
    // mounted card for each scroll frame, even when no pinned-card placement
    // work was pending.  Other callers retain the #5502/#5511 transaction.
    const preserveViewport = request.preserveViewport !== false;

    if (activeTransaction) {
      if (resetScroll && activeTransaction.snapshot) activeTransaction.snapshot.resetScroll = true;
      return mutate(activeTransaction.context);
    }

    const list = typeof global._rpFindPipelineScrollContainer === 'function'
      ? global._rpFindPipelineScrollContainer()
      : null;
    const snapshot = preserveViewport && typeof global._rpCapturePipelineViewport === 'function'
      ? global._rpCapturePipelineViewport(list, { resetScroll })
      : null;
    const context = Object.freeze({ reason, snapshot, preserveViewport, token: Symbol('pipeline-viewport-transaction') });
    const transaction = {
      context,
      list,
      snapshot,
      changed: false,
      mutationCount: 0,
      mutationHelpers: [],
      afterRestore: [],
      settled: false,
    };
    activeTransaction = transaction;

    const finish = () => {
      if (transaction.settled) return;
      transaction.settled = true;
      let restoreError = null;
      try {
        if (transaction.changed && transaction.snapshot && typeof global._rpRestorePipelineViewport === 'function') {
          global._rpRestorePipelineViewport(transaction.list, transaction.snapshot, {
            reason: transaction.context.reason,
            mutationCount: transaction.mutationCount,
            mutationHelpers: transaction.mutationHelpers.slice(),
          });
        }
      } catch (error) {
        restoreError = error;
      } finally {
        activeTransaction = null;
      }
      for (const callback of transaction.afterRestore) {
        try { callback(); } catch (error) { if (!restoreError) restoreError = error; }
      }
      if (restoreError) throw restoreError;
    };

    let result;
    try {
      result = mutate(context);
    } catch (error) {
      try { finish(); } catch (restoreError) { error.viewportRestoreError = restoreError; }
      throw error;
    }
    if (result && typeof result.then === 'function') {
      return Promise.resolve(result).finally(finish);
    }
    finish();
    return result;
  }

  Object.assign(global, {
    _rpNormalizeViewportReason,
    _rpViewportReasonResetsScroll,
    _rpViewportTransactionIsActive,
    _rpViewportTransactionRequire,
    _rpViewportTransactionMarkMutation,
    _rpViewportTransactionAfterRestore,
    _rpRunViewportTransaction,
  });
})(typeof window !== 'undefined' ? window : globalThis);

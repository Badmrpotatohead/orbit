// Both completion surfaces use these controls and the same answer endpoints.
(function () {
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const rowId = row => Number(row?.queueRowId ?? row?.queue_row_id ?? row?.id);
  function header(row, items) {
    const id = rowId(row);
    if (!Number.isSafeInteger(id) || id <= 0 || !items.some(item => !item.answered)) return '';
    return ` <button type="button" data-verification-request="${id}" onclick="event.stopPropagation();event.preventDefault();OrbitVerificationActions.request(this)">Ask an agent to verify</button>`;
  }
  function menu(row, result) {
    const id = rowId(row);
    if (!Number.isSafeInteger(id) || id <= 0 || result.answered) return '';
    return `<details data-verification-answer="${id}" data-verification-item="${escape(result.item)}" onclick="event.stopPropagation()" style="margin-top:4px"><summary style="cursor:pointer">Mark as…</summary><input type="text" maxlength="10000" aria-label="Optional verification note" placeholder="Optional note"><button type="button" data-status="pass" onclick="OrbitVerificationActions.answer(this)">Passed</button><button type="button" data-status="fail" onclick="OrbitVerificationActions.answer(this)">Failed</button><button type="button" data-status="not-run" onclick="OrbitVerificationActions.answer(this)">Skipped</button></details>`;
  }
  function link(row, result) {
    if (!result.verifyingRunId) return '';
    return ` <button type="button" data-verification-run="${Number(result.verifyingRunId)}" data-project="${escape(row.project || row.slug)}" onclick="event.stopPropagation();openCompletionPrompt(this.dataset.project,this.dataset.verificationRun)">Verifying run q${Number(result.verifyingRunId)}</button>`;
  }
  async function send(button, path, body) {
    button.disabled = true;
    try {
      const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const result = await response.json();
      if (!response.ok || result.ok === false || result.success === false) throw new Error(result.error || 'Verification action failed.');
      if (typeof rpPipelineRefresh === 'function') void rpPipelineRefresh({ reason: 'verification-answer' });
      // Completion cards also refresh through the queue event; update this card
      // immediately when it is open in a project window.
      const window = button.closest('[data-win-id]');
      if (window && typeof globalThis.refreshCompletionEntriesAfterMutation === 'function') {
        void globalThis.refreshCompletionEntriesAfterMutation(window.dataset.winId, result.project);
      }
      showToast(result.verifyingRunId ? 'Verification prompt queued' : 'Verification answer saved', 'success');
      return result;
    } catch (error) { showToast(error.message, 'error'); }
    finally { button.disabled = false; }
  }
  globalThis.OrbitVerificationActions = { header, menu, link,
    request: button => send(button, `/api/queue/${button.dataset.verificationRequest}/verification-request`, {}),
    answer: button => {
      const answerMenu = button.closest('[data-verification-answer]');
      return send(button, `/api/queue/${answerMenu.dataset.verificationAnswer}/verification-answer`, {
        item: answerMenu.dataset.verificationItem, status: button.dataset.status, note: answerMenu.querySelector('input').value,
      });
    },
  };
})();

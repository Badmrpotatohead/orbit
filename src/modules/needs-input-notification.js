// Shared predicate for the desktop needs-input notification.
// The SSE payload is only a hint; the queue row is authoritative.
(function installNeedsInputNotification(global) {
  const NEEDS_INPUT_STATUSES = new Set(['needs_input', 'awaiting_input']);

  function normalizeStatus(row) {
    return String(row?.status || '').trim().toLowerCase();
  }

  function hasNeedsInputQuestion(row) {
    const question = row?.needs_input_question ?? row?.needsInputQuestion;
    return question !== null && question !== undefined && String(question).trim() !== '';
  }

  function promptNumberFromRow(row, event = {}) {
    const direct = row?.authoritative_prompt_number
      ?? row?.authoritativePromptNumber
      ?? row?.prompt_number
      ?? row?.promptNumber
      ?? event?.promptNumber
      ?? event?.prompt_number;
    if (direct !== null && direct !== undefined && String(direct).trim() !== '') {
      return String(direct).trim();
    }
    const match = String(row?.content || '').match(/\bPrompt\s+#?([A-Za-z0-9][A-Za-z0-9._-]*)\b/i);
    return match ? match[1] : null;
  }

  function truncateDescription(value, limit = 72) {
    const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    if (text.length <= limit) return text;
    const slice = text.slice(0, limit);
    const boundary = slice.lastIndexOf(' ');
    return `${slice.slice(0, boundary > Math.floor(limit * 0.55) ? boundary : limit).trimEnd()}…`;
  }

  function promptDescriptionFromRow(row) {
    let metadata = row?.metadata;
    if (typeof metadata === 'string') {
      try { metadata = JSON.parse(metadata); } catch { metadata = null; }
    }
    const candidates = [row?.description, row?.prompt_description, metadata?.title];
    const lines = String(row?.content || '').split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('<!--'));
    if (lines.length) candidates.push(lines[0]);

    for (const candidate of candidates) {
      const text = String(candidate == null ? '' : candidate).replace(/\s+/g, ' ').trim();
      if (!text || text.startsWith('{')) continue;
      const description = text
        .replace(/^(?:\[[^\]]+\]\s*)?(?:Prompt\s+)?#[^\s—:-]+\s*[—:-]?\s*/i, '')
        .trim();
      if (description && !/^(?:complexity|audit|depends_on|model)\s*:/i.test(description)) {
        return truncateDescription(description);
      }
    }
    return '';
  }

  function shouldShowNeedsInputNotification(row) {
    const status = normalizeStatus(row);
    return NEEDS_INPUT_STATUSES.has(status) && !row?.needs_input_answer && !row?.needsInputAnswer;
  }

  function projectNeedsInputNotification(row, event = {}) {
    if (!shouldShowNeedsInputNotification(row)) return null;
    let metadata = row?.metadata;
    if (typeof metadata === 'string') {
      try { metadata = JSON.parse(metadata); } catch { metadata = {}; }
    }
    metadata ||= {};
    const trust = metadata.grokTrust || {};
    const preparation = metadata.launchPreparation || {};
    const project = row.project || event.project;
    const queueRowId = row.id ?? row.queueRowId ?? event.queueRowId;
    const sessionId = trust.sessionId || row.owner_session_id || row.session_id || row.sessionId || preparation.sessionId || event.sessionId;
    // A real native gate supplies its owning session. An SSE session/headless
    // hint alone cannot manufacture a CLI for a stopped preparation attempt.
    const live = normalizeStatus(row) === 'awaiting_input' && sessionId
      && preparation.registered !== false && trust.state !== 'setup-required';
    const action = { type: live ? 'open-cli' : 'needs-you', project, queueRowId, sessionId: live ? sessionId : null };
    const question = String(row.needs_input_question || row.needsInputQuestion || row.error || '').trim();
    return { question, action, promptNumber: promptNumberFromRow(row, event),
      description: promptDescriptionFromRow(row),
      recoveryLink: `/api/queue/item/${encodeURIComponent(queueRowId)}` };
  }

  global.orbitNeedsInputNotification = Object.freeze({
    hasNeedsInputQuestion,
    promptNumberFromRow,
    promptDescriptionFromRow,
    shouldShowNeedsInputNotification,
    projectNeedsInputNotification,
  });
})(typeof window !== 'undefined' ? window : globalThis);

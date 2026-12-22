/* Shared presentation for the plugin and independent Electron conversation. */
(function (scope) {
  'use strict';
  const names = { sivants: 'Sivants Apollo Haiku', 'claude-api': 'Claude · your Console API key', codex: 'Codex', 'codex-chat': 'Existing Codex chat', 'muse-code': 'Muse Code', 'grok-build': 'Grok Build' };
  const number = value => Number.isFinite(value) && value >= 0;
  function assistantUsable(status) {
    const assistant = status?.assistant;
    return assistant?.available === true && assistant.accountReady !== false && assistant.allowance?.blocked !== true &&
      !status?.session?.assistant?.failureCode;
  }
  function assistantState(status) {
    const assistant = status?.assistant, session = status?.session?.assistant;
    if (assistant?.allowance?.blocked === true || session?.failureCode === 'MEETING_ASSISTANT_ALLOWANCE') return 'Assistant exhausted';
    if (session?.failureCode === 'MEETING_ASSISTANT_SIGN_IN' || assistant?.connection === 'sign_in_required') return 'Assistant sign-in required';
    if (!assistantUsable(status)) return 'Assistant unavailable';
    if (session && !session.enabled) return 'Assistant off';
    return session?.suggestionsEnabled === false ? 'Assistant suggestions paused' : 'Assistant ready';
  }
  function captureLines(status) {
    const lines = ['Sivants capture plan: two included hours per month. Separate from assistant access.'];
    if (status?.service !== 'managed') lines.push('Own-provider capture: billed by ' + (status?.session?.providerName || status?.configured?.provider || 'your provider') + ' to your provider account; not covered by Sivants.');
    const e = status?.entitlement;
    if (!e) return [...lines, status?.serviceMessage || 'Sivants capture backend unavailable.',
      'Remaining time, renewal, credit permission, spending limit and actual charges unavailable.'];
    lines.push(number(e.includedMinutes) && number(e.usedMinutes)
      ? Math.max(0, e.includedMinutes - e.usedMinutes) + ' of ' + e.includedMinutes + ' included capture minutes remaining.' : 'Capture time remaining unavailable.');
    lines.push(e.renewsAt ? 'Capture renewal: ' + String(e.renewsAt) : 'Capture renewal unavailable.');
    if (e.scope === 'capture') {
      lines.push('Capture credit spending: ' + (e.spend?.authorized ? 'permitted' : 'off') + '.');
      lines.push('Capture spending limit: ' + e.spend.limit + ' credits per subscription billing month.');
      lines.push('Capture charges this period: ' + e.spend.spentThisPeriod + ' credits; reserved: ' + e.spend.reserved + ' credits.');
    } else {
    lines.push(typeof e.spend?.authorized === 'boolean' ? 'Reported Apollo credit spending: ' + (e.spend.authorized ? 'permitted' : 'off') + '. Capture-specific permission unverified.' : 'Capture credit permission unavailable.');
    lines.push(number(e.spend?.limit) ? 'Reported Apollo spending limit: ' + e.spend.limit + ' credits. Capture-specific limit unverified.' : 'Capture spending limit unavailable.');
    // A missing total is unknown; assistant charges never fill a capture balance.
    const charged = number(e.spend?.spentNow) ? e.spend.spentNow : e.spend?.spentThisPeriod;
    lines.push(number(charged) ? 'Reported Apollo charges this period: ' + charged + ' credits. Capture-only period charges unavailable until backend integration.' : 'Actual capture charges unavailable.');
    }
    if (number(status?.session?.usage?.creditsCharged)) lines.push('This capture session charged: ' + status.session.usage.creditsCharged + ' credits.');
    return lines;
  }
  function assistantLines(status) {
    const a = status?.assistant || {}, selected = status?.session?.assistant?.agent || a.agent || 'sivants';
    const lines = [assistantState(status), (names[selected] || selected) + ' · Provider: ' + (a.provider || 'unavailable') + ' · Model: ' + (status?.session?.assistant?.model || a.model || 'unavailable'),
      'Account: ' + (a.accountReady === true ? 'ready' : a.accountReady === false ? 'sign-in required' : 'readiness unavailable') + ' · Connection: ' + (a.connection || 'unavailable')];
    if (a.billingLabel) lines.push(a.billingLabel);
    const usage = a.allowance;
    if (selected === 'sivants') {
      lines.push('Existing Sivants Apollo five-hour rolling window; not five hours of meeting capture.');
      if (usage && number(usage.windowHours) && number(usage.remainingUsd) && number(usage.spentUsd) && number(usage.capUsd)) {
        lines.push('Apollo rolling usage: $' + usage.spentUsd + ' of $' + usage.capUsd + ' · $' + usage.remainingUsd + ' remaining over ' + usage.windowHours + ' hours.' + (usage.enabled === false ? ' Local cap disabled.' : ''));
        lines.push(usage.scope === 'account' ? 'Rolling allowance is shared across your Sivants account.' : 'Rolling headroom is measured by Orbit; backend account limits still apply.');
      } else lines.push('Assistant allowance balance unavailable. No capture balance is used in its place.');
    } else lines.push('Provider allowance: ' + (usage?.message || 'unavailable; selected provider limits and billing apply.'));
    if (a.unavailableReason) lines.push(a.unavailableReason);
    if (status?.session?.assistant?.failureCode && status.session.assistant.error) lines.push(status.session.assistant.error);
    lines.push(selected === 'codex-chat' ? 'Uses the selected chat’s existing context and tools. Replies and the summary appear there. Queue acceptance does not confirm a reply.' : 'Consumer chat memories are not inherited. This meeting uses its own private context.');
    return lines;
  }
  function render(root, status, { fresh = false, busy = false, changeAssistant, changeCapture, changeModel, check } = {}) {
    const doc = root.ownerDocument;
    const el = (tag, text) => { const n = doc.createElement(tag); if (text != null) n.textContent = text; return n; };
    // Keep the controls mounted while polling so focus and an open choice survive.
    if (!root._allowanceControls) {
      const capture = el('section'), assistant = el('section');
      capture.className = assistant.className = 'live-service-choice';
      const captureLabel = el('label', 'Meeting capture'), captureSelect = el('select');
      captureSelect.setAttribute('aria-label', 'Meeting capture provider'); captureLabel.append(captureSelect);
      const assistantLabel = el('label', 'Meeting assistant'), assistantSelect = el('select');
      assistantSelect.setAttribute('aria-label', 'Meeting assistant provider'); assistantLabel.append(assistantSelect);
      const captureCopy = el('div'), assistantCopy = el('div'), retry = el('button', 'Check assistant connection'); retry.type = 'button';
      const modelLabel = el('label', 'Codex model'), model = el('input'), models = el('datalist'), saveModel = el('button', 'Save Codex model');
      model.type = 'text'; model.maxLength = 160; model.setAttribute('aria-label', 'Codex meeting model');
      models.id = 'apollo-live-provider-models'; model.setAttribute('list', models.id); modelLabel.append(model, models);
      saveModel.type = 'button'; model.oninput = () => { model.dataset.edited = 'true'; saveModel.disabled = model.disabled || !model.value.trim(); };
      captureCopy.className = 'capture-allowance'; assistantCopy.className = 'assistant-allowance';
      capture.append(captureLabel, captureCopy); assistant.append(assistantLabel, modelLabel, saveModel, assistantCopy, retry); root.append(capture, assistant);
      root._allowanceControls = { captureSelect, assistantSelect, captureCopy, assistantCopy, retry, modelLabel, model, models, saveModel };
    }
    const c = root._allowanceControls, locked = !!status?.session && !['stopped', 'ended'].includes(status.session.status);
    const options = (select, entries, value) => {
      const signature = JSON.stringify(entries);
      if (select.dataset.options !== signature) { select.replaceChildren(); for (const [id, label, enabled] of entries) { const option = el('option', label); option.value = id; option.disabled = !enabled; select.append(option); } select.dataset.options = signature; }
      select.value = value;
    };
    options(c.captureSelect, [['vexa', 'Own Vexa account', true], ['recall', 'Own Recall account', true],
      ['managed', 'Sivants capture · unavailable until backend integration', false]], status?.service === 'managed' ? 'managed' : status?.session?.providerName || status?.configured?.provider || 'vexa');
    const selected = status?.session?.assistant?.agent || status?.assistant?.agent || 'sivants';
    const catalog = Array.isArray(status?.assistant?.agents) ? status.assistant.agents : [];
    const entries = Object.entries(names).map(([id, label]) => {
      const agent = catalog.find(item => item.agent === id);
      const enabled = agent?.installed === true && agent.supported === true;
      return [id, label + (!enabled ? ' · unavailable' : agent.available !== true ? ' · ' + (agent.connection === 'not_checked' ? 'check account' : 'reconnect required') : agent.preview ? ' · preview' : ''), enabled];
    });
    if (!Object.hasOwn(names, selected)) entries.push([selected, 'Selected adapter unavailable: ' + selected, false]);
    options(c.assistantSelect, entries, selected);
    c.captureSelect.disabled = !fresh || busy || locked || !changeCapture || !status?.capabilities?.tools?.includes('apollo_live_configure');
    c.assistantSelect.disabled = !fresh || busy || locked || !changeAssistant || !status?.capabilities?.tools?.includes('apollo_live_assistant_select');
    c.retry.disabled = !fresh || busy || !check || !status?.capabilities?.tools?.includes('apollo_live_assistant_check');
    c.modelLabel.hidden = c.saveModel.hidden = selected !== 'codex';
    c.model.disabled = !fresh || busy || locked || !changeModel || !status?.capabilities?.tools?.includes('apollo_live_configure');
    if (!c.model.dataset.edited && doc.activeElement !== c.model) c.model.value = status?.configured?.assistantModel || status?.assistant?.model || '';
    c.saveModel.disabled = c.model.disabled || !c.model.value.trim();
    const modelCatalog = JSON.stringify(status?.assistant?.models || []);
    if (c.models.dataset.catalog !== modelCatalog) {
      c.models.replaceChildren(...(status?.assistant?.models || []).map(item => { const option = el('option', item.label || item.id); option.value = item.id; return option; }));
      c.models.dataset.catalog = modelCatalog;
    }
    c.saveModel.onclick = () => { const value = c.model.value.trim(); if (value) { delete c.model.dataset.edited; changeModel?.(value); } };
    c.captureSelect.onchange = () => changeCapture?.(c.captureSelect.value);
    c.assistantSelect.onchange = () => changeAssistant?.(c.assistantSelect.value);
    c.retry.onclick = () => check?.();
    const copy = (target, lines) => { target.replaceChildren(...lines.map(text => el('p', text))); };
    const captureState = status?.session ? 'Capture: ' + String(status.session.status).replaceAll('_', ' ') : 'Capture idle';
    copy(c.captureCopy, fresh ? [captureState, ...captureLines(status)] : ['Capture status unavailable · check connection. Balances are not current.']);
    copy(c.assistantCopy, fresh ? assistantLines(status) : ['Assistant status unavailable · check connection. Balances are not current.']);
    root.dataset.assistantState = assistantState(status);
  }
  scope.ApolloLiveAllowanceUI = { render, assistantUsable, assistantState, captureLines, assistantLines };
  if (typeof module !== 'undefined') module.exports = scope.ApolloLiveAllowanceUI;
})(globalThis);

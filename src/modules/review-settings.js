// Classic dashboard script; uses the existing Settings persistence and agent inventory.
var _reviewSettingsInventory = null;
var _reviewSettingsDefaults = null;
var _reviewSettingsLoading = false;
var _reviewSettingsError = '';
var _reviewSettingsAttempted = false;
var _reviewSettingsRequest = null;
var _reviewSettingsFallbackGeneration = 0;
// Deep Review autosaves, so nothing here waits for a Save button. These two only
// record that an edit is still inside the shared debounce window, which is all a
// flush (blur, leaving Reviews, hiding the page) needs to know. No values live
// here: the payload is state.settings.deepReview, written on the edit itself.
var _reviewSettingsPendingSave = false;
var _reviewSettingsEditRevision = 0;

function _reviewSettingsResponseStart() {
  if (typeof _settingsResponseStart === 'function') return _settingsResponseStart('reviews', 'options');
  return { fallbackGeneration: ++_reviewSettingsFallbackGeneration };
}

function _reviewSettingsResponseIsCurrent(request, options = {}) {
  if (typeof _settingsResponseIsCurrent === 'function') return _settingsResponseIsCurrent(request, options);
  return request?.fallbackGeneration === _reviewSettingsFallbackGeneration;
}

function _reviewSettingsResponseFinish(request) {
  if (typeof _settingsResponseFinish === 'function') _settingsResponseFinish(request);
}

// The agents endpoint keeps `claude` as its canonical id, while the dashboard
// and older saved settings call the same runner `claude-code`. Keep that alias
// at the Reviews boundary so a valid agent never loses its provider metadata.
var _reviewSettingsCustomModel = '__review_custom__';
var _reviewSettingsProviderByRunner = {
  claude: 'anthropic',
  'claude-code': 'anthropic',
  codex: 'openai',
  'anthropic-review-api': 'anthropic',
};

function reviewSettingsCanonicalRunnerId(value) {
  const id = String(value || '').trim().toLowerCase();
  return id === 'claude-code' ? 'claude' : id;
}

function reviewSettingsUiRunnerId(value) {
  return reviewSettingsCanonicalRunnerId(value) === 'claude' ? 'claude-code' : String(value || '').trim();
}

function reviewSettingsFindAgent(runnerId, agents = _reviewSettingsInventory || []) {
  const wanted = reviewSettingsCanonicalRunnerId(runnerId);
  return agents.find(agent => reviewSettingsCanonicalRunnerId(agent?.runnerId) === wanted) || null;
}

function reviewSettingsProviderForAgent(agent) {
  const direct = Array.isArray(agent?.providers)
    ? agent.providers.map(value => String(value || '').trim().toLowerCase()).find(Boolean)
    : '';
  const aliases = { claude: 'anthropic', 'claude-code': 'anthropic', codex: 'openai', antigravity: 'google' };
  return aliases[direct] || direct || _reviewSettingsProviderByRunner[String(agent?.runnerId || '').trim().toLowerCase()] || '';
}

function reviewSettingsModelRule(runnerId) {
  const id = String(runnerId || '').trim().toLowerCase();
  if (id === 'codex') return { prefix: 'gpt-', reason: 'Select a Codex model.' };
  if (id === 'anthropic-review-api') return { prefix: 'claude-', reason: 'Select an Anthropic Claude model.' };
  if (id === 'claude' || id === 'claude-code') return { prefix: 'claude-', reason: 'Select a Claude model.' };
  return null;
}

function reviewSettingsModelReadiness(runnerId, model) {
  const rule = reviewSettingsModelRule(runnerId);
  if (!rule) return { supported: true, reason: null };
  const value = String(model || '').trim();
  return value.startsWith(rule.prefix)
    ? { supported: true, reason: null }
    : { supported: false, reason: rule.reason };
}

function reviewSettingsModelInfo(agent) {
  if (!agent) return { provider: '', models: [], reason: 'Choose a reviewing agent to load its model list.' };
  const label = agent.label || agent.name || agent.runnerId || 'this agent';
  const provider = reviewSettingsProviderForAgent(agent);
  if (!provider) return { provider: '', models: [], reason: `Orbit cannot resolve ${label}: the agent provider metadata is missing.` };
  if (typeof getModelListForProvider !== 'function') {
    return { provider, models: [], reason: `Orbit cannot resolve ${label}: the ${provider} model catalogue is unavailable.` };
  }
  let candidates;
  try { candidates = getModelListForProvider(provider); }
  catch (error) {
    return { provider, models: [], reason: `Orbit cannot resolve ${label}: the ${provider} model catalogue failed to load.` };
  }
  const models = [...new Set((Array.isArray(candidates) ? candidates : [])
    .map(model => String(model || '').trim())
    .filter(model => reviewSettingsModelReadiness(agent.runnerId, model).supported))];
  if (models.length) return { provider, models, reason: null };
  return { provider, models: [], reason: `Orbit cannot resolve ${label}: the ${provider} model catalogue is empty or has no models accepted by this reviewer.` };
}

function reviewSettingsModelValue(form) {
  const select = form?.elements?.model;
  if (!select) return '';
  if (select.value === _reviewSettingsCustomModel) return String(form.elements.modelCustom?.value || '').trim();
  return String(select.value || '').trim();
}

function reviewSettingsModelControl(info, currentModel, runnerId) {
  const model = String(currentModel || '').trim();
  const ariaInvalid = reviewSettingsModelReadiness(runnerId, model).supported ? 'false' : 'true';
  if (!info.models.length) {
    return `<input name="model" class="sr-input sr-mono" style="width:220px" value="${esc(model)}" maxlength="200" placeholder="Enter a model ID" aria-label="Deep Review model" aria-invalid="${ariaInvalid}" oninput="reviewSettingsModelChanged(this)" onchange="reviewSettingsFlush(this)">`;
  }
  const known = info.models.includes(model);
  const currentOption = model && !known
    ? `<option value="${esc(model)}" selected>${esc(model)} — not in the catalogue</option>` : '';
  const options = `${model ? '' : '<option value="" selected>Choose a model…</option>'}${currentOption}${info.models.map(id => `<option value="${esc(id)}" ${id === model ? 'selected' : ''}>${esc(id)}</option>`).join('')}<option value="${_reviewSettingsCustomModel}">Enter another model ID…</option>`;
  const customHidden = model && !known ? ' hidden' : '';
  return `<select name="model" class="sr-input mt-select sr-mono" style="width:220px" aria-label="Deep Review model" aria-invalid="${ariaInvalid}" onchange="reviewSettingsModelChoiceChanged(this)">${options}</select>
    <input name="modelCustom" class="sr-input sr-mono" style="width:220px" maxlength="200" placeholder="e.g. claude-sonnet-6" aria-label="Custom Deep Review model" oninput="reviewSettingsModelChanged(this)" onchange="reviewSettingsFlush(this)"${customHidden}>`;
}

function reviewSettingsModelDescription(agent, info) {
  const label = agent?.label || agent?.name || 'the selected agent';
  const rule = reviewSettingsModelRule(agent?.runnerId);
  if (!agent) return info.reason;
  if (!info.models.length) return `${info.reason} Enter a model ID only if you know ${label} accepts it; Orbit checks it before saving.`;
  return `Choose from the ${info.provider} catalogue. New ${label} model IDs can be entered explicitly and must start with ${rule?.prefix || 'the reviewer-supported prefix'}.`;
}

function reviewSettingsModelRow(agent, currentModel) {
  const info = reviewSettingsModelInfo(agent);
  const model = String(currentModel || '').trim();
  const validation = reviewSettingsModelReadiness(agent?.runnerId, model);
  const error = validation.supported ? '' : validation.reason;
  const control = `<div data-review-model-control style="display:flex;flex-direction:column;align-items:stretch;gap:6px" data-provider="${esc(info.provider)}" data-list-size="${info.models.length}">
    ${reviewSettingsModelControl(info, model, agent?.runnerId)}
    ${info.reason ? `<div class="sr-helper" data-review-model-catalogue-warning role="status">${esc(info.reason)}</div>` : ''}
    <div class="sr-helper sr-model-error" data-review-model-error role="alert"${error ? '' : ' hidden'}>${esc(error)}</div>
  </div>`;
  return _st2Row('Model', reviewSettingsModelDescription(agent, info), control)
    .replace('<div class="st2-row"', '<div data-review-model-row class="st2-row"');
}

function reviewSettingsValidateModel(form) {
  const runnerId = form?.elements?.runnerId?.value || '';
  const result = reviewSettingsModelReadiness(runnerId, reviewSettingsModelValue(form));
  const control = form?.querySelector?.('[data-review-model-control]');
  const field = form?.elements?.model;
  const custom = form?.elements?.modelCustom;
  const target = field?.value === _reviewSettingsCustomModel ? custom : field;
  if (target?.setCustomValidity) target.setCustomValidity(result.supported ? '' : result.reason);
  if (field?.setAttribute) field.setAttribute('aria-invalid', result.supported ? 'false' : 'true');
  if (custom?.setAttribute) custom.setAttribute('aria-invalid', target === custom && !result.supported ? 'true' : 'false');
  const error = control?.querySelector?.('[data-review-model-error]');
  if (error) {
    error.textContent = result.supported ? '' : result.reason;
    error.hidden = result.supported;
  }
  if (form) form.dataset.reviewModelValid = result.supported ? 'true' : 'false';
  return result;
}

function reviewSettingsModelChanged(field) {
  // Typing in a model field validates first (the inline readiness error must be
  // honest) and then saves through the shared debounce; blur flushes it.
  return reviewSettingsPersist(field);
}

function reviewSettingsModelChoiceChanged(select) {
  const form = select?.form;
  const custom = form?.elements?.modelCustom;
  const isCustom = select?.value === _reviewSettingsCustomModel;
  if (custom) {
    custom.hidden = !isCustom;
    if (!isCustom) custom.value = '';
  }
  reviewSettingsValidateModel(form);
  return reviewSettingsPersist(form);
}

function reviewSettingsAgentChanged(select) {
  const form = select?.form;
  if (!form) return Promise.resolve(false);
  const currentModel = reviewSettingsModelValue(form);
  const agent = reviewSettingsFindAgent(select.value);
  const row = form.querySelector('[data-review-model-row]');
  if (row) row.outerHTML = reviewSettingsModelRow(agent, currentModel);
  const billing = form.elements.authSource;
  if (billing) {
    billing.dataset.agentLabel = agent?.label || agent?.name || '';
    reviewSettingsUpdateBillingHelper(billing);
  }
  reviewSettingsValidateModel(form);
  return reviewSettingsPersist(form);
}

function reviewSettingsForm(target) {
  if (target?.elements?.reviewPrompt) return target;
  if (target?.form?.elements?.reviewPrompt) return target.form;
  return document.querySelector?.('[data-review-settings-form]') || null;
}

function reviewSettingsSavedDeepReview() {
  const saved = state?.settings?.deepReview;
  return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
}

// The complete object every autosave sends. Each edit re-reads the whole form,
// so two edits inside one debounce window coalesce to the last one instead of
// one overwriting the other with a partial object.
function reviewSettingsDeepReview(form) {
  const saved = reviewSettingsSavedDeepReview();
  const enteredModel = reviewSettingsModelValue(form);
  const enteredRunnerId = String(form.elements.runnerId?.value || '');
  // The reviewer is one decision, not two: the settings route refuses a
  // deepReview whose runner and model do not belong together, and a rejected
  // write would take every other field down with it. So while the pick is
  // invalid or unfinished, the runner and model keep the last saved pair — which
  // is what the inline error tells the operator — and every other field the
  // operator changed still saves.
  const reviewerPicked = reviewSettingsModelReadiness(enteredRunnerId, enteredModel).supported;
  const prompt = form.elements.reviewPrompt.value;
  return {
    // Equal to the shipped prompt is stored as "no override", so a later release
    // that rewrites the guide is picked up instead of pinned to today's text.
    promptOverride: prompt === _reviewSettingsDefaults?.prompt ? null : prompt,
    runnerId: reviewerPicked ? enteredRunnerId : String(saved.runnerId || ''),
    model: reviewerPicked ? enteredModel : String(saved.model || ''),
    effort: String(form.elements.effort?.value || 'default'),
    authSource: form.elements.authSource?.value || null,
    auto: { high: form.elements.autoHigh?.checked === true, ludicrous: form.elements.autoLudicrous?.checked === true },
  };
}

function reviewSettingsSaveFailureMessage(error) {
  const message = String(error?.message || '').trim();
  return message && message !== 'Failed to save settings.'
    ? message
    : 'Could not save review settings. Your changes are still in the form.';
}

// Ride the dashboard's one debounced settings save. Deep Review writes the
// complete object into state.settings first, so the page's own state, a rerender
// and the reload path already read the operator's edit, then hands the request to
// saveSettingsDebounced — the same path every other Settings control uses. A
// failure keeps the entered values on screen (no rollback, no repaint) and says
// so with the standard error toast.
function reviewSettingsDispatch(flush) {
  const revision = ++_reviewSettingsEditRevision;
  if (typeof saveSettingsDebounced !== 'function') {
    _reviewSettingsPendingSave = false;
    return Promise.resolve(false);
  }
  // A flush hands the queued edit to the save path in this tick, so nothing is
  // left waiting for it; a debounced edit stays marked until the shared save
  // reports back. That is also what keeps hiding and unloading a page from
  // posting the same object twice: the second event finds nothing pending.
  _reviewSettingsPendingSave = flush !== true;
  const settle = ok => {
    if (revision === _reviewSettingsEditRevision) _reviewSettingsPendingSave = false;
    return ok;
  };
  return Promise.resolve(saveSettingsDebounced({ rejectOnError: true, flush: flush === true })).then(
    () => settle(true),
    error => {
      settle(false);
      if (typeof showToast === 'function') showToast(reviewSettingsSaveFailureMessage(error), 'error');
      return false;
    },
  );
}

function reviewSettingsPersist(target, options = {}) {
  const form = reviewSettingsForm(target);
  if (!form) return Promise.resolve(false);
  reviewSettingsValidateModel(form);
  if (!state.settings) state.settings = {};
  state.settings.deepReview = reviewSettingsDeepReview(form);
  return reviewSettingsDispatch(options.flush === true);
}

// Blur, leaving Reviews and hiding the page are the three moments an edit must be
// durable without waiting out the debounce.
function reviewSettingsFlush(target) {
  return reviewSettingsPersist(target, { flush: true });
}

function reviewSettingsFlushPendingSave() {
  if (!_reviewSettingsPendingSave) return Promise.resolve(false);
  const form = reviewSettingsForm();
  return form ? reviewSettingsPersist(form, { flush: true }) : reviewSettingsDispatch(true);
}

// The prompt carries its own "shipped default / customized" chip, so an edit
// updates that chip in place instead of repainting the form and dropping the
// caret the operator is typing behind.
function reviewSettingsSyncPromptChip(textarea) {
  const chip = textarea?.form?.querySelector?.('[data-review-prompt-state]');
  if (!chip) return;
  const customized = textarea.value !== _reviewSettingsDefaults?.prompt;
  chip.textContent = customized ? 'Customized' : 'Shipped default';
  chip.classList.toggle('mt-chip-amber', customized);
}

function reviewSettingsPromptChanged(textarea) {
  reviewSettingsSyncPromptChip(textarea);
  return reviewSettingsPersist(textarea);
}

async function reviewSettingsEnsureLoaded(force = false) {
  const activeRequest = _reviewSettingsRequest
    && _reviewSettingsResponseIsCurrent(_reviewSettingsRequest, { requireActiveTab: false });
  if (_reviewSettingsLoading && activeRequest) return;
  if (_reviewSettingsLoading && !activeRequest) {
    _reviewSettingsLoading = false;
    if (!_reviewSettingsDefaults) _reviewSettingsAttempted = false;
  }
  if (!force && _reviewSettingsAttempted) return;
  const request = _reviewSettingsResponseStart();
  _reviewSettingsRequest = request;
  _reviewSettingsAttempted = true;
  _reviewSettingsLoading = true;
  try {
    const fetchOptions = request.signal ? { signal: request.signal } : undefined;
    const responses = await Promise.all([
      fetch('/api/agent-sessions/agents', fetchOptions),
      fetch('/api/reviews/defaults', fetchOptions),
    ]);
    if (!responses[1].ok) throw new Error('Could not load the shipped review prompt.');
    const [inventory, defaults] = await Promise.all([
      responses[0].ok ? responses[0].json() : { agents: [] }, responses[1].json(),
    ]);
    if (!_reviewSettingsResponseIsCurrent(request)) return;
    _reviewSettingsInventory = [...(inventory.agents || []), ...(inventory.reviewAgents || [])];
    _reviewSettingsDefaults = defaults;
    _reviewSettingsError = responses[0].ok ? '' : 'Agent Sessions is unavailable. You can still edit and save your review prompt.';
  } catch (error) {
    if (_reviewSettingsResponseIsCurrent(request)) _reviewSettingsError = error.message;
  }
  finally {
    if (_reviewSettingsRequest === request) {
      const shouldPaint = _reviewSettingsResponseIsCurrent(request);
      _reviewSettingsLoading = false;
      if (!shouldPaint && !_reviewSettingsDefaults) _reviewSettingsAttempted = false;
      _reviewSettingsResponseFinish(request);
      if (shouldPaint) rerenderSettingsContent({ preserveScroll: true });
    }
  }
}

function reviewSettingsRetry() {
  return reviewSettingsEnsureLoaded(true);
}

function reviewSettingsInvalidate() {
  if (_reviewSettingsLoading) return;
  _reviewSettingsAttempted = false;
  _reviewSettingsInventory = null;
  _reviewSettingsDefaults = null;
  _reviewSettingsError = '';
  return reviewSettingsEnsureLoaded();
}

async function reviewSettingsRestorePrompt(button) {
  const form = reviewSettingsForm(button);
  if (!form || !_reviewSettingsDefaults?.prompt) return false;
  form.elements.reviewPrompt.value = _reviewSettingsDefaults.prompt;
  reviewSettingsSyncPromptChip(form.elements.reviewPrompt);
  // Restoring is an ordinary edit now: the shipped default saves through the same
  // path as any other change, as "no override" rather than as pinned text.
  return reviewSettingsFlush(form);
}

async function reviewSettingsTest(button) {
  button.disabled = true;
  try {
    const response = await fetch('/api/reviews/readiness');
    if (!response.ok) throw new Error('Agent Sessions is unavailable in this build.');
    const result = await response.json();
    showToast(result.supported ? 'Review settings are valid. No provider request was made.' : result.reason, result.supported ? 'success' : 'error');
  } catch (error) { showToast(error.message, 'error'); }
  finally { button.disabled = false; }
}

// A toggle rendered via _st2ToggleRow({formFieldName}) carries a hidden
// checkbox mirror so the autosave payload (which reads form.elements, not the
// switch itself) still sees the new value. This keeps the visible switch and
// its mirror in sync before the shared debounce picks the value up.
function reviewSettingsToggleAuto(button) {
  const checkbox = button.previousElementSibling;
  const next = !(checkbox && checkbox.checked);
  if (checkbox) checkbox.checked = next;
  button.classList.toggle('on', next);
  button.setAttribute('aria-checked', next ? 'true' : 'false');
  return reviewSettingsPersist(button);
}

// Live consequence text for the chosen billing lane; updates in place so an
// in-progress edit to the review prompt or model fields is never discarded
// by a full settings rerender.
function reviewSettingsUpdateBillingHelper(select) {
  const form = select.form;
  if (!form) return;
  const who = select.dataset.agentLabel || 'the selected agent';
  const value = select.value;
  const text = value === 'subscription'
    ? `Deep Reviews will bill against your ${who} subscription.`
    : value === 'byok_api'
      ? `Deep Reviews will bill against the API key configured for ${who}.`
      : '';
  const helper = form.querySelector('[data-billing-helper]');
  if (helper) {
    helper.textContent = text;
    helper.hidden = !text;
  }
  const warning = form.querySelector('[data-billing-warning]');
  if (warning) warning.hidden = value !== '';
}

function renderReviewSettings() {
  const settings = state.settings?.deepReview && typeof state.settings.deepReview === 'object' ? state.settings.deepReview : {};
  const option = (value, label, selected) => `<option value="${esc(value)}" ${selected === value ? 'selected' : ''}>${esc(label)}</option>`;
  const agents = _reviewSettingsInventory || [];
  const selectedAgent = reviewSettingsFindAgent(settings.runnerId, agents);
  const selectedRunnerId = reviewSettingsUiRunnerId(settings.runnerId);
  const runnerIds = new Set();
  const runnerOptions = agents.map(agent => {
    const runnerId = reviewSettingsUiRunnerId(agent.runnerId);
    if (!runnerId || runnerIds.has(runnerId)) return '';
    runnerIds.add(runnerId);
    return option(runnerId, agent.label || agent.name || runnerId, selectedRunnerId);
  }).join('');
  const savedMissing = settings.runnerId && !selectedAgent
    ? option(selectedRunnerId, settings.runnerId + ' (unavailable)', selectedRunnerId) : '';

  const sectionLabelWithChip = (text, chipLabel) => `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px">${_st2SectionLabel(text, true)}<span class="sr-chip">${esc(chipLabel)}</span></div>`;

  const standardSection = `<div class="sr-section">
    ${sectionLabelWithChip('Standard Prompt Review', 'Covered by Sivants')}
    <div class="sr-helper" style="margin:0 0 12px">Included with Orbit. One review per prompt; editing a prompt does not use another.</div>
    ${_mtPromptReviewBody()}
  </div>`;

  const errorBannerHtml = _reviewSettingsError
    ? `<div style="margin-bottom:12px">${_st2Banner('Review settings', _reviewSettingsError, { tone: 'warning' })}<div style="margin-top:8px"><button type="button" class="sr-btn" onclick="reviewSettingsRetry()">Retry loading</button></div></div>`
    : '';

  let deepReviewBodyHtml;
  if (!_reviewSettingsDefaults) {
    deepReviewBodyHtml = `<div class="sr-loading">Loading review options…</div>`;
  } else {
    const authSource = settings.authSource || '';
    const agentLabel = selectedAgent?.label || selectedAgent?.name || '';
    const billingText = authSource === 'subscription'
      ? `Deep Reviews will bill against your ${agentLabel || 'the selected agent'} subscription.`
      : authSource === 'byok_api'
        ? `Deep Reviews will bill against the API key configured for ${agentLabel || 'the selected agent'}.`
        : '';

    const payWithSelect = `<select name="authSource" class="sr-input" style="width:220px" aria-label="Deep Review billing source" data-agent-label="${esc(agentLabel)}" onchange="reviewSettingsUpdateBillingHelper(this);reviewSettingsPersist(this)">
      ${option('', 'Choose a billing source', authSource)}
      ${option('subscription', 'My agent subscription', authSource)}
      ${option('byok_api', 'My API key (BYOK)', authSource)}
    </select>`;
    const billingHelperRow = `<div data-billing-helper class="sr-helper" style="padding:10px 16px 12px" ${billingText ? '' : 'hidden'}>${esc(billingText)}</div>`;
    const billingWarningRow = `<div data-billing-warning style="padding:0 16px 12px" ${authSource ? 'hidden' : ''}>${_st2Banner('Deep Review is off until you choose a billing source.', '', { tone: 'warning' })}</div>`;

    const promptValue = settings.promptOverride ?? _reviewSettingsDefaults.prompt;
    const isCustomized = settings.promptOverride != null && settings.promptOverride !== _reviewSettingsDefaults.prompt;

    deepReviewBodyHtml = `<form data-review-settings-form onsubmit="return false">
      <div style="display:flex;flex-direction:column;gap:14px">
        ${_st2RowGroup([
          _st2Row('Pay with', 'Choose which billing source Deep Review runs against.', payWithSelect),
          billingHelperRow,
          billingWarningRow,
        ])}
        ${_st2RowGroup([
          _st2Row('Reviewing agent', 'The agent session Deep Review runs on.', `<select name="runnerId" class="sr-input" style="width:220px" aria-label="Reviewing agent" onchange="reviewSettingsAgentChanged(this)">${option('', 'Choose an agent', selectedRunnerId)}${savedMissing}${runnerOptions}</select>`),
          reviewSettingsModelRow(selectedAgent, settings.model),
          _st2Row('Effort', 'How hard the reviewing model works.', `<select name="effort" class="sr-input" style="width:220px" aria-label="Deep Review effort" onchange="reviewSettingsPersist(this)">${['default', 'low', 'medium', 'high', 'xhigh', 'max'].map(value => option(value, value, settings.effort || 'default')).join('')}</select>`),
        ], { label: 'Reviewer' })}
        ${_st2RowGroup([
          _st2ToggleRow('autoHigh', 'Automatically Deep Review new High prompts', 'Uses your selected billing source. Applies to newly queued prompts only.', {
            checked: settings.auto?.high === true,
            formFieldName: 'autoHigh',
            onclick: 'reviewSettingsToggleAuto(this)',
          }),
          _st2ToggleRow('autoLudicrous', 'Automatically Deep Review new Ludicrous prompts', 'Uses your selected billing source. Applies to newly queued prompts only.', {
            checked: settings.auto?.ludicrous === true,
            formFieldName: 'autoLudicrous',
            onclick: 'reviewSettingsToggleAuto(this)',
          }),
        ], { label: 'Automatic Deep Review' })}
        ${_st2Disclose('review-prompt-disclose', 'Review prompt', `<div style="display:flex;flex-direction:column;gap:10px">
          <textarea name="reviewPrompt" class="sr-input" rows="14" maxlength="32000" aria-label="Deep Review prompt" style="width:100%;max-width:none;height:auto;padding:10px" oninput="reviewSettingsPromptChanged(this)" onchange="reviewSettingsFlush(this)">${esc(promptValue)}</textarea>
          <div class="settings-form-action-row"><button type="button" class="sr-btn" onclick="reviewSettingsRestorePrompt(this)">Restore shipped prompt</button><span class="sr-helper">Saves the shipped review prompt through the same autosave as every other field.</span></div>
        </div>`, {
          summaryHtml: `<span class="sr-chip${isCustomized ? ' mt-chip-amber' : ''}" data-review-prompt-state>${isCustomized ? 'Customized' : 'Shipped default'}</span>`,
        })}
        <div class="settings-form-footer">
          <span class="sr-helper">Changes save automatically.</span>
          <div class="settings-form-actions">
          <button type="button" class="sr-btn" onclick="reviewSettingsTest(this)">Test reviewer setup</button>
          </div>
        </div>
      </div>
    </form>`;
  }

  const deepReviewSection = `<div class="sr-section">
    ${sectionLabelWithChip('Deep Review', 'Your subscription or API key')}
    <div class="sr-helper" style="margin:0 0 12px">Runs on the agent and billing source you choose. Orbit credits are never used and there is no fallback.</div>
    ${errorBannerHtml}
    ${deepReviewBodyHtml}
  </div>`;

  return `<div class="sr-tab" style="display:flex;flex-direction:column;gap:24px">
    ${_st2PageHeader('Reviews')}
    ${standardSection}
    ${deepReviewSection}
  </div>`;
}

// Deep Review autosaves, and the debounce window is short but real: a page that
// is unloading never gets to run it. Hiding or unloading the page therefore
// flushes the pending write through the same shared save. Leaving the Reviews
// tab is flushed where that tab change happens (_settingsSetSubTab in
// modules/settings.js), which calls reviewSettingsFlushPendingSave() by name the
// way it already calls the other per-tab disposers.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function'
  && window._reviewSettingsLifecycleHooked !== true) {
  window._reviewSettingsLifecycleHooked = true;
  window.addEventListener('pagehide', function () { reviewSettingsFlushPendingSave(); });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') reviewSettingsFlushPendingSave();
  });
}

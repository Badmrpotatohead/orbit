// Agent Harnesses settings surface. Runtime facts come exclusively from
// /api/settings/agent-harnesses, which is backed by coding-runner-registry.js.
(function () {
  'use strict';

  let snapshot = { harnesses: [], defaults: {}, diagnostics: {} };
  let loading = false;
  let loaded = false;
  let attempted = false;
  let error = '';
  let drafts = {};
  let request = null;
  let fallbackGeneration = 0;

  function responseStart() {
    if (typeof _settingsResponseStart === 'function') return _settingsResponseStart('agent-harnesses', 'inventory');
    return { fallbackGeneration: ++fallbackGeneration };
  }

  function responseIsCurrent(candidate, options = {}) {
    if (typeof _settingsResponseIsCurrent === 'function') return _settingsResponseIsCurrent(candidate, options);
    return candidate?.fallbackGeneration === fallbackGeneration;
  }

  function responseFinish(candidate) {
    if (typeof _settingsResponseFinish === 'function') _settingsResponseFinish(candidate);
  }

  function agentHarnessEscHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function statusClass(status) {
    if (status === 'Ready') return 'ah-status-ready';
    if (status === 'Needs authentication') return 'ah-status-auth';
    if (status === 'Not installed') return 'ah-status-missing';
    return 'ah-status-error';
  }

  function capabilityLabel(key) {
    return ({ queuedHeadless: 'Queued/headless', pty: 'PTY', shell: 'Shell', mcp: 'MCP', worktrees: 'Worktrees', streaming: 'Streaming' })[key] || key;
  }

  function diagnosticValue(value, fallback = 'Not detected') {
    if (value === true) return 'Yes';
    if (value === false) return 'No';
    return value == null || value === '' ? fallback : String(value);
  }

  function editableHarness(id) {
    return id === 'codewhale' || id === 'grok' || id === 'muse' || id === 'opencode' || id === 'commandcode';
  }

  function availableHarness(harness) {
    return harness.status === 'Ready' || harness.status === 'Needs authentication';
  }

  function displayStatus(harness) {
    return harness.status === 'Not installed' ? 'Not detected' : harness.status;
  }

  function harnessConfig(id) {
    const all = window.state?.settings?.agentHarnesses;
    const saved = all && typeof all[id] === 'object' ? all[id] : {};
    return { ...saved, ...(drafts[id] || {}) };
  }

  function configHtml(harness) {
    if (harness.id === 'codex') {
      const boundary = harnessConfig('codex').executionBoundary || 'workspace-only';
      return `<div class="ah-config-grid"><label><span>Execution boundary — this machine</span><select aria-label="Codex execution boundary on this machine" onchange="settingsSetHarnessField('codex','executionBoundary',this.value)">
        <option value="workspace-only"${boundary === 'workspace-only' ? ' selected' : ''}>Workspace only</option>
        <option value="unrestricted-host"${boundary === 'unrestricted-host' ? ' selected' : ''}>Unrestricted host</option>
      </select></label><p class="ah-guidance">Saved on this machine. Workspace only allows queued network access and writes to the run's Git metadata and scratch directories.</p></div>`;
    }
    if (!editableHarness(harness.id)) return '';
    const cfg = harnessConfig(harness.id);
    if (!availableHarness(harness)) {
      return `<div class="ah-config-grid ah-config-grid-path">
        <label><span>Executable path</span><input value="${agentHarnessEscHtml(cfg.executablePath || '')}" placeholder="Point Orbit to an existing executable" oninput="settingsSetHarnessDraftField('${agentHarnessEscHtml(harness.id)}','executablePath',this.value)" onchange="settingsSetHarnessField('${agentHarnessEscHtml(harness.id)}','executablePath',this.value.trim())"></label>
      </div>`;
    }
    const posture = cfg.permissionPosture || 'ask';
    const boundary = cfg.executionBoundary || 'workspace-only';
    const option = (value, label, selected) => `<option value="${value}"${value === selected ? ' selected' : ''}>${label}</option>`;
    return `<div class="ah-config-grid">
      <label><span>Requested permission posture</span><select onchange="settingsSetHarnessField('${agentHarnessEscHtml(harness.id)}','permissionPosture',this.value)">
        ${option('ask', 'Ask', posture)}${option('auto-review', 'Auto-review', posture)}${option('full-access', 'Full access', posture)}
      </select></label>
      <label><span>Execution boundary</span><select onchange="settingsSetHarnessField('${agentHarnessEscHtml(harness.id)}','executionBoundary',this.value)">
        ${option('workspace-only', 'Workspace only', boundary)}${option('unrestricted-host', 'Unrestricted host', boundary)}
      </select></label>
      <label><span>Executable path</span><input value="${agentHarnessEscHtml(cfg.executablePath || '')}" placeholder="Auto-detect from PATH" oninput="settingsSetHarnessDraftField('${agentHarnessEscHtml(harness.id)}','executablePath',this.value)" onchange="settingsSetHarnessField('${agentHarnessEscHtml(harness.id)}','executablePath',this.value.trim())"></label>
    </div>`;
  }

  function rowHtml(harness) {
    const diag = snapshot.diagnostics[harness.id] || {};
    const caps = Object.entries(harness.capabilities || {}).map(([key, enabled]) =>
      `<span class="ah-cap${enabled ? ' ah-cap-on' : ''}" aria-label="${agentHarnessEscHtml(capabilityLabel(key))}: ${enabled ? 'supported' : 'not supported'}">${enabled ? '✓' : '—'} ${agentHarnessEscHtml(capabilityLabel(key))}</span>`).join('');
    const providers = [...(harness.supportedProviders || []), ...(harness.supportedModels || [])]
      .map((provider) => `<span class="ah-provider">${agentHarnessEscHtml(provider)}</span>`).join('');
    const available = availableHarness(harness);
    const detailsLabel = !available && editableHarness(harness.id)
      ? 'Advanced path & diagnostics'
      : editableHarness(harness.id) ? 'Permissions & diagnostics' : 'Technical details';
    const unavailableReason = !available
      ? `<p class="ah-reason">${agentHarnessEscHtml(harness.reason || `${harness.label} is unavailable.`)}</p>
        <p class="ah-guidance">Orbit cannot install or repair external harnesses. Install it separately, or set an existing executable path below, then refresh statuses.</p>`
      : harness.reason ? `<p class="ah-reason">${agentHarnessEscHtml(harness.reason)}</p>` : '';
    return `<article class="ah-card" role="listitem" data-agent-harness="${agentHarnessEscHtml(harness.id)}">
      <div class="ah-card-head">
        <div class="ah-identity"><h3>${agentHarnessEscHtml(harness.label)}</h3><span class="ah-provider-summary">${agentHarnessEscHtml((harness.supportedProviders || []).join(' · '))}</span></div>
        <span class="ah-status ${statusClass(harness.status)}">${agentHarnessEscHtml(displayStatus(harness))}</span>
      </div>
      ${unavailableReason}
      ${harness.id === 'codex' ? configHtml(harness) : ''}
      <details class="ah-details">
        <summary>${detailsLabel}</summary>
        ${harness.id === 'codex' ? '' : configHtml(harness)}
        <dl>
          <div><dt>Version</dt><dd>${agentHarnessEscHtml(harness.version || 'Not detected')}</dd></div>
          <div><dt>Installed from</dt><dd>${agentHarnessEscHtml(harness.installationSource || 'Not detected')}</dd></div>
          <div><dt>Executable</dt><dd class="ah-path">${agentHarnessEscHtml(harness.executable || 'Not detected')}</dd></div>
          <div><dt>Authentication</dt><dd>${agentHarnessEscHtml(harness.authMethod || 'Harness managed')}</dd></div>
          <div><dt>Permission posture</dt><dd>${agentHarnessEscHtml(harness.permissionPosture || 'Harness managed')}</dd></div>
          ${Object.keys(diag).length ? `<div><dt>Effective posture</dt><dd>${agentHarnessEscHtml(diagnosticValue(diag.effectiveHarnessPosture, 'Not verified'))}</dd></div>
          <div><dt>Shell / writes</dt><dd>${agentHarnessEscHtml(diagnosticValue(diag.shellAvailable, 'Not verified'))} / ${agentHarnessEscHtml(diagnosticValue(diag.writesAvailable, 'Not verified'))}</dd></div>
          <div><dt>Preflight</dt><dd>${agentHarnessEscHtml(diagnosticValue(diag.preflightResult, 'Not run'))}</dd></div>
          <div><dt>Blocking rule</dt><dd>${agentHarnessEscHtml(diagnosticValue(diag.blockingRuleSource, 'None detected'))}</dd></div>
          <div><dt>Invocation mode</dt><dd>${agentHarnessEscHtml(diagnosticValue(diag.invocationMode, 'Selected when queued'))}</dd></div>` : ''}
        </dl>
        <div class="ah-detail-label">Providers / models</div><div class="ah-provider-list">${providers || '<span class="ah-provider">None</span>'}</div>
        <div class="ah-detail-label">Capabilities</div><div class="ah-cap-list">${caps}</div>
      </details>
    </article>`;
  }

  window.renderAgentHarnessSettings = function () {
    if (!attempted && !loading) setTimeout(() => window.agentHarnessSettingsEnsureLoaded(), 0);
    const body = loading && !loaded
      ? '<div class="ah-empty" role="status">Checking installed harnesses…</div>'
      : error
        ? `<div class="ah-empty ah-error" role="alert">${agentHarnessEscHtml(error)} <button type="button" class="mt-btn mt-btn-secondary" onclick="agentHarnessSettingsRefresh()">Retry</button></div>`
        : (() => {
            const available = snapshot.harnesses.filter(availableHarness);
            const unavailable = snapshot.harnesses.filter((harness) => !availableHarness(harness));
            const section = (title, hint, rows, tone = '') => rows.length ? `<section class="ah-section ${tone}">
              <div class="ah-section-head"><div><h2>${title}</h2><p>${hint}</p></div><span>${rows.length}</span></div>
              <div class="ah-roster" role="list">${rows.map(rowHtml).join('')}</div>
            </section>` : '';
            return section('Detected on this computer', 'Ready means detected and authenticated; sign-in requirements still belong to the harness.', available)
              + section('Unavailable on this computer', 'Detection only. Install or repair the harness outside Orbit, then refresh here.', unavailable, 'ah-section-muted');
          })();
    return `<div class="ah-page">
      <header class="ah-header"><div><h1>Agent Harnesses</h1><p>See what Orbit can dispatch on this computer. Orbit reports detection and authentication status; you install and sign in through each harness. Provider routing lives in Model Tiers & Agents.</p></div>
        <button type="button" class="mt-btn mt-btn-secondary" onclick="agentHarnessSettingsRefresh(this)"${loading ? ' disabled' : ''}>${loading ? 'Checking…' : '↻ Refresh statuses'}</button>
      </header>
      <div class="ah-scope-note" role="note"><strong>Responsibility:</strong> Orbit stores routing, paths, and requested permissions. The harness owns its installation, updates, and account authentication.</div>
      <div class="ah-sections">${body}</div>
    </div>`;
  };

  async function load(force) {
    const activeRequest = request && responseIsCurrent(request, { requireActiveTab: false });
    if (loading && activeRequest) return;
    if (loading && !activeRequest) {
      loading = false;
      if (!loaded) attempted = false;
    }
    if (!force && attempted) return;
    const currentRequest = responseStart();
    request = currentRequest;
    attempted = true;
    loading = true;
    error = '';
    try {
      const fetchOptions = currentRequest.signal ? { cache: 'no-store', signal: currentRequest.signal } : { cache: 'no-store' };
      const [response, diagnosticsResponse] = await Promise.all([
        fetch(`/api/settings/agent-harnesses${force ? '?refresh=1' : ''}`, fetchOptions),
        fetch('/api/settings/agent-harness/diagnostics', fetchOptions).catch(() => null),
      ]);
      const data = await response.json().catch(() => ({}));
      const diagnosticsData = diagnosticsResponse?.ok ? await diagnosticsResponse.json().catch(() => ({})) : {};
      if (!response.ok) throw new Error(data.message || 'Agent harness detection failed.');
      if (!responseIsCurrent(currentRequest)) return;
      snapshot = {
        harnesses: Array.isArray(data.harnesses) ? data.harnesses : [],
        defaults: data.defaults && typeof data.defaults === 'object' ? data.defaults : {},
        diagnostics: diagnosticsData.harnesses && typeof diagnosticsData.harnesses === 'object' ? diagnosticsData.harnesses : {},
      };
      loaded = true;
    } catch (loadError) {
      if (responseIsCurrent(currentRequest)) {
        error = loadError?.message || 'Agent harness detection failed.';
      }
    } finally {
      if (request === currentRequest) {
        const shouldPaint = responseIsCurrent(currentRequest);
        loading = false;
        if (!shouldPaint && !loaded) attempted = false;
        responseFinish(currentRequest);
        if (shouldPaint && typeof rerenderSettingsContent === 'function') {
          rerenderSettingsContent({ preserveScroll: true });
        }
      }
    }
  }

  window.agentHarnessSettingsEnsureLoaded = function () { return load(false); };
  window.agentHarnessSettingsRefresh = function (button) {
    if (button) {
      button.disabled = true;
      button.textContent = 'Checking…';
    }
    return load(true);
  };
  window.agentHarnessSettingsInvalidate = function () {
    if (loading) return;
    attempted = false;
    loaded = false;
    error = '';
    return load(false);
  };
  window.settingsSetHarnessDraftField = function (runner, field, value) {
    drafts = { ...drafts, [runner]: { ...(drafts[runner] || {}), [field]: value } };
  };
  window.settingsSetHarnessField = function (runner, field, value) {
    if (!window.state) window.state = {};
    if (!window.state.settings) window.state.settings = {};
    const all = window.state.settings.agentHarnesses && typeof window.state.settings.agentHarnesses === 'object'
      ? window.state.settings.agentHarnesses : {};
    const nextHarnesses = { ...all, [runner]: { ...(all[runner] || {}), [field]: value } };
    if (drafts[runner]) {
      const nextRunnerDraft = { ...drafts[runner] };
      delete nextRunnerDraft[field];
      drafts = { ...drafts, [runner]: nextRunnerDraft };
    }
    if (typeof window.settingsSavePreference === 'function') {
      return window.settingsSavePreference('agentHarnesses', nextHarnesses);
    }
    window.state.settings.agentHarnesses = nextHarnesses;
    return typeof saveSettingsDebounced === 'function' ? saveSettingsDebounced({ rejectOnError: true }) : Promise.resolve();
  };
  function compatibleRows(provider) {
    const normalized = String(provider || '').toLowerCase();
    return snapshot.harnesses.filter((row) => (row.supportedProviders || []).includes(normalized));
  }

  function harnessDisplayLabel(id) {
    const normalized = String(id || '').trim().toLowerCase();
    const known = {
      agy: 'Antigravity',
      antigravity: 'Antigravity',
      claude: 'Claude Code',
      codex: 'Codex CLI',
      opencode: 'OpenCode',
      commandcode: 'Command Code',
    };
    return known[normalized] || String(id || '').trim() || 'Saved harness';
  }

  function getHarnessUsability(row, provider) {
    if (!row) return { usable: false, reason: 'Harness not found' };
    const normProvider = String(provider || '').toLowerCase();
    const providerSupported = (row.supportedProviders || []).includes(normProvider);
    if (!providerSupported) {
      return { usable: false, reason: `${row.label || row.id} does not support ${provider}` };
    }
    const providerAuthenticated = row.id !== 'opencode' || normProvider === 'custom'
      || (row.authenticatedProviders || []).includes(normProvider);
    const ready = row.status === 'Ready' && providerAuthenticated;
    if (ready) return { usable: true, reason: null };
    const effectiveStatus = providerAuthenticated ? row.status : 'Needs authentication';
    const effectiveReason = providerAuthenticated ? row.reason : `OpenCode has no stored ${provider} authentication`;
    const reasonText = !providerAuthenticated
      ? `needs ${normProvider === 'anthropic' ? 'Anthropic' : normProvider === 'openai' ? 'OpenAI' : normProvider === 'google' ? 'Google' : provider} authentication`
      : (effectiveReason || effectiveStatus || 'unavailable');
    return {
      usable: false,
      reason: reasonText,
      effectiveStatus,
      effectiveReason,
    };
  }

  window.orbitHarnessIsUsableForProvider = function (harnessId, provider) {
    const requested = String(harnessId || 'automatic').toLowerCase();
    if (requested === 'automatic') return true;
    // Provider changes must not reset a saved selection solely because the
    // shared inventory has not answered yet.
    if (!loaded) return null;
    const row = snapshot.harnesses.find((r) => r.id === requested);
    if (!row) return false;
    return getHarnessUsability(row, provider).usable;
  };

  window.orbitTierHarnessWarningHtml = function (provider, cfg) {
    const requested = String(cfg?.harness || 'automatic').toLowerCase();
    if (requested === 'automatic') return '';
    if (!loaded) {
      return `<div class="mt-warning-box">
        <span class="material-symbols-outlined mt-note-icon" style="font-size:14px">hourglass_top</span>
        <span>Checking whether the saved harness "${agentHarnessEscHtml(harnessDisplayLabel(requested))}" can run ${agentHarnessEscHtml(provider)}.</span>
      </div>`;
    }
    const row = snapshot.harnesses.find((r) => r.id === requested);
    if (!row) {
      return `<div class="mt-warning-box">
        <span class="material-symbols-outlined mt-note-icon" style="font-size:14px">warning</span>
        <span>The saved harness "${agentHarnessEscHtml(requested)}" is unknown or not installed for ${agentHarnessEscHtml(provider)}.</span>
      </div>`;
    }
    const usability = getHarnessUsability(row, provider);
    if (!usability.usable) {
      return `<div class="mt-warning-box">
        <span class="material-symbols-outlined mt-note-icon" style="font-size:14px">warning</span>
        <span>The saved harness "${agentHarnessEscHtml(row.label || row.id)}" cannot be used for ${agentHarnessEscHtml(provider)}: ${agentHarnessEscHtml(usability.reason)}.</span>
      </div>`;
    }
    return '';
  };

  window.orbitResolvedHarnessLabel = function (provider, cfg) {
    const requested = String(cfg?.harness || 'automatic').toLowerCase();
    const defaultId = snapshot.defaults[String(provider || '').toLowerCase()];
    const id = requested === 'automatic' ? defaultId : requested;
    const harness = snapshot.harnesses.find((row) => row.id === id);
    if (requested === 'automatic') {
      if (harness) {
        const usability = getHarnessUsability(harness, provider);
        if (usability.usable) return harness.label;
      }
      return 'Setup required';
    }
    return harness?.label || id || 'Setup required';
  };

  window.orbitAgentHarnessOptions = function (provider, selected, mode) {
    const normalizedSelected = String(selected || (mode === 'fallback' ? '' : 'automatic')).toLowerCase();
    const rows = compatibleRows(provider);
    let html = mode === 'fallback'
      ? `<option value="" ${!normalizedSelected ? 'selected' : ''}>Stop and show Setup Required</option>`
      : `<option value="automatic" ${normalizedSelected === 'automatic' ? 'selected' : ''}>Automatic — ${agentHarnessEscHtml(window.orbitResolvedHarnessLabel(provider, { harness: 'automatic' }))}</option>`;
    // A settings render can precede the single shared inventory load. Preserve a
    // saved non-automatic value during that interval instead of letting the
    // browser visually fall back to Automatic and make a no-op save look valid.
    const selectedRow = snapshot.harnesses.find((row) => row.id === normalizedSelected);
    const selectedIsCompatible = rows.some((row) => row.id === normalizedSelected);
    if (normalizedSelected && normalizedSelected !== 'automatic' && (!loaded || !selectedIsCompatible)) {
      const suffix = !loaded
        ? ' (saved — checking…)'
        : selectedRow
          ? ` — ${getHarnessUsability(selectedRow, provider).reason} (saved, will fail)`
          : ' — unknown or not installed (saved, will fail)';
      html += `<option value="${agentHarnessEscHtml(normalizedSelected)}" selected>${agentHarnessEscHtml(harnessDisplayLabel(selectedRow?.label || normalizedSelected) + suffix)}</option>`;
    }
    html += rows.map((row) => {
      if (!loaded && normalizedSelected === row.id) return '';
      const usability = getHarnessUsability(row, provider);
      const isSelected = normalizedSelected === row.id;
      let suffix = '';
      if (!usability.usable) {
        suffix = isSelected
          ? ` — ${usability.reason} (saved, will fail)`
          : ` — ${usability.effectiveStatus}${usability.effectiveReason ? `: ${usability.effectiveReason}` : ''}`;
      }
      return `<option value="${agentHarnessEscHtml(row.id)}" ${isSelected ? 'selected' : ''} ${(!usability.usable && !isSelected) ? 'disabled' : ''}>${agentHarnessEscHtml(row.label + suffix)}</option>`;
    }).join('');
    return html;
  };
})();

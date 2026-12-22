// Auto-extracted from src/dashboard.html (Orbit #848)
// Settings panel: drawer/tab rendering orchestration, settings toggles,
// changelog, persistence (saveSettingsDebounced), node-name, and
// deep-link helpers (openSettingsToModelTiers / openSettingsConventions).
// Classic <script> function declarations — share document-level scope with
// the inline <script> in dashboard.html. Sub-panel renderers remain in
// dashboard.html; this module is the persistence + orchestration layer only.
// Tabs (16, grouped by the authoritative settings-search-index.js catalog):
//   Account & Billing — Account, Integrations, MCP Servers
//   AI & Models       — Model Tiers & Agents, Reviews, Agent Harnesses,
//                       Global Context, Intelligence
//   Workspace         — Queue & Sessions, Captures, Plugins, Mobile Setup
//   System            — General, Updates, Developer, Setup
// #6053 — Mobile Builds was removed (superseded by Dispatch in the project
// windows; its vault keys are managed from Integrations) and About was folded
// into the top of Updates.
/* global renderAgentHarnessSettings, agentHarnessSettingsEnsureLoaded, orbitPressureGaugeOrder */

// Options come from /config/settings, using the runtime advisor catalog.
function _settingsCoordinatorAdvisorModelRow(settings) {
  const metadata = settings._coordinatorAdvisor;
  if (!metadata?.models?.length) {
    return _st2Row('Advisor model', 'Advisor model choices load from Orbit settings.', '<select disabled aria-label="Advisor model"><option>Loading advisor models…</option></select>');
  }
  const selected = metadata.models.some(option => option.id === settings.coordinatorAdvisorModel)
    ? settings.coordinatorAdvisorModel : metadata.defaultModel;
  const options = metadata.models.map(option => {
    const suffix = option.id === metadata.defaultModel ? ' (default, Sivants covered)'
      : option.billingSource === 'byok_anthropic' ? ' (Anthropic BYOK)' : ' (Sivants covered)';
    return `<option value="${_settingsEsc(option.id)}" ${selected === option.id ? 'selected' : ''}>${_settingsEsc(option.label + suffix)}</option>`;
  }).join('');
  return _st2Row('Advisor model', metadata.description, `<select aria-label="Advisor model" onchange="state.settings.coordinatorAdvisorModel=this.value; saveSettingsDebounced();"
    style="width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--color-border);background:var(--color-surface);font-size:13px;color:var(--color-text)">${options}</select>`);
}

function _renderSettingsSubTabContent() {
  switch (_settingsSubTab) {
    case 'model-tiers-agents': return renderModelTiersAndAgentsSettings();
    case 'reviews': return renderReviewSettings();
    case 'agent-harnesses': return renderAgentHarnessSettings();
    case 'account': return renderAccountSettings();
    case 'queue-sessions': return renderQueueSessionsSettings();
    case 'intelligence': return renderIntelligenceSettings();
    case 'integrations': return renderIntegrationsSettings();
    case 'mcp-servers': return renderMcpServersSettings();
    case 'global-context': return renderGlobalContextSettings();
    case 'captures': return renderCapturesSettings();
    case 'mobile-setup': return renderMobileSetupTabPlaceholder();
    case 'developer': return renderDeveloperSettings();
    case 'updates': return renderUpdatesSettings();
    case 'setup': return renderSetupSettings();
    case 'plugins': return renderPluginsSettings();
    case 'shared-compute': return typeof renderSharedComputeSettings === 'function' ? renderSharedComputeSettings() : '';
    default: return renderGeneralSettings();
  }
}

// #6053 — the label is derived purely from the version string. The old
// hard-coded " alpha" suffix survived past the alpha and mislabelled every
// build; a prerelease tag (e.g. 1.4.0-beta.2) now comes from the version itself.
function _settingsVersionLabel() {
  let raw = '';
  try {
    if (window.orbit && typeof window.orbit.getVersion === 'function') {
      raw = window.orbit.getVersion() || '';
    }
  } catch (e) { /* ignore */ }
  if (!raw) raw = window.state?.version || window.orbit?.runtime?.version || window.ORBIT_VERSION || '';
  raw = String(raw).trim();
  if (!raw) return 'v—';
  return raw.startsWith('v') ? raw : 'v' + raw;
}

// #6053 — the standalone About tab is gone; these blocks render at the top of
// the Updates tab. The version chip keeps the `settings-updates-current-version`
// id so updatesPanelInit() can refresh it live from the updater status.
function _settingsAboutSectionsHtml() {
  const version = _settingsEsc(_updatesRunningVersionLine());
  const buildDate = _settingsEsc(window.state?.buildDate || window.state?.versionDate || '');
  const licenseUrl = 'https://orbitdev.app/license';
  const githubUrl = 'https://github.com/Badmrpotatohead/Orbit';
  const changelogUrl = 'https://github.com/Badmrpotatohead/orbit-releases/releases';

  return `
      <div class="st2-row-group" style="background:var(--parchment-surface);align-items:center;justify-content:center;text-align:center;padding:32px 24px;gap:12px">
        <div style="width:64px;height:64px;border-radius:14px;background:var(--color-surface-muted);display:flex;align-items:center;justify-content:center;box-shadow:inset 0 0 0 1px var(--theme-longtail-6193baf5cc)">
          <img src="assets/onboarding/orbit-icon-512.png" alt="Orbit" style="width:44px;height:44px">
        </div>
        <div>
          <div id="settings-updates-current-version" style="font-size:12px;color:var(--color-amber-hi);font-family:var(--font-mono);font-weight:600;margin-top:4px">${version}</div>
          <div style="font-size:13px;color:var(--color-text);margin-top:6px">The solo developer's mission control.</div>
          ${buildDate ? `<div style="font-size:11px;color:var(--color-text-muted);margin-top:4px;font-family:var(--font-mono)">Build ${buildDate}</div>` : ''}
        </div>
      </div>

      <div class="sr-section">
        ${_st2SectionLabel("License", true)}
        ${_st2RowGroup([
          _st2Row("AGPL-3.0", "GNU Affero General Public License version 3 only.", `<a href="${licenseUrl}" onclick="if(window.orbit?.openExternal){window.orbit.openExternal(this.href);return false;}" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;color:var(--color-text-muted);text-decoration:none">${_st2Icon('open_in_new', { size: 14 })}</a>`, { icon: "" })
        ])}
      </div>

      <div class="sr-section">
        ${_st2SectionLabel("Resources", true)}
        ${_st2RowGroup([
          _st2Row("Documentation", "", `<a href="https://www.orbitdev.app/docs/start/what-is-orbit/" onclick="if(window.orbit?.openExternal){window.orbit.openExternal(this.href);return false;}" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;color:var(--color-text-muted);text-decoration:none">${_st2Icon('open_in_new', { size: 14 })}</a>`),
          _st2Row("GitHub", "", `<a href="${githubUrl}" onclick="if(window.orbit?.openExternal){window.orbit.openExternal(this.href);return false;}" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;color:var(--color-text-muted);text-decoration:none">${_st2Icon('open_in_new', { size: 14 })}</a>`),
          _st2Row("Changelog", "", `<a href="${changelogUrl}" onclick="if(window.orbit?.openExternal){window.orbit.openExternal(this.href);return false;}" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;color:var(--color-text-muted);text-decoration:none">${_st2Icon('open_in_new', { size: 14 })}</a>`)
        ])}
      </div>
  `;
}

function _settingsBuiltByHtml() {
  return `<div style="text-align:center;font-size:11px;color:var(--color-text-muted);font-family:var(--font-mono);padding-top:4px">
        Built by Chris Rupp · Sivants LLC · Orlando, FL
      </div>`;
}

const SETTINGS_UPDATE_BUSY_STATUSES = new Set([
  'pending',
  'pending_approval',
  'pending_review',
  'pending_confirmation',
  'queued',
  'waiting',
  'retrying',
  'launching',
  'running',
  'executing',
  'awaiting_input',
  'needs_input',
  'cancel_requested',
  'decomposing',
  'approved_gate1',
  'pending_gate1',
  'staged',
  'staged-approved',
]);

const _updatesPanelState = {
  status: { currentVersion: '', state: 'idle' },
  queueIdle: false,
  wipeOnNextUpdate: false,
  wipeOnNextUpdateLoading: false,
  pollTimer: null,
  unsubscribe: null,
  unsubscribeResetRecovery: null,
  // #7582 — rollback state, owned by the main process (releases, skip record,
  // receipts, snapshot availability) and mirrored here for rendering.
  rollback: null,
  rollbackLoading: false,
  rollbackRestoreData: false,
  rollbackConfirmOpen: false,
  rollbackInFlight: false,
};

function _updatesConfig() {
  const updates = window.state?.settings?.updates;
  return updates && typeof updates === 'object' && !Array.isArray(updates)
    ? { autoUpdate: updates.autoUpdate !== false }
    : { autoUpdate: true };
}

function _updatesVersionLabel(version) {
  const raw = String(version || '').trim();
  if (!raw) return 'unknown';
  return raw.startsWith('v') ? raw : `v${raw}`;
}

function _updatesRunningVersionLine(status = _updatesPanelState.status || {}) {
  const version = String(status.currentVersion || _settingsVersionLabel()).replace(/^v/, '');
  return `You're on ${version}`;
}

function _updatesLaunchNoticeHtml(status = {}) {
  const notice = status.launchNotice;
  if (!notice) return '';
  const version = value => {
    const raw = String(value == null ? '' : value).trim().replace(/^v/i, '');
    return /^\d+\.\d+(?:\.\d+)?$/.test(raw) ? raw : '';
  };
  const currentVersion = version(notice.currentVersion) || version(status.currentVersion);
  if (!currentVersion) return '';
  const previousVersion = version(notice.previousVersion);
  const targetVersion = version(notice.targetVersion) || currentVersion;
  const { kind } = notice;
  const failed = kind === 'not-installed' || notice.updateFailed;
  const retry = failed && status.state === 'downloaded' && status.availableVersion === targetVersion;
  const title = kind === 'updated' ? `Updated to ${currentVersion}`
    : kind === 'not-installed' ? `The update to ${targetVersion} didn't install. You're still on ${currentVersion}.`
      : kind === 'rollback' ? (previousVersion ? `Rolled back to ${currentVersion} from ${previousVersion}` : `Rolled back to ${currentVersion}`)
        : previousVersion
          ? `Orbit is now on ${currentVersion}, down from ${previousVersion}${failed ? `. The update to ${targetVersion} didn't install.` : ''}`
          : `Orbit is now on ${currentVersion}${failed ? `. The update to ${targetVersion} didn't install.` : ''}`;
  const action = retry ? 'Install again' : failed ? 'Download installer' : "What's new";
  return _st2Banner(title, failed ? notice.reason || '' : '', { tone: failed ? 'warning' : 'info' })
    + `<div style="display:flex;gap:8px;margin-top:8px">${_msButton('tinted', retry ? 'restart_alt' : 'open_in_new', action, 'updatesLaunchNoticeAction()')}${_msButton('secondary', 'close', 'Dismiss', 'updatesDismissLaunchNotice()')}</div>`;
}

function updatesRenderLaunchNotice(status = {}) {
  let host = document.getElementById('orbit-update-launch-notice');
  if (!status.launchNotice) { host?.remove(); return; }
  if (!host) {
    host = document.createElement('aside');
    host.id = 'orbit-update-launch-notice';
    host.className = 'sr-tab sr-card sr-card-pad';
    host.setAttribute('role', 'status');
    host.setAttribute('aria-label', 'Update result');
    host.style.cssText = 'position:fixed;right:24px;bottom:64px;width:440px;max-width:calc(100vw - 48px);z-index:10000;padding:16px;border-radius:12px;background:var(--color-surface);color:var(--color-text)';
    document.body.appendChild(host);
  }
  host.innerHTML = _updatesLaunchNoticeHtml(status);
  host._updateStatus = status;
}

async function updatesDismissLaunchNotice() {
  try {
    await window.orbit.updates.dismissLaunchNotice();
    document.getElementById('orbit-update-launch-notice')?.remove();
  } catch (error) { _updatesNotify(error?.message || 'Could not dismiss update result.', 'error'); }
}

function updatesLaunchNoticeAction() {
  const status = document.getElementById('orbit-update-launch-notice')?._updateStatus;
  const notice = status?.launchNotice;
  if (!notice) return;
  const failed = notice.kind === 'not-installed' || notice.updateFailed;
  if (failed && status.state === 'downloaded' && status.availableVersion === notice.targetVersion) {
    return updatesApplyDownloaded();
  }
  const version = failed ? notice.targetVersion : notice.currentVersion;
  const url = `https://github.com/Badmrpotatohead/orbit-releases/releases/tag/v${encodeURIComponent(version)}`;
  if (window.orbit?.openExternal) window.orbit.openExternal(url);
  else window.open(url, '_blank', 'noopener');
}

function _updatesStatusLine(status) {
  const s = status && typeof status === 'object' ? status : {};
  if (s.state === 'checking') return 'Checking for updates...';
  if (s.state === 'available') return `${String(s.availableVersion).replace(/^v/, '')} is available`;
  if (s.state === 'downloading') {
    const pct = Number.isFinite(Number(s.percent)) ? ` ${Math.round(Number(s.percent))}%` : '';
    return `${String(s.availableVersion || '').replace(/^v/, '')} is available. Downloading...${pct}`;
  }
  if (s.state === 'downloaded') return `${String(s.availableVersion || '').replace(/^v/, '')} is available. Update ready to apply`;
  // #7582 — a rolled-back-from version is refused by the updater before it can
  // be offered or downloaded, so the panel says so instead of "Up to date".
  if (s.state === 'skipped') return `Skipping ${_updatesVersionLabel(s.skippedVersion || '')} after rollback`;
  if (s.state === 'error') return `Update check failed: ${s.error || 'unknown error'}`;
  return 'Up to date';
}

function _updatesNotify(message, type) {
  if (typeof showToast === 'function') showToast(message, type || 'info');
}

let _updatesResetRecoveryPaths = [];

function _updatesRecoveryRow(label, value) {
  const row = document.createElement('div');
  row.style.cssText = 'display:grid;grid-template-columns:150px minmax(0,1fr);gap:12px;font-size:12px;line-height:1.5';
  const labelEl = document.createElement('strong');
  labelEl.textContent = label;
  labelEl.style.color = (globalThis.orbitThemeColor?.('--theme-longtail-011b36daac') ?? 'var(--theme-longtail-011b36daac)');
  const valueEl = document.createElement('span');
  valueEl.textContent = value;
  valueEl.style.cssText = 'color:var(--color-text);overflow-wrap:anywhere';
  row.append(labelEl, valueEl);
  return row;
}

async function updatesCopyResetRecoveryPaths() {
  const text = _updatesResetRecoveryPaths.join('\n');
  if (!text) {
    _updatesNotify('No remaining filesystem paths were reported.', 'info');
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    _updatesNotify('Remaining reset paths copied.', 'success');
  } catch {
    _updatesNotify('Could not copy the remaining paths.', 'error');
  }
}

function updatesShowResetRecovery(result) {
  if (!result || result.ok !== false || result.reason !== 'reset-incomplete') return;
  const recovery = result.recovery && typeof result.recovery === 'object' ? result.recovery : {};
  const failures = Array.isArray(result.failures) ? result.failures : [];
  _updatesResetRecoveryPaths = Array.isArray(recovery.remainingPaths)
    ? recovery.remainingPaths.filter((path) => typeof path === 'string' && path.trim())
    : [];

  document.getElementById('orbit-reset-recovery-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'orbit-reset-recovery-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', 'orbit-reset-recovery-title');
  overlay.style.cssText = 'position:fixed;inset:0;z-index:20000;background:rgba(24,17,15,.72);display:flex;align-items:center;justify-content:center;padding:24px';

  const panel = document.createElement('section');
  panel.style.cssText = 'width:min(720px,100%);max-height:90vh;overflow:auto;border:1px solid rgba(180,50,40,.35);border-radius:14px;background:#fffaf8;box-shadow:0 24px 80px rgba(0,0,0,.34);padding:24px;display:flex;flex-direction:column;gap:16px';

  const title = document.createElement('h2');
  title.id = 'orbit-reset-recovery-title';
  title.tabIndex = -1;
  title.textContent = 'Reset did not complete';
  title.style.cssText = 'margin:0;color:var(--theme-longtail-011b36daac);font-size:20px;font-weight:900';

  const summary = document.createElement('p');
  summary.textContent = recovery.serverRestored
    ? 'Orbit was not restarted. The local server was restored so the current installation can remain usable.'
    : 'Orbit was not restarted. Follow the recovery steps below before running Reset again.';
  summary.style.cssText = 'margin:0;color:var(--color-text);font-size:13px;line-height:1.6';

  const details = document.createElement('div');
  details.style.cssText = 'display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:9px;background:#fff1ed;border:1px solid rgba(180,50,40,.2)';
  details.append(
    _updatesRecoveryRow('Stopped phase', String(result.failedPhase || result.phase || 'unknown')),
    _updatesRecoveryRow('What failed', failures.length > 0 ? `${failures.length} reset operation${failures.length === 1 ? '' : 's'} failed.` : 'Orbit could not finish the reset.'),
    _updatesRecoveryRow('Keychain attempted', recovery.keychainDeletionAttempted ? 'Yes' : 'No'),
    _updatesRecoveryRow('Vault key', String(recovery.vaultKeyMessage || 'Vault key status is unknown.')),
    _updatesRecoveryRow('Server restored', recovery.serverRestored ? 'Yes' : (recovery.serverRestartAttempted ? 'No — restart was attempted.' : 'No — restart was not safe.')),
  );

  const failureList = document.createElement('ul');
  failureList.style.cssText = 'margin:0;padding-left:20px;color:var(--color-text);font-size:12px;line-height:1.6';
  for (const failure of failures) {
    const item = document.createElement('li');
    item.textContent = `${failure?.targetLabel || 'Reset operation'}: ${failure?.message || 'Orbit could not complete this operation.'}`;
    failureList.append(item);
  }

  const pathsLabel = document.createElement('strong');
  pathsLabel.textContent = 'Remaining paths';
  pathsLabel.style.cssText = 'font-size:12px;color:var(--color-text)';
  const paths = document.createElement('textarea');
  paths.readOnly = true;
  paths.value = _updatesResetRecoveryPaths.length > 0
    ? _updatesResetRecoveryPaths.join('\n')
    : 'No remaining filesystem paths were reported.';
  paths.style.cssText = 'width:100%;min-height:96px;resize:vertical;padding:10px;border:1px solid var(--color-border);border-radius:8px;background:var(--parchment-surface);color:var(--color-text);font:12px/1.5 var(--font-mono)';

  const nextSteps = document.createElement('p');
  nextSteps.textContent = String(recovery.nextSteps || 'Close Orbit, remove the listed paths, then reopen Orbit and run Reset again.');
  nextSteps.style.cssText = 'margin:0;color:var(--color-text);font-size:13px;line-height:1.6;font-weight:700';

  const copyButton = document.createElement('button');
  copyButton.type = 'button';
  copyButton.textContent = 'Copy remaining paths';
  copyButton.onclick = updatesCopyResetRecoveryPaths;
  copyButton.style.cssText = 'align-self:flex-start;padding:9px 13px;border-radius:8px;border:1px solid rgba(180,50,40,.35);background:#9d2f23;color:#fff;font-size:12px;font-weight:900;cursor:pointer';

  panel.append(title, summary, details);
  if (failureList.childElementCount > 0) panel.append(failureList);
  panel.append(pathsLabel, paths, nextSteps, copyButton);
  overlay.append(panel);
  document.body.append(overlay);
  title.focus?.();
}

function updatesInitResetRecoveryBridge() {
  if (!_updatesPanelState.unsubscribeResetRecovery && window.orbit?.updates?.onResetRecovery) {
    _updatesPanelState.unsubscribeResetRecovery = window.orbit.updates.onResetRecovery(updatesShowResetRecovery);
  }
  const pendingRecovery = window.orbit?.updates?.getResetRecovery?.();
  if (pendingRecovery) void Promise.resolve(pendingRecovery).then(updatesShowResetRecovery).catch(() => {});
}

setTimeout(updatesInitResetRecoveryBridge, 0);

function _updatesNormalizeQueueItems(data) {
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.rows)) return data.rows;
  if (Array.isArray(data?.queue)) return data.queue;
  if (Array.isArray(data)) return data;
  return null;
}

async function updatesRefreshQueueIdle() {
  try {
    let data = null;
    if (typeof safeFetch === 'function') {
      data = await safeFetch('/queue/all?activeOnly=true&limit=500', 3000, { headers: { Accept: 'application/json' } });
    } else {
      const resp = await fetch('/queue/all?activeOnly=true&limit=500', { headers: { Accept: 'application/json' } });
      data = resp.ok ? await resp.json().catch(() => null) : null;
    }
    const items = _updatesNormalizeQueueItems(data);
    if (!Array.isArray(items)) {
      _updatesPanelState.queueIdle = false;
    } else {
      _updatesPanelState.queueIdle = !items.some((row) => SETTINGS_UPDATE_BUSY_STATUSES.has(String(row?.status || '').trim().toLowerCase()));
    }
  } catch (err) {
    _updatesPanelState.queueIdle = false;
  }
  updatesRenderPanelBits();
}

async function updatesRefreshStatus() {
  try {
    const status = await window.orbit?.updates?.getStatus?.();
    if (status && typeof status === 'object') _updatesPanelState.status = status;
  } catch (err) {
    _updatesPanelState.status = { currentVersion: _updatesPanelState.status.currentVersion, state: 'error', error: err?.message || String(err || 'Update status unavailable') };
  }
  updatesRenderPanelBits();
}

async function updatesRefreshWipeOnNextUpdate() {
  try {
    const result = await window.orbit?.updates?.getWipeOnNextUpdate?.();
    _updatesPanelState.wipeOnNextUpdate = result?.enabled === true;
  } catch (err) {
    _updatesPanelState.wipeOnNextUpdate = false;
  }
  updatesRenderPanelBits();
}

function updatesPanelInit() {
  if (_settingsSubTab !== 'updates') return;
  if (!_updatesPanelState.unsubscribe && window.orbit?.updates?.onStatus) {
    _updatesPanelState.unsubscribe = window.orbit.updates.onStatus((status) => {
      if (status && typeof status === 'object') {
        _updatesPanelState.status = status;
        updatesRenderPanelBits();
      }
    });
  }
  updatesInitResetRecoveryBridge();
  if (!_updatesPanelState.pollTimer) {
    _updatesPanelState.pollTimer = setInterval(() => {
      if (_settingsSubTab !== 'updates') return;
      void updatesRefreshStatus();
      void updatesRefreshQueueIdle();
      void updatesRefreshRollbackState();
    }, 5000);
  }
  void updatesRefreshStatus();
  void updatesRefreshQueueIdle();
  void updatesRefreshWipeOnNextUpdate();
  void updatesRefreshRollbackState();
}

function updatesRenderPanelBits() {
  const status = _updatesPanelState.status || {};
  const queueBusy = _updatesPanelState.queueIdle !== true;
  const downloaded = status.state === 'downloaded';
  const textEl = document.getElementById('settings-updates-status-line');
  if (textEl) textEl.textContent = _updatesStatusLine(status);
  const versionEl = document.getElementById('settings-updates-current-version');
  if (versionEl) versionEl.textContent = _updatesRunningVersionLine(status);
  const queueEl = document.getElementById('settings-updates-queue-state');
  if (queueEl) queueEl.textContent = queueBusy ? 'Sessions busy or unavailable' : 'Queue idle';
  const applyWrap = document.getElementById('settings-updates-apply-wrap');
  if (applyWrap) applyWrap.style.display = downloaded ? 'block' : 'none';
  const applyBtn = document.getElementById('settings-updates-apply-btn');
  if (applyBtn) {
    applyBtn.disabled = queueBusy;
    applyBtn.title = queueBusy ? 'Finish or stop running sessions first' : 'Apply update and restart';
  }
  const wipeInput = document.getElementById('settings-updates-wipe-on-next-update');
  if (wipeInput) {
    wipeInput.checked = _updatesPanelState.wipeOnNextUpdate === true;
    wipeInput.disabled = _updatesPanelState.wipeOnNextUpdateLoading === true;
  }
  updatesSyncResetButton();
  updatesRenderRollbackBits();
}

async function settingsSetAutoUpdate(enabled) {
  const next = !!enabled;
  if (!window.state) window.state = {};
  if (!state.settings) state.settings = {};
  state.settings.updates = { ..._updatesConfig(), autoUpdate: next };
  const toggle = document.getElementById('settings-updates-auto-toggle');
  if (toggle) {
    toggle.classList.toggle('on', next);
    toggle.setAttribute('aria-checked', next ? 'true' : 'false');
    toggle.setAttribute('onclick', `settingsSetAutoUpdate(${next ? 'false' : 'true'})`);
  }
  try {
    const resp = await fetch('/config/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ updates: { autoUpdate: next } }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    _updatesNotify(next ? 'Automatic updates enabled' : 'Automatic updates disabled', 'success');
  } catch (err) {
    state.settings.updates = { ..._updatesConfig(), autoUpdate: !next };
    if (toggle) {
      toggle.classList.toggle('on', !next);
      toggle.setAttribute('aria-checked', !next ? 'true' : 'false');
      toggle.setAttribute('onclick', `settingsSetAutoUpdate(${!next ? 'false' : 'true'})`);
    }
    _updatesNotify('Failed to save update setting', 'error');
  }
}

async function updatesCheckNow() {
  if (!window.orbit?.updates?.checkNow) {
    _updatesNotify('Update checks are unavailable in this build.', 'error');
    return;
  }
  _updatesPanelState.status = { ..._updatesPanelState.status, state: 'checking' };
  updatesRenderPanelBits();
  const status = await window.orbit.updates.checkNow();
  if (status && typeof status === 'object') _updatesPanelState.status = status;
  updatesRenderPanelBits();
}

async function updatesApplyDownloaded() {
  await updatesRefreshQueueIdle();
  if (_updatesPanelState.queueIdle !== true) {
    _updatesNotify('Finish or stop running sessions first.', 'error');
    return;
  }
  try {
    const result = await window.orbit?.updates?.apply?.();
    if (!result?.ok) {
      const message = result?.reason === 'action-in-progress'
        ? 'An update or reset is already in progress.'
        : (result?.reason === 'queue-busy' ? 'Finish or stop running sessions first.' : 'Update is not ready to apply.');
      _updatesNotify(message, 'error');
    }
  } catch (err) {
    _updatesNotify(err?.message || String(err), 'error');
  }
}

async function updatesSetWipeOnNextUpdate(enabled) {
  const next = enabled === true;
  const previous = _updatesPanelState.wipeOnNextUpdate === true;
  _updatesPanelState.wipeOnNextUpdate = next;
  _updatesPanelState.wipeOnNextUpdateLoading = true;
  updatesRenderPanelBits();
  try {
    const result = await window.orbit?.updates?.setWipeOnNextUpdate?.(next);
    _updatesPanelState.wipeOnNextUpdate = result?.enabled === true;
    _updatesNotify(_updatesPanelState.wipeOnNextUpdate ? 'Orbit will wipe data on the next update.' : 'Wipe-on-update cancelled.', 'success');
  } catch (err) {
    _updatesPanelState.wipeOnNextUpdate = previous;
    _updatesNotify('Failed to update wipe-on-update setting.', 'error');
  } finally {
    _updatesPanelState.wipeOnNextUpdateLoading = false;
    updatesRenderPanelBits();
  }
}

// ── #7582 — Rollback ──────────────────────────────────────────
// The panel owns no rollback decision: it renders the state the main process
// reports (target release, skip record, receipts, snapshot availability) and
// asks it to act. The confirmation names BOTH versions and defaults to keeping
// the operator's current data.
function _updatesRollbackVersion(release) {
  const raw = String(release?.version || '').trim();
  return raw ? _updatesVersionLabel(raw) : '';
}

function _updatesSnapshotLabel(state) {
  const name = String(state?.restoreSnapshot?.name || '');
  const stamp = name.match(/(\d{4}-\d{2}-\d{2}T[\d-]+Z)/);
  const when = state?.restoreSnapshot?.createdAt || (stamp ? stamp[1] : '');
  return when
    ? `snapshot from ${_settingsEsc(String(when).replace('T', ' ').replace(/Z$/, ' UTC'))}`
    : 'the snapshot taken before this version was installed';
}

async function updatesRefreshRollbackState() {
  if (!window.orbit?.updates?.getRollbackState) return;
  _updatesPanelState.rollbackLoading = true;
  try {
    const state = await window.orbit.updates.getRollbackState();
    if (state && typeof state === 'object') _updatesPanelState.rollback = state;
  } catch (err) {
    _updatesPanelState.rollback = { ok: false, error: err?.message || 'Rollback state unavailable' };
  } finally {
    _updatesPanelState.rollbackLoading = false;
    updatesRenderRollbackBits();
  }
}

function updatesToggleRollbackConfirm(open) {
  _updatesPanelState.rollbackConfirmOpen = open === true;
  if (!_updatesPanelState.rollbackConfirmOpen) _updatesPanelState.rollbackRestoreData = false;
  updatesRenderRollbackBits();
}

function updatesSetRollbackRestoreData(enabled) {
  // An OPT-IN, offered only when a snapshot for the running version exists.
  // The default is "keep my current data".
  _updatesPanelState.rollbackRestoreData = enabled === true;
  updatesRenderRollbackBits();
}

function _updatesRollbackFailureMessage(result) {
  switch (result?.reason) {
    case 'action-in-progress': return 'An update, rollback, or reset is already in progress.';
    case 'queue-busy':
    case 'queue-gate-unavailable':
    case 'queue-state-unavailable': return 'Finish or stop running sessions first.';
    case 'not-packaged': return 'Rollback installs only run in a packaged build.';
    case 'no-rollback-target': return 'No published release older than this version exists.';
    case 'channel-file-missing':
    case 'channel-file-unreadable': return 'That release publishes no verifiable update metadata, so Orbit will not install it.';
    case 'sha512-mismatch': return 'The downloaded installer did not match its published hash. Nothing was run.';
    case 'download-failed': return 'The installer could not be downloaded.';
    case 'snapshot-failed': return 'The pre-update snapshot could not be written, so nothing was installed.';
    case 'no-restore-snapshot': return 'No snapshot from before this version exists, so data cannot be restored.';
    case 'release-list-unavailable': return 'Orbit could not read the releases feed. Check your connection and try again.';
    default: return result?.message || 'The rollback could not be completed.';
  }
}

async function updatesRollback() {
  if (!window.orbit?.updates?.rollback) {
    _updatesNotify('Rollback is unavailable in this build.', 'error');
    return;
  }
  if (_updatesPanelState.rollbackInFlight) return;
  await updatesRefreshQueueIdle();
  if (_updatesPanelState.queueIdle !== true) {
    _updatesNotify('Finish or stop running sessions first.', 'error');
    return;
  }
  _updatesPanelState.rollbackInFlight = true;
  updatesRenderRollbackBits();
  try {
    const result = await window.orbit.updates.rollback({ restoreData: _updatesPanelState.rollbackRestoreData === true });
    if (!result?.ok) {
      _updatesNotify(_updatesRollbackFailureMessage(result), 'error');
      return;
    }
    const target = _updatesRollbackVersion(result.plan || {});
    _updatesNotify(
      _updatesPanelState.rollbackRestoreData === true
        ? `Rolling back to ${target} and restoring your data from before the update. Orbit will restart.`
        : `Rolling back to ${target}. Your current data is kept. Orbit will restart.`,
      'success',
    );
  } catch (err) {
    _updatesNotify(err?.message || 'The rollback could not be completed.', 'error');
  } finally {
    _updatesPanelState.rollbackInFlight = false;
    await updatesRefreshRollbackState();
  }
}

async function updatesStopSkipping() {
  try {
    const result = await window.orbit?.updates?.stopSkipping?.();
    if (result?.ok !== true) {
      _updatesNotify(result?.error || 'Could not clear the skipped version.', 'error');
      return;
    }
    _updatesNotify('Stopped skipping. That version can be offered again.', 'success');
  } catch (err) {
    _updatesNotify(err?.message || 'Could not clear the skipped version.', 'error');
  }
  await updatesRefreshRollbackState();
  await updatesRefreshStatus();
}

function _updatesRollbackLastHtml(state) {
  const last = state?.lastRollback;
  if (!last) return '<span style="font-size:12px;color:var(--color-text-muted)">No rollback has been run.</span>';
  const from = _updatesVersionLabel(last.fromVersion || '');
  const to = _updatesVersionLabel(last.toVersion || '');
  const data = last.dataAction === 'restored'
    ? 'data restored'
    : (last.dataAction === 'restore-pending' ? 'data restore scheduled' : 'data kept');
  const stateLabel = last.state === 'applied' ? '' : ` \u2014 ${_settingsEsc(String(last.state || 'unknown'))}`;
  const lines = [`<div style="font-size:12px;font-weight:800">${from} &rarr; ${to} (${_settingsEsc(data)})${stateLabel}</div>`];
  if (last.snapshotPath) lines.push(`<div style="font-size:11px;font-family:var(--font-mono);color:var(--color-text-muted);word-break:break-all">snapshot: ${_settingsEsc(String(last.snapshotPath))}</div>`);
  if (last.verifiedSha512) lines.push(`<div style="font-size:11px;font-family:var(--font-mono);color:var(--color-text-muted);word-break:break-all">sha512: ${_settingsEsc(String(last.verifiedSha512).slice(0, 32))}...</div>`);
  if (last.appliedAt) lines.push(`<div style="font-size:11px;color:var(--color-text-muted)">${_settingsEsc(String(last.appliedAt))}</div>`);
  return `<div style="display:grid;gap:2px;text-align:right">${lines.join('')}</div>`;
}

function updatesRollbackSectionHtml() {
  const state = _updatesPanelState.rollback || {};
  const busy = _updatesPanelState.rollbackInFlight === true;
  const queueBusy = _updatesPanelState.queueIdle !== true;
  const target = state.target || null;
  const targetVersion = _updatesRollbackVersion(target);
  const currentVersion = _updatesVersionLabel(state.currentVersion || _settingsVersionLabel());
  const skip = state.skip || null;
  const disabledTitle = queueBusy ? 'Finish or stop running sessions first' : (busy ? 'Rollback in progress' : 'Roll back to the previous release');

  const targetValue = targetVersion
    ? `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end">
         <span style="font-size:12px;font-weight:800;color:var(--color-text)">${targetVersion}</span>
         <button type="button" id="settings-updates-rollback-btn" onclick="updatesToggleRollbackConfirm(true)" ${queueBusy || busy ? 'disabled' : ''} title="${_settingsEsc(disabledTitle)}" style="display:inline-flex;align-items:center;gap:6px;padding:8px 12px;border-radius:7px;border:1px solid var(--color-border);background:var(--color-surface-muted);color:var(--color-text);font-size:12px;font-weight:900;cursor:pointer">${_st2Icon('history', { size: 15 })}<span>Roll back to ${targetVersion}</span></button>
       </div>`
    : `<span style="font-size:12px;color:var(--color-text-muted)">${_settingsEsc(state.error || state.releasesUnavailable || (_updatesPanelState.rollbackLoading ? 'Checking releases...' : 'No published release older than this version.'))}</span>`;

  const confirmBlock = _updatesPanelState.rollbackConfirmOpen && targetVersion
    ? `<div id="settings-updates-rollback-confirm" style="margin-top:10px;padding:12px;border:1px solid var(--color-border);border-radius:8px;background:var(--color-surface-muted);display:grid;gap:10px">
         <div style="font-size:13px;font-weight:800">Roll back from ${currentVersion} to ${targetVersion}?</div>
         <div style="font-size:12px;color:var(--color-text);line-height:1.5">Orbit downloads the published ${targetVersion} installer, verifies its sha512 against that release's own update metadata, snapshots your data, installs it over this version, and restarts. ${currentVersion} is recorded as skipped so it is never offered or downloaded again until a strictly newer release exists.</div>
         <label style="display:flex;align-items:center;gap:8px;font-size:12px;${state.dataRestoreAvailable ? '' : 'opacity:0.6'}">
           <input type="checkbox" id="settings-updates-rollback-restore" ${_updatesPanelState.rollbackRestoreData ? 'checked' : ''} ${state.dataRestoreAvailable ? '' : 'disabled'} onchange="updatesSetRollbackRestoreData(this.checked)" style="width:14px;height:14px">
           <span>Also restore data from before the update (${_updatesSnapshotLabel(state)})</span>
         </label>
         <div style="font-size:11px;color:var(--color-text-muted)">${_updatesPanelState.rollbackRestoreData ? 'Your current data is snapshotted first, then the older data is restored on the next launch before the queue opens.' : 'Your current data is kept. Nothing is deleted.'}</div>
         <div style="display:flex;gap:8px;flex-wrap:wrap">
           <button type="button" id="settings-updates-rollback-confirm-btn" onclick="updatesRollback()" ${queueBusy || busy ? 'disabled' : ''} style="padding:8px 12px;border-radius:7px;border:1px solid var(--color-amber-border);background:var(--color-amber);color:var(--parchment-surface);font-size:12px;font-weight:900;cursor:pointer">${busy ? 'Rolling back...' : `Roll back to ${targetVersion}`}</button>
           <button type="button" onclick="updatesToggleRollbackConfirm(false)" style="padding:8px 12px;border-radius:7px;border:1px solid var(--color-border);background:var(--color-surface-muted);color:var(--color-text);font-size:12px;font-weight:800;cursor:pointer">Cancel</button>
         </div>
       </div>`
    : '';

  const skipValue = skip
    ? `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end">
         <span style="font-size:12px;font-weight:800;color:var(--color-text)">Skipping ${_updatesVersionLabel(skip.version)}</span>
         <button type="button" onclick="updatesStopSkipping()" style="padding:7px 11px;border-radius:7px;border:1px solid var(--color-border);background:var(--color-surface-muted);color:var(--color-text);font-size:12px;font-weight:800;cursor:pointer">Stop skipping</button>
       </div>`
    : '<span style="font-size:12px;color:var(--color-text-muted)">Nothing is skipped.</span>';

  return `${_st2RowGroup([
    _st2Row('Previous release', 'Only a published release older than this version can be installed. Drafts and prereleases are never offered.', targetValue, { icon: 'history' }),
    _st2Row('Skipping', 'A version you rolled back from is recorded as skipped and is never offered or downloaded again; only a strictly newer release clears it.', skipValue, { icon: 'block' }),
    _st2Row('Last rollback', 'From and to versions, what happened to your data, the snapshot it wrote, and the verified installer hash.', _updatesRollbackLastHtml(state), { icon: 'receipt_long' }),
  ], { label: 'Rollback', dotted: true })}
  ${confirmBlock}`;
}

function updatesRenderRollbackBits() {
  const container = document.getElementById('settings-updates-rollback-body');
  if (container) container.innerHTML = updatesRollbackSectionHtml();
}

function updatesSyncResetButton() {
  const input = document.getElementById('settings-updates-reset-confirm');
  const btn = document.getElementById('settings-updates-reset-btn');
  if (!btn) return;
  const queueBusy = _updatesPanelState.queueIdle !== true;
  const confirmed = input && input.value === 'RESET ORBIT';
  btn.disabled = queueBusy || !confirmed;
  btn.title = queueBusy ? 'Finish or stop running sessions first' : (confirmed ? 'Reset Orbit completely' : 'Type RESET ORBIT to confirm');
}

async function updatesResetOrbit() {
  const input = document.getElementById('settings-updates-reset-confirm');
  if (!input || input.value !== 'RESET ORBIT') {
    updatesSyncResetButton();
    return;
  }
  await updatesRefreshQueueIdle();
  if (_updatesPanelState.queueIdle !== true) {
    _updatesNotify('Finish or stop running sessions first.', 'error');
    return;
  }
  try {
    const result = await window.orbit?.updates?.reset?.();
    if (!result?.ok) {
      if (result?.reason === 'reset-incomplete') {
        updatesShowResetRecovery(result);
        return;
      }
      const message = result?.reason === 'action-in-progress'
        ? 'An update or reset is already in progress.'
        : (result?.reason === 'queue-busy' ? 'Finish or stop running sessions first.' : 'Reset failed to start.');
      _updatesNotify(message, 'error');
    }
  } catch {
    _updatesNotify('Reset could not be completed.', 'error');
  }
}

function renderUpdatesSettings() {
  setTimeout(updatesPanelInit, 0);
  const cfg = _updatesConfig();
  const status = _updatesPanelState.status || {};
  const queueBusy = _updatesPanelState.queueIdle !== true;
  const autoToggle = `<button type="button" id="settings-updates-auto-toggle" class="ms-toggle${cfg.autoUpdate ? ' on' : ''}" role="switch" aria-checked="${cfg.autoUpdate ? 'true' : 'false'}" aria-label="Automatic updates" onclick="settingsSetAutoUpdate(${cfg.autoUpdate ? 'false' : 'true'})"><span></span></button>`;
  const wipeCheckbox = `<input type="checkbox" id="settings-updates-wipe-on-next-update" ${_updatesPanelState.wipeOnNextUpdate ? 'checked' : ''} ${_updatesPanelState.wipeOnNextUpdateLoading ? 'disabled' : ''} onchange="updatesSetWipeOnNextUpdate(this.checked)" style="width:14px;height:14px;accent-color:var(--theme-longtail-cdf6be430c)">`;
  const checkButton = `<button type="button" onclick="updatesCheckNow()" style="display:inline-flex;align-items:center;gap:6px;padding:7px 12px;border-radius:7px;border:1px solid var(--color-border);background:var(--color-surface-muted);color:var(--color-text);font-size:12px;font-weight:800;cursor:pointer">${_st2Icon('refresh', { size: 15 })}<span>Check now</span></button>`;
  const applyButton = `<button type="button" id="settings-updates-apply-btn" onclick="updatesApplyDownloaded()" ${queueBusy ? 'disabled title="Finish or stop running sessions first"' : 'title="Apply update and restart"'} style="display:inline-flex;align-items:center;gap:6px;padding:8px 12px;border-radius:7px;border:1px solid var(--color-amber-border);background:var(--color-amber);color:var(--parchment-surface);font-size:12px;font-weight:900;cursor:pointer">${_st2Icon('restart_alt', { size: 15 })}<span>Apply update &amp; restart</span></button>`;
  const resetButton = `<button type="button" id="settings-updates-reset-btn" onclick="updatesResetOrbit()" disabled title="${queueBusy ? 'Finish or stop running sessions first' : 'Type RESET ORBIT to confirm'}" style="display:inline-flex;align-items:center;gap:6px;padding:8px 12px;border-radius:7px;border:1px solid var(--theme-longtail-23f504f084);background:var(--theme-longtail-0273402804);color:var(--theme-longtail-cdf6be430c);font-size:12px;font-weight:900;cursor:pointer">${_st2Icon('delete_forever', { size: 15 })}<span>Reset Orbit</span></button>`;

  return `<div class="sr-tab" style="display:flex;flex-direction:column;gap:24px">
    ${_st2PageHeader('Updates', 'Version, license, update checks, and complete teardown controls.', { icon: 'system_update_alt' })}
    ${_settingsAboutSectionsHtml()}
    <section class="sr-section">
      ${_st2RowGroup([
        _st2Row('Status', 'Live updater state.', `<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;justify-content:flex-end"><span id="settings-updates-status-line" style="font-size:12px;font-weight:800;color:var(--color-text)">${_settingsEsc(_updatesStatusLine(status))}</span>${checkButton}</div>`, { icon: 'cloud_sync' }),
        _st2Row('Automatic updates', 'When enabled, Orbit checks for updates on launch and every 4 hours. A downloaded update installs on quit only after the queue is confirmed idle.', autoToggle, { icon: 'update' }),
        _st2Row('Queue state', 'Update apply and reset require no pending or running sessions. Unknown state is treated as busy.', `<span id="settings-updates-queue-state" style="font-size:12px;font-weight:800;color:var(--color-text-muted)">Checking...</span>`, { icon: 'playlist_play' })
      ], { label: 'Update controls', dotted: true })}
    </section>
    <section class="sr-section" id="settings-updates-apply-wrap" style="${status.state === 'downloaded' ? '' : 'display:none'}">
      ${_st2RowGroup([
        _st2Row('Apply update & restart', 'Visible only after an update has downloaded. Disabled while queue sessions are active.', applyButton, { icon: 'restart_alt' })
      ], { label: 'Ready update', dotted: true })}
    </section>
    <section class="sr-section" id="settings-updates-rollback-wrap">
      <div id="settings-updates-rollback-body">${updatesRollbackSectionHtml()}</div>
    </section>
    <section class="sr-section">
      ${_st2RowGroup([
        _st2Row('Wipe all data on next update (one-time)', 'Deletes config, projects, Memtrace, vault, and logs only after the claimed update version is confirmed. The external recovery journal remains until the wipe is verified and committed.', wipeCheckbox, { icon: 'warning', helperStyle: ';color:var(--theme-longtail-cdf6be430c);font-weight:800' }),
        _st2Row('Reset Orbit (complete teardown)', 'Wipes all Orbit data, deletes the vault master key, removes local app/update data, then relaunches to first-run onboarding.', `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end"><input id="settings-updates-reset-confirm" type="text" autocomplete="off" spellcheck="false" placeholder="Type RESET ORBIT" oninput="updatesSyncResetButton()" style="width:180px;max-width:100%;padding:8px 10px;border:1px solid var(--color-border);border-radius:7px;background:var(--parchment-surface);color:var(--color-text);font-size:12px;font-weight:800">${resetButton}</div>`, { icon: 'warning', helperStyle: ';color:var(--theme-longtail-cdf6be430c);font-weight:800' })
      ], { label: 'Destructive reset', dotted: true })}
    </section>
    ${_settingsBuiltByHtml()}
  </div>`;
}

function _settingsContextActiveSubTab() {
  if (typeof _settingsContextSubTab !== 'undefined' && _settingsContextSubTab) return _settingsContextSubTab;
  if (typeof _gcMemTab !== 'undefined' && _gcMemTab) return _gcMemTab;
  return 'ai-rules';
}

function renderGlobalContextSettings() {
  const active = _settingsContextActiveSubTab();
  const sectionLabel = active === 'memory-global' || active === 'memory-project' ? 'Memory' : 'Context files';
  const bodyHtml = `<div id="gc-settings-content" class="sr-tab" style="display:flex;flex-direction:column;gap:24px">
    ${_st2PageHeader("Global Context", "Shared AI rules, workflow conventions, and memory applied to all projects.")}
    ${_st2SubTabStrip([
      { id: 'ai-rules', label: 'AI Rules' },
      { id: 'workflow', label: 'Workflow' },
      { id: 'memory-global', label: 'Memory Global' },
      { id: 'memory-project', label: 'Memory Project' }
    ], active, 'switchSubTabContext')}
    <section class="sr-section" id="context-${active}" data-anchor="context-${active}" data-settings-subtab-panel="${active}">
      ${_st2SectionLabel(sectionLabel, true)}
      <div id="gc-inner-content" style="display:grid;gap:12px">
        <div style="display:flex;gap:8px;align-items:center;color:var(--theme-longtail-8b24b4b456);font-size:12px;font-weight:700;padding:20px">
          <span class="material-symbols-outlined spin" style="font-size:14px">progress_activity</span> Loading...
        </div>
      </div>
    </section>
  </div>`;

  return bodyHtml;
}

function _settingsEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function _settingsTabMeta() {
  try {
    if (typeof orbitSettingsGetTabs !== 'function') return null;
    const tabs = orbitSettingsGetTabs();
    if (!Array.isArray(tabs) || tabs.length === 0) return null;
    return tabs.find(t => t && (t.oldId === _settingsSubTab || t.id === _settingsSubTab)) || null;
  } catch (e) {
    return null;
  }
}

function _settingsChromeShortcutLabel() {
  try {
    return /Mac/i.test(navigator.platform || '') ? '⌘,' : 'Ctrl ,';
  } catch (e) {
    return 'Ctrl ,';
  }
}

let _settingsPreferenceSaveRevision = 0;
let _settingsPreferenceSaveTimer = null;
let _settingsPreferenceSaveInFlight = null;
const _settingsPreferenceSavePending = new Map();
const _settingsPreferenceSavePersisted = new Map();
const _settingsPreferenceSaveFailures = new Map();
const _settingsPreferenceFieldRevisions = new Map();
const _settingsPreferenceSaveState = { status: 'idle', message: '', errorKind: '' };

function _settingsSaveStatusContentHtml() {
  const status = _settingsPreferenceSaveState.status;
  if (status === 'saving') {
    return `<span class="material-symbols-outlined spin" aria-hidden="true" style="font-size:14px">progress_activity</span><span>Saving settings…</span>`;
  }
  if (status === 'saved') {
    return `<span class="material-symbols-outlined" aria-hidden="true" style="font-size:14px;color:var(--color-green)">check_circle</span><span>Settings saved</span>`;
  }
  if (status === 'failed') {
    const message = _settingsEsc(_settingsPreferenceSaveState.message || 'Settings were not saved.');
    return `<span class="material-symbols-outlined" aria-hidden="true" style="font-size:14px;color:var(--color-red)">error</span><span title="${message}" style="max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${message}</span><button type="button" onclick="settingsRetrySave()" style="border:1px solid var(--color-border);border-radius:6px;background:var(--color-surface-muted);color:var(--color-text);padding:3px 7px;font-size:11px;font-weight:800;cursor:pointer;flex-shrink:0">Retry</button>`;
  }
  return '';
}

function _settingsSaveStatusHtml() {
  const busy = _settingsPreferenceSaveState.status === 'saving';
  return `<div id="settings-save-status" class="settings-save-status" data-state="${_settingsEsc(_settingsPreferenceSaveState.status)}" role="status" aria-live="polite" aria-atomic="true" aria-busy="${busy ? 'true' : 'false'}">${_settingsSaveStatusContentHtml()}</div>`;
}

function _settingsMobileDestinationHtml(activeTab) {
  const tabs = typeof window.orbitSettingsGetTabs === 'function'
    ? window.orbitSettingsGetTabs()
    : [];
  if (!tabs.length) return '';
  const activeId = String(activeTab?.oldId || activeTab?.id || '');
  const options = tabs.map((tab) => {
    const value = String(tab.oldId || tab.id || '');
    const selected = value === activeId ? ' selected' : '';
    return `<option value="${_settingsEsc(value)}"${selected}>${_settingsEsc(tab.label || value)}</option>`;
  }).join('');
  return `<label class="settings-mobile-destination">
    <span>Section</span>
    <select aria-label="Settings section" onchange="_settingsSetSubTab(this.value)">${options}</select>
  </label>`;
}

function _settingsChromeHtml() {
  const meta = _settingsTabMeta();
  const breadcrumb = meta && meta.label
    ? `<div class="settings-chrome-breadcrumb" aria-label="Settings breadcrumb">
        <span class="settings-chrome-breadcrumb-root">Settings</span>
        <span class="settings-chrome-breadcrumb-sep" aria-hidden="true">›</span>
        <span class="settings-chrome-active">${_settingsEsc(meta.label)}</span>
      </div>`
    : `<div class="settings-chrome-breadcrumb" aria-label="Settings breadcrumb">
        <span class="settings-chrome-breadcrumb-root">Settings</span>
      </div>`;
  return `<div class="settings-chrome">
    <div class="settings-chrome-route">
      ${breadcrumb}
      ${_settingsMobileDestinationHtml(meta)}
    </div>
    <div class="settings-chrome-actions">
      ${_settingsSaveStatusHtml()}
      <div class="settings-chrome-reopen" aria-label="Reopen settings hint">
        <span class="settings-kbd" aria-hidden="true">${_settingsEsc(_settingsChromeShortcutLabel())}</span>
        <span>to reopen</span>
      </div>
      <button type="button" class="settings-close-btn" onclick="orbitSettingsBack()" aria-label="Close settings" title="Close settings">
        <span class="material-symbols-outlined" aria-hidden="true">close</span>
      </button>
    </div>
  </div>`;
}

function _settingsContentFrameHtml(contentHtml) {
  return `${_settingsChromeHtml()}
  <div class="settings-content-area">
    <div class="settings-content-inner">
      ${contentHtml}
    </div>
  </div>`;
}

// Settings v2 helper primitives. These return HTML strings only.
function _st2Icon(name, options = {}) {
  const size = Number(options.size || 18);
  const title = options.title ? ` title="${_settingsEsc(options.title)}"` : '';
  const cls = options.className ? ' ' + _settingsEsc(options.className) : '';
  const style = `font-size:${size}px;line-height:1;color:${_settingsEsc(options.color || 'currentColor')}`;
  return `<span class="material-symbols-rounded${cls}" aria-hidden="true"${title} style="${style}">${_settingsEsc(name || '')}</span>`;
}

function _st2PageHeader(title, subtitle = '', options = {}) {
  if (title && typeof title === 'object') {
    options = title;
    title = options.title || '';
    subtitle = options.subtitle || options.helper || '';
  }
  const icon = options.icon ? `<div style="width:36px;height:36px;border-radius:8px;background:var(--color-amber-dim);color:var(--color-amber-hi);display:flex;align-items:center;justify-content:center;flex-shrink:0">${_st2Icon(options.icon, { size: 20 })}</div>` : '';
  const actions = options.actionsHtml || options.actions || '';
  return `<header class="sr-header st2-page-header">
    <div class="st2-page-header-main">
      ${icon}
      <div class="st2-page-header-copy">
        <h1 class="sr-h1" style="margin:0">${_settingsEsc(title)}</h1>
        ${subtitle ? `<p class="sr-helper" style="margin:6px 0 0">${_settingsEsc(subtitle)}</p>` : ''}
      </div>
    </div>
    ${actions ? `<div class="st2-page-header-actions">${actions}</div>` : ''}
  </header>`;
}

function _st2SectionLabel(text, dotted = false) {
  const dottedClass = dotted ? ' dotted' : '';
  return `<div class="st2-section-label${dottedClass}">${_settingsEsc(text)}</div>`;
}

function _st2RowGroup(rows = [], options = {}) {
  if (rows && typeof rows === 'object' && !Array.isArray(rows)) {
    options = rows;
    rows = options.rows || [];
  }
  if (options && typeof options === 'object' && !Array.isArray(options) && 'icon' in options) {
    const { icon: _ignoredIcon, ...cleanOptions } = options;
    options = cleanOptions;
  }
  const label = options.label ? _st2SectionLabel(options.label, options.dotted) : '';
  const body = (Array.isArray(rows) ? rows : [rows]).filter(Boolean).join('');
  return `${label}<div class="sr-card st2-row-group" style="padding:0;overflow:hidden${options.style ? ';' + _settingsEsc(options.style) : ''}">${body}</div>`;
}

function _st2Row(title, helper = '', controlHtml = '', options = {}) {
  if (title && typeof title === 'object') {
    options = title;
    title = options.title || options.label || '';
    helper = options.helper || options.description || '';
    controlHtml = options.controlHtml || options.control || '';
  }
  // #8119 — options.iconHtml (trusted, pre-escaped markup such as a plugin's own icon) wins over a Material name.
  const iconInner = options.iconHtml ? options.iconHtml : (options.icon ? _st2Icon(options.icon, { size: 17 }) : '');
  const icon = iconInner ? `<div style="width:30px;height:30px;border-radius:7px;background:var(--color-surface-muted);color:var(--color-text-muted);display:flex;align-items:center;justify-content:center;flex-shrink:0">${iconInner}</div>` : '';
  const meta = options.meta ? `<div style="margin-top:6px;font-size:11px;font-weight:800;color:var(--color-text-muted)">${_settingsEsc(options.meta)}</div>` : '';
  const helperStyle = options.helperStyle ? ';' + _settingsEsc(options.helperStyle) : '';
  const rowStyle = options.style ? ';' + _settingsEsc(options.style) : '';
  const rightStyle = options.rightStyle ? ';' + _settingsEsc(options.rightStyle) : '';
  return `<div class="st2-row" style="display:flex;align-items:center;justify-content:space-between;gap:14px;padding:${options.compact ? '10px 12px' : '14px 16px'};border-bottom:1px solid var(--color-border)${rowStyle}">
    <div class="st2-row-main">
      ${icon}
      <div class="st2-row-copy">
        <div class="sr-field-title" style="margin:0;overflow-wrap:anywhere;word-break:break-word">${_settingsEsc(title)}</div>
        ${helper ? `<p class="sr-helper" style="margin:4px 0 0${helperStyle}">${_settingsEsc(helper)}</p>` : ''}
        ${meta}
      </div>
    </div>
    ${controlHtml ? `<div class="st2-row-control" style="${rightStyle}">${controlHtml}</div>` : ''}
  </div>`;
}

function _st2ToggleRow(key, title, helper = '', options = {}) {
  if (key && typeof key === 'object') {
    options = key;
    key = options.key || options.setting || '';
    title = options.title || options.label || '';
    helper = options.helper || options.description || '';
  }
  const checked = typeof options.checked === 'boolean' ? options.checked : !!(window.state && window.state.settings && window.state.settings[key]);
  const keyJson = _settingsEsc(JSON.stringify(String(key || '')));
  const next = checked ? 'false' : 'true';
  const afterSave = options.rerender === false ? '' : "if(typeof rerenderSettingsContent==='function')rerenderSettingsContent({preserveScroll:true});";
  const saveCall = "if(typeof saveSettingsDebounced==='function')saveSettingsDebounced();else if(typeof saveSettings==='function')saveSettings();";
  const onclick = options.onclick || options.onClick || `if(!window.state)window.state={};if(!state.settings)state.settings={};state.settings[${keyJson}]=${next};${saveCall}${afterSave}`;
  // A toggle inside a <form> that a caller saves by reading form.elements
  // (rather than through saveSettingsDebounced) needs a real checkbox for the
  // form to serialize; formFieldName renders one, kept in sync by the
  // caller's own onclick, and invisible to sighted and AT users alike.
  const formMirror = options.formFieldName
    ? `<input type="checkbox" name="${_settingsEsc(options.formFieldName)}" ${checked ? 'checked' : ''} tabindex="-1" aria-hidden="true" style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none">`
    : '';
  const control = `${formMirror}<button type="button" class="ms-toggle${checked ? ' on' : ''}" role="switch" aria-checked="${checked ? 'true' : 'false'}" aria-label="${_settingsEsc(title)}" onclick="${_settingsEsc(onclick)}"><span></span></button>`;
  if (options.inline) {
    return `<span style="display:inline-flex;align-items:center;gap:7px;color:var(--color-text)">
      ${control}
      <span style="font-size:11px;font-weight:800;line-height:1">${_settingsEsc(title)}</span>
    </span>`;
  }
  return _st2Row(title, helper, control, options);
}

function _st2Banner(title, message = '', options = {}) {
  if (title && typeof title === 'object') {
    options = title;
    title = options.title || '';
    message = options.message || options.helper || '';
  }
  const tone = options.tone || 'info';
  const color = tone === 'danger' || tone === 'error' ? 'var(--color-red)' : tone === 'warning' ? 'var(--color-amber-hi)' : 'var(--color-primary, var(--color-amber-hi))';
  const icon = options.icon || (tone === 'danger' || tone === 'error' ? 'error' : tone === 'warning' ? 'warning' : 'info');
  return `<div class="sr-card sr-card-pad" style="display:flex;align-items:flex-start;gap:10px;border-color:color-mix(in srgb, ${color} 28%, transparent);background:color-mix(in srgb, ${color} 7%, var(--color-surface));color:${color}">
    ${_st2Icon(icon, { size: 18 })}
    <div style="min-width:0">
      <div style="font-size:13px;font-weight:900">${_settingsEsc(title)}</div>
      ${message ? `<p style="margin:4px 0 0;font-size:12px;line-height:1.5;color:var(--color-text)">${_settingsEsc(message)}</p>` : ''}
    </div>
  </div>`;
}

function _st2Disclose(id, title, bodyHtml = '', options = {}) {
  if (id && typeof id === 'object') {
    options = id;
    id = options.id || '';
    title = options.title || options.label || '';
    bodyHtml = options.bodyHtml || options.body || '';
  }
  const summary = options.summaryHtml || options.summary || '';
  const toggleAttr = options.onToggle ? ` ontoggle="${_settingsEsc(options.onToggle)}"` : '';
  const className = options.className ? ` ${_settingsEsc(options.className)}` : '';
  return `<details class="sr-card st2-disclose${className}" id="${_settingsEsc(id)}"${options.open ? ' open' : ''}${toggleAttr} style="overflow:hidden">
    <summary class="st2-disclose-head">
      <span>${_settingsEsc(title)}</span>
      ${summary ? `<span class="st2-disclose-summary">${summary}</span>` : ''}
      ${_st2Icon('expand_more', { size: 18, color: 'var(--color-text-muted)' })}
    </summary>
    <div class="st2-disclose-body">${bodyHtml}</div>
  </details>`;
}

function _st2MonoField(label, value = '', options = {}) {
  if (label && typeof label === 'object') {
    options = label;
    label = options.label || options.title || '';
    value = options.value || '';
  }
  const copy = options.copyAction ? `<button type="button" onclick="${_settingsEsc(options.copyAction)}" style="border:1px solid var(--color-border);border-radius:7px;background:var(--color-surface);color:var(--color-text);padding:5px 8px;cursor:pointer">${_st2Icon('content_copy', { size: 15 })}</button>` : '';
  return `<label style="display:grid;gap:6px">
    <span class="sr-field-title">${_settingsEsc(label)}</span>
    <span style="display:flex;align-items:center;gap:8px">
      <code style="flex:1;min-width:0;border:1px solid var(--color-border);border-radius:8px;background:var(--color-surface);padding:8px 10px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;color:var(--color-text-hi);overflow:auto">${_settingsEsc(value)}</code>
      ${copy}
    </span>
  </label>`;
}

function _st2SubTabStrip(items = [], activeId = '', onSelect = '') {
  if (items && typeof items === 'object' && !Array.isArray(items)) {
    const options = items;
    items = options.items || [];
    activeId = options.activeId || options.active || '';
    onSelect = options.onSelect || options.handler || '';
  }
  const list = Array.isArray(items) ? items : [];
  const handler = String(onSelect || '_settingsSetSubTab');
  return `<div class="st2-subtab-strip sr-subtabs" role="tablist">
    ${list.map((item) => {
      const id = String(item && item.id != null ? item.id : '');
      const label = String(item && item.label != null ? item.label : id);
      const active = id === String(activeId);
      const idJson = _settingsEsc(JSON.stringify(id));
      return `<button type="button" class="st2-subtab-pill${active ? ' active' : ''}" data-settings-subtab-button="${id}" role="tab" aria-selected="${active ? 'true' : 'false'}" onclick="${_settingsEsc(handler)}(${idJson})">${_settingsEsc(label)}</button>`;
    }).join('')}
  </div>`;
}

function _st2NumField(key, value, options = {}) {
  if (key && typeof key === 'object') {
    options = key;
    key = options.key || options.setting || '';
    value = options.value;
  }
  const current = value != null ? value : (window.state && window.state.settings ? window.state.settings[key] : '');
  const keyJson = _settingsEsc(JSON.stringify(String(key || '')));
  const min = options.min != null ? ` min="${_settingsEsc(options.min)}"` : '';
  const max = options.max != null ? ` max="${_settingsEsc(options.max)}"` : '';
  const step = options.step != null ? ` step="${_settingsEsc(options.step)}"` : '';
  const inputId = options.id != null ? ` id="${_settingsEsc(options.id)}"` : '';
  const describedBy = options.describedBy != null ? ` aria-describedby="${_settingsEsc(options.describedBy)}"` : '';
  const saveCall = "if(typeof saveSettingsDebounced==='function')saveSettingsDebounced();else if(typeof saveSettings==='function')saveSettings();";
  const onchange = options.onchange || options.onChange || `if(!window.state)window.state={};if(!state.settings)state.settings={};state.settings[${keyJson}]=Number(this.value);${saveCall}`;
  const input = `<input${inputId} type="number" value="${_settingsEsc(current)}"${min}${max}${step}${describedBy} aria-label="${_settingsEsc(options.label || key)}" onchange="${_settingsEsc(onchange)}" style="width:${_settingsEsc(options.width || '92px')};border:1px solid var(--color-border);border-radius:8px;background:var(--color-surface);color:var(--color-text);padding:7px 9px;font-size:12px;font-weight:800">`;
  if (options.prefix == null && options.suffix == null) return input;
  const prefix = options.prefix != null ? `<span class="sr-helper" style="margin:0">${_settingsEsc(options.prefix)}</span>` : '';
  const suffix = options.suffix != null ? `<span class="sr-helper" style="margin:0">${_settingsEsc(options.suffix)}</span>` : '';
  return `<span style="display:inline-flex;align-items:center;gap:6px">${prefix}${input}${suffix}</span>`;
}

function _st2Slider(key, value, options = {}) {
  if (key && typeof key === 'object') {
    options = key;
    key = options.key || options.setting || '';
    value = options.value;
  }
  const current = value != null ? value : (window.state && window.state.settings ? window.state.settings[key] : 0);
  const keyJson = _settingsEsc(JSON.stringify(String(key || '')));
  const min = options.min != null ? options.min : 0;
  const max = options.max != null ? options.max : 100;
  const step = options.step != null ? options.step : 1;
  const saveCall = "if(typeof saveSettingsDebounced==='function')saveSettingsDebounced();else if(typeof saveSettings==='function')saveSettings();";
  const prefix = options.prefix != null ? String(options.prefix) : '';
  const suffix = options.suffix != null ? String(options.suffix) : '';
  const valueSelector = `st2-slider-value-${String(key || '').replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const defaultInput = `if(!window.state)window.state={};if(!state.settings)state.settings={};state.settings[${keyJson}]=Number(this.value);var _st2v=this.parentElement&&this.parentElement.querySelector('[data-st2-slider-value="${_settingsEsc(valueSelector)}"]');if(_st2v)_st2v.textContent=${JSON.stringify(prefix)}+this.value+${JSON.stringify(suffix)};${saveCall}`;
  const oninput = options.oninput || options.onInput || defaultInput;
  const input = `<input type="range" value="${_settingsEsc(current)}" min="${_settingsEsc(min)}" max="${_settingsEsc(max)}" step="${_settingsEsc(step)}" aria-label="${_settingsEsc(options.label || key)}" oninput="${_settingsEsc(oninput)}" style="width:${_settingsEsc(options.width || '180px')};accent-color:var(--color-amber)">`;
  if (!prefix && !suffix) return input;
  return `<span style="display:inline-flex;align-items:center;gap:8px">${input}<span class="sr-mono" data-st2-slider-value="${_settingsEsc(valueSelector)}" style="font-size:12px;color:var(--color-text-muted);min-width:32px;text-align:right">${_settingsEsc(prefix)}${_settingsEsc(current)}${_settingsEsc(suffix)}</span></span>`;
}

function _st2CoverageMeter(options = {}) {
  const gate = (window.state && window.state.spendGate) || {};
  const spent = Number(gate.todaySpendUsd ?? gate.spentUsd ?? gate.spendUsd ?? 0) || 0;
  const soft = Number(gate.softCapUsd ?? 0) || 0;
  const hard = Number(gate.hardCeilingUsd ?? gate.limitUsd ?? gate.ceilingUsd ?? soft) || 0;
  const pct = hard > 0 ? Math.max(0, Math.min(100, (spent / hard) * 100)) : 0;
  const stateLabel = gate.state || (hard > 0 && spent >= hard ? 'blocked' : soft > 0 && spent >= soft ? 'credits' : 'covered');
  const money = (v) => Number(v || 0).toLocaleString(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 });
  return `<div class="sr-card sr-card-pad" style="display:grid;gap:10px">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
      <div>
        <div class="sr-field-title">${_settingsEsc(options.title || 'Sivants coverage')}</div>
        <p class="sr-helper" style="margin:4px 0 0">Today: ${_settingsEsc(money(spent))} of ${_settingsEsc(money(hard))}</p>
      </div>
      <span style="font-size:11px;font-weight:900;text-transform:uppercase;color:var(--color-text-muted)">${_settingsEsc(stateLabel)}</span>
    </div>
    <div aria-label="Coverage meter" style="height:8px;border-radius:999px;background:var(--color-surface-muted);overflow:hidden">
      <div style="height:100%;width:${pct.toFixed(2)}%;border-radius:inherit;background:${stateLabel === 'blocked' ? 'var(--color-red)' : 'var(--color-amber)'}"></div>
    </div>
    ${soft > 0 ? `<p class="sr-helper" style="margin:0">Soft cap ${_settingsEsc(money(soft))}${gate.overrideActive ? ' - override active' : ''}</p>` : ''}
  </div>`;
}

function _st2ApiUsagePanel() {
  return `<div style="display:flex;flex-direction:column;gap:20px">
    <div style="font-weight:800;font-size:12px;text-transform:uppercase;letter-spacing:0.05em;color:var(--color-text-muted);margin-bottom:-10px">Background Usage (Sivants-covered)</div>
    ${renderApiUsagePanel({
      id: 'api-usage-panel-background',
      endpoint: '/api/devtools/api-usage',
      source: 'background',
      sublabel: "Sivants-covered model calls — reviews, analysis, and summaries run on your subscription. Turn off background jobs you don't need under Intelligence.",
      showOffAllowlistBanner: true,
    })}
    <div style="border-top:1px solid var(--color-border);margin:4px 0"></div>
    <div style="font-weight:800;font-size:12px;text-transform:uppercase;letter-spacing:0.05em;color:var(--color-text-muted);margin-bottom:-10px">BYOK Usage (Your own keys)</div>
    ${renderApiUsagePanel({
      id: 'api-usage-panel-byok',
      endpoint: '/api/settings/api-usage',
      source: 'byok',
      sublabel: "Calls billed to your own provider keys — your coding-agent sessions.",
      showOffAllowlistBanner: false,
    })}
  </div>`;
}

let _settingsApiUsageTimer = null;

function settingsApiUsageStartTimer() {
  settingsApiUsageStopTimer();
  _settingsApiUsageTimer = setInterval(settingsApiUsagePoll, 30000);
}

function settingsApiUsageStopTimer() {
  if (_settingsApiUsageTimer) {
    clearInterval(_settingsApiUsageTimer);
    _settingsApiUsageTimer = null;
  }
}

function settingsApiUsagePoll() {
  const bgEl = document.getElementById('api-usage-panel-background');
  const byokEl = document.getElementById('api-usage-panel-byok');
  const disclose = document.getElementById('dev-api-usage');
  if (!bgEl || !byokEl || !disclose || !disclose.open) {
    settingsApiUsageStopTimer();
    return;
  }
  apiUsagePanelRefresh('api-usage-panel-background');
  apiUsagePanelRefresh('api-usage-panel-byok');
}

function settingsApiUsageToggleOpen(details) {
  if (details && details.open) {
    apiUsagePanelInit('api-usage-panel-background', {
      endpoint: '/api/devtools/api-usage',
      source: 'background',
      sublabel: "Sivants-covered model calls — reviews, analysis, and summaries run on your subscription. Turn off background jobs you don't need under Intelligence.",
      showOffAllowlistBanner: true,
    });
    apiUsagePanelInit('api-usage-panel-byok', {
      endpoint: '/api/settings/api-usage',
      source: 'byok',
      sublabel: "Calls billed to your own provider keys — your coding-agent sessions.",
      showOffAllowlistBanner: false,
    });
    settingsApiUsageStartTimer();
  } else {
    settingsApiUsageStopTimer();
  }
}

// #2348 — The horizontal DAILY/SETUP tab strip was removed from the Settings
// drawer. The in-place settings sidebar (src/modules/settings-sidebar.js)
// now drives _settingsSubTab; this renders the content panel only.
// #6050 — the legacy floating-window surface (renderSettingsTabContent /
// _settingsTabBar) that kept its own out-of-sync tab strip is deleted; the
// sidebar drawer is the only settings UI.
function renderSettingsDrawerContent() {
  _settingsLastRenderedSubTab = _settingsSubTab;
  return `<div id="settings-sub-content">
    <div class="settings-content-area">
      <div class="settings-content-inner">
        <div style="padding:20px;color:var(--theme-ink-variant-a45);font-size:12px">Loading...</div>
      </div>
    </div>
  </div>`;
}

// #2360 — Mobile Setup tab. Uses the existing mobile setup API and persists
// visibility preferences through the same config settings save path used by
// the rest of Settings.
let _mobileSetupData = null;
let _mobileSetupLoading = false;
let _mobileSetupLoaded = false;
let _mobileSetupError = '';
let _mobileSetupLastToast = { key: '', at: 0 };
let _mobileSetupLastPairedCount = null;

function mobileSetupAccountNeeded() {
  return Boolean(window.orbit?.sivants?.requestHostedFeature && !_sivantsAccount?.loggedIn && !state._hasSivantsJwt);
}

function remoteAccessSignInRow() {
  return _st2Row('Remote access', 'Your account connects this computer to your phone and other computers.',
    '<button class="sr-btn sr-btn-primary" onclick="connectRemoteAccess()">Sign in to use this</button>');
}

async function connectRemoteAccess() {
  if (!await permitHostedFeature('remote')) return;
  _sivantsAccount = await window.orbit.sivants.getAccount();
  state._hasSivantsJwt = _sivantsAccount?.loggedIn === true;
  if (!state._hasSivantsJwt) return;
  _mobileSetupLoaded = false;
  if (_settingsSubTab === 'mobile-setup') {
    rerenderSettingsContent({ preserveScroll: true });
    await mobileSetupSettingsInit();
  }
  const drawer = document.getElementById('mobile-setup-drawer-body');
  if (drawer?.offsetParent) await loadMobileSetupContent(drawer);
}

function renderMobileSetupTabPlaceholder() {
  if (mobileSetupAccountNeeded()) return _st2PageHeader('Mobile Setup', 'Connect your phone to Orbit.') + remoteAccessSignInRow();
  const data = _mobileSetupNormalizeData(_mobileSetupData);
  const prefs = _mobileSetupPrefs();
  const pairedDevices = _mobileSetupPairedDevices(data);
  const hasPaired = pairedDevices.length > 0;
  const uploadToken = data.uploadToken || '';
  const webOrbitUrl = _mobileSetupWebOrbitUrl(data);
  const tunnel = _mobileSetupTunnel(data);
  const webOrbitHelper = webOrbitUrl
    ? (tunnel.status === 'active'
      ? 'Open the full Orbit dashboard in a browser. Sign in with the upload token above.'
      : 'Open the full Orbit dashboard in a browser. The tunnel is currently suspended; sign in with the upload token above.')
    : 'Open the full Orbit dashboard in a browser. No tunnel is configured yet.';
  const qrHtml = data.mobileQrDataUrl
    ? `<img class="ms-qr-img" src="${_settingsEsc(data.mobileQrDataUrl)}" alt="QR code for ${_settingsEsc(data.mobileUrl || 'Orbit mobile')}">`
    : `<div class="ms-qr-placeholder">
        <span class="material-symbols-rounded" aria-hidden="true">qr_code_2</span>
        <span>${_mobileSetupLoading ? 'Loading QR' : 'QR unavailable'}</span>
      </div>`;

  const headerHtml = _st2PageHeader("Mobile Setup", "Connect your phone to Orbit.");
  const errorHtml = _mobileSetupError ? _st2Banner('Error', _mobileSetupError, { tone: 'error' }) : '';

  const qrCardHtml = `
    ${_st2SectionLabel('Pair a device')}
    <div class="st2-row-group ms-pair-card" style="margin-bottom:24px">
      <div class="ms-qr">${qrHtml}</div>
      <div class="ms-pair-main">
        ${_msFieldLabel('Upload token', 'The value shown is an identifier; Copy copies the full token.')}
        <div class="ms-token-row">
          <input class="ms-input ms-mono" type="text" readonly value="${_settingsEsc(uploadToken || (_mobileSetupLoading ? 'Loading...' : 'Unavailable'))}" aria-label="Upload token">
          ${_msButton('secondary', 'content_copy', 'Copy', "mobileSetupCopyToken()")}
        </div>
        <div class="ms-action-row">
          ${typeof _mobileRegenerateToken === 'function'
            ? _msButton('tinted', 'refresh', 'Regenerate token', "_mobileRegenerateToken()")
            : _msButton('tinted is-disabled', 'refresh', 'Coming soon', '')}
          ${_msButton('ghost', 'open_in_new', 'View setup guide', "mobileSetupOpenGuide()")}
        </div>
        ${hasPaired ? _mobileSetupDeviceRow(pairedDevices[0]) : ''}
      </div>
    </div>
  `;

  const configGroupHtml = _st2RowGroup([
    _st2Row(
      'Web Orbit',
      webOrbitHelper,
      _mobileSetupWebOrbitField(webOrbitUrl)
    ),
    _st2ToggleRow('mobileSetupHiddenFromSidebar', 'Hide Mobile Setup from the main sidebar', 'Once your phone is paired you rarely need this screen again. Hiding it removes the row from Mission Control\'s sidebar - you\'ll still find it here in Settings - Mobile Setup.', { checked: prefs.hiddenFromSidebar, onclick: 'mobileSetupSetHiddenFromSidebar(this)' }),
    _st2ToggleRow('mobileSetupAutoHideOnPair', 'Auto-hide once a device pairs', 'Removes Mobile Setup from the sidebar the moment your first phone shows up. Re-shows it if your last device unpairs.', { checked: prefs.autoHideOnPair, onclick: 'mobileSetupSetAutoHideOnPair(this)' })
  ], { label: 'Configuration', dotted: false });

  const featuresHtml = `
    <div style="margin-top:24px">
      ${_st2SectionLabel('What you can do from mobile')}
      <div class="st2-row-group" style="padding:16px">
        <ul class="ms-feature-list" style="margin:0;padding-left:22px;color:var(--color-text);font-size:12.5px;line-height:1.7">
          <li>View the prompt queue for any project</li>
          <li>Approve or cancel queued prompts</li>
          <li>Check project status and the pipeline feed</li>
          <li>View recent completions</li>
        </ul>
      </div>
    </div>
  `;

  const bodyHtml = `<div class="ms-tab" style="display:flex;flex-direction:column;gap:20px">
    ${headerHtml}
    ${errorHtml}
    ${qrCardHtml}
    ${_phoneApprovalSectionHtml()}
    ${configGroupHtml}
    ${featuresHtml}
  </div>`;

  return bodyHtml;
}

function _mobileSetupNormalizeData(data) {
  return (data && typeof data === 'object') ? data : {};
}

function _mobileSetupTunnel(data) {
  const tunnel = _mobileSetupNormalizeData(data).tunnel;
  return tunnel && typeof tunnel === 'object' && !Array.isArray(tunnel) ? tunnel : {};
}

function _mobileSetupWebOrbitUrl(data) {
  const rawUrl = _mobileSetupTunnel(data).url;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  return rawUrl.trim().replace(/\/+$/, '');
}

function _mobileSetupWebOrbitField(url) {
  const safeUrl = _settingsEsc(url);
  const valueHtml = url
    ? `<a href="${safeUrl}" onclick="event.preventDefault();mobileSetupOpenWebOrbit(this.href)" target="_blank" rel="noopener" style="color:var(--color-text-hi);text-decoration:underline;text-underline-offset:2px;overflow-wrap:anywhere">${safeUrl}</a>`
    : 'Not configured';
  const copyButton = `<button type="button" onclick="mobileSetupCopyWebOrbit()"${url ? '' : ' disabled'} style="border:1px solid var(--color-border);border-radius:7px;background:var(--color-surface);color:var(--color-text);padding:5px 8px;cursor:${url ? 'pointer' : 'not-allowed'};opacity:${url ? '1' : '0.5'}" aria-label="Copy Web Orbit URL">${_st2Icon('content_copy', { size: 15 })}</button>`;
  return `<span style="display:flex;align-items:center;gap:8px;max-width:100%">
    <code style="flex:1;min-width:0;border:1px solid var(--color-border);border-radius:8px;background:var(--color-surface);padding:8px 10px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;color:var(--color-text-hi);overflow:auto">${valueHtml}</code>
    ${copyButton}
  </span>`;
}

function _mobileSetupPairedDevices(data) {
  const list = _mobileSetupNormalizeData(data).pairedDevices;
  return Array.isArray(list) ? list : [];
}

function _mobileSetupPrefs() {
  if (!state.settings) state.settings = {};
  return {
    hiddenFromSidebar: state.settings.mobileSetupHiddenFromSidebar === true,
    autoHideOnPair: state.settings.mobileSetupAutoHideOnPair !== false,
  };
}

function _mobileSetupShowInSidebar() {
  const prefs = _mobileSetupPrefs();
  const pairedCount = _mobileSetupPairedDevices(_mobileSetupData).length;
  return !prefs.hiddenFromSidebar && !(prefs.autoHideOnPair && pairedCount > 0);
}

window.mobileSetupShouldShow = _mobileSetupShowInSidebar;

function mobileSetupUpdateSidebarVisibility() {
  const nav = document.getElementById('nav-mobile-setup');
  if (nav) {
    if (typeof _getUiMode === 'function' && _getUiMode() === 'basic') {
      nav.style.display = 'none';
    } else {
      const show = _mobileSetupShowInSidebar();
      nav.style.display = show ? '' : 'none';
    }
  }
  if (typeof window.orbitSettingsSidebarRefreshMobileSetupVisibility === 'function') {
    window.orbitSettingsSidebarRefreshMobileSetupVisibility();
  }
}

function _mobileSetupToast(key, message, type) {
  const now = Date.now();
  if (_mobileSetupLastToast.key === key && now - _mobileSetupLastToast.at < 1200) return;
  _mobileSetupLastToast = { key, at: now };
  if (typeof showToast === 'function') showToast(message, type || 'success');
}

async function _mobileSetupPersistPrefs(nextPrefs, toastKey) {
  const prevVisible = _mobileSetupShowInSidebar();
  const saves = [];
  if (Object.prototype.hasOwnProperty.call(nextPrefs, 'hiddenFromSidebar')) {
    saves.push(settingsSavePreference(
      'mobileSetupHiddenFromSidebar',
      nextPrefs.hiddenFromSidebar === true,
    ));
  }
  if (Object.prototype.hasOwnProperty.call(nextPrefs, 'autoHideOnPair')) {
    saves.push(settingsSavePreference(
      'mobileSetupAutoHideOnPair',
      nextPrefs.autoHideOnPair !== false,
    ));
  }
  mobileSetupUpdateSidebarVisibility();
  rerenderSettingsContent({ preserveScroll: true });

  const results = await Promise.all(saves);
  if (!results.every(result => result.ok)) return false;

  const nextVisible = _mobileSetupShowInSidebar();
  if (toastKey === 'hidden' && nextPrefs.hiddenFromSidebar === true) {
    _mobileSetupToast('hidden', 'Hidden. Find it again in Settings → Mobile Setup or via ⌘K.', 'success');
  }
  if (!prevVisible && nextVisible) {
    _mobileSetupToast('visible', 'Mobile Setup is visible in the sidebar again.', 'success');
  }
  return true;
}

function mobileSetupSetHiddenFromSidebar(buttonEl) {
  const nextChecked = !_mobileSetupPrefs().hiddenFromSidebar;
  if (buttonEl && buttonEl.classList) {
    buttonEl.classList.toggle('on', nextChecked);
    buttonEl.setAttribute('aria-checked', nextChecked ? 'true' : 'false');
  }
  return _mobileSetupPersistPrefs({ hiddenFromSidebar: nextChecked }, nextChecked ? 'hidden' : 'shown');
}

function mobileSetupSetAutoHideOnPair(buttonEl) {
  const nextChecked = !_mobileSetupPrefs().autoHideOnPair;
  if (buttonEl && buttonEl.classList) {
    buttonEl.classList.toggle('on', nextChecked);
    buttonEl.setAttribute('aria-checked', nextChecked ? 'true' : 'false');
  }
  return _mobileSetupPersistPrefs({ autoHideOnPair: nextChecked }, 'auto-hide');
}

async function mobileSetupSettingsInit() {
  if (mobileSetupAccountNeeded()) return;
  mobileSetupUpdateSidebarVisibility();
  phoneApprovalMaybeRefresh();
  if (_mobileSetupLoaded) return;
  if (_mobileSetupLoading) return;
  _mobileSetupLoading = true;
  _mobileSetupError = '';
  try {
    const resp = await fetch('/api/mobile-setup-data');
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const next = await resp.json();
    const pairedCount = _mobileSetupPairedDevices(next).length;
    if (_mobileSetupLastPairedCount !== null && _mobileSetupLastPairedCount > 0 && pairedCount === 0 && _mobileSetupPrefs().autoHideOnPair) {
      _mobileSetupToast('last-unpaired', 'Mobile Setup is visible in the sidebar again.', 'success');
    }
    _mobileSetupLastPairedCount = pairedCount;
    _mobileSetupData = next;
    _mobileSetupLoaded = true;
  } catch (err) {
    _mobileSetupError = 'Failed to load mobile setup data.';
    _mobileSetupLoaded = true;
  } finally {
    _mobileSetupLoading = false;
    mobileSetupUpdateSidebarVisibility();
    if (typeof window.orbitSettingsSidebarRefreshMobileSetupVisibility === 'function') {
      window.orbitSettingsSidebarRefreshMobileSetupVisibility();
    }
    if (_settingsSubTab === 'mobile-setup') rerenderSettingsContent({ preserveScroll: true });
  }
}

function mobileSetupCopyToken() {
  const token = _mobileSetupNormalizeData(_mobileSetupData).mobileTokenPlaintext || '';
  if (!token) {
    _mobileSetupToast('copy-unavailable', 'Copy failed', 'error');
    return;
  }
  const fail = function () { _mobileSetupToast('copy-failed', 'Copy failed', 'error'); };
  try {
    if (typeof copyToClipboard === 'function') {
      copyToClipboard(token, function () { _mobileSetupToast('copy-token', 'Copied!', 'success'); }, fail);
      return;
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(token).then(function () {
        _mobileSetupToast('copy-token', 'Copied!', 'success');
      }).catch(fail);
      return;
    }
  } catch (e) { /* fall through */ }
  fail();
}

function mobileSetupCopyWebOrbit() {
  const url = _mobileSetupWebOrbitUrl(_mobileSetupData);
  if (!url) {
    _mobileSetupToast('copy-web-orbit-unavailable', 'Copy failed', 'error');
    return;
  }
  const fail = function () { _mobileSetupToast('copy-web-orbit-failed', 'Copy failed', 'error'); };
  try {
    if (typeof copyToClipboard === 'function') {
      copyToClipboard(url, function () { _mobileSetupToast('copy-web-orbit', 'Copied!', 'success'); }, fail);
      return;
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(url).then(function () {
        _mobileSetupToast('copy-web-orbit', 'Copied!', 'success');
      }).catch(fail);
      return;
    }
  } catch (e) { /* fall through */ }
  fail();
}

function mobileSetupOpenWebOrbit(url) {
  const value = String(url || '').trim();
  if (!value) return;
  try {
    if (window.orbit?.shell?.openExternal) {
      window.orbit.shell.openExternal(value);
      return;
    }
    if (window.orbit?.openExternal) {
      window.orbit.openExternal(value);
      return;
    }
  } catch (e) { /* fallback below */ }
  window.open(value, '_blank', 'noopener');
}

function mobileSetupOpenGuide() {
  const url = new URL('/capture-setup', window.location.origin).href;
  try {
    if (window.orbit?.shell?.openExternal) {
      window.orbit.shell.openExternal(url);
      return;
    }
  } catch (e) { /* fallback below */ }
  window.open(url, '_blank', 'noopener');
}

function _mobileSetupDeviceRow(device) {
  const name = _settingsEsc(device?.name || device?.deviceName || 'Device');
  const lastSeen = _mobileSetupRelativeTime(device?.lastSeen || device?.lastSeenAt || device?.updatedAt);
  return `<div class="ms-device-row">
    <span class="ms-status-badge"><span class="ms-status-dot"></span>${name} · paired</span>
    <span class="ms-last-seen">last seen ${_settingsEsc(lastSeen)}</span>
    <button type="button" class="ms-link-btn" onclick="mobileSetupUnpairDevice()">Coming soon</button>
  </div>`;
}

function mobileSetupUnpairDevice() {
  _mobileSetupToast('unpair-coming-soon', 'Unpair coming soon.', 'info');
}

function _mobileSetupRelativeTime(value) {
  if (!value) return 'unknown';
  const t = new Date(value).getTime();
  if (!Number.isFinite(t)) return 'unknown';
  const diff = Math.max(0, Date.now() - t);
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'now';
  if (min < 60) return min + 'm ago';
  const hr = Math.floor(min / 60);
  if (hr < 24) return hr + 'h ago';
  const day = Math.floor(hr / 24);
  return day + 'd ago';
}

function _msSectionLabel(label) {
  return `<div class="ms-section-label"><span></span>${_settingsEsc(label)}</div>`;
}

function _msFieldLabel(label, helper) {
  return `<div class="ms-field-label"><span>${_settingsEsc(label)}</span><em>${_settingsEsc(helper)}</em></div>`;
}

function _msButton(variant, icon, label, action) {
  const disabled = !action || variant.indexOf('is-disabled') !== -1;
  return `<button type="button" class="ms-btn ms-btn-${variant}" ${disabled ? 'disabled' : `onclick="${action}"`}>
    <span class="material-symbols-rounded" aria-hidden="true">${_settingsEsc(icon)}</span>${_settingsEsc(label)}
  </button>`;
}

function _msToggle(fn, checked, label) {
  return `<button type="button" class="ms-toggle${checked ? ' on' : ''}" role="switch" aria-checked="${checked ? 'true' : 'false'}" aria-label="${_settingsEsc(label)}" onclick="${fn}(${checked ? 'false' : 'true'})"><span></span></button>`;
}

function _renderSettingsSubTabDeferred(scrollTop = 0) {
  const el = document.getElementById('settings-sub-content');
  if (!el) return;
  const content = window.state?.startupConfigLoading
    ? '<p class="sr-helper" role="status">Loading your settings...</p>'
    : _renderSettingsSubTabContent();
  el.innerHTML = _settingsContentFrameHtml(content);
  if (el.querySelector('#general-appearance') && window.OrbitHeaderTint && typeof window.OrbitHeaderTint.syncSettingsControl === 'function') {
    window.OrbitHeaderTint.syncSettingsControl();
  }
  if (scrollTop > 0) {
    const nextScrollEl = _settingsScrollableEl(el);
    if (nextScrollEl) nextScrollEl.scrollTop = scrollTop;
  }
}

// #2348 — restore the last-viewed settings tab across app reloads. The new
// settings sidebar persists the active _settingsSubTab id to localStorage on
// every tab change; on first-ever open this falls back to model-tiers.
let _settingsSubTab = (function () {
  try {
    const v = localStorage.getItem('orbit-settings-active-tab');
    const valid = typeof window.orbitSettingsGetTabs === 'function'
      ? window.orbitSettingsGetTabs().map(tab => tab.oldId)
      : [];
    if (v && valid.indexOf(v) !== -1) return v;
  } catch (e) { /* ignore — fall through to default */ }
  return 'model-tiers-agents';
})();
let _settingsLastRenderedSubTab = _settingsSubTab;

// #8055 — Phone approval keys. A phone creates a passkey on its own; it can
// approve only after this desktop confirms it through the native dialog that
// shows its pairing code. Removing a key needs no dialog: it only reduces authority.
let _phoneApprovalKeys = null;
let _phoneApprovalOrigins = [];
let _phoneApprovalBusy = '';
let _phoneApprovalFetching = false;
let _phoneApprovalFetchedAt = 0;

// Rendering re-enters Mobile Setup init; the fetch is throttled so it cannot loop.
function phoneApprovalMaybeRefresh() {
  if (!_phoneApprovalFetching && Date.now() - _phoneApprovalFetchedAt > 5000) void phoneApprovalRefreshKeys();
}

async function phoneApprovalRefreshKeys() {
  _phoneApprovalFetching = true;
  try {
    const resp = await fetch('/api/phone-approval/keys');
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok || body.ok !== true) throw new Error(body.error || ('HTTP ' + resp.status));
    _phoneApprovalKeys = Array.isArray(body.keys) ? body.keys : [];
    _phoneApprovalOrigins = Array.isArray(body.origins) ? body.origins : [];
  } catch (err) {
    _phoneApprovalKeys = [];
    _mobileSetupToast('phone-keys-failed', 'Could not load phone approval keys.', 'error');
  } finally {
    _phoneApprovalFetching = false;
    _phoneApprovalFetchedAt = Date.now();
  }
  if (_settingsSubTab === 'mobile-setup') rerenderSettingsContent({ preserveScroll: true });
}

function _phoneApprovalId(value) {
  return /^[0-9a-f-]{36}$/.test(String(value || '')) ? String(value) : '';
}

function _phoneApprovalSectionHtml() {
  const keys = Array.isArray(_phoneApprovalKeys) ? _phoneApprovalKeys : [];
  const waiting = keys.filter(key => key.status === 'awaiting-desktop');
  const active = keys.filter(key => key.status === 'active');
  const origin = _phoneApprovalOrigins[0] || '';
  const intro = origin
    ? `On your phone, open Orbit at ${origin}, go to Settings → Phone approval and tap Set up. Then confirm the phone here.`
    : 'Phone approval needs the secure relay address. Configure the relay above first.';
  const row = (key, actions) => `<div class="ms-device-row">
      <span class="ms-status-badge"><span class="ms-status-dot"></span>${_settingsEsc(key.label || 'Phone')} · ${key.status === 'active' ? 'can approve' : 'waiting for you'}</span>
      <span class="ms-last-seen">key ${_settingsEsc(key.fingerprint || '')}</span>
      ${actions}
    </div>`;
  const busy = id => _phoneApprovalBusy === id;
  const waitingHtml = waiting.map(key => {
    const id = _phoneApprovalId(key.enrollmentId);
    if (!id) return '';
    return row(key, `${_msButton(busy(id) ? 'secondary is-disabled' : 'tinted', 'verified_user', busy(id) ? 'Confirming...' : 'Confirm phone', `phoneApprovalConfirm('${id}')`)}
      ${_msButton('ghost', 'close', 'Remove', `phoneApprovalRemove('${id}')`)}`);
  }).join('');
  const activeHtml = active.map(key => {
    const id = _phoneApprovalId(key.enrollmentId);
    return id ? row(key, _msButton('ghost', 'delete', 'Remove', `phoneApprovalRemove('${id}')`)) : '';
  }).join('');
  const empty = !waiting.length && !active.length
    ? `<div class="ms-last-seen" style="padding:4px 0">${_phoneApprovalKeys === null ? 'Loading...' : 'No phone can approve yet.'}</div>` : '';
  return `
    ${_st2SectionLabel('Phone approval')}
    <div class="st2-row-group" style="padding:16px;margin-bottom:24px;display:flex;flex-direction:column;gap:10px">
      <div style="font-size:12.5px;line-height:1.6;color:var(--color-text)">${_settingsEsc(intro)} Approving on the phone takes your fingerprint, face or PIN each time.</div>
      ${waitingHtml}${activeHtml}${empty}
      <div class="ms-action-row">${_msButton('ghost', 'refresh', 'Refresh', 'phoneApprovalRefreshKeys()')}</div>
    </div>`;
}

async function phoneApprovalConfirm(enrollmentId) {
  const id = _phoneApprovalId(enrollmentId);
  if (!id || _phoneApprovalBusy) return;
  if (!window.orbit?.approval?.requestNative) {
    _mobileSetupToast('phone-confirm-desktop', 'Confirm the phone in the Orbit desktop app.', 'error');
    return;
  }
  _phoneApprovalBusy = id;
  rerenderSettingsContent({ preserveScroll: true });
  try {
    await window.orbit.approval.requestNative({ action: 'enroll-phone', enrollmentId: id });
  } catch (err) {
    _mobileSetupToast('phone-confirm-failed', (err && err.message) || 'Phone confirmation failed.', 'error');
  } finally {
    _phoneApprovalBusy = '';
  }
  // The IPC result carries no confirmation. Re-read the canonical key ledger.
  await phoneApprovalRefreshKeys();
  if ((_phoneApprovalKeys || []).some(key => key.enrollmentId === id && key.status === 'active')) {
    _mobileSetupToast('phone-confirmed', 'This phone can now approve prompts.', 'success');
  }
}

async function phoneApprovalRemove(enrollmentId) {
  const id = _phoneApprovalId(enrollmentId);
  if (!id || !window.confirm('Remove this phone? It will no longer be able to approve prompts.')) return;
  try {
    const resp = await fetch('/api/phone-approval/keys/' + encodeURIComponent(id), { method: 'DELETE' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    _mobileSetupToast('phone-removed', 'Phone removed.', 'success');
  } catch (err) {
    _mobileSetupToast('phone-remove-failed', 'Could not remove the phone.', 'error');
  }
  await phoneApprovalRefreshKeys();
}

// Settings loaders render into short-lived tab DOM. Keep request identity scoped
// to the owning tab and loader so a refresh in one panel cannot invalidate an
// unrelated panel, while navigation can retire every pending paint for the tab.
const _settingsResponseScopes = new Map();

function _settingsResponseStart(tabId, loaderId) {
  const scope = `${tabId}:${loaderId}`;
  const previous = _settingsResponseScopes.get(scope);
  try { previous?.controller?.abort(); } catch (e) { /* abort is best-effort */ }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const request = {
    scope,
    tabId,
    generation: (previous?.generation || 0) + 1,
    controller,
    signal: controller?.signal,
  };
  _settingsResponseScopes.set(scope, request);
  return request;
}

function _settingsResponseIsCurrent(request, options = {}) {
  if (!request || _settingsResponseScopes.get(request.scope)?.generation !== request.generation) return false;
  if (request.signal?.aborted) return false;
  if (options.requireActiveTab === false) return true;
  // Standalone renderer tests do not define the drawer lifecycle. In the app,
  // the drawer is authoritative for both visibility and the active tab.
  if (typeof _activeDrawer !== 'undefined') {
    if (_activeDrawer !== 'settings') return false;
    if (_settingsSubTab !== request.tabId) return false;
  }
  return true;
}

function _settingsResponseFinish(request) {
  const current = request && _settingsResponseScopes.get(request.scope);
  if (current?.generation === request.generation) current.controller = null;
}

function settingsInvalidateResponseWork(tabId = null) {
  for (const [scope, current] of _settingsResponseScopes) {
    if (tabId != null && current.tabId !== tabId) continue;
    try { current.controller?.abort(); } catch (e) { /* abort is best-effort */ }
    _settingsResponseScopes.set(scope, {
      ...current,
      generation: current.generation + 1,
      controller: null,
      signal: null,
    });
  }
}

function _settingsSetSubTab(id) {
  if (_settingsSubTab === id) return;
  settingsInvalidateResponseWork(_settingsSubTab);
  if (_settingsSubTab === 'account' && id !== 'account') {
    if (typeof mcpClientResetConnectState === 'function') mcpClientResetConnectState();
    if (typeof mcpAccountPanelDispose === 'function') mcpAccountPanelDispose();
    if (typeof _sivantsSetAccountPanelVisible === 'function') _sivantsSetAccountPanelVisible(false);
  }
  // Stop the MCP log poll when leaving the Developer tab (#2315).
  if (_settingsSubTab === 'developer' && id !== 'developer' && typeof mcpDevtoolsDispose === 'function') {
    mcpDevtoolsDispose();
  }
  // #7584 — Deep Review autosaves. Leaving Reviews commits an edit that is still
  // inside the shared debounce window, so switching tabs cannot strand it.
  if (_settingsSubTab === 'reviews' && id !== 'reviews' && typeof reviewSettingsFlushPendingSave === 'function') {
    reviewSettingsFlushPendingSave();
  }
  _settingsSubTab = id;
  // #2348 — persist active tab so it survives app reloads and sidebar flips.
  try { localStorage.setItem('orbit-settings-active-tab', id); } catch (e) { /* ignore */ }
  rerenderSettingsContent({ preserveScroll: false });
  // Keep the settings sidebar highlight in sync (deep-link entry points too).
  if (typeof orbitSettingsSyncActiveTab === 'function') orbitSettingsSyncActiveTab();
}

let _accountSettingsSubTab = 'sivants';

function _settingsActiveElementSnapshot(root) {
  const active = document.activeElement;
  if (!root || !active || !root.contains(active) || !active.id) return null;
  const snap = { id: active.id, value: active.value, start: null, end: null };
  try {
    if (typeof active.selectionStart === 'number') snap.start = active.selectionStart;
    if (typeof active.selectionEnd === 'number') snap.end = active.selectionEnd;
  } catch (e) { /* selection unsupported */ }
  return snap;
}

function _settingsRestoreActiveElementSnapshot(snap) {
  if (!snap || !snap.id) return;
  requestAnimationFrame(function () {
    const el = document.getElementById(snap.id);
    if (!el) return;
    if ('value' in el && snap.value != null && el.value !== snap.value) el.value = snap.value;
    try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) { /* ignore */ } }
    try {
      if (snap.start != null && snap.end != null && typeof el.setSelectionRange === 'function') {
        el.setSelectionRange(snap.start, snap.end);
      }
    } catch (e) { /* selection unsupported */ }
  });
}

function _settingsSyncSubTabPanels(parentTab, subTab) {
  const hostId = parentTab === 'account' ? 'account-settings-content' : 'gc-settings-content';
  const host = document.getElementById(hostId);
  if (!host) return;
  host.querySelectorAll('[data-settings-subtab-panel]').forEach(function (panel) {
    const active = panel.getAttribute('data-settings-subtab-panel') === subTab;
    panel.hidden = !active;
    panel.classList.toggle('active', active);
  });
  host.querySelectorAll('[data-settings-subtab-button]').forEach(function (btn) {
    const active = btn.getAttribute('data-settings-subtab-button') === subTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
}

function switchSubTab(parentTab, subTab) {
  const parent = String(parentTab || '');
  const next = String(subTab || '');
  if (!parent || !next) return;
  const host = document.getElementById(parent === 'account' ? 'account-settings-content' : 'gc-settings-content');
  const snap = _settingsActiveElementSnapshot(host);
  let didFullRerender = false;
  if (parent === 'account') {
    _accountSettingsSubTab = next;
    _settingsSyncSubTabPanels('account', next);
  } else if (parent === 'context') {
    if (typeof _gcSetCurrentSubTab === 'function') {
      _gcSetCurrentSubTab(next);
    } else {
      if (typeof _settingsContextSubTab !== 'undefined') _settingsContextSubTab = next;
      _gcMemTab = next;
    }
    didFullRerender = true;
    rerenderSettingsContent({ preserveScroll: false });
  }
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('settingsTab', parent);
    url.searchParams.set('settingsSubTab', next);
    history.replaceState(history.state, document.title, url.toString());
  } catch (e) { /* preserve navigation when URL mutation is unavailable */ }
  if (!didFullRerender) _settingsRestoreActiveElementSnapshot(snap);
}

window.switchSubTabAccount = function(id) {
  switchSubTab('account', id);
};

window.switchSubTabContext = function(id) {
  switchSubTab('context', id);
};


function _settingsScrollableEl(root) {
  if (!root) return null;
  const el = root.querySelector?.('#settings-sub-content') || (root.id === 'settings-sub-content' ? root : null);
  return el || null;
}

function rerenderSettingsContent(options = {}) {
  const sameSubTab = _settingsSubTab === _settingsLastRenderedSubTab;
  const preserveScroll = options.preserveScroll !== false && sameSubTab;
  // If the settings drawer is open, re-render into it
  if (_activeDrawer === 'settings') {
    const body = document.getElementById('settings-drawer-body');
    const scrollTop = preserveScroll ? _settingsScrollableEl(body)?.scrollTop || 0 : 0;
    if (body) {
      if (_settingsSubTab === 'account' && typeof mcpAccountPanelDispose === 'function') {
        mcpAccountPanelDispose();
      }
      body.innerHTML = renderSettingsDrawerContent();
      requestAnimationFrame(() => _renderSettingsSubTabDeferred(scrollTop));
    }
    _settingsLastRenderedSubTab = _settingsSubTab;
    _settingsSubTabInit();
    return;
  }
  // #6050 — the legacy floating settings window is gone; the sidebar drawer is
  // the only settings surface, so there is nothing to re-render when it's shut.
}

function settingsSetCloseToTray(val) {
  // The coordinator keeps this immediate native update ordered with any
  // compensating rollback when persistence fails.
  return settingsSavePreference('closeToTray', !!val, { nativeChannel: 'settings:closeToTray' });
}

// #8588 — "Help improve Orbit: share anonymous tool usage". The choice lives
// in the sender's own local state (GET/POST /api/usage-sharing), not in config.
let _usageSharing = { enabled: false, loaded: false };
function usageSharingEnabled() {
  if (!_usageSharing.loaded && !_usageSharing.loading && typeof fetch === 'function') {
    _usageSharing.loading = true;
    fetch('/api/usage-sharing').then(r => (r.ok ? r.json() : null)).then((body) => {
      _usageSharing = { enabled: body?.enabled === true, loaded: true };
      if (typeof rerenderSettingsContent === 'function') rerenderSettingsContent({ preserveScroll: true });
    }).catch(() => { _usageSharing.loading = false; });
  }
  return _usageSharing.enabled === true;
}

function usageSharingSet(enabled) {
  const previous = _usageSharing.enabled;
  _usageSharing = { enabled: enabled === true, loaded: true };
  const rerender = () => { if (typeof rerenderSettingsContent === 'function') rerenderSettingsContent({ preserveScroll: true }); };
  rerender();
  return fetch('/api/usage-sharing', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: enabled === true }),
  }).then((r) => { if (!r.ok) throw new Error('save failed'); }).catch((err) => {
    console.warn('[settings] usage sharing save failed:', err);
    _usageSharing = { enabled: previous, loaded: true };
    rerender();
  });
}

function settingsSetLaunchAtStartup(val) {
  return settingsSavePreference('launchAtStartup', !!val, { nativeChannel: 'settings:launchAtStartup' });
}

function settingsSetGeneralPreference(key, value) {
  const save = settingsSavePreference(key, value);
  if (typeof rerenderSettingsContent === 'function') {
    rerenderSettingsContent({ preserveScroll: true });
  }
  return save;
}

function settingsSetClaudeAuthMode(val) {
  const mode = val === 'api_key' ? 'api_key' : 'subscription';
  state.settings.claudeAuthMode = mode;
  fetch('/config/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ claudeAuthMode: mode }),
  }).catch(err => console.warn('[settings] claudeAuthMode save failed:', err));
  if (mode === 'api_key') {
    // Clear any cached subscription session state when switching to API key auth
    fetch('/api/devtools/quota/claude-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connected: false, needsReconnect: false, cleared: true }),
    }).catch(() => {});
  }
}

function settingsSetRemoteDebugging(val) {
  return settingsSavePreference('devtoolsRemoteDebugging', !!val, { nativeChannel: 'settings:remoteDebugging' });
}

function settingsPruneRemovedDeveloperKeys(settings = state.settings) {
  if (!settings || typeof settings !== 'object') return settings || {};
  delete settings.devToolsSidebarVisible;
  delete settings.showDiagnostics;
  return settings;
}

function _initMemtraceEnabledState() {
  if (window._memtraceEnabledStoreSubscribed !== true && window.orbitMemtraceStore?.subscribe) {
    window._memtraceEnabledStoreSubscribed = true;
    window.orbitMemtraceStore.subscribe((snapshot) => {
      if (!snapshot.loaded) return;
      state._memtraceEnabled = snapshot.enabled;
      state._memtraceOnboardingRequired = !!snapshot.onboardingRequired;
      if (typeof _memtraceSyncSettingsCheckbox === 'function') _memtraceSyncSettingsCheckbox();
      if (typeof _updateMemtraceNavVisibility === 'function') _updateMemtraceNavVisibility();
      if (typeof renderMemtraceView === 'function') renderMemtraceView();
      if (window._memtraceModeActive && typeof renderMemtraceMode === 'function') renderMemtraceMode();
    });
  }
  if (window.orbitMemtraceStore?.load) {
    window.orbitMemtraceStore.load().then(snapshot => {
      if (snapshot?.loaded) state._memtraceEnabled = snapshot.enabled;
      if (snapshot?.loaded) state._memtraceOnboardingRequired = !!snapshot.onboardingRequired;
      if (typeof _memtraceSyncSettingsCheckbox === 'function') _memtraceSyncSettingsCheckbox();
      if (typeof _updateMemtraceNavVisibility === 'function') _updateMemtraceNavVisibility();
    }).catch(() => { /* best-effort */ });
    return;
  }
  if (!window.orbit?.memtrace?.getEnabled) return;
  window.orbit.memtrace.getEnabled().then(v => {
    state._memtraceEnabled = v;
    if (typeof _memtraceSyncSettingsCheckbox === 'function') _memtraceSyncSettingsCheckbox();
    if (typeof _updateMemtraceNavVisibility === 'function') _updateMemtraceNavVisibility();
  }).catch(() => { /* best-effort */ });
}

function settingsUpdatePinnedRules(textarea) {
  const text = textarea.value;
  const tokens = Math.ceil(text.length / 4);
  const tokenEl = document.getElementById('pinned-rules-tokens');
  const warnEl = document.getElementById('pinned-rules-warning');
  if (tokenEl) tokenEl.textContent = `~${tokens} tokens per message`;
  if (warnEl) {
    if (tokens > 2000) {
      warnEl.textContent = 'Too long — reduce to save';
      warnEl.className = 'text-[10px] font-bold text-error';
      textarea.classList.add('border-error');
      textarea.classList.remove('border-outline-variant/40', 'focus:border-primary/50');
    } else if (tokens > 500) {
      warnEl.textContent = 'Pinned rules are getting long — keep them concise';
      warnEl.className = 'text-[10px] font-bold text-[#f59e0b]';
      textarea.classList.remove('border-error');
      textarea.classList.add('border-outline-variant/40', 'focus:border-primary/50');
    } else {
      warnEl.className = 'hidden';
      textarea.classList.remove('border-error');
      textarea.classList.add('border-outline-variant/40', 'focus:border-primary/50');
    }
  }
  // Hard cap: don't save above 2000 tokens
  if (tokens <= 2000) {
    state.settings.pinnedRules = text;
    saveSettingsDebounced();
  }
}

function settingsToggleQueueApproval(checkbox) {
  if (checkbox.checked) {
    // Turning ON is safe — just save
    state.settings.requireQueueApproval = true;
    saveSettingsDebounced();
  } else {
    // Turning OFF needs scary modal
    checkbox.checked = true; // revert until confirmed
    openModal('Disable queue approval mode?', `
      <div class="space-y-3">
        <div>
          <h3 class="text-xs font-bold tracking-[0.15em] uppercase text-on-surface-variant/50">Safety</h3>
          <p class="text-xs text-on-surface-variant/50 mt-1">Disabling queue approval removes the manual checkpoint before queued prompts execute.</p>
        </div>
        <div class="flex items-center gap-2 px-3 py-2 bg-error/10 rounded-lg border border-error/20">
          <span class="material-symbols-outlined text-error" style="font-size:1.1rem">warning</span>
          <p class="text-xs text-error font-semibold">This removes a safety barrier</p>
        </div>
        <p class="text-sm text-on-surface-variant">Disabling this allows all queued prompts to execute immediately without your approval. Claude Code will run prompts as soon as they're queued.</p>
        <p class="text-xs text-on-surface-variant/60">For advanced users only.</p>
        <div class="flex gap-2 mt-4 flex-wrap">
          <div class="space-y-1">
            <p class="text-[11px] text-on-surface-variant/60 leading-relaxed">Turns approval off and lets queued prompts run immediately.</p>
            <button onclick="state.settings.requireQueueApproval=false; saveSettingsDebounced(); const _approvalInput=document.getElementById('settings-require-queue-approval'); if(_approvalInput)_approvalInput.checked=false; closeModal(); if(typeof rerenderSettingsContent==='function')rerenderSettingsContent({preserveScroll:true});"
              class="px-4 py-2 bg-error text-white rounded-lg text-sm font-bold hover:brightness-110 transition-all">
              I understand, disable
            </button>
          </div>
          <button onclick="closeModal();"
            class="px-4 py-2 bg-surface-container text-on-surface rounded-lg text-sm font-semibold hover:bg-surface-container-high transition-colors">
            Keep it on
          </button>
        </div>
      </div>
    `);
  }
}

// ── Weekly Changelog (read-only; the AI job that wrote it was retired in #8579) ──

async function settingsLoadChangelog() {
  try {
    const r = await fetch('/changelog/latest');
    if (!r.ok) return;
    const data = await r.json();
    const wrapEl = document.getElementById('changelog-content-wrap');
    const contentEl = document.getElementById('changelog-content');
    const lastGenEl = document.getElementById('changelog-last-generated');
    if (!wrapEl || !contentEl) return;
    if (data.changelog) {
      wrapEl.classList.remove('hidden');
      contentEl.innerHTML = renderMarkdown(data.changelog);
      if (lastGenEl && data.generated_at) {
        lastGenEl.textContent = `Last generated: ${new Date(data.generated_at).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}`;
      }
    } else {
      wrapEl.classList.add('hidden');
      if (lastGenEl) lastGenEl.textContent = 'No saved changelog';
    }
  } catch { /* ignore */ }
}

function _settingsSaveClone(value) {
  if (value === undefined || value === null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}

function _settingsSaveSnapshot(key) {
  const present = Object.prototype.hasOwnProperty.call(state.settings, key);
  return { present, value: present ? _settingsSaveClone(state.settings[key]) : undefined };
}

function _settingsSaveRestore(key, snapshot) {
  if (snapshot && snapshot.present) state.settings[key] = _settingsSaveClone(snapshot.value);
  else delete state.settings[key];
}

function _settingsSaveSendNative(channel, value) {
  if (channel && window.orbit?.isElectron && typeof window.orbit.send === 'function') {
    window.orbit.send(channel, _settingsSaveClone(value));
  }
}

function settingsSaveStatus() {
  return { ..._settingsPreferenceSaveState, retryable: _settingsPreferenceSaveFailures.size > 0 };
}

function _settingsSaveRenderStatus() {
  const el = document.getElementById('settings-save-status');
  if (!el) return;
  el.setAttribute('aria-busy', _settingsPreferenceSaveState.status === 'saving' ? 'true' : 'false');
  el.dataset.state = _settingsPreferenceSaveState.status;
  el.innerHTML = _settingsSaveStatusContentHtml();
}

function _settingsSaveRefreshStatus() {
  if (_settingsPreferenceSaveInFlight || _settingsPreferenceSavePending.size > 0) {
    _settingsPreferenceSaveState.status = 'saving';
    _settingsPreferenceSaveState.message = 'Saving settings…';
    _settingsPreferenceSaveState.errorKind = '';
  } else if (_settingsPreferenceSaveFailures.size > 0) {
    const failure = _settingsPreferenceSaveFailures.values().next().value;
    _settingsPreferenceSaveState.status = 'failed';
    _settingsPreferenceSaveState.message = failure.message;
    _settingsPreferenceSaveState.errorKind = failure.errorKind;
  } else if (_settingsPreferenceSaveRevision > 0) {
    _settingsPreferenceSaveState.status = 'saved';
    _settingsPreferenceSaveState.message = 'Settings saved';
    _settingsPreferenceSaveState.errorKind = '';
  } else {
    _settingsPreferenceSaveState.status = 'idle';
    _settingsPreferenceSaveState.message = '';
    _settingsPreferenceSaveState.errorKind = '';
  }
  _settingsSaveRenderStatus();
}

function _settingsSaveSchedule(delay = 500) {
  if (_settingsPreferenceSaveInFlight) return;
  clearTimeout(_settingsPreferenceSaveTimer);
  _settingsPreferenceSaveTimer = setTimeout(_settingsSaveFlush, delay);
}

async function _settingsSaveHttpError(response) {
  let detail = '';
  try {
    const body = await response.json();
    detail = body && typeof body.error === 'string' ? body.error.trim() : '';
  } catch (error) { /* an error body is optional */ }
  const status = Number.isFinite(response.status) ? response.status : 0;
  const message = detail
    ? `Settings were not saved${status ? ` (HTTP ${status})` : ''}: ${detail}`
    : `Settings were not saved${status ? ` (HTTP ${status})` : ''}.`;
  const error = new Error(message);
  error.settingsSaveKind = 'http';
  return error;
}

function _settingsSaveResult(entry, waiter, ok, error = null) {
  return {
    ok,
    status: ok ? 'saved' : 'failed',
    field: entry.key,
    revision: waiter.revision,
    savedRevision: entry.revision,
    superseded: waiter.revision < entry.revision || _settingsPreferenceFieldRevisions.get(entry.key) > entry.revision,
    errorKind: error ? error.settingsSaveKind || 'network' : null,
    error: error ? error.message : null,
  };
}

async function _settingsSaveFlush() {
  _settingsPreferenceSaveTimer = null;
  if (_settingsPreferenceSaveInFlight || _settingsPreferenceSavePending.size === 0) return;

  const entries = Array.from(_settingsPreferenceSavePending.values());
  _settingsPreferenceSavePending.clear();
  const patch = {};
  for (const entry of entries) patch[entry.payloadKey] = _settingsSaveClone(entry.value);
  _settingsPreferenceSaveInFlight = { entries, patch };
  _settingsSaveRefreshStatus();

  let requestError = null;
  let rolledBack = false;
  try {
    const response = await fetch('/config/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!response.ok) throw await _settingsSaveHttpError(response);
    for (const entry of entries) {
      _settingsPreferenceSavePersisted.set(entry.key, { present: true, value: _settingsSaveClone(entry.value) });
      const failure = _settingsPreferenceSaveFailures.get(entry.key);
      if (!failure || failure.revision <= entry.revision) _settingsPreferenceSaveFailures.delete(entry.key);
      for (const waiter of entry.waiters) waiter.resolve(_settingsSaveResult(entry, waiter, true));
    }
  } catch (error) {
    requestError = error instanceof Error ? error : new Error(String(error || 'Settings save failed.'));
    if (!requestError.settingsSaveKind) requestError.settingsSaveKind = 'network';
    if (requestError.settingsSaveKind === 'network') {
      requestError.message = `Could not reach Orbit. ${requestError.message || 'Check the connection and retry.'}`;
    }
    for (const entry of entries) {
      const isLatestEdit = _settingsPreferenceFieldRevisions.get(entry.key) === entry.revision;
      if (isLatestEdit) {
        _settingsSaveRestore(entry.key, _settingsPreferenceSavePersisted.get(entry.key));
        _settingsSaveSendNative(entry.nativeChannel, state.settings[entry.key]);
        _settingsPreferenceSaveFailures.set(entry.key, {
          key: entry.key,
          value: _settingsSaveClone(entry.value),
          revision: entry.revision,
          nativeChannel: entry.nativeChannel,
          payloadKey: entry.payloadKey,
          message: requestError.message,
          errorKind: requestError.settingsSaveKind,
        });
        rolledBack = true;
      }
      for (const waiter of entry.waiters) waiter.resolve(_settingsSaveResult(entry, waiter, false, requestError));
    }
  } finally {
    _settingsPreferenceSaveInFlight = null;
    if (_settingsPreferenceSavePending.size > 0) _settingsSaveSchedule(0);
    _settingsSaveRefreshStatus();
    if (rolledBack && typeof rerenderSettingsContent === 'function') {
      rerenderSettingsContent({ preserveScroll: true });
    }
  }
  return requestError == null;
}

function settingsSavePreference(key, value, options = {}) {
  if (window.state?.startupConfigLoading) {
    return Promise.resolve({ ok: false, status: 'failed', error: 'Loading your settings...' });
  }
  const field = String(key || '').trim();
  if (!field) return Promise.resolve({ ok: false, status: 'failed', error: 'A setting name is required.' });
  if (!window.state) window.state = {};
  if (!state.settings) state.settings = {};
  if (!_settingsPreferenceSavePersisted.has(field)) {
    _settingsPreferenceSavePersisted.set(field, _settingsSaveSnapshot(field));
  }

  const revision = ++_settingsPreferenceSaveRevision;
  _settingsPreferenceFieldRevisions.set(field, revision);
  state.settings[field] = _settingsSaveClone(value);
  _settingsPreferenceSaveFailures.delete(field);

  const promise = new Promise((resolve) => {
    const pending = _settingsPreferenceSavePending.get(field);
    if (pending) {
      pending.value = _settingsSaveClone(value);
      pending.revision = revision;
      pending.nativeChannel = options.nativeChannel || pending.nativeChannel || '';
      pending.payloadKey = options.payloadKey || pending.payloadKey || field;
      pending.waiters.push({ revision, resolve });
    } else {
      _settingsPreferenceSavePending.set(field, {
        key: field,
        value: _settingsSaveClone(value),
        revision,
        nativeChannel: options.nativeChannel || '',
        payloadKey: options.payloadKey || field,
        waiters: [{ revision, resolve }],
      });
    }
  });

  _settingsSaveRefreshStatus();
  _settingsSaveSchedule();
  _settingsSaveSendNative(options.nativeChannel, value);
  return promise;
}

function settingsRetrySave() {
  const retryable = Array.from(_settingsPreferenceSaveFailures.values())
    .filter(entry => _settingsPreferenceFieldRevisions.get(entry.key) === entry.revision);
  if (retryable.length === 0) {
    _settingsSaveRefreshStatus();
    return Promise.resolve({ ok: false, status: _settingsPreferenceSaveState.status, results: [] });
  }
  const saves = retryable.map(entry => settingsSavePreference(entry.key, entry.value, {
    nativeChannel: entry.nativeChannel,
    payloadKey: entry.payloadKey,
  }));
  return Promise.all(saves).then(results => ({
    ok: results.every(result => result.ok),
    status: results.every(result => result.ok) ? 'saved' : 'failed',
    results,
  }));
}

let _saveSettingsTimer = null;
let _saveSettingsPromise = null;
let _saveSettingsResolve = null;
let _saveSettingsReject = null;
let _saveSettingsInFlight = false;
function saveSettingsDebounced(options = {}) {
  if (window.state?.startupConfigLoading) {
    return options.rejectOnError ? Promise.reject(new Error('Loading your settings...')) : Promise.resolve();
  }
  clearTimeout(_saveSettingsTimer);
  if (!_saveSettingsPromise || _saveSettingsInFlight) {
    _saveSettingsPromise = new Promise((resolve, reject) => {
      _saveSettingsResolve = resolve;
      _saveSettingsReject = reject;
    });
    _saveSettingsInFlight = false;
  }
  const pendingPromise = _saveSettingsPromise;
  const sendPendingState = () => {
    const resolve = _saveSettingsResolve;
    const reject = _saveSettingsReject;
    _saveSettingsInFlight = true;
    settingsPruneRemovedDeveloperKeys();
    fetch('/config/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.settings),
    }).then(resp => {
      if (!resp.ok) throw new Error('Failed to save settings.');
      if (typeof window.orbitSettingsSidebarRefreshMobileSetupVisibility === 'function') {
        window.orbitSettingsSidebarRefreshMobileSetupVisibility();
      }
      if (resolve) resolve(resp);
    }).catch(err => {
      if (reject) reject(err);
    }).finally(() => {
      if (_saveSettingsPromise === pendingPromise) {
        _saveSettingsPromise = null;
        _saveSettingsResolve = null;
        _saveSettingsReject = null;
        _saveSettingsInFlight = false;
      }
    });
  };
  // #7584 — `flush: true` is the one way a caller says "this edit must be
  // durable now", for the moments an autosaving control is about to lose its
  // surface (blur, leaving the tab, hiding the page). It adds no timer, queue or
  // endpoint: the already-queued state is sent in this tick, because a timer
  // armed during a page hide may never run. A write that is already on the wire is
  // not cancelled — the shared path has always allowed a newer state to follow an
  // older one, and each write serializes the whole settings object as it stood when
  // it was dispatched.
  if (options.flush === true) {
    _saveSettingsTimer = null;
    sendPendingState();
  } else {
    _saveSettingsTimer = setTimeout(sendPendingState, 500);
  }
  return options.rejectOnError ? pendingPromise : pendingPromise.catch(() => {});
}

function settingsSaveNodeName(raw) {
  const v = raw.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 10);
  // Sync input in case oninput missed something
  const el = document.getElementById('settings-node-name');
  if (el) el.value = v;
  state.settings.nodeName = v || null;
  // Update local node identity immediately so pipeline/queue badges refresh
  if (v) _localNodeName = v;
  saveSettingsDebounced();
  renderPipelineRows();
  // #6054 — Account > Network is now the ONLY node-name editor. The Sivants
  // relay keeps its own nodeName in the Sivants config file, which used to be
  // edited by a second field on Account > Sivants. Push the same value there so
  // consolidating the UI does not strand the relay identity. Best-effort: the
  // web/PWA build has no Electron bridge, and a relay write failure must not
  // block the local settings save.
  if (v && window.orbit?.isElectron && typeof window.orbit?.sivants?.setNodeName === 'function') {
    Promise.resolve(window.orbit.sivants.setNodeName(v)).catch(() => {});
  }
}

function _optimizationProxySettings() {
  const current = state.settings?.optimizationProxy;
  return current && typeof current === 'object' && !Array.isArray(current)
    ? {
        enabled: current.enabled === true,
        anthropicBaseUrl: current.anthropicBaseUrl || '',
        openaiBaseUrl: current.openaiBaseUrl || '',
      }
    : { enabled: false, anthropicBaseUrl: '', openaiBaseUrl: '' };
}

async function optimizationProxySave(next) {
  const previous = _optimizationProxySettings();
  const candidate = {
    enabled: next?.enabled === true,
    anthropicBaseUrl: String(next?.anthropicBaseUrl || '').trim() || null,
    openaiBaseUrl: String(next?.openaiBaseUrl || '').trim() || null,
  };
  state.settings.optimizationProxy = candidate;
  try {
    const response = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ optimizationProxy: candidate }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Failed to save local AI optimization proxy settings.');
    if (typeof showToast === 'function') showToast('Local AI optimization proxy settings saved.', 'success');
    return true;
  } catch (error) {
    state.settings.optimizationProxy = previous;
    if (typeof showToast === 'function') {
      showToast(error?.message || 'Failed to save local AI optimization proxy settings.', 'error');
    }
    rerenderSettingsContent({ preserveScroll: true });
    return false;
  }
}

function optimizationProxySetEnabled(enabled) {
  return optimizationProxySave({ ..._optimizationProxySettings(), enabled: enabled === true })
    .then(() => rerenderSettingsContent({ preserveScroll: true }));
}

function _optimizationProxyClientValidationError(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    const hostname = parsed.hostname.toLowerCase();
    if (!['http:', 'https:'].includes(parsed.protocol)) return 'Use an http:// or https:// URL.';
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) {
      return 'Only loopback hosts are allowed: 127.0.0.1, localhost, or [::1].';
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return 'Do not include credentials, query parameters, or fragments.';
    }
    return '';
  } catch {
    return 'Enter a valid loopback URL.';
  }
}

function optimizationProxySetUrl(field, value) {
  if (!['anthropicBaseUrl', 'openaiBaseUrl'].includes(field)) return Promise.resolve(false);
  const error = _optimizationProxyClientValidationError(value);
  const input = document.getElementById(`settings-optimization-proxy-${field}`);
  const errorEl = document.getElementById(`settings-optimization-proxy-${field}-error`);
  if (input) input.setAttribute('aria-invalid', error ? 'true' : 'false');
  if (errorEl) {
    errorEl.textContent = error;
    errorEl.style.display = error ? 'block' : 'none';
  }
  if (error) {
    if (typeof showToast === 'function') showToast(error, 'error');
    return Promise.resolve(false);
  }
  return optimizationProxySave({ ..._optimizationProxySettings(), [field]: value });
}

function _optimizationProxySettingsSection() {
  const proxy = _optimizationProxySettings();
  const enabled = proxy.enabled === true;
  const toggle = `<button type="button" role="switch" aria-checked="${enabled ? 'true' : 'false'}" aria-label="Enable local proxy routing" class="ms-toggle${enabled ? ' on' : ''}" onclick="optimizationProxySetEnabled(${enabled ? 'false' : 'true'})"><span></span></button>`;
  const stateIndicator = `<span aria-label="Optimization proxy ${enabled ? 'enabled' : 'disabled'}" style="display:inline-flex;align-items:center;gap:6px;font-size:11px;font-weight:800;color:${enabled ? 'var(--color-green)' : 'var(--color-text-muted)'}"><span aria-hidden="true" style="width:7px;height:7px;border-radius:50%;background:${enabled ? 'var(--color-green)' : 'var(--color-text-muted)'}"></span>${enabled ? 'Enabled' : 'Disabled'}</span>`;
  const inputStyle = 'width:min(360px,55vw)';
  const urlInput = (field, label, placeholder) => `<div style="display:flex;flex-direction:column;gap:4px">
    <input type="url" id="settings-optimization-proxy-${field}" class="sr-input sr-mono" style="${inputStyle}" aria-label="${label}" aria-invalid="false" value="${esc(proxy[field])}" placeholder="${placeholder}" onblur="optimizationProxySetUrl('${field}',this.value)">
    <span id="settings-optimization-proxy-${field}-error" role="alert" style="display:none;font-size:11px;color:var(--color-red);font-weight:700"></span>
  </div>`;
  return `<div class="sr-section" id="developer-optimization-proxy">
    ${_st2SectionLabel('Local AI optimization proxy', true)}
    <div style="font-size:12px;color:var(--color-text-muted);line-height:1.5;margin:-8px 0 10px">Route supported AI requests through a proxy running on this computer.</div>
    ${_st2RowGroup([
      _st2Row('Enable local proxy routing', 'Disabled keeps each CLI or provider default and preserves inherited ANTHROPIC_BASE_URL and OPENAI_BASE_URL values.', `<div style="display:flex;align-items:center;gap:10px">${stateIndicator}${toggle}</div>`, { icon: 'route' }),
      _st2Row('Anthropic base URL', 'Claude Code only. Loopback addresses only.', urlInput('anthropicBaseUrl', 'Anthropic optimization proxy base URL', 'http://127.0.0.1:4000')),
      _st2Row('OpenAI-compatible base URL', 'Codex and DeepSeek direct requests. Loopback addresses only.', urlInput('openaiBaseUrl', 'OpenAI-compatible optimization proxy base URL', 'http://127.0.0.1:4001/v1')),
    ])}
    ${enabled ? `<div style="margin-top:10px">${_st2Banner('Request capture takes priority for Codex', 'Codex cannot use both proxies at the same time with the current setup. Other supported AI requests can still use the optimization proxy.', { tone: 'warning' })}</div>` : ''}
  </div>`;
}

function _settingsSubTabInit() {
  if (window.state?.startupConfigLoading) return;
  if (_settingsSubTab === 'reviews') reviewSettingsEnsureLoaded();
  if (_settingsSubTab === 'agent-harnesses') {
    requestAnimationFrame(() => { if (typeof agentHarnessSettingsEnsureLoaded === 'function') agentHarnessSettingsEnsureLoaded(); });
  } else if (_settingsSubTab === 'account') {
    requestAnimationFrame(() => {
      if (typeof _sivantsSetAccountPanelVisible === 'function') _sivantsSetAccountPanelVisible(true);
      sivantsPanelInit();
      networkPanelInit();
      billingPanelInit();
      if (typeof mcpAccountPanelInit === 'function') mcpAccountPanelInit();
    });
  } else if (_settingsSubTab === 'intelligence') {
    requestAnimationFrame(() => { qaSettingsInit(); });
  } else if (_settingsSubTab === 'global-context') {
    requestAnimationFrame(() => globalContextSettingsInit());
  } else if (_settingsSubTab === 'general') {
    requestAnimationFrame(() => hotkeysPanelInit());
  } else if (_settingsSubTab === 'integrations') {
    requestAnimationFrame(() => integrationsSettingsInit());
  } else if (_settingsSubTab === 'mcp-servers') {
    requestAnimationFrame(() => mcpServersSettingsInit());
  } else if (_settingsSubTab === 'captures') {
    requestAnimationFrame(() => capturesSettingsInit());
  } else if (_settingsSubTab === 'mobile-setup') {
    requestAnimationFrame(() => mobileSetupSettingsInit());
  } else if (_settingsSubTab === 'queue-sessions') {
    requestAnimationFrame(() => {
      settingsLoadSandboxOrphans();
      if (typeof swarmSettingsLoad === 'function') swarmSettingsLoad();
    });
  } else if (_settingsSubTab === 'plugins') {
    requestAnimationFrame(() => pluginsSettingsInit());
  } else if (_settingsSubTab === 'shared-compute') {
    requestAnimationFrame(() => { if (typeof sharedComputeSettingsInit === 'function') sharedComputeSettingsInit(); });
  } else if (_settingsSubTab === 'developer') {
    requestAnimationFrame(() => {
      developerSettingsInit();
      if (typeof mcpDevtoolsInit === 'function') mcpDevtoolsInit();
    });
  } else if (_settingsSubTab === 'setup') {
    requestAnimationFrame(() => { if (typeof setupSettingsInit === 'function') setupSettingsInit(); });
  }
}

function openSettingsToModelTiers() {
  _settingsSubTab = 'model-tiers-agents';
  openSidebarDrawer('settings');
}

function openSettingsToCapturesTab() {
  _settingsSubTab = 'captures';
  openSidebarDrawer('settings');
}

function openSettingsConventions(anchor) {
  _settingsSetSubTab('global-context');
  if (_activeDrawer !== 'settings') openSidebarDrawer('settings');
  setTimeout(() => {
    globalContextSettingsInit();
  }, 120);
}

// ── Integrations panel ──────────────────────────────────────────────────────

function _sandboxOrphanDisplayName(row) {
  const raw = String(row?.session_name || row?.branch || '');
  return raw.replace(/^sandbox\//, '').replace(/-q\d+$/, '');
}

function _sandboxOrphanDetectedAgo(row) {
  const ts = row?.detected_at ? Date.parse(row.detected_at) : NaN;
  if (!Number.isFinite(ts)) return 'unknown';
  const mins = Math.max(0, Math.round((Date.now() - ts) / 60000));
  return timeAgo(mins);
}

function renderSandboxOrphansSettings() {
  const rows = Array.isArray(state.sandboxOrphans) ? state.sandboxOrphans : [];
  if (!rows.length) return '';
  return `
    <div class="sr-section" id="settings-sandbox-orphans" data-anchor="queue-section-cleanup">
      ${_st2SectionLabel('Cleanup', true)}
      <p class="sr-helper" style="margin:0 0 4px">Remove orphaned sandbox worktrees and their branches when they are no longer needed.</p>
      <div style="display:flex;flex-direction:column;gap:8px">
        ${rows.map(row => {
          const name = _sandboxOrphanDisplayName(row);
          const project = row.project || 'unknown';
          const reason = row.reason || 'orphaned sandbox';
          return `<div style="border:1px solid var(--theme-longtail-4d9006f8e2);background:var(--theme-longtail-8006d8cbdc);border-radius:8px;padding:12px;display:flex;flex-direction:column;gap:8px">
            <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px">
              <div style="min-width:0">
                <div style="display:flex;align-items:center;gap:7px;font-size:13px;font-weight:850;color:var(--theme-longtail-32038bcf0a)">
                  <span class="material-symbols-outlined" style="font-size:1rem;color:var(--theme-longtail-09f9f14e2c)">warning</span>
                  <span>Orphaned sandbox: ${esc(name)} <span style="font-weight:700;color:var(--theme-longtail-bab9274350)">(${esc(project)})</span></span>
                </div>
                <div style="font-size:11px;font-weight:650;color:var(--theme-longtail-f044914bdd);margin-top:3px">Detected: ${esc(_sandboxOrphanDetectedAgo(row))} - ${esc(reason)}</div>
              </div>
              <div style="display:flex;gap:6px;flex-shrink:0;flex-wrap:wrap">
                <div style="display:flex;flex-direction:column;gap:4px">
                  <p style="font-size:11px;color:var(--theme-longtail-918b374e2c);margin:0;line-height:1.4;max-width:220px">Deletes the sandbox worktree and branch for this orphaned session.</p>
                  <button type="button" onclick="settingsCleanupSandboxOrphan(${Number(row.id)})" style="padding:5px 9px;border-radius:6px;border:1px solid var(--theme-longtail-1c0b0b3b13);background:var(--theme-longtail-ad21bb9bb1);color:var(--theme-longtail-fd46caa87c);font-size:11px;font-weight:850;cursor:pointer">Clean Up</button>
                </div>
                <button type="button" onclick="settingsIgnoreSandboxOrphan(${Number(row.id)})" style="padding:5px 9px;border-radius:6px;border:1px solid var(--theme-longtail-0850e576b7);background:var(--theme-longtail-a7d7499c9d);color:var(--theme-longtail-55cf13d42a);font-size:11px;font-weight:800;cursor:pointer">Ignore</button>
              </div>
            </div>
          </div>`;
        }).join('')}
      </div>
    </div>`;
}

async function settingsLoadSandboxOrphans({ rerender = true } = {}) {
  try {
    const rows = await safeFetch('/api/sandbox/orphans');
    const next = Array.isArray(rows) ? rows : [];
    const prevJson = JSON.stringify(state.sandboxOrphans || []);
    state.sandboxOrphans = next;
    if (rerender && JSON.stringify(next) !== prevJson && _settingsSubTab === 'queue-sessions') {
      rerenderSettingsContent({ preserveScroll: true });
    }
  } catch (err) {
    console.warn('[settings] failed to load sandbox orphans:', err);
  }
}

async function settingsCleanupSandboxOrphan(id) {
  try {
    const r = await fetch(`/api/sandbox/orphans/${encodeURIComponent(id)}/cleanup`, { method: 'POST' });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Cleanup failed');
    showToast('Sandbox cleaned up', 'success');
    await settingsLoadSandboxOrphans({ rerender: false });
    rerenderSettingsContent({ preserveScroll: true });
  } catch (err) {
    showToast(`Sandbox cleanup failed: ${err.message}`, 'error');
  }
}

async function settingsIgnoreSandboxOrphan(id) {
  try {
    const r = await fetch(`/api/sandbox/orphans/${encodeURIComponent(id)}/ignore`, { method: 'POST' });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Ignore failed');
    state.sandboxOrphans = (state.sandboxOrphans || []).filter(row => Number(row.id) !== Number(id));
    rerenderSettingsContent({ preserveScroll: true });
  } catch (err) {
    showToast(`Ignore failed: ${err.message}`, 'error');
  }
}

// #6054 — the Queue & Sessions "Prompt Review" nav stub that called this was
// removed; Prompt Review has a single home on Model Tiers (mt-subpanel-review),
// reachable from the settings palette deep link.

function _settingsSrDiscloseKey(tabId, sectionId) {
  return 'orbit-settings-disclose:' + tabId + ':' + sectionId;
}

function _settingsSrDiscloseOpen(tabId, sectionId) {
  try {
    return sessionStorage.getItem(_settingsSrDiscloseKey(tabId, sectionId)) === 'open';
  } catch (e) {
    return false;
  }
}

function _settingsSrDiscloseClass(tabId, sectionId) {
  return _settingsSrDiscloseOpen(tabId, sectionId) ? ' open' : '';
}

function _settingsToggleSrDisclose(button, tabId, sectionId) {
  const disc = button?.closest?.('.sr-disclose');
  if (!disc) return;
  const nextOpen = !disc.classList.contains('open');
  disc.classList.toggle('open', nextOpen);
  try {
    sessionStorage.setItem(_settingsSrDiscloseKey(tabId, sectionId), nextOpen ? 'open' : 'closed');
  } catch (e) { /* session storage is best-effort UI state */ }
}

function _settingsOpenSrDisclose(el) {
  const disc = el?.closest?.('[data-sr-disclose]');
  if (!disc) return false;
  disc.classList.add('open');
  const tabId = disc.getAttribute('data-sr-tab') || _settingsSubTab || 'settings';
  const sectionId = disc.getAttribute('data-sr-disclose');
  if (sectionId) {
    try { sessionStorage.setItem(_settingsSrDiscloseKey(tabId, sectionId), 'open'); } catch (e) {}
  }
  return true;
}

if (typeof window !== 'undefined') {
  const _prevOrbitSettingsExpandCollapsible = window.orbitSettingsExpandCollapsible;
  window.orbitSettingsExpandCollapsible = function (el) {
    let opened = false;
    try { opened = _settingsOpenSrDisclose(el); } catch (e) { opened = false; }
    if (!opened && typeof _prevOrbitSettingsExpandCollapsible === 'function') {
      return _prevOrbitSettingsExpandCollapsible(el);
    }
  };
}

let _integrationsData = null;
let _integrationsLoading = false;
let _integrationsRequest = null;
var _settingsLogTimer = null;

const _integrationColors = {
  supabase: '#3ECF8E', stripe: (globalThis.orbitThemeColor?.('--theme-longtail-656eb8372e') ?? 'var(--theme-longtail-656eb8372e)'), neon: (globalThis.orbitThemeColor?.('--theme-longtail-d5cd45b63a') ?? 'var(--theme-longtail-d5cd45b63a)'), railway: (globalThis.orbitThemeColor?.('--theme-longtail-f095b771a3') ?? 'var(--theme-longtail-f095b771a3)'),
  vercel: (globalThis.orbitThemeColor?.('--theme-longtail-abfef18f95') ?? 'var(--theme-longtail-abfef18f95)'), sentry: (globalThis.orbitThemeColor?.('--theme-longtail-d61d1ff72a') ?? 'var(--theme-longtail-d61d1ff72a)'), github: (globalThis.orbitThemeColor?.('--theme-longtail-674b746684') ?? 'var(--theme-longtail-674b746684)'), slack: (globalThis.orbitThemeColor?.('--theme-longtail-ecffa19760') ?? 'var(--theme-longtail-ecffa19760)'),
  discord: (globalThis.orbitThemeColor?.('--semantic-dc-blurple') ?? 'var(--semantic-dc-blurple)'), google: '#4285F4', anthropic: '#D4A373', openai: '#10A37F',
};

function renderIntegrationsSettings() {
  return `<div class="sr-tab" style="display:flex;flex-direction:column;gap:24px">
    ${_st2PageHeader('Integrations', 'Manage connected services and the credentials Orbit uses with them. Client access belongs in Account; agent tool servers belong in MCP Servers.', { icon: 'extension' })}
    <div class="sr-section">
      <div class="sr-section-label"><span></span>GitHub</div>
      <div id="github-connection-section" class="sr-card" style="padding:16px">
        <div style="display:flex;align-items:center;justify-content:center;gap:8px;padding:12px 0;color:var(--color-text-muted);font-size:12px">
          <span class="material-symbols-outlined spin" style="font-size:1rem">progress_activity</span> Loading GitHub status…
        </div>
      </div>
    </div>
    <div class="sr-section">
      <div class="sr-section-label"><span></span>API keys</div>
      <div class="sr-card" style="padding:0;overflow:hidden">
        <button type="button" onclick="openSidebarDrawer('vault')"
          style="display:flex;align-items:center;gap:10px;width:100%;padding:13px 16px;background:none;border:none;cursor:pointer;text-align:left">
          <span class="material-symbols-rounded" style="font-size:16px;color:var(--color-amber-hi)" aria-hidden="true">key</span>
          <span style="flex:1;font-size:13px;font-weight:600;color:var(--color-text)">Manage API keys in Vault</span>
          <span class="material-symbols-rounded" style="font-size:14px;color:var(--color-text-muted)" aria-hidden="true">open_in_new</span>
        </button>
      </div>
    </div>
    <div id="integrations-panel">
      <div style="display:flex;align-items:center;justify-content:center;gap:8px;padding:40px 0;color:var(--color-text-muted);font-size:13px;font-weight:600">
        <span class="material-symbols-outlined spin" style="font-size:1rem">progress_activity</span> Loading integrations…
      </div>
    </div>
  </div>`;
}

function _integrationsLoadFailureHtml(message) {
  return `<div role="alert" style="padding:40px;text-align:center;color:var(--theme-longtail-9257f784f9);font-size:13px">
    <p style="margin:0 0 12px">${_settingsEsc(message || 'Failed to load integrations.')}</p>
    <button type="button" class="mt-btn mt-btn-secondary" onclick="integrationsSettingsRetry(this)">Retry</button>
  </div>`;
}

async function integrationsSettingsRetry(button) {
  if (_integrationsLoading && _settingsResponseIsCurrent(_integrationsRequest, { requireActiveTab: false })) return false;
  if (button) {
    button.disabled = true;
    button.textContent = 'Retrying…';
  }
  return integrationsSettingsInit({ skipGithub: true });
}

async function integrationsSettingsInit(options = {}) {
  const panel = document.getElementById('integrations-panel');
  if (!panel) return false;
  if (_integrationsLoading && _settingsResponseIsCurrent(_integrationsRequest, { requireActiveTab: false })) return false;
  // GitHub OAuth section runs independently — load it in parallel so the
  // Integrations panel below never blocks on the GitHub status request.
  if (!options.skipGithub) githubConnectionInit();

  const request = _settingsResponseStart('integrations', 'services');
  _integrationsRequest = request;
  _integrationsLoading = true;
  try {
    const response = await fetch('/api/integrations', { cache: 'no-store', ...(request.signal ? { signal: request.signal } : {}) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Failed to load integrations (HTTP ${response.status}).`);
    if (!_settingsResponseIsCurrent(request)) return false;
    _integrationsData = data;
    const currentPanel = document.getElementById('integrations-panel');
    if (currentPanel) _renderIntegrationsPanel(currentPanel);
    return true;
  } catch (error) {
    if (!_settingsResponseIsCurrent(request)) return false;
    const currentPanel = document.getElementById('integrations-panel');
    if (currentPanel) currentPanel.innerHTML = _integrationsLoadFailureHtml(error?.message || 'Failed to load integrations.');
    return false;
  } finally {
    if (_integrationsRequest === request) {
      _integrationsLoading = false;
      _settingsResponseFinish(request);
    }
  }
}

// ── GitHub OAuth — install-wide connection (#2670a) ─────────────────────────

const _githubConnState = {
  status: null,    // { connected, needsReconnect, username, avatarUrl } from /api/github/connection
  scope: 'repo',   // selected access level: 'public_repo' or 'repo'
  busy: false,     // true while the OAuth listener is waiting on a callback
  sseWired: false,
};
let _githubStatusRequest = null;

async function githubConnectionInit() {
  const loaded = await _githubLoadStatus();
  if (!loaded) return;
  _githubRenderSection();
  _githubWireSse();
}

async function _githubLoadStatus() {
  const request = _settingsResponseStart('integrations', 'github-status');
  _githubStatusRequest = request;
  try {
    const resp = await fetch('/api/github/connection', request.signal ? { signal: request.signal } : undefined);
    const status = resp.ok ? await resp.json() : { connected: false };
    if (!_settingsResponseIsCurrent(request)) return false;
    if (resp.ok) {
      _githubConnState.status = status;
    } else {
      _githubConnState.status = { connected: false };
    }
    return true;
  } catch {
    if (!_settingsResponseIsCurrent(request)) return false;
    _githubConnState.status = { connected: false };
    return true;
  } finally {
    if (_githubStatusRequest === request) _settingsResponseFinish(request);
  }
}

function _githubWireSse() {
  if (_githubConnState.sseWired) return;
  if (typeof _sseRouter === 'undefined' || !_sseRouter || typeof _sseRouter.on !== 'function') return;
  _sseRouter.on('github-connected', (event) => {
    _githubConnState.status = {
      connected: true,
      username: event?.username || null,
      avatarUrl: event?.avatarUrl || null,
    };
    _githubConnState.busy = false;
    _githubRenderSection();
  });
  _sseRouter.on('github-disconnected', () => {
    _githubConnState.status = { connected: false };
    _githubConnState.busy = false;
    _githubRenderSection();
  });
  _sseRouter.on('github-connect-failed', (event) => {
    _githubConnState.busy = false;
    _githubRenderSection();
    if (typeof showToast === 'function') showToast(`GitHub sign-in failed: ${event?.error || 'unknown error'}`, 'error');
  });
  _sseRouter.on('github-connect-cancelled', () => {
    _githubConnState.busy = false;
    _githubRenderSection();
  });
  _githubConnState.sseWired = true;
}

function _githubRenderSection() {
  const container = document.getElementById('github-connection-section');
  if (!container) return;
  const status = _githubConnState.status || { connected: false };
  if (status.connected) {
    container.innerHTML = _githubRenderConnected(status);
  } else if (_githubConnState.busy) {
    container.innerHTML = _githubRenderConnecting();
  } else if (status.needsReconnect) {
    container.innerHTML = _githubRenderReconnectRequired(status);
  } else {
    container.innerHTML = _githubRenderDisconnected();
  }
}

function _githubRenderReconnectRequired(status) {
  const username = _settingsEsc(status.username || 'GitHub');
  return `<div style="display:flex;flex-direction:column;gap:10px">
    <div style="font-size:13px;color:var(--color-text);line-height:1.5">Your GitHub connection expired. Reconnect GitHub in Settings → Integrations.</div>
    <div style="font-size:12px;color:var(--color-text-muted)">${username ? `Previously connected as @${username}.` : ''}</div>
    <div><button type="button" onclick="_githubStartConnect()"
      style="display:inline-flex;align-items:center;gap:6px;padding:7px 16px;border-radius:7px;border:none;background:var(--theme-longtail-674b746684);color:var(--parchment-surface);font-size:12px;font-weight:700;cursor:pointer">Reconnect GitHub →</button></div>
  </div>`;
}

function _githubRenderDisconnected() {
  const scope = _githubConnState.scope || 'repo';
  return `<div style="display:flex;flex-direction:column;gap:12px">
    <div style="font-size:13px;color:var(--color-text);line-height:1.5">
      Connect GitHub to see issues and PRs alongside your prompts in real time.
    </div>
    <div style="display:flex;align-items:center;gap:16px;flex-wrap:wrap">
      <span style="font-size:11px;font-weight:700;color:var(--color-text-muted);text-transform:uppercase;letter-spacing:0.05em">Access:</span>
      <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--color-text);cursor:pointer">
        <input type="radio" name="github-scope" value="public_repo" ${scope === 'public_repo' ? 'checked' : ''}
          onchange="_githubSetScope('public_repo')"> Public repos only
      </label>
      <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--color-text);cursor:pointer">
        <input type="radio" name="github-scope" value="repo" ${scope === 'repo' ? 'checked' : ''}
          onchange="_githubSetScope('repo')"> All repos
      </label>
    </div>
    <div>
      <button type="button" onclick="_githubStartConnect()"
        style="display:inline-flex;align-items:center;gap:6px;padding:7px 16px;border-radius:7px;border:none;background:var(--theme-longtail-674b746684);color:var(--parchment-surface);font-size:12px;font-weight:700;cursor:pointer">
        Connect GitHub →
      </button>
    </div>
  </div>`;
}

function _githubRenderConnecting() {
  return `<div style="display:flex;flex-direction:column;gap:10px">
    <div style="display:flex;align-items:center;gap:8px;font-size:13px;color:var(--color-text)">
      <span class="material-symbols-outlined spin" style="font-size:1rem">progress_activity</span>
      Opening GitHub in your browser…
    </div>
    <div style="display:flex;align-items:center;gap:12px">
      <span style="font-size:12px;color:var(--color-text-muted)">Waiting for authorization</span>
      <button type="button" onclick="_githubCancelConnect()"
        style="padding:5px 12px;border-radius:6px;border:1px solid var(--theme-longtail-3a7651f6b8);background:none;font-size:11px;font-weight:700;color:var(--color-text);cursor:pointer">
        Cancel
      </button>
    </div>
  </div>`;
}

function _githubRenderConnected(status) {
  const username = _settingsEsc(status.username || '');
  const avatarUrl = status.avatarUrl ? String(status.avatarUrl) : '';
  const avatarHtml = avatarUrl
    ? `<img src="${_settingsEsc(avatarUrl)}" alt="${username}" width="28" height="28" style="width:28px;height:28px;border-radius:50%;flex-shrink:0">`
    : `<div style="width:28px;height:28px;border-radius:50%;background:var(--theme-longtail-674b746684);color:var(--parchment-surface);display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:800;flex-shrink:0">G</div>`;
  return `<div style="display:flex;flex-direction:column;gap:10px">
    <div style="display:flex;align-items:center;gap:10px">
      ${avatarHtml}
      <span style="font-size:13px;font-weight:700;color:var(--color-text)">@${username}</span>
      <span style="display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:700;color:var(--theme-longtail-33598f25f4);background:var(--theme-longtail-56499bd488);padding:2px 8px;border-radius:999px">
        <span class="material-symbols-outlined" style="font-size:0.8rem">check_circle</span> Connected
      </span>
    </div>
    <div style="font-size:12px;color:var(--color-text-muted);line-height:1.5">
      Select a repo in each project's settings to start tracking issues.
    </div>
    <div>
      <button type="button" onclick="_githubDisconnect()"
        title="Disconnect GitHub account"
        aria-label="Disconnect GitHub account"
        style="padding:5px 12px;border-radius:6px;border:1px solid var(--theme-longtail-c325ecbf7c);background:var(--theme-longtail-8d6a644ada);font-size:11px;font-weight:700;color:var(--theme-longtail-28ad5e3324);cursor:pointer">
        Disconnect
      </button>
    </div>
  </div>`;
}

function _githubSetScope(scope) {
  if (scope !== 'public_repo' && scope !== 'repo') return;
  _githubConnState.scope = scope;
}

async function _githubStartConnect() {
  const scope = _githubConnState.scope || 'repo';
  _githubConnState.busy = true;
  _githubRenderSection();
  try {
    const resp = await fetch('/api/github/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.started || !data.authUrl) {
      _githubConnState.busy = false;
      _githubRenderSection();
      if (typeof showToast === 'function') showToast(data?.error || 'Failed to start GitHub OAuth.', 'error');
      return;
    }
    // Open the GitHub authorize URL in the system browser. The OAuth listener
    // is already running server-side; SSE github-connected will flip the UI
    // back to connected state when the callback completes.
    if (window.orbit?.shell?.openExternal) {
      window.orbit.shell.openExternal(data.authUrl);
    } else {
      window.open(data.authUrl, '_blank');
    }
  } catch (err) {
    _githubConnState.busy = false;
    _githubRenderSection();
    if (typeof showToast === 'function') showToast(`GitHub OAuth start failed: ${err.message}`, 'error');
  }
}

async function _githubCancelConnect() {
  try {
    await fetch('/api/github/connect/cancel', { method: 'POST' });
  } catch { /* ignore — server-side cancel is best-effort */ }
  _githubConnState.busy = false;
  _githubRenderSection();
}

async function _githubDisconnect() {
  if (!confirm('Disconnect your GitHub account from Orbit? Project repos will stop syncing until you reconnect.')) return;
  try {
    const resp = await fetch('/api/github/disconnect', { method: 'POST' });
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      if (typeof showToast === 'function') showToast(data?.error || 'Failed to disconnect GitHub.', 'error');
      return;
    }
    _githubConnState.status = { connected: false };
    _githubRenderSection();
  } catch (err) {
    if (typeof showToast === 'function') showToast(`Disconnect failed: ${err.message}`, 'error');
  }
}

if (typeof window !== 'undefined') {
  window._githubStartConnect = _githubStartConnect;
  window._githubCancelConnect = _githubCancelConnect;
  window._githubDisconnect = _githubDisconnect;
  window._githubSetScope = _githubSetScope;
}

let _mcpServersState = {
  initialized: false,
  servers: [],
  vaultKeys: [],
  vaultLoaded: false,
  vaultLoading: false,
  vaultError: '',
  form: null,
  banner: '',
  removing: {},
  // #7611 — "Extra folders chats can read": an operator-configured, read-only
  // list of directories that MCP clients may browse and view images from.
  readFolders: {
    loaded: false,
    loading: false,
    busy: false,
    folders: [],
    draft: '',
    error: '',
  },
  runpod: {
    expanded: true,
    sections: {},
    expandedTools: {},
    loading: false,
    tools: [],
    revision: '',
    error: '',
    errorStatus: 0,
    busyTool: '',
    notice: null,
  },
};

function renderMcpServersSettings() {
  const banner = _mcpServersState.banner
    ? _st2Banner(_mcpServersState.banner.type === 'error' ? 'MCP server update failed' : 'MCP server updated', _mcpServersState.banner.text || '', { tone: _mcpServersState.banner.type === 'error' ? 'error' : 'info' })
    : '';
  const bodyHtml = `<div id="mcp-servers-settings-panel" class="sr-tab" style="display:flex;flex-direction:column;gap:24px">
    ${_st2PageHeader('MCP Servers', 'Configure tool servers that Orbit makes available to coding agents. This is separate from MCP clients connecting to Orbit.', { icon: 'lan' })}
    ${banner ? `<div id="mcp-servers-banner">${banner}</div>` : ''}
    <section id="mcp-read-folders">
      ${_st2SectionLabel('Extra folders chats can read', true)}
      ${_mcpReadFoldersHtml()}
    </section>
    <section id="mcp-servers-list">
      ${_st2SectionLabel("Configured servers", true)}
      ${_mcpServersListHtml()}
    </section>
    <section id="mcp-servers-form-wrap">
      ${_st2Disclose("mcp-add-server", "Add server", _mcpServersFormHtml(), {
        open: !!_mcpServersState.form,
        collapsed: true,
        onToggle: "if(this.open&&!_mcpServersState.form)mcpServersOpenForm()"
      })}
    </section>
  </div>`;
  return bodyHtml;
}

// ── #7611 — "Extra folders chats can read" ──────────────────────────────────
// Operator-owned list of read-only folders handed to MCP clients (chats).
// Written through POST /config/settings, which validates every entry and
// refuses any request that identifies itself as an agent session.
function _mcpReadFoldersHtml() {
  const state = _mcpServersState.readFolders || {};
  const folders = Array.isArray(state.folders) ? state.folders : [];
  const busy = state.busy === true;

  const rows = folders.length
    ? folders.map((folder, index) => _st2Row(
      String(folder),
      'Read-only. Chats may list this folder and view images inside it; they can never write or delete here.',
      `<button type="button" onclick="mcpServersRemoveReadFolder(${index})" ${busy ? 'disabled' : ''} style="padding:7px 11px;border-radius:7px;border:1px solid var(--color-border);background:var(--color-surface-muted);color:var(--color-text);font-size:12px;font-weight:800;cursor:pointer">Remove</button>`,
      {
        icon: 'folder_open',
        compact: true,
        helperStyle: 'font-family:ui-monospace,SFMono-Regular,Consolas,monospace;overflow-wrap:anywhere;white-space:normal',
        rightStyle: 'flex-wrap:wrap;justify-content:flex-end',
      },
    ))
    : [_st2Row(
      'No extra folders',
      'Chats can already read the Orbit data directory and your registered project folders, plus the shared parent of two or more projects.',
      '<span style="font-size:12px;color:var(--color-text-muted)">—</span>',
      { icon: 'folder_off', compact: true },
    )];

  const input = `<div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;align-items:center">
      <input id="mcp-read-folder-input" type="text" autocomplete="off" spellcheck="false" placeholder="/absolute/path/to/folder" value="${_settingsEsc(state.draft || '')}" oninput="mcpServersSetReadFolderDraft(this.value)" style="width:min(320px,100%);padding:8px 10px;border-radius:7px;border:1px solid var(--color-border);background:var(--parchment-surface);color:var(--color-text);font-size:12px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace">
      <button type="button" onclick="mcpServersAddReadFolder()" ${busy ? 'disabled' : ''} style="display:inline-flex;align-items:center;gap:6px;padding:8px 12px;border-radius:7px;border:1px solid var(--color-border);background:var(--color-surface-muted);color:var(--color-text);font-size:12px;font-weight:800;cursor:pointer">${_st2Icon('create_new_folder', { size: 15 })}<span>${busy ? 'Saving…' : 'Add folder'}</span></button>
    </div>`;

  return `${_st2RowGroup([
    ...rows,
    _st2Row(
      'Add a folder',
      'Absolute path to a directory. Orbit refuses the filesystem root, volume roots, home directories, system folders, and credential folders such as ~/.ssh.',
      input,
      { icon: 'create_new_folder', rightStyle: 'flex-wrap:wrap;justify-content:flex-end' },
    ),
  ])}
  ${state.error ? `<div role="alert" style="margin-top:8px;font-size:12px;font-weight:800;color:var(--theme-longtail-28ad5e3324)">${_settingsEsc(state.error)}</div>` : ''}
  ${state.loading ? '<div style="margin-top:8px;font-size:12px;color:var(--color-text-muted)">Loading…</div>' : ''}`;
}

function mcpServersSetReadFolderDraft(value) {
  _mcpServersState.readFolders.draft = String(value || '');
}

async function mcpServersLoadReadFolders() {
  const state = _mcpServersState.readFolders;
  state.loading = true;
  try {
    const res = await fetch('/config/settings');
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || 'Orbit could not read this setting.');
    state.folders = Array.isArray(data?.mcpReadExtraFolders) ? data.mcpReadExtraFolders : [];
    state.error = '';
  } catch (err) {
    state.folders = [];
    state.error = err?.message || 'Orbit could not read the extra folder list.';
  } finally {
    state.loaded = true;
    state.loading = false;
  }
}

async function mcpServersSaveReadFolders(next) {
  const state = _mcpServersState.readFolders;
  if (state.busy) return;
  state.busy = true;
  state.error = '';
  try {
    const res = await fetch('/config/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcpReadExtraFolders: next }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || 'The folder was not saved.');
    state.folders = Array.isArray(next) ? next : state.folders;
    await mcpServersLoadReadFolders();
  } catch (err) {
    state.error = err?.message || 'The folder was not saved.';
  } finally {
    state.busy = false;
    rerenderSettingsContent({ preserveScroll: true });
  }
}

function mcpServersAddReadFolder() {
  const input = typeof document !== 'undefined' ? document.getElementById('mcp-read-folder-input') : null;
  const value = String((input && input.value) || _mcpServersState.readFolders.draft || '').trim();
  if (!value) {
    _mcpServersState.readFolders.error = 'Enter an absolute folder path.';
    rerenderSettingsContent({ preserveScroll: true });
    return;
  }
  _mcpServersState.readFolders.draft = '';
  return mcpServersSaveReadFolders([..._mcpServersState.readFolders.folders, value]);
}

function mcpServersRemoveReadFolder(index) {
  const folders = _mcpServersState.readFolders.folders.filter((_, i) => i !== index);
  return mcpServersSaveReadFolders(folders);
}

function _mcpAuthLabel(type) {
  if (type === 'bearer') return 'Bearer token';
  if (type === 'header') return 'Custom header';
  return 'No authentication';
}

function _mcpServerTypeLabel(type) {
  return type === 'stdio' ? 'Command (stdio)' : 'HTTP / Remote';
}

function _mcpServersNameWords(name) {
  return String(name || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .map((word) => word.trim())
    .filter(Boolean);
}

function _mcpServersSplitVaultKeys(keys, serverName) {
  const words = _mcpServersNameWords(serverName);
  const list = Array.isArray(keys) ? keys : [];
  if (!words.length) return { matching: [], other: list, hasMatches: false };
  const matching = [];
  const other = [];
  for (const key of list) {
    const normalized = String(key || '').toLowerCase();
    if (words.some((word) => normalized.includes(word))) matching.push(key);
    else other.push(key);
  }
  return { matching, other, hasMatches: matching.length > 0 };
}

function _mcpServersVaultKeyOptionsHtml() {
  const form = _mcpServersState.form || {};
  if (_mcpServersState.vaultLoading) return '<option value="">Loading...</option>';
  if (!_mcpServersState.vaultKeys.length) return '<option value="">No stored credentials found. Please add a credential to the Vault first.</option>';
  const selected = String(form.vaultKey || '');
  const option = (key) => `<option value="${_settingsEsc(key)}" ${selected === key ? 'selected' : ''}>${_settingsEsc(key)}</option>`;
  const { matching, other, hasMatches } = _mcpServersSplitVaultKeys(_mcpServersState.vaultKeys, form.name);
  if (!hasMatches) {
    return '<option value="">Select a stored credential</option>' + _mcpServersState.vaultKeys.map(option).join('');
  }
  return [
    '<option value="">Select a stored credential</option>',
    matching.map(option).join(''),
    other.length ? `<optgroup label="Other keys">${other.map(option).join('')}</optgroup>` : '',
  ].join('');
}

function _mcpServersVaultKeySelectHtml(value, onchange) {
  if (_mcpServersState.vaultLoading) return '<input disabled value="Loading..." style="padding:9px 10px;border-radius:8px;border:1px solid var(--theme-longtail-d52799c982);background:var(--parchment-surface);font-size:13px">';
  if (!_mcpServersState.vaultKeys.length) return '<input disabled value="No Vault keys found." style="padding:9px 10px;border-radius:8px;border:1px solid var(--theme-longtail-d52799c982);background:var(--parchment-surface);font-size:13px">';
  const selected = String(value || '');
  const options = _mcpServersState.vaultKeys.map((key) => `<option value="${_settingsEsc(key)}"></option>`).join('');
  return `<input type="search" list="mcp-server-vault-keys-list" value="${_settingsEsc(selected)}" oninput="${onchange}" placeholder="Search Vault keys" style="padding:9px 10px;border-radius:8px;border:1px solid var(--theme-longtail-d52799c982);background:var(--parchment-surface);font-size:13px"><datalist id="mcp-server-vault-keys-list">${options}</datalist>`;
}

function _mcpServersEnvRowsHtml(error) {
  const rows = Array.isArray(_mcpServersState.form?.envRows) ? _mcpServersState.form.envRows : [];
  if (!rows.length) {
    return `<div style="display:grid;gap:8px">
      <div style="font-size:12px;color:var(--theme-longtail-8b24b4b456);font-weight:700">No environment variables defined.</div>
      <button type="button" onclick="mcpServersAddEnvRow()" style="justify-self:start;padding:8px 12px;border-radius:8px;border:1px solid var(--theme-longtail-0850e576b7);background:var(--theme-longtail-d6f0e3f8c4);font-size:12px;font-weight:800;color:var(--theme-longtail-49fa2b9601);cursor:pointer">Add row</button>
    </div>`;
  }
  return `<div style="display:grid;gap:8px">
    ${rows.map((row, index) => {
      const valueControl = row.vault
        ? _mcpServersVaultKeySelectHtml(row.vaultKey, `mcpServersUpdateEnvRow(${index}, 'vaultKey', this.value)`)
        : `<input type="text" value="${_settingsEsc(row.value || '')}" oninput="mcpServersUpdateEnvRow(${index}, 'value', this.value)" style="padding:9px 10px;border-radius:8px;border:1px solid var(--theme-longtail-d52799c982);background:var(--parchment-surface);font-size:13px">`;
      return `<div style="display:grid;grid-template-columns:minmax(120px,0.8fr) minmax(180px,1.4fr) auto auto;gap:8px;align-items:center">
        <input type="text" value="${_settingsEsc(row.key || '')}" placeholder="API_KEY" oninput="mcpServersUpdateEnvRow(${index}, 'key', this.value)" style="padding:9px 10px;border-radius:8px;border:1px solid var(--theme-longtail-d52799c982);background:var(--parchment-surface);font-size:13px">
        ${valueControl}
        <label style="display:flex;align-items:center;gap:6px;font-size:11px;font-weight:800;color:var(--theme-longtail-cbca6274b4);white-space:nowrap"><input type="checkbox" ${row.vault ? 'checked' : ''} onchange="mcpServersUpdateEnvRow(${index}, 'vault', this.checked)"> Vault Key</label>
        <button type="button" onclick="mcpServersDeleteEnvRow(${index})" style="padding:7px 9px;border-radius:7px;border:1px solid var(--theme-longtail-eb904e4ec1);background:var(--theme-longtail-ad21bb9bb1);font-size:11px;font-weight:800;color:var(--theme-longtail-28ad5e3324);cursor:pointer">Delete</button>
      </div>`;
    }).join('')}
    ${error('env')}
    <button type="button" onclick="mcpServersAddEnvRow()" style="justify-self:start;padding:8px 12px;border-radius:8px;border:1px solid var(--theme-longtail-0850e576b7);background:var(--theme-longtail-d6f0e3f8c4);font-size:12px;font-weight:800;color:var(--theme-longtail-49fa2b9601);cursor:pointer">Add row</button>
  </div>`;
}

function _mcpServersTestResultHtml() {
  const form = _mcpServersState.form || {};
  if (!form.testResult) return '';
  const color = form.testResult.type === 'success' ? '#15803d' : '#b91c1c';
  return `<p id="mcp-server-test-result" style="margin:6px 0 0;color:${color};font-size:12px;font-weight:800">${_settingsEsc(form.testResult.text)}</p>`;
}

function _mcpServersTestAreaHtml() {
  const form = _mcpServersState.form || {};
  const canTest = form.type === 'stdio'
    ? String(form.command || '').trim()
    : String(form.url || '').trim() && (form.authType === 'none' || String(form.vaultKey || '').trim());
  if (!canTest) return `<div id="mcp-server-test-area">${_mcpServersTestResultHtml()}</div>`;
  return `<div id="mcp-server-test-area" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
    <button type="button" onclick="mcpServersTestConnection()" ${form.testBusy ? 'disabled' : ''} style="padding:8px 12px;border-radius:8px;border:1px solid var(--theme-longtail-0850e576b7);background:var(--theme-longtail-c90ada5720);font-size:12px;font-weight:800;color:var(--theme-longtail-dfcc11ce3a);cursor:pointer">${form.testBusy ? 'Testing...' : 'Test connection'}</button>
    ${_mcpServersTestResultHtml()}
  </div>`;
}

function _mcpServersIsRunpod(server) {
  return String(server?.name || '').trim().toLowerCase() === 'runpod';
}

function _mcpRunpodConfiguredDisabledTools() {
  const server = _mcpServersState.servers.find(_mcpServersIsRunpod);
  return Array.isArray(server?.disabledTools)
    ? server.disabledTools.filter((name) => typeof name === 'string')
    : [];
}

// Display-only mirror of src/runpod-mcp-policy.cjs. Enforcement continues to
// read the canonical constant there; this copy only distinguishes an untouched
// Orbit default from a policy the user actually saved.
const _MCP_RUNPOD_DEFAULT_DISABLED_TOOLS = Object.freeze([
  'delete-endpoint',
  'purge-endpoint-queue',
  'delete-template',
  'delete-network-volume',
  'delete-container-registry-auth',
  'delete-tag',
]);

function _mcpRunpodDisabledPolicyDisplay() {
  const server = _mcpServersState.servers.find(_mcpServersIsRunpod);
  const names = _mcpRunpodConfiguredDisabledTools();
  const blockedByDefault = server?.managedBy === 'orbit'
    && names.length === _MCP_RUNPOD_DEFAULT_DISABLED_TOOLS.length
    && names.every((name, index) => name === _MCP_RUNPOD_DEFAULT_DISABLED_TOOLS[index]);
  return { names, blockedByDefault };
}

function _mcpRunpodVaultConfigured() {
  return _mcpServersState.vaultKeys.some((service) =>
    String(service || '').trim().toLowerCase() === 'runpod');
}

function _mcpRunpodToolLabel(name) {
  const words = String(name || '').replace(/[-_]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : String(name || '');
}

function _mcpRunpodRiskBadgeHtml(risk) {
  const styles = {
    'read-only': 'background:rgba(37,99,235,0.08);border-color:rgba(37,99,235,0.22);color:var(--theme-longtail-e5c044a445)',
    mutating: 'background:rgba(217,119,6,0.10);border-color:rgba(217,119,6,0.28);color:var(--theme-longtail-52973211fe)',
    destructive: 'background:rgba(220,38,38,0.12);border-color:rgba(220,38,38,0.38);color:var(--theme-longtail-28ad5e3324)',
    unknown: 'background:var(--color-surface-muted);border-color:var(--color-border);color:var(--color-text-muted)',
  };
  const value = typeof risk === 'string' && Object.prototype.hasOwnProperty.call(styles, risk) ? risk : 'unknown';
  const label = value === 'read-only' ? 'Read-only' : value.charAt(0).toUpperCase() + value.slice(1);
  return `<span data-runpod-risk="${_settingsEsc(value)}" style="display:inline-flex;align-items:center;justify-content:center;min-height:24px;padding:4px 8px;border-radius:999px;border:1px solid;font-size:10px;font-weight:950;line-height:1;text-transform:uppercase;letter-spacing:0.04em;white-space:nowrap;${styles[value]}">${_settingsEsc(label)}</span>`;
}

const _MCP_RUNPOD_SECTION_ORDER = [
  ['pods', 'Pods'],
  ['endpoints-jobs', 'Endpoints & Jobs'],
  ['templates', 'Templates'],
  ['network-volumes', 'Network Volumes'],
  ['registry-auth', 'Registry Auth'],
  ['tags', 'Tags'],
  ['catalog-billing', 'Catalog/Billing'],
];

function _mcpRunpodToolSection(name) {
  const normalized = String(name || '').toLowerCase().replace(/[_\s]+/g, '-');
  if (normalized.includes('network-volume') || normalized.includes('volume')) return 'network-volumes';
  if (normalized.includes('registry') || normalized.includes('container-registry')) return 'registry-auth';
  if (normalized.includes('endpoint') || normalized.includes('queue') || normalized.includes('worker')) return 'endpoints-jobs';
  if (normalized.includes('template')) return 'templates';
  if (normalized.includes('tag')) return 'tags';
  if (normalized.includes('gpu') || normalized.includes('cpu') || normalized.includes('data-center') || normalized.includes('datacenter') || normalized.includes('billing') || normalized.includes('credit') || normalized.includes('catalog') || normalized.includes('pricing')) return 'catalog-billing';
  return 'pods';
}

function _mcpRunpodToggleSection(sectionId) {
  const sections = _mcpServersState.runpod.sections;
  sections[sectionId] = sections[sectionId] !== true;
  rerenderSettingsContent({ preserveScroll: true });
}

function _mcpRunpodToggleToolExpanded(name) {
  const expandedTools = _mcpServersState.runpod.expandedTools;
  expandedTools[name] = expandedTools[name] !== true;
  rerenderSettingsContent({ preserveScroll: true });
}

function _mcpRunpodBlockedSummaryHtml(tools, isServerEnabled) {
  const blocked = tools.filter((tool) => tool.disabled === true);
  const names = blocked.map((tool) => String(tool.name || '')).filter(Boolean);
  return `<div id="runpod-blocked-summary" aria-label="Blocked RunPod tools" style="display:grid;gap:8px;padding:11px 12px;border-radius:8px;border:1px solid var(--theme-longtail-eb904e4ec1);background:var(--theme-longtail-d25f103aae)">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
      <span style="font-size:12px;font-weight:950;color:var(--theme-longtail-28ad5e3324)">Blocked (${blocked.length})</span>
      <span style="font-size:10px;font-weight:800;color:var(--color-text-muted)">Policy names remain visible without opening a section.</span>
    </div>
    ${names.length ? `<div style="display:flex;gap:6px;flex-wrap:wrap">${blocked.map((tool) => {
      const name = String(tool.name || '');
      return `<span style="display:inline-flex;align-items:center;gap:5px;padding:4px 6px;border-radius:5px;background:var(--theme-longtail-d6f0e3f8c4);border:1px solid var(--theme-longtail-d2431deec0)"><span style="font-size:10px;font-weight:950;color:var(--theme-longtail-28ad5e3324)">Blocked</span>${_mcpRunpodRiskBadgeHtml(tool.risk)}<code style="font-size:10px;color:var(--theme-longtail-de79fc1043);overflow-wrap:anywhere;word-break:break-word">${_settingsEsc(name)}</code>${!isServerEnabled ? `<input type="checkbox" disabled aria-label="Block ${_settingsEsc(_mcpRunpodToolLabel(name))} tool" style="width:14px;height:14px;accent-color:var(--theme-longtail-28ad5e3324);cursor:not-allowed">` : ''}</span>`;
    }).join('')}</div>` : '<div style="font-size:11px;color:var(--color-text-muted);font-weight:700">No tools are currently blocked.</div>'}
  </div>`;
}

function _mcpRunpodToolRowHtml(tool, isServerEnabled, state) {
  const exactName = String(tool.name || '');
  const nameArg = _settingsEsc(JSON.stringify(exactName));
  const blocked = tool.disabled === true;
  const busy = state.busyTool === exactName;
  const disabled = !isServerEnabled || !!state.busyTool || !state.revision;
  const expanded = state.expandedTools[exactName] === true;
  return `<div data-runpod-tool-name="${_settingsEsc(exactName)}" style="display:grid;gap:0;border-radius:8px;border:1px solid ${blocked ? 'var(--theme-longtail-43c29d90f7)' : 'var(--color-border)'};background:${blocked ? 'var(--theme-longtail-48d0f077b7)' : 'var(--color-surface)'};${!isServerEnabled ? 'opacity:0.62' : ''}">
    <div style="display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center;padding:7px 10px">
      <button type="button" onclick="_mcpRunpodToggleToolExpanded(${nameArg})" aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="runpod-tool-details-${_settingsEsc(exactName).replace(/[^a-zA-Z0-9_-]/g, '-') }" style="display:flex;align-items:center;gap:8px;min-width:0;padding:3px 0;border:0;background:none;color:var(--color-text);text-align:left;cursor:pointer">
        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:900">${_settingsEsc(_mcpRunpodToolLabel(exactName))}</span>
        ${_mcpRunpodRiskBadgeHtml(tool.risk)}
        <span style="margin-left:auto;color:var(--color-text-muted);font-size:15px;line-height:1">${expanded ? '▴' : '▾'}</span>
      </button>
      <label style="display:inline-flex;align-items:center;gap:7px;font-size:11px;font-weight:950;color:${blocked ? 'var(--theme-longtail-28ad5e3324)' : 'var(--theme-longtail-33598f25f4)'};cursor:${disabled ? 'not-allowed' : 'pointer'};white-space:nowrap">
        <span>${busy ? 'Saving...' : (blocked ? 'Blocked' : 'Allowed')}</span>
        <input type="checkbox" ${blocked ? 'checked' : ''} ${disabled ? 'disabled' : ''} aria-label="Block ${_settingsEsc(_mcpRunpodToolLabel(exactName))} tool" onchange="mcpServersSetRunpodToolBlocked(${nameArg}, this.checked)" style="width:16px;height:16px;accent-color:var(--theme-longtail-28ad5e3324);cursor:${disabled ? 'not-allowed' : 'pointer'}">
      </label>
    </div>
    ${expanded ? `<div id="runpod-tool-details-${_settingsEsc(exactName).replace(/[^a-zA-Z0-9_-]/g, '-') }" style="display:grid;gap:6px;padding:0 10px 9px 10px;border-top:1px solid var(--color-border)">
      <div style="padding-top:7px;font-size:11px;line-height:1.45;color:var(--color-text-muted)">${_settingsEsc(tool.description || 'No upstream description provided.')}</div>
      <code style="font-size:10px;color:var(--color-text-muted);overflow-wrap:anywhere;word-break:break-word">Protocol name: ${_settingsEsc(exactName)}</code>
    </div>` : ''}
  </div>`;
}

function _mcpRunpodToolSectionsHtml(tools, isServerEnabled, state) {
  const groups = new Map(_MCP_RUNPOD_SECTION_ORDER.map(([id, label]) => [id, { id, label, tools: [] }]));
  for (const tool of tools) groups.get(_mcpRunpodToolSection(tool.name)).tools.push(tool);
  return _MCP_RUNPOD_SECTION_ORDER
    .map(([id]) => groups.get(id))
    .filter((group) => group.tools.length > 0)
    .map((group) => {
      const blockedCount = group.tools.filter((tool) => tool.disabled === true).length;
      const destructiveCount = group.tools.filter((tool) => tool.risk === 'destructive').length;
      const chips = [
        blockedCount ? `${blockedCount} blocked` : '',
        destructiveCount ? `${destructiveCount} destructive` : '',
      ].filter(Boolean);
      const open = state.sections[group.id] === true;
      return `<section data-runpod-tool-section="${group.id}" style="display:grid;gap:7px">
        <button type="button" onclick="_mcpRunpodToggleSection('${group.id}')" aria-expanded="${open ? 'true' : 'false'}" aria-controls="runpod-tool-section-${group.id}" style="display:flex;align-items:center;gap:8px;width:100%;padding:9px 10px;border:1px solid var(--color-border);border-radius:8px;background:var(--color-surface);color:var(--color-text);text-align:left;cursor:pointer">
          <span style="font-size:12px;font-weight:950">${group.label}</span>
          <span style="font-size:11px;color:var(--color-text-muted);font-weight:800">${group.tools.length} ${group.tools.length === 1 ? 'tool' : 'tools'}</span>
          ${chips.length ? `<span style="margin-left:auto;display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap;justify-content:flex-end"><span style="padding:3px 6px;border-radius:999px;background:${blockedCount ? 'var(--theme-longtail-04d2b2ea47)' : 'var(--theme-longtail-12ac981c17)'};color:${blockedCount ? 'var(--theme-longtail-28ad5e3324)' : 'var(--theme-longtail-52973211fe)'};font-size:10px;font-weight:900">${_settingsEsc(chips.join(' · '))}</span></span>` : '<span style="margin-left:auto"></span>'}
          <span style="font-size:15px;line-height:1;color:var(--color-text-muted)">${open ? '▴' : '▾'}</span>
        </button>
        ${open ? `<div id="runpod-tool-section-${group.id}" style="display:grid;gap:6px">${group.tools.map((tool) => _mcpRunpodToolRowHtml(tool, isServerEnabled, state)).join('')}</div>` : ''}
      </section>`;
    }).join('');
}

function _mcpRunpodNoticeHtml() {
  const notice = _mcpServersState.runpod.notice;
  if (!notice?.text) return '';
  const isError = notice.type === 'error';
  return `<div role="${isError ? 'alert' : 'status'}" style="padding:10px 12px;border-radius:8px;border:1px solid ${isError ? 'var(--theme-longtail-1e43883c79)' : 'var(--theme-longtail-c4d8563dcd)'};background:${isError ? 'var(--theme-longtail-ad21bb9bb1)' : 'var(--theme-longtail-ab0340b300)'};color:${isError ? 'var(--theme-longtail-28ad5e3324)' : 'var(--color-amber-hi)'};font-size:11px;font-weight:800">${_settingsEsc(notice.text)}</div>`;
}

function _mcpRunpodUnavailableHtml(server) {
  const { names, blockedByDefault } = _mcpRunpodDisabledPolicyDisplay();
  const count = names.length;
  const policyDescription = blockedByDefault ? 'blocked by default' : 'configured as blocked';
  const policyBadge = blockedByDefault ? 'Blocked by default' : 'Configured blocked';
  const unavailableSummary = blockedByDefault
    ? `Orbit is still keeping ${count} tool ${count === 1 ? 'name' : 'names'} blocked by default${names.length ? `: ${_settingsEsc(names.join(', '))}` : '.'}`
    : `Orbit is still blocking ${count} configured tool ${count === 1 ? 'name' : 'names'}${names.length ? `: ${_settingsEsc(names.join(', '))}` : '.'}`;
  const policyAria = blockedByDefault
    ? 'RunPod tool names blocked by default'
    : 'Configured RunPod blocked tool names';
  const policyRows = names.length
    ? `<div aria-label="${policyAria}" style="display:grid;gap:6px">${names.map((name) => `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 10px;border-radius:7px;background:var(--theme-longtail-8d6a644ada);border:1px solid var(--theme-longtail-d2431deec0)"><code style="font-size:11px;overflow-wrap:anywhere;word-break:break-word">${_settingsEsc(name)}</code><span style="font-size:10px;font-weight:950;text-transform:uppercase;color:var(--theme-longtail-28ad5e3324)">${policyBadge}</span></div>`).join('')}</div>`
    : '<div style="font-size:11px;color:var(--color-text-muted);font-weight:700">No configured blocked tool names are present in the current settings.</div>';
  const offText = server.enabled === false
    ? '<div style="font-size:11px;color:var(--color-text-muted);font-weight:800">RunPod is off, so none of these tools are available. Configured policy is preserved.</div>'
    : '';
  const runpodUnconfigured = _mcpServersState.vaultLoaded === true
    && !_mcpServersState.vaultLoading
    && !_mcpServersState.vaultError
    && !_mcpRunpodVaultConfigured();
  if (runpodUnconfigured) {
    return `${_mcpRunpodNoticeHtml()}
      <div role="status" style="display:grid;gap:9px;padding:12px;border-radius:8px;background:var(--color-surface-muted);border:1px solid var(--color-border)">
        <div style="font-size:12px;font-weight:900;color:var(--color-text)">RunPod is not configured.</div>
        <div style="font-size:11px;line-height:1.5;color:var(--color-text-muted)">Add a RunPod API key to the Vault before its tools can load.</div>
        ${names.length ? `<div style="font-size:11px;line-height:1.5;color:var(--color-text-muted)">Orbit keeps ${count} tool ${count === 1 ? 'name' : 'names'} ${policyDescription}.</div>` : ''}
        ${offText}
        ${policyRows}
      </div>`;
  }
  return `${_mcpRunpodNoticeHtml()}
    <div role="alert" style="display:grid;gap:9px;padding:12px;border-radius:8px;background:var(--theme-longtail-8d6a644ada);border:1px solid var(--theme-longtail-e54dff2138)">
      <div style="font-size:12px;font-weight:900;color:var(--theme-longtail-28ad5e3324)">RunPod tools could not be refreshed.</div>
      <div style="font-size:11px;line-height:1.5;color:var(--color-text-muted)">${unavailableSummary}</div>
      ${offText}
      ${policyRows}
      <button type="button" onclick="mcpServersLoadRunpodTools()" ${_mcpServersState.runpod.loading ? 'disabled' : ''} style="justify-self:start;padding:7px 11px;border-radius:7px;border:1px solid var(--color-border);background:var(--color-surface);font-size:11px;font-weight:900;color:var(--color-text);cursor:pointer">${_mcpServersState.runpod.loading ? 'Retrying...' : 'Retry'}</button>
    </div>`;
}

function _mcpRunpodToolsPanelHtml(server) {
  if (!_mcpServersState.runpod.expanded) return '';
  const isServerEnabled = server.enabled !== false;
  const state = _mcpServersState.runpod;
  let content = '';
  if (state.loading && !state.tools.length && !state.error) {
    content = '<div style="font-size:12px;color:var(--color-text-muted);font-weight:800">Refreshing live RunPod tools...</div>';
  } else if (state.error) {
    content = _mcpRunpodUnavailableHtml(server);
  } else {
    const offText = !isServerEnabled
      ? '<div style="padding:10px 12px;border-radius:8px;background:var(--color-surface-muted);border:1px solid var(--color-border);font-size:11px;color:var(--color-text-muted);font-weight:800">RunPod is off, so none of these tools are available. Per-tool selections are preserved.</div>'
      : '';
    const rows = state.tools.length
      ? `${_mcpRunpodBlockedSummaryHtml(state.tools, isServerEnabled)}${_mcpRunpodToolSectionsHtml(state.tools, isServerEnabled, state)}`
      : '<div style="font-size:12px;color:var(--color-text-muted);font-weight:800">RunPod reported no tools.</div>';
    content = `${_mcpRunpodNoticeHtml()}${offText}<div style="display:grid;gap:8px">${rows}</div>`;
  }
  return `<div id="runpod-tool-controls" style="display:grid;gap:10px;padding:14px 16px 16px 56px;border-bottom:1px solid var(--color-border);background:var(--theme-longtail-9f2719b459)">
    <div>
      <div style="font-size:12px;font-weight:950;color:var(--color-text)">RunPod tool access</div>
      <div style="margin-top:3px;font-size:11px;color:var(--color-text-muted);line-height:1.45">Blocked tools cannot be called by newly started agents. Start a new agent session to apply changes; existing bridge and agent sessions keep their startup policy.</div>
    </div>
    ${content}
  </div>`;
}

function _mcpServersListHtml() {
  const servers = Array.isArray(_mcpServersState.servers) ? _mcpServersState.servers : [];
  if (servers.length === 0) {
    return _st2RowGroup([
      _st2Row(
        "No servers configured",
        "Add one to connect external tools to your agents.",
        `<button type="button" onclick="mcpServersOpenForm()" style="display:inline-flex;align-items:center;gap:6px;padding:8px 12px;border-radius:8px;border:1px solid var(--color-amber-line);background:var(--color-amber);color:var(--parchment-surface);font-size:12px;font-weight:900;cursor:pointer">${_st2Icon('add', { size: 16 })}<span>Add server</span></button>`,
        { icon: "dns", rightStyle: "flex-wrap:wrap;justify-content:flex-end" }
      )
    ]);
  }
  return _st2RowGroup(servers.flatMap((server) => {
    const nameRaw = String(server.name || '');
    const name = _settingsEsc(nameRaw);
    const nameArg = _settingsEsc(JSON.stringify(nameRaw));
    if (_mcpServersState.removing && _mcpServersState.removing[server.name]) {
      return _st2Row("Removed", nameRaw, "", { icon: "check_circle" });
    }
    const isEnabled = server.enabled !== false;
    const detail = server.type === 'stdio' ? `${server.command || ''} ${(server.args || []).join(' ')}` : (server.url || '');
    const originLabel = server.builtIn || server.builtin || server.source === 'builtin' || server.managed === true ? 'builtin' : 'custom';
    const badgeTone = originLabel === 'builtin'
      ? 'background:var(--color-amber-dim);border-color:var(--color-amber-line);color:var(--color-amber-hi)'
      : 'background:var(--color-surface-muted);border-color:var(--color-border);color:var(--color-text-muted)';
    const isRunpod = _mcpServersIsRunpod(server);
    const runpodExpandButton = isRunpod
      ? `<button type="button" onclick="mcpServersToggleRunpodExpanded()" aria-expanded="${_mcpServersState.runpod.expanded ? 'true' : 'false'}" aria-controls="runpod-tool-controls" title="${_mcpServersState.runpod.expanded ? 'Hide' : 'Show'} RunPod tool controls" style="width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;border-radius:7px;border:1px solid var(--color-border);background:var(--color-surface-muted);color:var(--color-text-muted);cursor:pointer">${_st2Icon(_mcpServersState.runpod.expanded ? 'expand_less' : 'expand_more', { size: 17 })}</button>`
      : '';
    const rightHtml = `<label style="display:inline-flex;align-items:center;gap:7px;font-size:11px;font-weight:900;color:var(--color-text-muted);cursor:pointer;margin:0;user-select:none;white-space:nowrap">
        <input type="checkbox" ${isEnabled ? 'checked' : ''} onchange="mcpServersToggleEnabled(${nameArg}, this.checked)" style="width:14px;height:14px;cursor:pointer;accent-color:var(--color-amber)">
        <span>Enabled</span>
      </label>
      ${runpodExpandButton}
      <span title="${_settingsEsc(server.type === 'stdio' ? _mcpServerTypeLabel(server.type) : _mcpAuthLabel(server.authType))}" style="display:inline-flex;align-items:center;justify-content:center;min-height:24px;padding:4px 8px;border-radius:999px;border:1px solid;font-size:10px;font-weight:900;line-height:1;text-transform:uppercase;letter-spacing:0.04em;white-space:nowrap;${badgeTone}">${_settingsEsc(originLabel)}</span>
      <button type="button" onclick="mcpServersOpenForm(${nameArg})" aria-label="Edit ${name}" title="Edit ${name}" style="width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;border-radius:7px;border:1px solid var(--color-border);background:var(--color-surface-muted);color:var(--color-text-muted);cursor:pointer">${_st2Icon('edit', { size: 16 })}</button>
      <button type="button" onclick="mcpServersDelete(${nameArg})" aria-label="Delete ${name}" title="Delete ${name}" style="width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;border-radius:7px;border:1px solid var(--theme-longtail-eb904e4ec1);background:var(--theme-longtail-ad21bb9bb1);color:var(--theme-longtail-28ad5e3324);cursor:pointer">${_st2Icon('delete', { size: 16 })}</button>`;
    const serverRow = _st2Row(nameRaw, detail, rightHtml, {
      icon: "dns",
      style: isEnabled ? "" : "opacity:0.62",
      helperStyle: "font-family:ui-monospace,SFMono-Regular,Consolas,monospace;overflow-wrap:anywhere;word-break:break-word;white-space:normal",
      rightStyle: "flex-wrap:wrap;justify-content:flex-end;max-width:min(100%,360px)"
    });
    return isRunpod ? [serverRow, _mcpRunpodToolsPanelHtml(server)] : [serverRow];
  }));
}

function _mcpServersFormHtml() {
  const form = _mcpServersState.form;
  if (!form) return '';
  const isStdio = form.type === 'stdio';
  const isHeader = form.authType === 'header';
  const needsCredential = form.authType === 'bearer' || form.authType === 'header';
  const vaultOptions = _mcpServersVaultKeyOptionsHtml();
  const error = (field) => form.errors && form.errors[field] ? `<p data-mcp-field-error="true" style="margin:5px 0 0;color:var(--theme-longtail-fd46caa87c);font-size:11px;font-weight:800">${_settingsEsc(form.errors[field])}</p>` : '';
  return `<form class="sr-card" style="padding:18px;display:grid;gap:14px" onsubmit="mcpServersSave(event)">
    <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px">
      <div style="grid-column:1 / -1;display:flex;align-items:center;gap:8px">
        <label style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:700;color:var(--color-text);cursor:pointer">
          <input type="checkbox" ${form.enabled !== false ? 'checked' : ''} onchange="mcpServersUpdateForm('enabled', this.checked)" style="width:14px;height:14px;cursor:pointer;accent-color:var(--color-amber)">
          Enabled
        </label>
      </div>
      <label style="display:grid;gap:6px"><span class="sr-field-title">Name</span><input id="mcp-server-name" type="text" value="${_settingsEsc(form.name)}" placeholder="resend" oninput="mcpServersUpdateForm('name', this.value)" style="padding:9px 10px;border-radius:8px;border:1px solid var(--theme-longtail-d52799c982);background:var(--parchment-surface);font-size:13px">${error('name')}</label>
      <label style="display:grid;gap:6px"><span class="sr-field-title">Type</span><select id="mcp-server-type" onchange="mcpServersUpdateForm('type', this.value)" style="padding:9px 10px;border-radius:8px;border:1px solid var(--theme-longtail-d52799c982);background:var(--parchment-surface);font-size:13px">
        <option value="http" ${!isStdio ? 'selected' : ''}>HTTP / Remote</option>
        <option value="stdio" ${isStdio ? 'selected' : ''}>Command (stdio)</option>
      </select></label>
      ${!isStdio ? `<label style="display:grid;gap:6px"><span class="sr-field-title">Server URL</span><input id="mcp-server-url" type="text" value="${_settingsEsc(form.url)}" placeholder="https://example.com/mcp" oninput="mcpServersUpdateForm('url', this.value)" style="padding:9px 10px;border-radius:8px;border:1px solid var(--theme-longtail-d52799c982);background:var(--parchment-surface);font-size:13px">${error('url')}</label>
      <label style="display:grid;gap:6px"><span class="sr-field-title">Authentication Method</span><select id="mcp-server-auth" onchange="mcpServersUpdateForm('authType', this.value)" style="padding:9px 10px;border-radius:8px;border:1px solid var(--theme-longtail-d52799c982);background:var(--parchment-surface);font-size:13px">
        <option value="none" ${form.authType === 'none' ? 'selected' : ''}>No authentication</option>
        <option value="bearer" ${form.authType === 'bearer' ? 'selected' : ''}>Bearer token</option>
        <option value="header" ${form.authType === 'header' ? 'selected' : ''}>Custom header</option>
      </select></label>
      ${needsCredential ? `<div style="display:grid;gap:6px"><label style="display:grid;gap:6px"><span class="sr-field-title">Stored credential</span><select id="mcp-server-vault-key" ${_mcpServersState.vaultLoading || !_mcpServersState.vaultKeys.length ? 'disabled' : ''} onchange="mcpServersUpdateForm('vaultKey', this.value)" style="padding:9px 10px;border-radius:8px;border:1px solid var(--theme-longtail-d52799c982);background:var(--parchment-surface);font-size:13px">${vaultOptions}</select>${_mcpServersState.vaultError ? `<p style="margin:5px 0 0;color:var(--theme-longtail-fd46caa87c);font-size:11px;font-weight:800">${_settingsEsc(_mcpServersState.vaultError)}</p>` : error('vaultKey')}</label>${_mcpServersTestAreaHtml()}</div>` : ''}
      ${isHeader ? `<label style="display:grid;gap:6px"><span class="sr-field-title">Header Name</span><input id="mcp-server-header-name" type="text" value="${_settingsEsc(form.headerName)}" placeholder="X-Custom-Header" oninput="mcpServersUpdateForm('headerName', this.value)" style="padding:9px 10px;border-radius:8px;border:1px solid var(--theme-longtail-d52799c982);background:var(--parchment-surface);font-size:13px">${error('headerName')}</label>` : ''}
      ${!needsCredential ? `<div>${_mcpServersTestAreaHtml()}</div>` : ''}` : `
      <label style="display:grid;gap:6px"><span class="sr-field-title">Command</span><input id="mcp-server-command" type="text" value="${_settingsEsc(form.command)}" placeholder="npx" oninput="mcpServersUpdateForm('command', this.value)" style="padding:9px 10px;border-radius:8px;border:1px solid var(--theme-longtail-d52799c982);background:var(--parchment-surface);font-size:13px">${error('command')}</label>
      <label style="display:grid;gap:6px"><span class="sr-field-title">Arguments</span><textarea id="mcp-server-args-json" oninput="mcpServersUpdateForm('argsJson', this.value)" rows="3" spellcheck="false" style="padding:9px 10px;border-radius:8px;border:1px solid var(--theme-longtail-d52799c982);background:var(--parchment-surface);font-size:12px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace">${_settingsEsc(form.argsJson || '[]')}</textarea>${error('args')}</label>
      <div style="grid-column:1 / -1;display:grid;gap:8px"><span class="sr-field-title">Environment variables</span>${_mcpServersEnvRowsHtml(error)}</div>
      <div>${_mcpServersTestAreaHtml()}</div>`}
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px">
      <button type="button" onclick="mcpServersCancelForm()" style="padding:8px 12px;border-radius:8px;border:1px solid var(--theme-longtail-0850e576b7);background:var(--theme-longtail-f02523258b);font-size:12px;font-weight:800;color:var(--theme-longtail-49fa2b9601);cursor:pointer">Cancel</button>
      <button type="submit" ${form.saving ? 'disabled' : ''} style="padding:8px 14px;border-radius:8px;border:1px solid var(--theme-longtail-e6bffc26fb);background:var(--theme-color-primary);color:var(--parchment-surface);font-size:12px;font-weight:800;cursor:pointer">${form.saving ? 'Saving...' : 'Save'}</button>
    </div>
  </form>`;
}

function _mcpServersClearFieldError(field) {
  const input = document.getElementById(`mcp-server-${field.replace(/[A-Z]/g, (match) => `-${match.toLowerCase()}`)}`);
  const errorNode = input?.closest('label')?.querySelector('[data-mcp-field-error="true"]');
  if (errorNode) errorNode.remove();
}

function _mcpServersRefreshVaultKeyOptions() {
  const select = document.getElementById('mcp-server-vault-key');
  if (!select) return;
  select.innerHTML = _mcpServersVaultKeyOptionsHtml();
  select.value = _mcpServersState.form?.vaultKey || '';
}

function _mcpServersRefreshTestArea() {
  const testArea = document.getElementById('mcp-server-test-area');
  if (!testArea) return;
  const html = _mcpServersTestAreaHtml();
  const wrapper = document.createElement('div');
  wrapper.innerHTML = html;
  const next = wrapper.firstElementChild;
  if (next) testArea.replaceWith(next);
}

async function mcpServersSettingsInit() {
  if (_mcpServersState.initialized) return;
  _mcpServersState.initialized = true;
  // #7611 — the extra read folders come from /config/settings, not the MCP
  // server list, so they are fetched alongside it.
  await Promise.all([mcpServersLoad(), mcpServersLoadVaultKeys(), mcpServersLoadReadFolders()]);
}

async function mcpServersLoad() {
  try {
    const res = await fetch('/api/settings/mcp-servers');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to load MCP servers.');
    _mcpServersState.servers = Array.isArray(data.servers) ? data.servers : [];
    if (_mcpServersState.servers.some(_mcpServersIsRunpod)) {
      await mcpServersLoadRunpodTools({ rerender: false });
    } else {
      _mcpServersState.runpod.tools = [];
      _mcpServersState.runpod.revision = '';
      _mcpServersState.runpod.error = '';
      _mcpServersState.runpod.errorStatus = 0;
    }
    rerenderSettingsContent({ preserveScroll: true });
  } catch (err) {
    _mcpServersState.banner = { type: 'error', text: err.message || 'Failed to load MCP servers.' };
    rerenderSettingsContent({ preserveScroll: true });
  }
}

async function mcpServersLoadRunpodTools(options = {}) {
  const state = _mcpServersState.runpod;
  if (!_mcpServersState.servers.some(_mcpServersIsRunpod)) return;
  state.loading = true;
  state.error = '';
  state.errorStatus = 0;
  if (options.rerender !== false) rerenderSettingsContent({ preserveScroll: true });
  try {
    const res = await fetch('/api/settings/mcp-servers/runpod/tools');
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const error = new Error(data?.message || 'RunPod tools could not be refreshed.');
      error.status = res.status;
      throw error;
    }
    const revision = res.headers.get('X-Orbit-Config-Revision');
    if (!Array.isArray(data) || typeof revision !== 'string' || !revision) {
      throw new Error('RunPod tools could not be refreshed because the settings response was incomplete.');
    }
    state.tools = data.filter((tool) => tool && typeof tool.name === 'string' && tool.name.length > 0);
    state.revision = revision;
  } catch (err) {
    state.tools = [];
    state.revision = '';
    state.errorStatus = Number(err?.status) || 0;
    state.error = state.errorStatus === 503
      ? 'RunPod tools could not be refreshed.'
      : (err?.message || 'RunPod tools could not be refreshed.');
  } finally {
    state.loading = false;
    if (options.rerender !== false) rerenderSettingsContent({ preserveScroll: true });
  }
}

function mcpServersToggleRunpodExpanded() {
  _mcpServersState.runpod.expanded = !_mcpServersState.runpod.expanded;
  rerenderSettingsContent({ preserveScroll: true });
}

async function mcpServersSetRunpodToolBlocked(name, blocked) {
  const state = _mcpServersState.runpod;
  const server = _mcpServersState.servers.find(_mcpServersIsRunpod);
  const tool = state.tools.find((item) => item.name === name);
  if (!server || server.enabled === false || !tool || state.busyTool || !state.revision) return;

  const current = _mcpRunpodConfiguredDisabledTools();
  const disabledTools = blocked
    ? (current.includes(name) ? current : [...current, name])
    : current.filter((configuredName) => configuredName !== name);
  const revision = state.revision;
  state.busyTool = name;
  state.notice = null;
  rerenderSettingsContent({ preserveScroll: true });

  try {
    const res = await fetch('/api/settings/mcp-servers/runpod/disabled-tools', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ disabledTools, revision }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409 && data?.error === 'revision_conflict') {
      state.busyTool = '';
      await mcpServersLoadRunpodTools({ rerender: false });
      state.notice = {
        type: 'error',
        text: `${data.message || 'RunPod tool policy changed. Refresh before saving.'} Your change was not saved.`,
      };
      rerenderSettingsContent({ preserveScroll: true });
      return;
    }
    if (!res.ok) throw new Error(data?.message || 'Failed to update RunPod tool policy.');

    const savedDisabledTools = Array.isArray(data.disabledTools) ? data.disabledTools : disabledTools;
    server.disabledTools = [...savedDisabledTools];
    state.busyTool = '';
    state.notice = { type: 'info', text: 'Tool policy saved. Start a new agent session to apply changes.' };
    await mcpServersLoadRunpodTools({ rerender: false });
  } catch (err) {
    state.busyTool = '';
    state.notice = { type: 'error', text: err?.message || 'Failed to update RunPod tool policy.' };
  }
  rerenderSettingsContent({ preserveScroll: true });
}

async function mcpServersLoadVaultKeys() {
  _mcpServersState.vaultLoading = true;
  _mcpServersState.vaultError = '';
  rerenderSettingsContent({ preserveScroll: true });
  try {
    const res = await fetch('/api/settings/mcp-servers/vault-keys');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Vault service is unreachable.');
    _mcpServersState.vaultKeys = Array.isArray(data.keys) ? data.keys : [];
    _mcpServersState.vaultLoaded = true;
  } catch (err) {
    _mcpServersState.vaultKeys = [];
    _mcpServersState.vaultLoaded = false;
    _mcpServersState.vaultError = err.message || 'Vault service is unreachable.';
  } finally {
    _mcpServersState.vaultLoading = false;
    rerenderSettingsContent({ preserveScroll: true });
  }
}

function mcpServersOpenForm(name) {
  const server = name ? _mcpServersState.servers.find((item) => item.name === name) : null;
  const envRows = Object.entries(server?.env || {}).map(([key, rawValue]) => {
    const match = String(rawValue || '').match(/^\{vault:([^}]+)\}$/);
    return match
      ? { key, value: '', vault: true, vaultKey: match[1] }
      : { key, value: String(rawValue || ''), vault: false, vaultKey: '' };
  });
  _mcpServersState.form = {
    originalName: server ? server.name : null,
    name: server ? server.name : '',
    type: server ? (server.type || 'http') : 'http',
    url: server ? server.url : '',
    authType: server ? (server.authType || 'none') : 'none',
    vaultKey: server ? (server.vaultKey || '') : '',
    headerName: server ? (server.headerName || '') : '',
    command: server ? (server.command || '') : '',
    argsJson: server ? JSON.stringify(Array.isArray(server.args) ? server.args : [], null, 2) : '[]',
    envRows,
    enabled: server ? server.enabled !== false : true,
    errors: {},
    saving: false,
    testBusy: false,
    testResult: null,
  };
  _mcpServersState.banner = '';
  rerenderSettingsContent({ preserveScroll: true });
}

function mcpServersCancelForm() {
  _mcpServersState.form = null;
  rerenderSettingsContent({ preserveScroll: true });
}

function mcpServersUpdateForm(field, value) {
  if (!_mcpServersState.form) return;
  _mcpServersState.form[field] = value;
  if (field === 'vaultKey' || field === 'command' || field === 'argsJson') {
    _mcpServersState.form.testResult = null;
  }
  if (field === 'type') {
    _mcpServersState.form.testResult = null;
    rerenderSettingsContent({ preserveScroll: true });
    return;
  }
  if (field === 'authType' && value === 'none') {
    _mcpServersState.form.vaultKey = '';
    _mcpServersState.form.headerName = '';
    _mcpServersState.form.testResult = null;
  }
  if (_mcpServersState.form.errors) delete _mcpServersState.form.errors[field];
  if (field === 'authType') {
    rerenderSettingsContent({ preserveScroll: true });
    return;
  }
  if (field === 'name') _mcpServersRefreshVaultKeyOptions();
  if (field === 'url' || field === 'vaultKey' || field === 'command') _mcpServersRefreshTestArea();
  _mcpServersClearFieldError(field);
}

function mcpServersAddEnvRow() {
  if (!_mcpServersState.form) return;
  _mcpServersState.form.envRows = [...(_mcpServersState.form.envRows || []), { key: '', value: '', vault: false, vaultKey: '' }];
  if (_mcpServersState.form.errors) delete _mcpServersState.form.errors.env;
  rerenderSettingsContent({ preserveScroll: true });
}

function mcpServersUpdateEnvRow(index, field, value) {
  if (!_mcpServersState.form || !Array.isArray(_mcpServersState.form.envRows)) return;
  const row = _mcpServersState.form.envRows[index];
  if (!row) return;
  row[field] = value;
  if (field === 'vault' && value) row.value = '';
  if (field === 'vault' && !value) row.vaultKey = '';
  _mcpServersState.form.testResult = null;
  if (_mcpServersState.form.errors) delete _mcpServersState.form.errors.env;
  if (field === 'vault') rerenderSettingsContent({ preserveScroll: true });
}

function mcpServersDeleteEnvRow(index) {
  if (!_mcpServersState.form || !Array.isArray(_mcpServersState.form.envRows)) return;
  _mcpServersState.form.envRows.splice(index, 1);
  _mcpServersState.form.testResult = null;
  rerenderSettingsContent({ preserveScroll: true });
}

async function mcpServersTestConnection() {
  const form = _mcpServersState.form;
  if (!form || form.testBusy) return;
  if (form.type === 'stdio') {
    if (!String(form.command || '').trim() || !_mcpServersValidateForm()) {
      rerenderSettingsContent({ preserveScroll: true });
      return;
    }
    const args = JSON.parse(form.argsJson || '[]');
    if (!confirm(`Execute command to test connection? This will run ${form.command} ${args.join(' ')} on the host machine.`)) return;
  } else if (!String(form.url || '').trim() || ((form.authType === 'bearer' || form.authType === 'header') && !String(form.vaultKey || '').trim())) {
    return;
  }
  form.testBusy = true;
  form.testResult = null;
  _mcpServersRefreshTestArea();
  try {
    const payload = form.type === 'stdio'
      ? { type: 'stdio', command: form.command, args: JSON.parse(form.argsJson || '[]'), env: _mcpServersEnvFromRows(form.envRows) }
      : {
          type: 'http',
          url: form.url,
          authType: form.authType,
          vaultKey: form.vaultKey,
          headerName: form.headerName,
        };
    const res = await fetch('/api/mcp-servers/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (form.type === 'stdio' && !data.ok) {
      if (data.error === 'command_not_found') form.testResult = { type: 'error', text: 'Command not found' };
      else if (data.error === 'access_denied') form.testResult = { type: 'error', text: 'Access denied' };
      else form.testResult = { type: 'error', text: data.message || 'Process terminated.' };
    } else if (data.ok) {
      const count = Number.isFinite(Number(data.toolCount)) ? Number(data.toolCount) : 0;
      form.testResult = { type: 'success', text: `✓ Connected — ${count} tools available` };
    } else if (data.error === 'auth_failed') {
      form.testResult = { type: 'error', text: '✗ Auth failed — try a different key' };
    } else if (data.error === 'timeout') {
      form.testResult = { type: 'error', text: '✗ Timed out' };
    } else {
      form.testResult = { type: 'error', text: '✗ Server unreachable' };
    }
  } catch {
    form.testResult = { type: 'error', text: '✗ Server unreachable' };
  } finally {
    form.testBusy = false;
    _mcpServersRefreshTestArea();
  }
}

function _mcpServersParseArgsJson(form, errors) {
  let args = [];
  try {
    args = JSON.parse(form.argsJson || '[]');
  } catch {
    errors.args = 'Arguments must be valid JSON.';
    return [];
  }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    errors.args = 'Arguments must be a JSON array of strings.';
    return [];
  }
  return args;
}

function _mcpServersEnvFromRows(rows) {
  const env = {};
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = String(row.key || '').trim();
    if (!key) continue;
    env[key] = row.vault ? `{vault:${String(row.vaultKey || '').trim()}}` : String(row.value || '');
  }
  return env;
}

function _mcpServersValidateForm() {
  const form = _mcpServersState.form;
  const errors = {};
  const name = String(form.name || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) errors.name = 'Use a lowercase slug.';
  if (_mcpServersState.servers.some((server) => server.name === name && server.name !== form.originalName)) errors.name = 'Duplicate name';
  if (form.type === 'stdio') {
    if (!/^[A-Za-z0-9._-]+$/.test(String(form.command || '').trim()) || String(form.command || '').includes('..')) errors.command = 'Use an allowed base command such as npx, docker, or node.';
    _mcpServersParseArgsJson(form, errors);
    const seenEnv = new Set();
    for (const row of Array.isArray(form.envRows) ? form.envRows : []) {
      const key = String(row.key || '').trim();
      if (!key) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) errors.env = 'Environment variable names must use letters, numbers, and underscores.';
      if (seenEnv.has(key)) errors.env = 'Environment variable names must be unique.';
      seenEnv.add(key);
      if (row.vault && !String(row.vaultKey || '').trim()) errors.env = 'Choose a Vault key for each Vault-backed variable.';
    }
    form.errors = errors;
    return Object.keys(errors).length === 0;
  }
  try {
    const parsed = new URL(String(form.url || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') errors.url = 'Invalid URL';
  } catch {
    errors.url = 'Invalid URL';
  }
  if ((form.authType === 'bearer' || form.authType === 'header') && !String(form.vaultKey || '').trim()) errors.vaultKey = 'Choose a stored credential.';
  if (form.authType === 'header' && !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(String(form.headerName || '').trim())) errors.headerName = 'Header name is invalid.';
  form.errors = errors;
  return Object.keys(errors).length === 0;
}

async function mcpServersSave(event) {
  event.preventDefault();
  const form = _mcpServersState.form;
  if (!form || !_mcpServersValidateForm()) {
    rerenderSettingsContent({ preserveScroll: true });
    return;
  }
  form.saving = true;
  rerenderSettingsContent({ preserveScroll: true });
  const payload = form.type === 'stdio'
    ? {
        name: form.name,
        type: 'stdio',
        command: form.command,
        args: JSON.parse(form.argsJson || '[]'),
        env: _mcpServersEnvFromRows(form.envRows),
        enabled: form.enabled !== false,
      }
    : {
        name: form.name,
        type: 'http',
        url: form.url,
        authType: form.authType,
        vaultKey: form.vaultKey,
        headerName: form.headerName,
        enabled: form.enabled !== false,
      };
  const method = form.originalName ? 'PUT' : 'POST';
  const url = form.originalName ? `/api/settings/mcp-servers/${encodeURIComponent(form.originalName)}` : '/api/settings/mcp-servers';
  try {
    const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to save MCP server.');
    _mcpServersState.servers = Array.isArray(data.servers) ? data.servers : [];
    _mcpServersState.form = null;
    _mcpServersState.banner = { type: 'success', text: form.originalName ? 'MCP server saved' : 'MCP server added' };
  } catch (err) {
    form.saving = false;
    _mcpServersState.banner = { type: 'error', text: err.message || 'Failed to save MCP server.' };
  }
  rerenderSettingsContent({ preserveScroll: true });
}

async function mcpServersToggleEnabled(name, checked) {
  const server = _mcpServersState.servers.find((item) => item.name === name);
  if (!server) return;

  const originalEnabled = server.enabled !== false;
  // Optimistic update
  server.enabled = checked;
  rerenderSettingsContent({ preserveScroll: true });

  const payload = {
    ...server,
    enabled: checked,
  };

  try {
    const res = await fetch(`/api/settings/mcp-servers/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to update MCP server state.');
    _mcpServersState.servers = Array.isArray(data.servers) ? data.servers : [];
  } catch (err) {
    // Revert on failure
    server.enabled = originalEnabled;
    _mcpServersState.banner = { type: 'error', text: err.message || 'Failed to update MCP server state.' };
  }
  rerenderSettingsContent({ preserveScroll: true });
}

async function mcpServersDelete(name) {
  const server = _mcpServersState.servers.find((item) => item.name === name);
  if (!server) return;
  if (!confirm(`Remove ${server.name}? This will disconnect it from all agents.`)) return;
  _mcpServersState.removing = { ...(_mcpServersState.removing || {}), [name]: true };
  rerenderSettingsContent({ preserveScroll: true });
  try {
    const res = await fetch(`/api/settings/mcp-servers/${encodeURIComponent(name)}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to remove MCP server.');
    _mcpServersState.banner = { type: 'success', text: 'Removed' };
    setTimeout(() => {
      _mcpServersState.servers = Array.isArray(data.servers) ? data.servers : [];
      delete _mcpServersState.removing[name];
      if (_settingsSubTab === 'mcp-servers') rerenderSettingsContent({ preserveScroll: true });
    }, 850);
  } catch (err) {
    delete _mcpServersState.removing[name];
    _mcpServersState.banner = { type: 'error', text: err.message || 'Failed to remove MCP server.' };
    rerenderSettingsContent({ preserveScroll: true });
  }
}

function _renderIntegrationsPanel(panel) {
  const data = _integrationsData;
  if (!data) return;
  // #6053 — mobile-build vault keys (Google Play / App Store Connect) used to be
  // filtered out here because the Mobile Builds tab owned them. That tab is gone,
  // so Integrations is now the only place they can be managed.
  const connected = data.connected || [];
  const available = data.available || [];
  const sectionIntro = `<div style="margin-bottom:20px">
    <h3 style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.05em;color:var(--theme-longtail-9257f784f9);margin-bottom:6px">AI chat connection (MCP)</h3>
    <p style="font-size:11px;color:var(--theme-longtail-569c1bcdfc);line-height:1.6;max-width:480px;margin:0">MCP URLs connect these services to Claude.ai, ChatGPT, or any AI chat that supports MCP. You'll need to enter your API key separately in the AI chat's connector settings.</p>
  </div>`;

  if (connected.length === 0 && available.length > 0) {
    panel.innerHTML = `
      ${sectionIntro}
      <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;padding:48px 24px;text-align:center;gap:16px">
        <span class="material-symbols-outlined" style="font-size:2.5rem;color:var(--theme-longtail-30e28e617d)">extension_off</span>
        <p style="font-size:14px;font-weight:600;color:var(--theme-longtail-535af5ab92);max-width:320px;line-height:1.5">
          No integrations connected yet. Add API keys in the Vault to see available MCP connections here.
        </p>
        <button onclick="openSidebarDrawer('vault')"
          style="display:flex;align-items:center;gap:6px;padding:8px 20px;border-radius:999px;background:var(--theme-color-primary);color:var(--parchment-surface);font-size:13px;font-weight:700;border:none;cursor:pointer">
          <span class="material-symbols-outlined" style="font-size:1rem">key</span> Open Vault
        </button>
      </div>`;
    return;
  }

  let html = sectionIntro;

  if (connected.length > 0) {
    html += `<div style="margin-bottom:24px">
      <h3 style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.05em;color:var(--theme-longtail-9257f784f9);margin-bottom:12px">Connected Services</h3>
      <div style="display:flex;flex-direction:column;gap:8px" id="integrations-connected">`;
    for (const svc of connected) html += _integrationRow(svc);
    html += `</div></div>`;
  }

  if (available.length > 0) {
    html += `<div style="margin-bottom:24px">
      <h3 style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.05em;color:var(--theme-longtail-9257f784f9);margin-bottom:12px">Available Services</h3>
      <div style="display:flex;flex-direction:column;gap:8px" id="integrations-available">`;
    for (const svc of available) html += _integrationRow(svc);
    html += `</div></div>`;
  }

  // The MCP explainer is rendered once, at the top of the panel (sectionIntro).
  // A second copy used to repeat verbatim below the service lists.
  panel.innerHTML = html;
}

function _integrationRow(svc) {
  const color = _integrationColors[svc.key] || (globalThis.orbitThemeColor?.('--theme-color-primary') ?? 'var(--theme-color-primary)');
  const letter = (svc.label || svc.key)[0].toUpperCase();

  let badge = '';
  if (svc.hasKey) {
    if (svc.mcpUrl) {
      badge = `<span style="display:inline-flex;align-items:center;gap:4px;font-size:10px;font-weight:700;color:var(--theme-longtail-885974aa56);background:var(--theme-longtail-76b82c9617);padding:2px 8px;border-radius:999px">MCP Available</span>
        <button onclick="_copyMcpUrl('${esc(svc.mcpUrl)}')" title="Copy MCP URL"
          style="display:inline-flex;align-items:center;gap:4px;padding:4px 10px;border-radius:999px;border:1px solid var(--theme-longtail-55c2aaea9f);background:none;cursor:pointer;font-size:11px;font-weight:700;color:var(--theme-color-primary)">
          <span class="material-symbols-outlined" style="font-size:0.85rem">content_copy</span> Copy MCP URL
        </button>`;
    } else if (svc.builtIn) {
      badge = `<span style="display:inline-flex;align-items:center;gap:4px;font-size:10px;font-weight:700;color:var(--theme-color-primary);background:var(--theme-longtail-98906d8060);padding:2px 8px;border-radius:999px">
        <span class="material-symbols-outlined" style="font-size:0.8rem">check_circle</span> Built-in Tools
      </span>`;
    }
  } else {
    if (svc.mcpUrl || svc.builtIn) {
      badge = `<span style="font-size:11px;color:var(--theme-longtail-9257f784f9);font-weight:600">Add key to connect</span>
        <button onclick="openVaultModal(null);setTimeout(()=>{const el=document.getElementById('vf-service');if(el)el.value='${esc(svc.key)}'},100)"
          style="display:inline-flex;align-items:center;gap:4px;padding:4px 10px;border-radius:999px;border:1px solid var(--theme-longtail-55c2aaea9f);background:none;cursor:pointer;font-size:11px;font-weight:700;color:var(--theme-color-primary)">
          <span class="material-symbols-outlined" style="font-size:0.85rem">add</span> Add Key
        </button>`;
    } else {
      badge = `<span style="font-size:11px;color:var(--theme-longtail-1414b55526);font-weight:600;font-style:italic">No MCP server yet</span>`;
    }
  }

  // Scope-split services report which scopes are active.
  let scopesHtml = '';
  if (svc.scopes) {
    const chip = (label, active) => `<span style="font-size:9px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;padding:1px 6px;border-radius:999px;${active ? 'color:var(--theme-longtail-885974aa56);background:var(--theme-longtail-b3011cfdd6)' : 'color:var(--theme-longtail-30e28e617d);background:var(--theme-longtail-66ca62bb34)'}">${label}</span>`;
    scopesHtml = `<div style="display:flex;gap:4px;margin-top:3px">${chip('read', !!svc.scopes.read)}${chip('write', !!svc.scopes.write)}${chip('send', !!svc.scopes.send)}</div>`;
  }

  return `<div data-integration-key="${esc(svc.key)}" style="display:flex;align-items:center;gap:12px;padding:10px 14px;border-radius:12px;border:1px solid var(--theme-longtail-cc8ce9ef60);background:var(--theme-longtail-2f59e7475d)">
    <div style="width:32px;height:32px;border-radius:8px;background:${color};display:flex;align-items:center;justify-content:center;color:var(--parchment-surface);font-size:14px;font-weight:800;flex-shrink:0">${letter}</div>
    <div style="flex:1;min-width:0">
      <div style="font-size:13px;font-weight:700;color:var(--theme-longtail-74388ac76f)">${esc(svc.label)}</div>
      <div style="font-size:11px;font-weight:600;color:var(--theme-longtail-569c1bcdfc)">${esc(svc.description || svc.category)}</div>
      ${scopesHtml}
    </div>
    <div style="display:flex;align-items:center;gap:8px;flex-shrink:0">${badge}</div>
  </div>`;
}

function _copyMcpUrl(url) {
  navigator.clipboard.writeText(url).then(() => {
    showToast("MCP URL copied — you'll need to enter your API key when connecting in Claude.ai", 'success');
  }).catch(() => {
    showToast('Failed to copy URL', 'error');
  });
}

async function _integrationsHandleVaultChanged() {
  try {
    const vaultResp = await fetch('/vault');
    const vaultList = vaultResp.ok ? await vaultResp.json() : null;
    if (Array.isArray(vaultList)) state.vaultSecrets = vaultList;
  } catch { /* ignore */ }

  _promptReviewApiKeyEditMode = false;
  if (_settingsSubTab === 'integrations' || _settingsSubTab === 'model-tiers-agents') {
    rerenderSettingsContent();
  }
  if (_settingsSubTab === 'integrations') integrationsSettingsInit();
}

// ── Captures settings ───────────────────────────────────────────────────────

const _capturesPersistedValues = new Map();
const _capturesSaveRevisions = new Map();
const _capturesSaveChains = new Map();
const _capturesSaveState = { pending: 0, status: 'idle', message: '', retry: null };

function _capturesSaveStatusHtml() {
  const failed = _capturesSaveState.status === 'failed';
  const message = _capturesSaveState.message || '';
  return `<div id="captures-save-status" role="status" aria-live="polite" aria-busy="${_capturesSaveState.pending > 0 ? 'true' : 'false'}" style="${message ? '' : 'display:none;'}font-size:12px;color:${failed ? 'var(--color-red)' : 'var(--color-text-muted)'}">
    ${_settingsEsc(message)}
    ${failed && _capturesSaveState.retry ? '<button type="button" class="mt-btn mt-btn-secondary" onclick="capturesRetrySave(this)" style="margin-left:8px">Retry</button>' : ''}
  </div>`;
}

function _capturesRenderSaveStatus() {
  const current = document.getElementById('captures-save-status');
  if (!current) return;
  const host = document.createElement('div');
  host.innerHTML = _capturesSaveStatusHtml();
  current.replaceWith(host.firstElementChild);
}

function _capturesSetSaveState(status, message, retry = null) {
  _capturesSaveState.status = status;
  _capturesSaveState.message = message;
  _capturesSaveState.retry = retry;
  _capturesRenderSaveStatus();
}

function capturesRetrySave(button) {
  const retry = _capturesSaveState.retry;
  if (!retry) return false;
  if (button) button.disabled = true;
  _capturesSaveState.retry = null;
  return retry();
}

function _capturesRememberPersisted(cfg) {
  const limit = cfg.storageLimitMB ?? cfg.storageLimit ?? 500;
  _capturesPersistedValues.set('storageLimitMB', limit);
  for (const source of ['desktop', 'clipboard', 'mobile']) {
    const retention = cfg.retention?.[source] || {};
    _capturesPersistedValues.set(`retention.${source}.enabled`, retention.enabled ?? false);
    _capturesPersistedValues.set(`retention.${source}.keepLast`, retention.keepLast ?? ({ desktop: 100, clipboard: 50, mobile: 200 })[source]);
  }
}

function _capturesApplyControl(control, field, value) {
  const target = control?.id ? document.getElementById(control.id) || control : control;
  if (!target) return;
  if (field === 'enabled') {
    if ('checked' in target) target.checked = !!value;
    target.classList?.toggle('on', !!value);
    target.setAttribute?.('aria-checked', value ? 'true' : 'false');
  } else {
    target.value = String(value);
  }
}

function _capturesQueueWrite(key, value, body, control, field, failureMessage) {
  const revision = (_capturesSaveRevisions.get(key) || 0) + 1;
  _capturesSaveRevisions.set(key, revision);
  _capturesSaveState.pending++;
  _capturesSetSaveState('saving', 'Saving capture settings…');

  const previous = _capturesSaveChains.get(key) || Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    const response = await fetch('/config/captures', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `${failureMessage} (HTTP ${response.status}).`);
    _capturesPersistedValues.set(key, value);
    if (_capturesSaveRevisions.get(key) === revision && field !== 'enabled') {
      const target = control?.id ? document.getElementById(control.id) || control : control;
      if (target) target.defaultValue = String(value);
    }
    return { ok: true, revision };
  }).catch((error) => {
    const isLatest = _capturesSaveRevisions.get(key) === revision;
    if (isLatest) {
      _capturesApplyControl(control, field, _capturesPersistedValues.get(key));
      const retry = () => {
        _capturesApplyControl(control, field, value);
        return _capturesQueueWrite(key, value, body, control, field, failureMessage);
      };
      _capturesSetSaveState('failed', `${error?.message || failureMessage} Try again.`, retry);
    }
    return { ok: false, revision, superseded: !isLatest, error: error?.message || failureMessage };
  }).finally(() => {
    _capturesSaveState.pending = Math.max(0, _capturesSaveState.pending - 1);
    if (_capturesSaveChains.get(key) === operation) _capturesSaveChains.delete(key);
    if (_capturesSaveState.pending > 0 && _capturesSaveState.status !== 'failed') {
      _capturesSetSaveState('saving', 'Saving capture settings…');
    } else if (_capturesSaveState.pending === 0 && _capturesSaveState.status === 'saving') {
      _capturesSetSaveState('saved', 'Capture settings saved.');
    } else {
      _capturesRenderSaveStatus();
    }
  });
  _capturesSaveChains.set(key, operation);
  return operation;
}

function renderCapturesSettings() {
  const bodyHtml = `<div id="captures-settings-panel" class="ms-tab" style="display:flex;flex-direction:column;gap:20px">
    ${_st2PageHeader("Captures")}
    ${_capturesSaveStatusHtml()}
    <section>
      ${_st2SectionLabel("Screenshots", true)}
      ${_st2RowGroup([
        _st2Row(
          "Loading capture settings",
          "Fetching screenshot preferences and storage usage.",
          `<span class="material-symbols-rounded spin" style="font-size:18px;color:var(--color-text-muted)" aria-hidden="true">progress_activity</span>`
        )
      ])}
    </section>
  </div>`;
  return bodyHtml;
}

async function capturesSettingsInit() {
  if (!document.getElementById('captures-settings-panel')) return;
  const request = _settingsResponseStart('captures', 'hydrate');
  try {
    const [storageRes, cfgRes] = await Promise.all([
      fetch('/api/captures/storage', request.signal ? { signal: request.signal } : undefined),
      fetch('/config/captures', request.signal ? { signal: request.signal } : undefined),
    ]);
    if (!storageRes.ok || !cfgRes.ok) throw new Error('Failed to load captures settings.');
    const storage = await storageRes.json();
    const cfg = await cfgRes.json();
    if (!_settingsResponseIsCurrent(request)) return;
    _capturesRememberPersisted(cfg);
    const panel = document.getElementById('captures-settings-panel');
    if (!panel) return;
    const dirtyControls = _settingsDirtyControlSnapshot(panel);
    _renderCapturesSettingsPanel(panel, storage, cfg);
    _settingsRestoreDirtyControlSnapshot(panel, dirtyControls);
  } catch {
    if (!_settingsResponseIsCurrent(request)) return;
    const panel = document.getElementById('captures-settings-panel');
    if (panel) panel.innerHTML = '<div style="padding:24px;color:var(--theme-longtail-9257f784f9);font-size:13px">Failed to load captures settings.</div>';
  } finally {
    _settingsResponseFinish(request);
  }
}

function _settingsDirtyControlSnapshot(root) {
  if (!root?.querySelectorAll) return [];
  return Array.from(root.querySelectorAll('input[id], select[id], textarea[id]')).flatMap((control) => {
    const dirty = control.type === 'checkbox' || control.type === 'radio'
      ? control.checked !== control.defaultChecked
      : control.value !== control.defaultValue;
    return dirty ? [{ id: control.id, value: control.value, checked: control.checked }] : [];
  });
}

function _settingsRestoreDirtyControlSnapshot(root, snapshot) {
  for (const item of snapshot || []) {
    const control = document.getElementById(item.id);
    if (!control || !root.contains(control)) continue;
    if (control.type === 'checkbox' || control.type === 'radio') control.checked = item.checked;
    else control.value = item.value;
  }
}

function _renderCapturesSettingsPanel(panel, storage, cfg) {
  const limitMB = cfg.storageLimitMB ?? cfg.storageLimit ?? 500;
  const ret     = cfg.retention || {};
  const pct     = storage?.percentUsed ?? 0;
  const used    = storage?.usedMB      ?? 0;
  const captureCount = storage?.totalCount ?? storage?.captureCount ?? storage?.capturesCount ?? storage?.count ?? 0;

  const statPill = (text, accent = false) => `<span style="display:inline-flex;align-items:center;min-height:22px;border-radius:999px;border:1px solid ${accent ? 'var(--color-amber-line)' : 'var(--color-border)'};background:${accent ? 'var(--color-amber-dim)' : 'var(--color-surface-muted)'};color:${accent ? 'var(--color-amber-hi)' : 'var(--color-text-muted)'};padding:2px 8px;font-size:11px;font-weight:850;white-space:nowrap">${_settingsEsc(text)}</span>`;
  const countLabel = `${captureCount} capture${captureCount === 1 ? '' : 's'}`;
  const sizeLabel = `${used} MB - ${pct}%`;
  const screenshotsNext = state.settings.receiveScreenshots !== false ? 'false' : 'true';

  const retentionRows = (key, label, defaultKeep) => {
    const r = ret[key] || {};
    const enabled  = r.enabled  ?? false;
    const keepLast = r.keepLast ?? defaultKeep;
    return [
      _st2ToggleRow(`captures-${key}-retention`, label, 'Delete older captures for this source after each new save.', {
        checked: enabled,
        onclick: `capturesToggleRetention('${key}',this);`,
        rerender: false,
      }),
      _st2Row(
        `${label} keep-last count`,
        'Maximum captures to keep for this source when retention is enabled.',
        `${_st2NumField(`captures-${key}-keep-last`, keepLast, {
          id: `captures-${key}-keep-last`,
          min: 1,
          max: 9999,
          width: '74px',
          label: `${label} keep last count`,
          onchange: `capturesSaveRetention('${key}','keepLast',Number(this.value),this)`,
        })}`
      )
    ].join('');
  };

  const storageBodyHtml = _st2RowGroup([
    _st2Row(
      'Storage usage',
      `${used} MB used of ${limitMB} MB (${pct}%).`,
      statPill(pct >= 80 ? 'Review storage' : 'Within limit', pct >= 80)
    ),
    _st2Row(
      'Storage limit',
      'Older captures beyond the limit are pruned after each save.',
      `${_st2NumField('captures-storage-limit', limitMB, {
        id: 'captures-storage-limit',
        min: 100,
        max: 100000,
        step: 100,
        width: '100px',
        label: 'Capture storage limit',
        onchange: 'capturesSaveLimit(Number(this.value),this)',
      })}<span style="font-size:12px;font-weight:800;color:var(--color-text-muted)">MB</span>`
    ),
    retentionRows('desktop',   'Desktop captures',   100),
    retentionRows('clipboard', 'Clipboard captures',  50),
    retentionRows('mobile',    'Mobile captures',    200),
  ]);

  panel.innerHTML = `${_st2PageHeader("Captures")}
  ${_capturesSaveStatusHtml()}
  <section>
    ${_st2SectionLabel("Screenshots", true)}
    ${_st2RowGroup([
      _st2ToggleRow('receiveScreenshots', 'Auto-capture screenshots', 'Allow mobile devices to upload screenshots to your desktop via the Orbit web app. Pairing remains in Settings - Mobile Setup.', {
        checked: state.settings.receiveScreenshots !== false,
        onclick: `settingsSetGeneralPreference('receiveScreenshots',${screenshotsNext})`,
      }),
    ])}
  </section>

  <section>
    ${_st2Disclose('captures-storage', 'Storage', storageBodyHtml, {
      open: _settingsSrDiscloseOpen('captures', 'storage'),
      summaryHtml: `${statPill(countLabel)}${statPill(sizeLabel, pct >= 80)}`,
    })}
  </section>`;
}

let _capturesSaveLimitTimer = null;
function capturesSaveLimit(mb, control) {
  clearTimeout(_capturesSaveLimitTimer);
  _capturesSaveLimitTimer = setTimeout(() => _capturesQueueWrite(
    'storageLimitMB',
    mb,
    { storageLimitMB: mb, storageLimit: mb },
    control,
    'storageLimitMB',
    'Failed to save the capture storage limit.',
  ), 400);
}

function capturesSaveRetention(source, field, value) {
  const control = arguments.length >= 4 ? arguments[3] : null;
  const key = `retention.${source}.${field}`;
  return _capturesQueueWrite(
    key,
    value,
    { retention: { [source]: { [field]: value } } },
    control,
    field,
    'Failed to save capture retention setting.',
  );
}

function capturesToggleRetention(source, control) {
  const ariaChecked = control?.getAttribute?.('aria-checked');
  const current = ariaChecked != null
    ? ariaChecked === 'true'
    : control?.classList?.contains?.('on') === true;
  const next = !current;
  _capturesApplyControl(control, 'enabled', next);
  return capturesSaveRetention(source, 'enabled', next, control);
}

// ── Developer ───────────────────────────────────────────────────────────────

const _apiUsagePanelState = new Map();
let _apiUsagePeakWindowsUtc = null;
let _apiUsagePeakWindowsLoadStarted = false;

function _apiUsagePanelGetState(id) {
  const key = String(id || 'api-usage-panel');
  if (!_apiUsagePanelState.has(key)) {
    _apiUsagePanelState.set(key, {
      endpoint: '/api/settings/api-usage',
      source: '',
      sublabel: '',
      showOffAllowlistBanner: false,
      range: '7d',
      loading: false,
      error: '',
      data: null,
      lastUpdated: null,
      request: null,
    });
  }
  return _apiUsagePanelState.get(key);
}

function _apiUsagePanelMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '$0.00';
  return n.toLocaleString(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

function _apiUsagePanelTokens(value) {
  return Math.max(0, Math.floor(Number(value) || 0)).toLocaleString();
}

function _apiUsagePanelEnsurePeakWindows(id) {
  if (_apiUsagePeakWindowsUtc || _apiUsagePeakWindowsLoadStarted) return;
  _apiUsagePeakWindowsLoadStarted = true;
  import('/peak-pricing.js')
    .then((mod) => {
      _apiUsagePeakWindowsUtc = Array.isArray(mod.PEAK_WINDOWS_UTC) ? mod.PEAK_WINDOWS_UTC : [];
      if (id && document.getElementById(id)) apiUsagePanelRender(id);
    })
    .catch(() => {
      _apiUsagePeakWindowsUtc = [];
      if (id && document.getElementById(id)) apiUsagePanelRender(id);
    });
}

function _apiUsagePanelLocalPeakWindowsText() {
  if (!_apiUsagePeakWindowsUtc) return 'Loading local peak windows...';
  const today = new Date();
  const formatter = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  const parseMinute = (value) => {
    const match = /^(\d{2}):(\d{2})$/.exec(String(value || ''));
    if (!match) return null;
    return { hour: Number(match[1]), minute: Number(match[2]) };
  };
  const localWindows = _apiUsagePeakWindowsUtc.map((windowUtc) => {
    if (!Array.isArray(windowUtc) || windowUtc.length < 2) return null;
    const start = parseMinute(windowUtc[0]);
    const end = parseMinute(windowUtc[1]);
    if (!start || !end) return null;
    const startDate = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), start.hour, start.minute));
    const endDate = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), end.hour, end.minute));
    return `${formatter.format(startDate)}-${formatter.format(endDate)}`;
  }).filter(Boolean);
  return localWindows.length ? localWindows.join(', ') : 'Unavailable';
}

function _apiUsagePanelHasDeepseek(data, rows) {
  const totals = data?.totals || {};
  if (Number(data?.deepseek_calls ?? totals.deepseek_calls) > 0) return true;
  return (Array.isArray(rows) ? rows : []).some((row) => String(row?.model || '').toLowerCase().includes('deepseek'));
}

function _apiUsagePanelPeakPricingHtml(id, data, rows) {
  const panelState = _apiUsagePanelGetState(id);
  const totals = data?.totals || {};
  const show = panelState.source === 'background' || (panelState.source === 'byok' && _apiUsagePanelHasDeepseek(data, rows));
  if (!show) return '';
  _apiUsagePanelEnsurePeakWindows(id);
  const inPeak = data?.deepseek_in_peak_now === true;
  const badgeStyle = inPeak
    ? 'border-color:var(--color-amber-line);background:var(--color-amber-dim);color:var(--color-amber-hi)'
    : 'border-color:var(--color-border);background:var(--color-surface);color:var(--color-text-muted)';
  const badgeText = inPeak ? 'IN PEAK NOW' : 'off-peak';
  const localWindows = _apiUsagePanelLocalPeakWindowsText();
  const totalCost = Number(totals.cost ?? totals.cost_usd ?? totals.estimated_cost_usd) || 0;
  const peakCost = Number(totals.peak_cost_usd ?? data?.peak_cost_usd) || 0;
  const peakLine = peakCost > 0
    ? `Peak-rate: ${_apiUsagePanelMoney(peakCost)} of ${_apiUsagePanelMoney(totalCost)}`
    : `Peak-rate: ${_apiUsagePanelMoney(0)}`;
  return `<div style="margin:10px 0 0;border:1px solid var(--color-border);border-radius:8px;background:var(--color-surface);padding:9px 10px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
    <div>
      <div style="font-size:11px;font-weight:900;color:var(--color-text-hi)">DeepSeek peak pricing</div>
      <div style="font-size:11px;color:var(--color-text-muted);margin-top:2px">${esc(localWindows)}</div>
      <div style="font-size:11px;color:var(--color-text-muted);margin-top:2px">${esc(peakLine)}</div>
    </div>
    <span style="border:1px solid;border-radius:999px;padding:4px 8px;font-size:10px;font-weight:900;letter-spacing:0.03em;${badgeStyle}">${esc(badgeText)}</span>
  </div>`;
}

function _apiUsagePanelCostHtml(row) {
  const billingSource = String(row?.billing_source || '').toLowerCase();
  const costHtml = _apiUsagePanelMoney(row?.cost ?? row?.cost_usd ?? row?.estimated_cost_usd);
  const actualCalls = Math.max(0, Number(row?.actual_cost_calls) || 0);
  const actual = Number(row?.actual_cost_usd);
  const imputed = Number(row?.imputed_usd);
  if (actualCalls > 0 && Number.isFinite(actual)) {
    return `<div style="display:flex;flex-direction:column;align-items:flex-end;gap:2px"><span>${_apiUsagePanelMoney(actual)} actual</span><span style="font-size:10px;font-weight:750;color:var(--color-text-muted)">projected ${costHtml}</span></div>`;
  }
  if ((billingSource === 'subscription' || billingSource === 'local') && Number.isFinite(imputed) && imputed >= 0) {
    const label = billingSource === 'local' ? 'local' : 'sub';
    return `<div style="display:flex;flex-direction:column;align-items:flex-end;gap:2px"><span>${_apiUsagePanelMoney(0)} · ${esc(label)}</span><span style="font-size:10px;font-weight:750;color:var(--color-text-muted)">≈ ${_apiUsagePanelMoney(imputed)} at API rates</span></div>`;
  }
  if (billingSource === 'subscription' || billingSource === 'local') {
    const label = billingSource === 'local' ? 'local' : 'sub';
    return `${_apiUsagePanelMoney(0)} · ${esc(label)}`;
  }
  return costHtml;
}

function renderApiUsagePanel(options = {}) {
  const id = String(options.id || 'api-usage-panel');
  const stateForPanel = _apiUsagePanelGetState(id);
  if (options.endpoint) stateForPanel.endpoint = String(options.endpoint);
  if (Object.prototype.hasOwnProperty.call(options, 'source')) stateForPanel.source = String(options.source || '');
  if (Object.prototype.hasOwnProperty.call(options, 'sublabel')) stateForPanel.sublabel = String(options.sublabel || '');
  if (Object.prototype.hasOwnProperty.call(options, 'showOffAllowlistBanner')) stateForPanel.showOffAllowlistBanner = options.showOffAllowlistBanner === true;
  const sublabel = stateForPanel.sublabel || 'API usage for this period.';
  const rangeBtn = (range, label) => `<button type="button" onclick="apiUsagePanelSetRange('${id}','${range}')"
    style="padding:5px 9px;border-radius:7px;border:1px solid ${stateForPanel.range === range ? 'var(--color-amber-line)' : 'var(--color-border)'};background:${stateForPanel.range === range ? 'var(--color-amber-dim)' : 'transparent'};color:${stateForPanel.range === range ? 'var(--color-amber-hi)' : 'var(--color-text-muted)'};font-size:11px;font-weight:800;cursor:pointer">${label}</button>`;
  return `<section class="api-usage-panel" id="${esc(id)}" data-api-usage-panel="${esc(id)}" data-api-usage-endpoint="${esc(stateForPanel.endpoint)}">
    <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px">
      <div style="min-width:220px;flex:1">
        <div class="sr-field-title" style="display:flex;align-items:center;gap:8px">
          <span class="material-symbols-rounded" aria-hidden="true" style="font-size:17px;color:var(--color-amber-hi)">query_stats</span>
          API Usage
        </div>
        <p class="sr-helper" style="margin:4px 0 0">${esc(sublabel)}</p>
      </div>
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        ${rangeBtn('1h', '1hr')}${rangeBtn('1d', '1d')}${rangeBtn('7d', '7d')}${rangeBtn('30d', '30d')}
        <button type="button" onclick="apiUsagePanelRefresh('${id}')" ${stateForPanel.loading ? 'disabled' : ''}
          style="display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:7px;border:1px solid var(--color-border);background:var(--color-surface);color:var(--color-text);font-size:11px;font-weight:800;cursor:pointer">
          <span class="material-symbols-rounded${stateForPanel.loading ? ' spin' : ''}" aria-hidden="true" style="font-size:15px">${stateForPanel.loading ? 'progress_activity' : 'refresh'}</span>
          Refresh
        </button>
      </div>
    </div>
    <div id="${esc(id)}-body">${_apiUsagePanelBodyHtml(id)}</div>
  </section>`;
}

function _apiUsagePanelBodyHtml(id) {
  const panelState = _apiUsagePanelGetState(id);
  if (panelState.loading && !panelState.data) {
    return `<div class="sr-card sr-card-pad" style="min-height:130px;display:flex;align-items:center;gap:8px;color:var(--color-text-muted);font-size:12px;font-weight:800">
      <span class="material-symbols-rounded spin" aria-hidden="true" style="font-size:16px">progress_activity</span> Loading API usage
    </div>`;
  }
  if (panelState.error) {
    return `<div class="sr-card sr-card-pad" style="border-color:color-mix(in srgb, var(--color-red) 28%, transparent);background:color-mix(in srgb, var(--color-red) 7%, var(--color-surface));color:var(--color-red)">
      <div style="font-size:13px;font-weight:900;margin-bottom:4px">Could not load API usage</div>
      <p style="font-size:12px;line-height:1.5;margin:0 0 10px">${esc(panelState.error)}</p>
      <button type="button" onclick="apiUsagePanelRefresh('${esc(id)}')" style="font-size:11px;font-weight:800;border:1px solid currentColor;border-radius:7px;background:transparent;color:inherit;padding:5px 10px;cursor:pointer">Retry</button>
    </div>`;
  }
  const data = panelState.data || {};
  const totals = data.totals || {};
  const rows = Array.isArray(data.by_call_type_model) ? data.by_call_type_model : [];
  const providerRows = Array.isArray(data.byProvider) ? data.byProvider : [];
  const showDeepseekPeakFields = panelState.source === 'background' || (panelState.source === 'byok' && _apiUsagePanelHasDeepseek(data, rows));
  const peakPricingHtml = _apiUsagePanelPeakPricingHtml(id, data, rows);
  const showOffAllowlistBanner = panelState.showOffAllowlistBanner === true;
  const offAllowlistHits = Math.max(0, Math.floor(Number(data.off_allowlist_sivants_billed ?? totals.off_allowlist_sivants_billed) || 0));
  const allowlistHtml = !showOffAllowlistBanner
    ? ''
    : offAllowlistHits > 0
      ? `<div style="margin:12px 0 0;border:1px solid color-mix(in srgb, var(--color-red) 32%, transparent);border-radius:8px;background:color-mix(in srgb, var(--color-red) 8%, var(--color-surface));color:var(--color-red);padding:9px 10px;font-size:12px;font-weight:850">
        Off-allowlist Sivants-billed hits: ${_apiUsagePanelTokens(offAllowlistHits)}
      </div>`
      : `<p class="sr-helper" style="margin:8px 0 0;font-size:11px">Off-allowlist Sivants-billed hits: 0</p>`;
  const hasSubscriptionRows = rows.some((row) => ['subscription', 'local'].includes(String(row?.billing_source || '').toLowerCase()));
  const subscriptionExplainerHtml = hasSubscriptionRows
    ? `<p class="sr-helper" style="margin:8px 0 0;font-size:11px">Subscription traffic is covered by your plan; the ≈ figure is never added to totals.</p>`
    : '';
  const hasUsage = Number(totals.calls) > 0;
  if (!hasUsage) {
    return `<div class="sr-card sr-card-pad">
      ${_apiUsagePanelTotalsHtml(totals, showDeepseekPeakFields)}
      ${peakPricingHtml}
      ${allowlistHtml}
      ${subscriptionExplainerHtml}
      <div style="margin-top:12px;border:1px solid var(--color-border);border-radius:8px;background:var(--color-surface);padding:18px;text-align:center;color:var(--color-text-muted);font-size:12px;font-weight:700">No API usage recorded for this period.</div>
    </div>`;
  }
  const providerHtml = `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin:12px 0">
    ${providerRows.map((row) => `<div style="border:1px solid var(--color-border);border-radius:8px;background:var(--color-surface);padding:9px">
      <div style="font-size:10px;font-weight:900;text-transform:uppercase;color:var(--color-text-muted)">${esc(row.provider || 'unknown')}</div>
      <div style="font-size:14px;font-weight:900;color:var(--color-text-hi)">${_apiUsagePanelCostHtml(row)}</div>
      <div style="font-size:11px;color:var(--color-text-muted)">${_apiUsagePanelTokens(row.tokens ?? row.total_tokens)} tokens</div>
    </div>`).join('')}
  </div>`;
  const showAgentColumn = rows.some((row) => row && row.agent);
  const tableHtml = `<div style="overflow-x:auto;border:1px solid var(--color-border);border-radius:8px;background:var(--color-surface)">
    <table style="width:100%;border-collapse:collapse;font-size:12px;color:var(--color-text)">
      <thead><tr style="text-align:left;color:var(--color-text-muted);font-size:10px;text-transform:uppercase">
        <th style="padding:8px 10px;border-bottom:1px solid var(--color-border)">call_type</th>
        ${showAgentColumn ? '<th style="padding:8px 10px;border-bottom:1px solid var(--color-border)">Agent</th>' : ''}
        <th style="padding:8px 10px;border-bottom:1px solid var(--color-border)">Model</th>
        <th style="padding:8px 10px;border-bottom:1px solid var(--color-border);text-align:right">Tokens</th>
        <th style="padding:8px 10px;border-bottom:1px solid var(--color-border);text-align:right">Actual / projected</th>
      </tr></thead>
      <tbody>${rows.map((row) => `<tr>
        <td style="padding:8px 10px;border-bottom:1px solid var(--color-border);font-family:ui-monospace,monospace;font-weight:800">${esc(row.call_type || 'other')}</td>
        ${showAgentColumn ? `<td style="padding:8px 10px;border-bottom:1px solid var(--color-border);font-family:ui-monospace,monospace">${esc(row.agent || 'unknown')}</td>` : ''}
        <td style="padding:8px 10px;border-bottom:1px solid var(--color-border);font-family:ui-monospace,monospace">${esc(row.model || 'unknown')}</td>
        <td style="padding:8px 10px;border-bottom:1px solid var(--color-border);text-align:right">${_apiUsagePanelTokens(row.tokens ?? row.total_tokens)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid var(--color-border);text-align:right;font-weight:900">${_apiUsagePanelCostHtml(row)}</td>
      </tr>`).join('')}</tbody>
    </table>
  </div>`;
  const updated = panelState.lastUpdated ? new Date(panelState.lastUpdated).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  return `<div class="sr-card sr-card-pad">
    ${_apiUsagePanelTotalsHtml(totals, showDeepseekPeakFields)}
    ${peakPricingHtml}
    ${allowlistHtml}
    ${subscriptionExplainerHtml}
    ${providerHtml}
    ${tableHtml}
    <p class="sr-helper" style="margin:10px 0 0;font-size:11px">Last updated: ${esc(updated || 'Never')}</p>
  </div>`;
}

function _apiUsagePanelTotalsHtml(totals, showPeakSpend = true) {
  const totalCost = Number(totals.cost ?? totals.cost_usd ?? totals.estimated_cost_usd) || 0;
  const actualCost = Number(totals.actual_cost_usd);
  const actualCalls = Math.max(0, Number(totals.actual_cost_calls) || 0);
  const peakCost = Number(totals.peak_cost_usd) || 0;
  const peakLabel = peakCost > 0
    ? `Peak-rate: ${_apiUsagePanelMoney(peakCost)} of ${_apiUsagePanelMoney(totalCost)}`
    : `Peak-rate: ${_apiUsagePanelMoney(0)}`;
  return `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px">
    <div><div style="font-size:10px;font-weight:900;text-transform:uppercase;color:var(--color-text-muted)">Rate-card estimate</div><div style="font-size:22px;font-weight:950;color:var(--color-text-hi)">${_apiUsagePanelMoney(totalCost)}</div></div>
    <div><div style="font-size:10px;font-weight:900;text-transform:uppercase;color:var(--color-text-muted)">Provider-reported actual</div><div style="font-size:22px;font-weight:950;color:var(--color-text-hi)">${actualCalls > 0 && Number.isFinite(actualCost) ? _apiUsagePanelMoney(actualCost) : '—'}</div></div>
    <div><div style="font-size:10px;font-weight:900;text-transform:uppercase;color:var(--color-text-muted)">Total tokens</div><div style="font-size:22px;font-weight:950;color:var(--color-text-hi)">${_apiUsagePanelTokens(totals.tokens || totals.total_tokens)}</div></div>
    ${showPeakSpend ? `<div><div style="font-size:10px;font-weight:900;text-transform:uppercase;color:var(--color-text-muted)">DeepSeek peak spend</div><div style="font-size:13px;font-weight:900;color:var(--color-text-hi);margin-top:6px">${esc(peakLabel)}</div></div>` : ''}
  </div>`;
}

function apiUsagePanelRender(id) {
  const root = document.getElementById(id);
  if (!root) return;
  const endpoint = root.getAttribute('data-api-usage-endpoint') || '/api/settings/api-usage';
  const panelState = _apiUsagePanelGetState(id);
  panelState.endpoint = endpoint;
  root.outerHTML = renderApiUsagePanel({
    id,
    endpoint,
    source: panelState.source,
    sublabel: panelState.sublabel,
    showOffAllowlistBanner: panelState.showOffAllowlistBanner,
  });
}

function apiUsagePanelSetRange(id, range) {
  const panelState = _apiUsagePanelGetState(id);
  panelState.range = ['1h', '1d', '7d', '30d'].includes(range) ? range : '7d';
  return apiUsagePanelRefresh(id);
}

async function apiUsagePanelRefresh(id) {
  const panelState = _apiUsagePanelGetState(id);
  const request = _settingsResponseStart('developer', `api-usage:${id}`);
  panelState.request = request;
  panelState.loading = true;
  panelState.error = '';
  apiUsagePanelRender(id);
  try {
    const range = panelState.range || '7d';
    const params = new URLSearchParams();
    if (range === '1h') params.set('range', '1h');
    else params.set('days', String(parseInt(range, 10) || 7));
    if (panelState.source) params.set('source', panelState.source);
    const resp = await fetch(`${panelState.endpoint}?${params.toString()}`, { cache: 'no-store', ...(request.signal ? { signal: request.signal } : {}) });
    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(payload.error || payload.message || `Request failed with status ${resp.status}`);
    }
    if (!_settingsResponseIsCurrent(request)) return false;
    panelState.data = payload;
    panelState.lastUpdated = new Date().toISOString();
    return true;
  } catch (err) {
    if (!_settingsResponseIsCurrent(request)) return false;
    panelState.error = userSafeErrorMessage(err) || 'API usage is unavailable right now.';
    return false;
  } finally {
    if (panelState.request === request) {
      const shouldPaint = _settingsResponseIsCurrent(request);
      panelState.loading = false;
      _settingsResponseFinish(request);
      if (shouldPaint) apiUsagePanelRender(id);
    }
  }
}

function apiUsagePanelInit(id, options = {}) {
  const panelState = _apiUsagePanelGetState(id);
  if (options.endpoint) panelState.endpoint = String(options.endpoint);
  if (Object.prototype.hasOwnProperty.call(options, 'source')) panelState.source = String(options.source || '');
  if (Object.prototype.hasOwnProperty.call(options, 'sublabel')) panelState.sublabel = String(options.sublabel || '');
  if (Object.prototype.hasOwnProperty.call(options, 'showOffAllowlistBanner')) panelState.showOffAllowlistBanner = options.showOffAllowlistBanner === true;
  const activeRequest = panelState.request && _settingsResponseIsCurrent(panelState.request, { requireActiveTab: false });
  if (!panelState.data && (!panelState.loading || !activeRequest)) return apiUsagePanelRefresh(id);
}

// CLI providers (Claude / Codex / Antigravity / Custom OpenAI-compatible).
// Rendered on the Setup page (moved out of Developer, where it was wrongly
// gated behind the "may break things" warning). Status chips are hydrated by
// settingsFetchAgentStatus(), called from setupSettingsInit().
function renderCliProvidersSection() {
  const s = state.settings;
  const authApiKey = (s.claudeAuthMode || 'subscription') === 'api_key';
  const authMode = authApiKey ? 'API key' : 'Subscription';
  const pathLabel = s.claudePath ? 'custom path' : 'auto-detected';
  const statPill = (label, accent = false) => `<span class="sr-chip${accent ? ' mt-chip-amber' : ''}">${_settingsEsc(label)}</span>`;

  const claudeAuthWarning = authApiKey
    ? `<div style="padding:12px 0 0">${_st2Banner('Warning', 'Using an API key bills directly to your account. This bypasses your existing subscription quota.', { tone: 'warning' })}</div>`
    : '';
  const claudeBodyHtml = `${claudeAuthWarning}${_st2RowGroup([
    _st2ToggleRow('claudeAuthMode', 'Claude API key auth', "Off uses Claude Code's subscription OAuth login. On uses ANTHROPIC_API_KEY from the vault.", {
      checked: authApiKey,
      onclick: `settingsSetClaudeAuthMode('${authApiKey ? 'subscription' : 'api_key'}');if(typeof rerenderSettingsContent==='function')rerenderSettingsContent({preserveScroll:true});`,
    }),
    _st2Row(
      'Claude Code path override',
      state._detectedClaudePath ? `Current: ${state._detectedClaudePath}` : 'If set, uses this path instead of auto-detection when spawning Code.',
      `<input type="text" id="settings-claude-path" placeholder="Auto-detected" value="${esc(s.claudePath || '')}"
        onchange="state.settings.claudePath=this.value.trim(); saveSettingsDebounced();"
        class="sr-input sr-mono" style="max-width:320px">`
    ),
  ])}`;
  const codexBodyHtml = `<div id="dev-codex-status" class="sr-field">
    <div class="sr-field-title">Codex status</div>
    <p class="sr-helper">Checking...</p>
  </div>`;
  const agyBodyHtml = `<div id="dev-agy-status" class="sr-field">
    <div class="sr-field-title">Antigravity status</div>
    <p class="sr-helper">Checking...</p>
  </div>`;

  return `<section class="sr-section">
      ${_st2SectionLabel("CLI providers", true)}
      <div style="display:flex;flex-direction:column;gap:8px">
        ${_st2Disclose("dev-claude", "Claude", claudeBodyHtml, {
          summaryHtml: `${statPill(authMode, true)}${statPill(pathLabel)}`,
        })}
        ${_st2Disclose("dev-codex", "Codex", codexBodyHtml, {
          summaryHtml: `<span class="sr-chip" id="dev-codex-chip">Checking...</span>`,
        })}
        ${_st2Disclose("dev-agy", "Antigravity", agyBodyHtml, {
          summaryHtml: `<span class="sr-chip" id="dev-agy-chip">Checking...</span>`,
        })}
        ${renderDcgProtectionDisclosure()}
      </div>
    </section>`;
}

function renderDcgProtectionDisclosure() {
  const bodyHtml = `<div style="display:flex;flex-direction:column;gap:10px">
    <p id="dcg-settings-summary" class="sr-helper" style="margin:0">Checking installed protection and coding-agent hooks…</p>
    <div id="dcg-settings-agents" style="display:flex;flex-wrap:wrap;gap:6px"></div>
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
      <button id="dcg-settings-install" type="button" onclick="settingsDcgInstall()" class="sr-btn sr-btn-primary">Install or repair protection</button>
      <button id="dcg-settings-refresh" type="button" onclick="settingsDcgRefresh()" class="sr-btn">Refresh status</button>
    </div>
    <p id="dcg-settings-result" class="sr-helper" role="status" aria-live="polite" style="margin:0"></p>
  </div>`;
  return _st2Disclose("setup-dcg-protection", "Destructive command protection", bodyHtml, {
    summaryHtml: '<span id="dcg-settings-chip" class="sr-chip">Checking…</span>',
    onToggle: "if(this.open)settingsDcgRefresh()",
  });
}

function renderDeveloperSettings() {
  const s = state.settings;
  const remoteDebuggingView = _settingsRemoteDebuggingView();
  const debugLabel = remoteDebuggingView.label;
  const apiUsage = (window.state && window.state.apiUsage) || {};
  const apiTotals = apiUsage.totals || apiUsage.total || apiUsage;
  const money = (v) => Number(v || 0).toLocaleString(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const statPill = (label, accent = false) => `<span class="sr-chip${accent ? ' mt-chip-amber' : ''}">${_settingsEsc(label)}</span>`;
  const apiUsagePill = statPill(`${money(apiTotals.cost ?? apiTotals.cost_usd)} · 1d`, true);

  const remoteDebugBodyHtml = _st2RowGroup([
    _st2ToggleRow('devtoolsRemoteDebugging', 'Remote Debugging', `Enables local Chrome DevTools Protocol access so the dashboard can be inspected during development. Requires restart to take effect. ${remoteDebuggingView.status}`, {
      checked: remoteDebuggingView.enabled,
      onclick: `settingsSetRemoteDebugging(${remoteDebuggingView.enabled ? 'false' : 'true'});if(typeof rerenderSettingsContent==='function')rerenderSettingsContent({preserveScroll:true});`,
    }),
    _st2Row('Security', 'Any local process on this machine can connect without authentication and read vault secrets from memory. Only enable during active development.', '', { helperStyle: ';color:var(--color-yellow);font-weight:700' }),
  ]);
  const logsBodyHtml = `<div style="display:flex;flex-direction:column;gap:8px">
    <div style="display:flex;justify-content:flex-end;align-items:center">
      <button type="button" onclick="settingsLogsCopy()"
        style="font-size:11px;padding:4px 10px;border-radius:7px;border:1px solid var(--color-border);background:var(--color-surface);cursor:pointer;color:var(--color-text);font-weight:800">
        Copy
      </button>
    </div>
    <pre id="dev-log-body" style="margin:0;font-family:ui-monospace,monospace;font-size:11px;line-height:1.7;color:var(--theme-longtail-175a54c1ef);background:var(--theme-longtail-9ad33e8e73);border-radius:8px;padding:10px 12px;max-height:180px;overflow:auto;white-space:pre-wrap;word-break:break-word">Loading...</pre>
  </div>`;
  const pressureGaugePanels = {
    system: `${_st2SectionLabel('Orbit')}
      <div id="system-pressure-settings-disabled" class="st2-row-group" style="padding:12px 14px;font-size:12px;color:var(--color-text-muted)">
        Monitoring is off. Orbit does not poll the pressure endpoint until you enable it.
      </div>
      <div id="system-pressure-settings-details" class="st2-row-group" style="display:none;padding:12px 14px;gap:10px">
        <div style="display:grid;grid-template-columns:minmax(110px,auto) 1fr;gap:7px 14px;font-size:12px">
          <span style="color:var(--color-text-muted)">Current load</span><strong id="system-pressure-settings-level">Collecting…</strong>
          <span style="color:var(--color-text-muted)">Dominant factor</span><strong id="system-pressure-settings-dominant">—</strong>
          <span style="color:var(--color-text-muted)">Heap vs ceiling</span><span id="system-pressure-settings-heap">—</span>
          <span style="color:var(--color-text-muted)">Event loop</span><span id="system-pressure-settings-loop">—</span>
          <span id="system-pressure-settings-offenders-label" style="display:none;color:var(--color-text-muted)">Top offenders</span><span id="system-pressure-settings-offenders" style="display:none">—</span>
          <span style="color:var(--color-text-muted)">Reconcile backlog</span><span id="system-pressure-settings-backlog">—</span>
          <span style="color:var(--color-text-muted)">Queue database</span><span id="system-pressure-settings-queue-storage">Collecting…</span>
          <span style="color:var(--color-text-muted)">Largest tables</span><span id="system-pressure-settings-queue-tables">—</span>
        </div>
        <div>
          <div style="margin-bottom:6px;font-size:11px;font-weight:800;color:var(--color-text-muted);text-transform:uppercase;letter-spacing:.06em">Recent history</div>
          <div id="system-pressure-settings-history" aria-label="Recent system-pressure history" style="display:flex;align-items:flex-end;gap:3px;height:52px;padding:5px 0;border-bottom:1px solid var(--color-border)"></div>
        </div>
        <div id="system-pressure-settings-advice-wrap" style="display:none;margin-top:2px;padding:8px 10px;border-radius:8px;background:var(--theme-longtail-c5974b790b);border:1px solid var(--theme-longtail-283da70f7a)">
          <div style="font-size:11px;font-weight:800;color:var(--color-text-muted);text-transform:uppercase;letter-spacing:.06em">What to do</div>
          <div id="system-pressure-settings-advice" style="margin-top:4px;font-size:12px;line-height:1.5;color:var(--color-text)">—</div>
        </div>
      </div>`,
    machine: `${_st2SectionLabel('Host')}
      <div id="machine-pressure-settings-disabled" class="st2-row-group" style="padding:12px 14px;font-size:12px;color:var(--color-text-muted)">
        Monitoring is off. Orbit does not sample host metrics or poll the machine-pressure endpoint until you enable it.
      </div>
      <div id="machine-pressure-settings-details" class="st2-row-group" style="display:none;padding:12px 14px;gap:10px">
        <div style="display:grid;grid-template-columns:minmax(110px,auto) 1fr;gap:7px 14px;font-size:12px">
          <span style="color:var(--color-text-muted)">Current level</span><strong id="machine-pressure-settings-level">Collecting…</strong>
          <span style="color:var(--color-text-muted)">Dominant factor</span><strong id="machine-pressure-settings-dominant">—</strong>
          <span style="color:var(--color-text-muted)">RAM used</span><span id="machine-pressure-settings-ram">—</span>
          <span style="color:var(--color-text-muted)">Sustained CPU</span><span id="machine-pressure-settings-cpu">—</span>
          <span style="color:var(--color-text-muted)">Uptime</span><span id="machine-pressure-settings-uptime">—</span>
          <span style="color:var(--color-text-muted)">Spawn latency</span><span id="machine-pressure-settings-spawn-latency">—</span>
          <span style="color:var(--color-text-muted)">Commit charge</span><span id="machine-pressure-settings-commit-charge">—</span>
          <span style="color:var(--color-text-muted)">Paged pool</span><span id="machine-pressure-settings-paged-pool">—</span>
        </div>
        <div>
          <div style="margin-bottom:6px;font-size:11px;font-weight:800;color:var(--color-text-muted);text-transform:uppercase;letter-spacing:.06em">Recent history</div>
          <div id="machine-pressure-settings-history" aria-label="Recent machine-pressure history" style="display:flex;align-items:flex-end;gap:3px;height:52px;padding:5px 0;border-bottom:1px solid var(--color-border)"></div>
        </div>
        <div id="machine-pressure-settings-advice-wrap" style="display:none;margin-top:2px;padding:8px 10px;border-radius:8px;background:var(--theme-longtail-427f32250a);border:1px solid var(--theme-longtail-9a730abad5)">
          <div style="font-size:11px;font-weight:800;color:var(--color-text-muted);text-transform:uppercase;letter-spacing:.06em">What to do</div>
          <div id="machine-pressure-settings-advice" style="margin-top:4px;font-size:12px;line-height:1.5;color:var(--color-text)">—</div>
        </div>
      </div>`,
  };
  const pressureGaugePanelsHtml = orbitPressureGaugeOrder()
    .map((key) => pressureGaugePanels[key])
    .filter(Boolean)
    .join('');
  const bodyHtml = `<div class="sr-tab custom-scrollbar" style="display:flex;flex-direction:column;gap:24px;flex:1;min-height:0;overflow-y:auto">
    <style>
      .st2-machine-health-content { display: grid; gap: 6px; font-size: 12px; color: var(--color-text); }
      .st2-machine-health-content .mh-message, .st2-machine-health-content .mh-detail { color: var(--color-text-muted); line-height: 1.5; }
      .st2-machine-health-content .mh-verdict { font-size: 13px; font-weight: 800; }
      .st2-machine-health-content .mh-issue { font-size: 12px; font-weight: 700; }
      .st2-machine-health-content .mh-severity-0 { color: var(--color-green); }
      .st2-machine-health-content .mh-severity-1 { color: var(--color-amber-hi); }
      .st2-machine-health-content .mh-severity-2, .st2-machine-health-content .mh-severity-3 { color: var(--color-red); }
      .st2-machine-health-content .mh-bar { display: grid; grid-template-columns: minmax(110px, auto) minmax(60px, 1fr) 40px minmax(80px, 1fr); align-items: center; gap: 10px; }
      .st2-machine-health-content .mh-label { color: var(--color-text-muted); font-weight: 800; }
      .st2-machine-health-content .mh-track { height: 8px; border-radius: 999px; background: var(--color-border); overflow: hidden; }
      .st2-machine-health-content .mh-fill { height: 100%; border-radius: inherit; background: var(--color-amber); transition: width 240ms; }
      .st2-machine-health-content .mh-fill-hot { background: var(--color-red); }
      .st2-machine-health-content .mh-percent, .st2-machine-health-content .mh-value { text-align: right; font-variant-numeric: tabular-nums; font-weight: 700; }
      .st2-machine-health-content .mh-label, .st2-machine-health-content .mh-user, .st2-machine-health-content .mh-name { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .st2-machine-health-content .mh-user { color: var(--color-text-muted); }
      .st2-machine-health-content .mh-heading { margin-top: 8px; font-size: 11px; font-weight: 800; color: var(--color-text-muted); text-transform: uppercase; letter-spacing: .06em; }
      .st2-machine-health-content .mh-app, .st2-machine-health-content .mh-drive { display: flex; justify-content: space-between; gap: 12px; padding: 2px 0; }
      .st2-machine-health-content .mh-low { color: var(--color-red); font-weight: 700; }
      .st2-machine-health-content .mh-status { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--color-border); font-size: 11px; font-weight: 700; }
      .st2-machine-health-content .mh-status-ok { color: var(--color-green); }
      .st2-machine-health-content .mh-status-warn { color: var(--color-amber-hi); }
      .st2-machine-health-content .mh-status-error { color: var(--color-red); }
      .st2-machine-health-content .mh-status-muted { color: var(--color-text-muted); }
      .st2-machine-health-content .mh-retry { flex-shrink: 0; border: 1px solid var(--color-border); border-radius: 7px; background: var(--color-surface); color: var(--color-text); padding: 4px 10px; font-size: 11px; font-weight: 800; cursor: pointer; }
      .sr-chip-error {
        color: var(--color-red);
        background: color-mix(in srgb, var(--color-red) 10%, transparent);
        border-color: color-mix(in srgb, var(--color-red) 22%, transparent);
      }
    </style>
    ${_st2PageHeader("Developer")}
    ${_st2Banner("Advanced", "These settings require technical knowledge and may break things.", { tone: "danger" })}

    <section class="sr-section">
      ${_st2SectionLabel("Debugging", true)}
      <div style="display:flex;flex-direction:column;gap:8px">
        ${_st2Disclose("dev-remote-debug", "Remote debugging", remoteDebugBodyHtml, {
          summaryHtml: statPill(debugLabel, !!s.devtoolsRemoteDebugging),
        })}
        ${_st2Disclose("dev-logs", "Orbit logs", logsBodyHtml, {
          onToggle: "if(this.open)settingsLogsStartPoll();else settingsLogsStopPoll()",
        })}
        ${_st2Disclose("dev-api-usage", "API usage", _st2ApiUsagePanel(), {
          summaryHtml: apiUsagePill,
          onToggle: "settingsApiUsageToggleOpen(this);",
        })}
      </div>
    </section>

    ${_optimizationProxySettingsSection()}

    <section class="sr-section" id="system-pressure-settings">
      ${_st2SectionLabel("System monitoring", true)}
      ${_st2RowGroup([
        _st2ToggleRow('systemPressureIndicator', 'System pressure indicator', 'Shows a compact load meter above Quota. Heap use versus the real V8 ceiling is the headline signal; event-loop delay and reconcile backlog provide supporting context. Red remains a warning only and never reduces parallelism.', {
          checked: s.systemPressureIndicator === true,
          onclick: `state.settings.systemPressureIndicator=${s.systemPressureIndicator === true ? 'false' : 'true'};saveSettingsDebounced();if(typeof systemPressureSync==='function')systemPressureSync();if(typeof rerenderSettingsContent==='function')rerenderSettingsContent({preserveScroll:true});`,
        }),
        _st2ToggleRow('machinePressureIndicator', 'Machine pressure indicator', 'Shows a separate host gauge for RAM, sustained CPU, uptime, process-launch latency, commit charge, and paged pool. When off, Orbit does not sample host metrics or poll the machine-pressure endpoint.', {
          checked: s.machinePressureIndicator === true,
          onclick: `state.settings.machinePressureIndicator=${s.machinePressureIndicator === true ? 'false' : 'true'};saveSettingsDebounced();if(typeof rerenderSettingsContent==='function')rerenderSettingsContent({preserveScroll:true});if(typeof machinePressureSync==='function')machinePressureSync();`,
        }),
        _st2ToggleRow('machineHealthSampler', 'Machine health', 'App-level view of what’s using this machine (CPU, RAM, swap, GPU, disk by app). Runs PerfWidget’s hidden sampler.', {
          checked: s.machineHealthSampler !== false,
          onclick: `state.settings.machineHealthSampler=${s.machineHealthSampler !== false ? 'false' : 'true'};saveSettingsDebounced();if(typeof rerenderSettingsContent==='function')rerenderSettingsContent({preserveScroll:true});if(typeof pcGaugeSync==='function')pcGaugeSync();`,
        }),
      ])}
      ${pressureGaugePanelsHtml}
      ${_st2SectionLabel('Machine health')}
      <div class="st2-row-group" style="padding:12px 14px">
        <div id="machine-health-settings-content" class="st2-machine-health-content" aria-live="polite"><div class="mh-message">Loading machine health…</div></div>
      </div>
    </section>
  </div>`;
  return bodyHtml;
}

// #8546 — Machine health panel: the shared Diagnostics model/render/poller,
// refreshed at most every 3 s and only while the panel is on screen.
let _machineHealthSettingsPoller = null;
function machineHealthSettingsStart() {
  const view = window.OrbitMachineHealthView;
  if (!view) return;
  _machineHealthSettingsPoller ||= view.createPoller({
    owner: 'settings:machine-health', hostId: 'machine-health-settings-content', autoRefresh: true, retryClassName: 'sr-btn',
  });
  _machineHealthSettingsPoller.start();
}

function _settingsRemoteDebuggingView() {
  const enabled = state.settings?.devtoolsRemoteDebugging === true;
  const activePort = enabled && Number.isInteger(state._devtoolsActivePort) ? state._devtoolsActivePort : null;
  return {
    enabled,
    activePort,
    label: activePort ? `enabled · ${activePort}` : (enabled ? 'not bound' : 'disabled'),
    status: activePort
      ? `Enabled on port ${activePort}.`
      : (enabled ? 'Requested, but this process is not bound to a debugging port.' : 'Not bound.'),
  };
}

function developerSettingsInit() {
  settingsPruneRemovedDeveloperKeys();
  if (typeof systemPressureSettingsRender === 'function') systemPressureSettingsRender();
  if (typeof machinePressureSettingsRender === 'function') machinePressureSettingsRender();
  machineHealthSettingsStart();
  // CLI provider status chips moved to the Setup page; hydrated by
  // setupSettingsInit(). No agent-status fetch needed here anymore.
}

function _settingsDcgText(text) {
  const el = document.getElementById('dcg-settings-result');
  if (el) el.textContent = text || '';
}

function _settingsDcgRender(result) {
  const installation = result?.installation || {};
  const agents = Array.isArray(result?.agents) ? result.agents : [];
  const agentIds = agents.map((agent) => agent?.id).filter(Boolean);
  const chip = document.getElementById('dcg-settings-chip');
  const summary = document.getElementById('dcg-settings-summary');
  const agentList = document.getElementById('dcg-settings-agents');
  const missing = Array.isArray(installation.missingHooks) ? installation.missingHooks : [];
  const working = installation.status === 'working';
  const waitingForAgent = result?.pending === true && agentIds.length === 0;
  if (chip) {
    chip.className = `sr-chip ${working ? 'sr-chip-green' : waitingForAgent ? '' : 'sr-chip-error'}`;
    chip.textContent = working
      ? `Configured${installation.version ? ` · dcg ${installation.version}` : ''}`
      : waitingForAgent
        ? 'Pending · connect an agent'
        : installation.status === 'hooks-missing' ? 'Hooks need repair' : 'Not installed';
  }
  if (summary) {
    summary.textContent = waitingForAgent
      ? 'Protection is pending. Connect a supported coding-agent CLI and Orbit will install its guard automatically; you can also retry here.'
      : working
      ? `dcg is installed${installation.version ? ` (version ${installation.version})` : ''} and detected hooks are configured. Commands in a particular session have not been verified as passing through those hooks. This does not establish sandbox containment.`
      : installation.status === 'hooks-missing'
        ? `dcg is installed${installation.version ? ` (version ${installation.version})` : ''}, but hooks are missing for ${missing.join(', ')}.`
        : 'dcg is not installed. High- and ludicrous-complexity prompts will be refused until protection is installed.';
  }
  const unsupported = new Set(Array.isArray(installation.unsupportedAgents) ? installation.unsupportedAgents : []);
  if (agentList) {
    // `hooks[id] === null` used to render as a flat green "configured by dcg" --
    // a confident success for a fact we do not have. It now carries two distinct
    // meanings and neither of them is a success: the pinned dcg has no route for
    // this agent at all, or its hook location is not stable enough to inspect.
    // Say which; a green chip on an unprotected agent is the worst of the three.
    agentList.innerHTML = agentIds.length ? agentIds.map((id) => {
      const hook = installation.hooks?.[id];
      const label = hook === true ? 'hook configured'
        : hook === false ? 'hook missing'
        : unsupported.has(id) ? 'not supported by this dcg version'
        : 'hook state unverified';
      // Neutral base chip for unknown/unsupported: `.sr-chip` on its own is muted
      // grey, the honest colour for a fact we do not have. Green would assert.
      const tone = hook === false ? 'sr-chip-error' : hook === true ? 'sr-chip-green' : '';
      return `<span class="sr-chip ${tone}">${_settingsEsc(id)} · ${_settingsEsc(label)}</span>`;
    }).join('') : '<span class="sr-helper">No supported coding-agent CLIs are currently detected. Install an agent, then refresh.</span>';
  }
}

async function settingsDcgRefresh() {
  if (!window.orbit?.firstLaunch?.installDcg) return;
  try {
    const result = await window.orbit.firstLaunch.installDcg({ statusOnly: true });
    _settingsDcgRender(result);
  } catch (err) {
    _settingsDcgText(`Could not check dcg protection: ${userSafeErrorMessage(err) || 'Unknown error'}`);
  }
}

async function settingsDcgInstall() {
  const button = document.getElementById('dcg-settings-install');
  if (!window.orbit?.firstLaunch?.installDcg) {
    _settingsDcgText('dcg protection is only available in the Electron desktop app.');
    return;
  }
  if (button) { button.disabled = true; button.textContent = 'Installing…'; }
  _settingsDcgText('Detecting installed coding agents and installing protection…');
  try {
    const result = await window.orbit.firstLaunch.installDcg({ enabled: true });
    _settingsDcgRender(result);
    _settingsDcgText(result?.status === 'success' ? 'Protection installed or repaired successfully.' : result?.reason || 'Protection status refreshed.');
  } catch (err) {
    _settingsDcgText(`dcg installation failed: ${userSafeErrorMessage(err) || 'Unknown error'}`);
  } finally {
    if (button) { button.disabled = false; button.textContent = 'Install or repair protection'; }
  }
}

function openSettingsToDcgProtection() {
  _settingsSubTab = 'setup';
  openSidebarDrawer('settings');
  setTimeout(() => {
    const section = document.getElementById('setup-dcg-protection');
    if (section) section.open = true;
    settingsDcgRefresh();
  }, 0);
}

globalThis.openSettingsToDcgProtection = openSettingsToDcgProtection;

function settingsAgentStatusUi(target, label, status, detail) {
  const container = document.getElementById(`dev-${target}-status`);
  const chip = document.getElementById(`dev-${target}-chip`);
  const isGood = status === 'configured';
  const chipClass = isGood ? 'sr-chip-green' : (status === 'checking' ? '' : 'sr-chip-error');
  if (chip) {
    chip.className = `sr-chip ${chipClass}`.trim();
    chip.textContent = label;
  }
  if (container) {
    container.innerHTML = `<div class="sr-field-title">${esc(target === 'agy' ? 'Antigravity status' : 'Codex status')}</div>
      <span class="sr-chip ${chipClass}">${esc(label)}</span>
      <p class="sr-helper" style="${isGood || status === 'checking' ? '' : 'color:var(--color-red);font-weight:600'}">${esc(detail || label)}</p>`;
  }
}

function settingsQuotaStatus(provider, data) {
  const value = data?.[provider] || {};
  if (value.status === 'loading') return { label: 'Checking...', status: 'checking', detail: 'Checking status...' };
  if (value.status === 'ok' || value.configured === true || value.available === true || value.models?.length) {
    return { label: 'Configured', status: 'configured', detail: 'Authentication status was found.' };
  }
  if (value.status === 'error') return { label: 'Error', status: 'error', detail: value.error || 'Error' };
  return { label: 'Not Found', status: 'not_found', detail: provider === 'antigravity' ? 'Antigravity not installed or not authenticated.' : 'Codex not configured or not authenticated.' };
}

function settingsCodexBinaryStatus(data) {
  if (data?.binaryFound) {
    return {
      label: 'Configured ✓',
      status: 'configured',
      detail: data.binaryPath ? `Resolved binary: ${data.binaryPath}` : 'Codex CLI binary was resolved.'
    };
  }
  if (data?.error) return { label: 'Error', status: 'error', detail: data.error };
  return { label: 'Not Found', status: 'not_found', detail: 'Codex CLI binary was not found.' };
}

async function settingsFetchAgentStatus() {
  settingsAgentStatusUi('codex', 'Checking...', 'checking', 'Checking status...');
  settingsAgentStatusUi('agy', 'Checking...', 'checking', 'Checking status...');
  try {
    const codexResp = await fetch('/api/settings/codex/auth-status', { cache: 'no-store' });
    const codexData = await codexResp.json().catch(() => ({}));
    if (!codexResp.ok) throw new Error(codexData?.error || `Codex status request failed (${codexResp.status})`);
    const codex = settingsCodexBinaryStatus(codexData);
    settingsAgentStatusUi('codex', codex.label, codex.status, codex.detail);
  } catch (err) {
    const message = err?.message ? `Failed to fetch status: ${err.message}` : 'Failed to fetch status';
    settingsAgentStatusUi('codex', 'Error', 'error', message);
  }
  try {
    const resp = await fetch('/api/devtools/quota', { cache: 'no-store' });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data?.error || `Status request failed (${resp.status})`);
    const agy = settingsQuotaStatus('antigravity', data);
    settingsAgentStatusUi('agy', agy.label, agy.status, agy.detail);
  } catch (err) {
    const message = err?.message ? `Failed to fetch status: ${err.message}` : 'Failed to fetch status';
    settingsAgentStatusUi('agy', 'Error', 'error', message);
  }
}

function settingsLogsToggle(btn) {
  const disclose = document.getElementById('dev-disclose-logs');
  const isOpen = disclose && disclose.classList.contains('open');
  if (isOpen) {
    settingsLogsStartPoll();
  } else {
    settingsLogsStopPoll();
  }
}

function settingsLogsStartPoll() {
  settingsLogsStopPoll();
  settingsFetchLog();
  _settingsLogTimer = setInterval(settingsFetchLog, 5000);
}

function settingsLogsStopPoll() {
  if (_settingsLogTimer) {
    clearInterval(_settingsLogTimer);
    _settingsLogTimer = null;
  }
}

async function settingsFetchLog() {
  try {
    const data = await safeFetch('/logs/recent?lines=50');
    const el = document.getElementById('dev-log-body');
    if (!el) { settingsLogsStopPoll(); return; }
    const lines = Array.isArray(data?.lines) ? data.lines : (data?.log || '').split('\n');
    el.textContent = lines.join('\n');
    el.scrollTop = el.scrollHeight;
  } catch { /* non-fatal */ }
}

async function settingsLogsCopy() {
  const el = document.getElementById('dev-log-body');
  if (!el) return;
  try {
    await navigator.clipboard.writeText(el.textContent);
    const btn = document.querySelector('[onclick="settingsLogsCopy()"]');
    if (btn) {
      const orig = btn.textContent;
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = orig; }, 2000);
    }
  } catch { /* clipboard not available */ }
}

// ── Settings → Plugins tab ───────────────────────────────────────────────
function renderPluginsSettings() {
  const bodyHtml = `
    <div id="plugins-settings-panel" class="sr-tab" style="display:flex;flex-direction:column;gap:24px">
      ${_st2PageHeader("Plugins")}
      ${_st2SectionLabel("Installed", true)}
      ${_st2RowGroup([
        _st2Row("Loading plugins...", "Installed plugin details are loading.", "", { icon: "extension" })
      ])}
      ${_st2SectionLabel("Marketplace", true)}
      ${_st2RowGroup([
        _st2Row("Browse plugins — coming soon", "", "", { icon: "storefront" })
      ])}
    </div>`;
  return bodyHtml;
}

function _pluginsSettingsHtml(st) {
  const plugins = st.plugins || [];
  const flagsById = st.flags || {};
  const panelById = {};
  for (const p of (st.panels || [])) panelById[p.id] = p;

  const loss = plugins.filter((p) => p && (p.status === 'missing' || p.restored));
  const lossBanner = loss.length
    ? `<div role="alert" style="border:1px solid var(--theme-longtail-4f732b01c9);background:var(--theme-longtail-e8e799dcf4);color:var(--theme-longtail-0c246fc696);border-radius:8px;padding:12px 14px;font-size:12.5px;font-weight:650;line-height:1.45">${
        loss.map((p) => {
          const label = _settingsEsc(p.name || p.id);
          if (p.status === 'missing') {
            return 'Previously-active plugin <strong>' + label + '</strong> is missing — its directory is gone.';
          }
          return 'Previously-active plugin <strong>' + label + '</strong> was missing and has been restored from the bundled copy.';
        }).join('<br>')
      }</div>`
    : '';

  let installed;
  if (!plugins.length) {
    installed = _st2RowGroup([
      _st2Row("No plugins installed", "Installed plugins will appear here after they are added.", "", { icon: "extension" })
    ]);
  } else {
    installed = _st2RowGroup(plugins.map(p => {
      const flags = flagsById[p.id] || { enabled: true, pinned: false };
      const status = _pluginStatusInfo(p);
      const pluginId = String(p.id || '');
      const pluginIdJson = JSON.stringify(pluginId);
      const enabledBadgeClass = flags.enabled ? 'sr-chip-green' : '';
      const statusText = flags.enabled ? 'Enabled' : 'Disabled';
      const rightHtml = ''
        + '<span class="st2-stat-pill">v' + _settingsEsc(p.version || '?') + '</span>'
        + '<span class="sr-chip ' + enabledBadgeClass + '">' + statusText + '</span>'
        + _st2ToggleRow('plugin-' + pluginId + '-enabled', 'Enabled', '', {
          checked: !!flags.enabled,
          inline: true,
          onclick: '_pluginToggleEnabled(' + pluginIdJson + ')'
        })
        + '<button type="button" role="switch" aria-checked="' + (flags.pinned ? 'true' : 'false') + '" '
        + 'title="' + (flags.pinned ? 'Unpin from left sidebar' : 'Pin to left sidebar') + '" '
        + 'onclick="' + _settingsEsc('_pluginTogglePinned(' + pluginIdJson + ')') + '" '
        + 'style="width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;border-radius:7px;border:1px solid var(--color-border);background:' + (flags.pinned ? 'var(--color-amber-dim)' : 'var(--color-surface-muted)') + ';color:' + (flags.pinned ? 'var(--color-amber-hi)' : 'var(--color-text-muted)') + ';cursor:pointer">'
        + _st2Icon('push_pin', { size: 16 })
        + '</button>'
        + '<button type="button" onclick="' + _settingsEsc('openPluginTray(' + pluginIdJson + ')') + '" '
        + 'style="width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;border-radius:7px;border:1px solid var(--color-amber-line);background:var(--color-amber-dim);color:var(--color-amber-hi);cursor:pointer" title="Open panel">'
        + _st2Icon('open_in_new', { size: 16 })
        + '</button>';
      const pluginPanel = panelById[pluginId];
      const iconHtml = pluginPanel && typeof window !== 'undefined' && typeof window._pluginIconHtml === 'function' ? window._pluginIconHtml(pluginPanel, 18) : '';
      return _st2Row(p.name || p.id, status.line || status.badge || '', rightHtml, { icon: "extension", iconHtml, meta: 'Plugin ID: ' + pluginId })
        + `<div id="plugin-card-msg-${_settingsEsc(pluginId)}" role="status" aria-live="polite" style="display:none;margin:-6px 14px 10px;padding:8px 10px;border-radius:7px;font-size:12px"></div>`;
    }));
  }

  return `<div id="plugins-settings-panel" class="sr-tab" style="display:flex;flex-direction:column;gap:24px">
    ${_st2PageHeader("Plugins")}
    ${lossBanner}
    <section id="plugins-list">
      ${_st2SectionLabel("Installed", true)}
      ${installed}
    </section>
    <section id="plugins-marketplace">
      ${_st2SectionLabel("Marketplace", true)}
      ${_st2RowGroup([
        _st2Row("Browse plugins — coming soon", "", "", { icon: "storefront" })
      ])}
    </section>
  </div>`;
}

function openSettingsToVault() {
  openSidebarDrawer('vault');
}

// #6053 — replaces openSettingsToMobileBuilds. The Mobile Builds settings tab
// is gone; its Google Play / App Store Connect vault keys are now managed from
// Integrations, so the project-window build surfaces deep-link there instead.
function openSettingsToIntegrations() {
  _settingsSubTab = 'integrations';
  openSidebarDrawer('settings');
}
// Project Window Mobile Builds runs in both embedded and detached dashboard
// views. Keep the navigation contract explicit on each renderer's global
// surface instead of relying on classic-script declaration side effects.
globalThis.openSettingsToIntegrations = openSettingsToIntegrations;

// #7234 — Deep Review's modal routes here when no reviewer is configured or
// the selected one is unsupported, so the setup explanation always has a
// direct path to the tab that fixes it.
function openSettingsToReviews() {
  _settingsSubTab = 'reviews';
  openSidebarDrawer('settings');
}
globalThis.openSettingsToReviews = openSettingsToReviews;

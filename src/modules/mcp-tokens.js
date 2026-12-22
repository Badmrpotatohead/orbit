var _mcpAccountMounted = false;
var _mcpAccountStatusTimer = null;
// #7682 — this pill is a health indicator, not a live view. One poll per minute
// is the floor; the former 30s cadence kept a sivants-api request alive for a
// panel the user may never be looking at.
var _MCP_STATUS_POLL_INTERVAL_MS = 60000;
var _mcpAccountStatusPolling = false;
var _mcpAccountStatusSeq = 0;
var _mcpAccountUrlSeq = 0;
var _mcpTokenLoadSeq = 0;
var _mcpLocalStatusUnsubscribe = null;

var _mcpAccountState = {
  nodeMcpUrl: '',
  status: { node_mcp_reachable: false, this_node_connected: false, active_sessions: 0 },
  directOpen: false,
  tokensOpen: false,
  tokensLoading: false,
  tokensLoaded: false,
  tokensError: '',
  tokens: [],
  tokenRowErrors: {},
  issueBusy: false,
  issueError: '',
};

function copyToClipboard(text, onSuccess, onFallback) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).then(() => {
        if (typeof onSuccess === 'function') onSuccess();
      }).catch(() => {
        if (typeof onFallback === 'function') onFallback(text);
      });
    }
  } catch {}
  if (typeof onFallback === 'function') onFallback(text);
  return Promise.resolve();
}

function showClipboardFallback(slotEl, text, message) {
  const el = typeof slotEl === 'string' ? document.querySelector(slotEl) : slotEl;
  if (!el) return;
  el.innerHTML = `
    <div class="space-y-1.5 min-w-0">
      <p class="text-xs font-semibold text-amber-700">${esc(message || 'Copy failed - select all and copy manually.')}</p>
      <input readonly value="${esc(text)}"
        class="w-full px-3 py-2 rounded-lg border border-amber-300 bg-amber-50 text-sm font-mono text-on-surface focus:outline-none focus:ring-2 focus:ring-amber-300" />
    </div>`;
  requestAnimationFrame(() => {
    const input = el.querySelector('input');
    if (input) {
      input.focus();
      input.select();
    }
  });
}

function _mcpAccountStatusClass(status) {
  if (_mcpLocalConfigAlerts(status).length > 0) {
    return 'bg-rose-500/10 text-rose-700 border-rose-500/20';
  }
  return status.node_mcp_reachable && status.this_node_connected
    ? 'bg-emerald-500/10 text-emerald-700 border-emerald-500/20'
    : 'bg-slate-500/10 text-slate-600 border-slate-400/20';
}

function _mcpAccountStatusLabel(status) {
  const localAlerts = _mcpLocalConfigAlerts(status);
  if (localAlerts.length > 0) {
    return `Action needed · ${localAlerts.length} CLI connection${localAlerts.length === 1 ? '' : 's'}`;
  }
  if (status.node_mcp_reachable && status.this_node_connected) {
    return `Connected · ${status.active_sessions || 0} active session${(status.active_sessions || 0) === 1 ? '' : 's'}`;
  }
  return 'Disconnected';
}

function _mcpLocalConfigAlerts(status) {
  const alerts = status?.local_mcp?.alerts;
  return Array.isArray(alerts) ? alerts : [];
}

function _mcpLocalConfigHealthBody(status) {
  const alerts = _mcpLocalConfigAlerts(status);
  return alerts.map((alert) => {
    const label = alert.label || 'CLI';
    const conflictDescription = alert.conflict_reason === 'managed-marker-entry-mismatch'
      ? 'is hand-authored or was changed outside Orbit'
      : 'is hand-authored';
    const probeDescription = alert.probe?.status
      ? `The credential probe was rejected (HTTP ${alert.probe.status}).`
      : 'The credential probe was rejected.';
    return `<p class="text-xs text-rose-800 leading-relaxed"><strong>${esc(label)}:</strong> its Orbit MCP entry ${conflictDescription}, so Orbit cannot refresh its credential. ${probeDescription} Remove the <code>${esc(alert.entry_name || 'orbit')}</code> entry from <code>${esc(alert.config_hint || 'the CLI MCP configuration')}</code>; the next Orbit sync will write a managed entry.</p>`;
  }).join('');
}

function _mcpLocalConfigHealthHtml(status) {
  const alerts = _mcpLocalConfigAlerts(status);
  return `<div id="mcp-local-config-health" class="${alerts.length ? 'space-y-2 p-3 rounded-xl border border-rose-300/60 bg-rose-50' : 'hidden'}" role="alert" aria-live="polite">${alerts.length ? `<div class="flex items-start gap-2"><span class="material-symbols-outlined text-rose-700 text-base" aria-hidden="true">warning</span><div class="space-y-2"><p class="text-xs font-bold uppercase tracking-[0.12em] text-rose-800">CLI MCP connection needs attention</p>${_mcpLocalConfigHealthBody(status)}</div></div>` : ''}</div>`;
}

function _mcpNodeUrlText() {
  const text = _mcpAccountState.nodeMcpUrl || '';
  return text || 'Loading Node MCP URL...';
}

function renderMcpConnectionsSection() {
  const status = _mcpAccountState.status || {};
  const directChevron = _mcpAccountState.directOpen ? 'expand_less' : 'expand_more';
  const tokensChevron = _mcpAccountState.tokensOpen ? 'expand_less' : 'expand_more';
  return `
    <div class="space-y-4">
      <div class="p-4 rounded-xl border border-outline-variant/20 bg-surface-container/40 space-y-3">
        <div class="flex items-start justify-between gap-3">
          <div class="space-y-1 min-w-0">
            <h3 class="text-xs font-bold tracking-[0.15em] uppercase text-on-surface-variant/50">Node MCP Status</h3>
            <p class="text-xs text-on-surface-variant/50">Paste this URL into Claude.ai, ChatGPT, or Gemini to connect Orbit tools.</p>
          </div>
          <div class="shrink-0 flex items-center gap-2 px-2.5 py-1.5 rounded-full border text-[10px] font-bold ${_mcpAccountStatusClass(status)}" id="mcp-node-status-pill">
            <span class="material-symbols-outlined text-xs" style="font-size:0.85rem">radio_button_checked</span>
            <span id="mcp-node-status-text">${esc(_mcpAccountStatusLabel(status))}</span>
          </div>
        </div>
        ${_mcpLocalConfigHealthHtml(status)}
        <div class="flex items-center gap-2" data-copy-slot="mcp-node-url">
          <span id="mcp-node-url" class="text-sm text-on-surface font-mono flex-1 truncate select-all">${esc(_mcpNodeUrlText())}</span>
          <button onclick="mcpCopyNodeMcpUrl(this)"
            class="flex-shrink-0 text-xs font-semibold px-2.5 py-1 rounded-full border border-outline-variant/40 hover:bg-surface-variant/30 transition-all text-on-surface-variant/70">
            <span class="material-symbols-outlined text-xs" style="vertical-align:-2px">content_copy</span> Copy
          </button>
        </div>
      </div>

      <div class="space-y-2 p-4 rounded-xl border border-outline-variant/20 bg-surface-container/20">
        <button type="button" onclick="mcpToggleDirectConnectionSection()"
          class="w-full flex items-center justify-between gap-3 text-left bg-transparent border-none cursor-pointer p-0">
          <div>
            <h3 class="text-xs font-bold tracking-[0.15em] uppercase text-on-surface-variant/50">Direct Connection</h3>
            <p class="text-xs text-on-surface-variant/50 mt-1">Connect Claude.ai or ChatGPT directly to this Orbit server.</p>
          </div>
          <span class="material-symbols-outlined text-on-surface-variant/50">${directChevron}</span>
        </button>
        <div id="mcp-direct-connection-body" class="${_mcpAccountState.directOpen ? '' : 'hidden'} space-y-3 pt-1">
          <div class="flex flex-wrap gap-2">
            <button data-mcp-connect-btn="claude" onclick="mcpClientConnect('claude')"
              class="inline-flex items-center gap-1.5 bg-primary text-on-primary px-4 py-2 rounded-full text-sm font-bold hover:brightness-110 transition-all disabled:opacity-50 disabled:cursor-not-allowed">
              <span class="material-symbols-outlined text-sm">hub</span> Connect Claude.ai
            </button>
            <button data-mcp-connect-btn="chatgpt" onclick="mcpClientConnect('chatgpt')"
              class="inline-flex items-center gap-1.5 bg-primary text-on-primary px-4 py-2 rounded-full text-sm font-bold hover:brightness-110 transition-all disabled:opacity-50 disabled:cursor-not-allowed">
              <span class="material-symbols-outlined text-sm">hub</span> Connect ChatGPT
            </button>
            <div id="mcp-client-copy-slot" data-copy-slot="mcp-client-copy-slot" class="inline-flex">
              <button onclick="mcpClientCopyUrl()"
                class="inline-flex items-center gap-1.5 border border-outline-variant/50 bg-surface text-on-surface px-4 py-2 rounded-full text-sm font-semibold hover:bg-surface-container transition-all">
                <span class="material-symbols-outlined text-sm">content_copy</span> Copy MCP URL
              </button>
            </div>
          </div>
          <p id="mcp-client-connect-status" class="text-xs text-on-surface-variant/50 hidden"></p>
          <p id="mcp-client-connect-error" class="text-xs text-error hidden"></p>
        </div>
      </div>

      ${McpTokensSection()}
    </div>`;
}

function McpTokensSection() {
  const tokensChevron = _mcpAccountState.tokensOpen ? 'expand_less' : 'expand_more';
  const body = _mcpAccountState.tokensOpen ? _renderMcpTokensBody() : '';
  return `
    <div class="space-y-2 p-4 rounded-xl border border-outline-variant/20 bg-surface-container/20" id="mcp-tokens-section">
      <button type="button" onclick="mcpToggleTokensSection()"
        class="w-full flex items-center justify-between gap-3 text-left bg-transparent border-none cursor-pointer p-0">
        <div>
          <h3 class="text-xs font-bold tracking-[0.15em] uppercase text-on-surface-variant/50">MCP Tokens</h3>
          <p class="text-xs text-on-surface-variant/50 mt-1">Issue and revoke MCP-scoped tokens without exposing the raw secret again.</p>
        </div>
        <span class="material-symbols-outlined text-on-surface-variant/50">${tokensChevron}</span>
      </button>
      <div id="mcp-tokens-body" class="${_mcpAccountState.tokensOpen ? '' : 'hidden'} space-y-3 pt-1">
        ${body}
      </div>
    </div>`;
}

function renderMcpTokensSection() {
  return McpTokensSection();
}

function _renderMcpTokensBody() {
  const tokens = Array.isArray(_mcpAccountState.tokens) ? _mcpAccountState.tokens : [];
  const revokeErrors = _mcpAccountState.tokenRowErrors || {};
  const errorHtml = _mcpAccountState.tokensError
    ? `<p class="text-xs text-error">${esc(_mcpAccountState.tokensError)} <button onclick="mcpLoadTokens(true)" class="underline font-semibold bg-transparent border-none cursor-pointer p-0">Retry</button></p>`
    : '';
  const listHtml = _mcpAccountState.tokensLoading
    ? '<p class="text-xs text-on-surface-variant/40 italic flex items-center gap-2"><span class="material-symbols-outlined spin text-sm">progress_activity</span> Loading tokens...</p>'
    : _mcpAccountState.tokensError
      ? ''
      : tokens.length === 0
        ? '<p class="text-xs text-on-surface-variant/40 italic">No MCP tokens yet.</p>'
        : tokens.map((token) => {
          const revoked = !!token.revoked;
          const rowErr = revokeErrors[token.id] || '';
          const lastUsed = token.last_used_at ? tsTimeAgo(token.last_used_at) : 'Never';
          const expires = token.expires_at ? new Date(token.expires_at).toLocaleString() : 'Unknown';
          return `
            <div class="flex items-start justify-between gap-3 p-3 rounded-xl bg-surface-container">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2 min-w-0 flex-wrap">
                  <p class="text-sm font-semibold text-on-surface truncate">${esc(token.label || 'MCP Token')}</p>
                  <span class="text-[10px] px-1.5 py-0.5 rounded-full ${revoked ? 'bg-slate-500/10 text-slate-600' : 'bg-primary/15 text-primary'} font-bold uppercase">${revoked ? 'Revoked' : 'Active'}</span>
                  <span class="text-[10px] px-1.5 py-0.5 rounded-full bg-surface-variant/20 text-on-surface-variant/60 font-bold uppercase">${esc(token.scope || 'mcp:execute')}</span>
                </div>
                <p class="text-[10px] text-on-surface-variant/50 mt-0.5">
                  ${esc(token.id || '')}
                  ${token.issued_at ? ` · Issued ${esc(tsTimeAgo(token.issued_at))}` : ''}
                  · Last used ${esc(lastUsed)}
                  · Expires ${esc(expires)}
                </p>
                ${rowErr ? `<p class="text-xs text-error mt-1">${esc(rowErr)} <button onclick="mcpRetryRevokeToken('${esc(token.id)}')" class="underline font-semibold bg-transparent border-none cursor-pointer p-0">Retry</button></p>` : ''}
              </div>
              <button ${revoked ? 'disabled' : ''} onclick="mcpRevokeToken('${esc(token.id)}')"
                class="text-xs text-error hover:bg-error/10 px-2 py-1 rounded-lg transition-colors font-semibold ${revoked ? 'opacity-40 cursor-not-allowed' : ''}">
                Revoke
              </button>
            </div>`;
        }).join('');

  return `
    <div class="flex items-center justify-between gap-3">
      <p class="text-xs text-on-surface-variant/50">Use these tokens for MCP clients that need a dedicated <code>mcp:execute</code> credential.</p>
      <button onclick="mcpOpenIssueTokenModal()"
        class="text-xs bg-primary text-on-primary px-3 py-1.5 rounded-full font-semibold hover:brightness-110 transition-all">
        Issue token
      </button>
    </div>
    ${errorHtml}
    <div class="space-y-2" id="mcp-tokens-list">${listHtml}</div>`;
}

function mcpToggleDirectConnectionSection() {
  _mcpAccountState.directOpen = !_mcpAccountState.directOpen;
  rerenderSettingsContent({ preserveScroll: true });
}

function mcpToggleTokensSection() {
  _mcpAccountState.tokensOpen = !_mcpAccountState.tokensOpen;
  rerenderSettingsContent({ preserveScroll: true });
}

function mcpCopyNodeMcpUrl(buttonEl) {
  const url = _mcpAccountState.nodeMcpUrl || _mcpNodeUrlText();
  copyToClipboard(
    url,
    () => {
      if (buttonEl) {
        const prev = buttonEl.innerHTML;
        buttonEl.innerHTML = 'Copied!';
        setTimeout(() => { buttonEl.innerHTML = prev; }, 1500);
      }
    },
    (text) => showClipboardFallback(buttonEl?.closest('[data-copy-slot="mcp-node-url"]'), text, 'Copy failed - select all and copy manually.')
  );
}

async function mcpRefreshNodeUrl() {
  const seq = ++_mcpAccountUrlSeq;
  try {
    const url = await (window._mcpClientCanonicalMcpUrl ? window._mcpClientCanonicalMcpUrl() : Promise.resolve(''));
    if (!_mcpAccountMounted || seq !== _mcpAccountUrlSeq) return;
    _mcpAccountState.nodeMcpUrl = url || '';
    const el = document.getElementById('mcp-node-url');
    if (el) el.textContent = _mcpNodeUrlText();
  } catch (err) {
    if (!_mcpAccountMounted || seq !== _mcpAccountUrlSeq) return;
    const el = document.getElementById('mcp-node-url');
    if (el) el.textContent = _mcpNodeUrlText();
  }
}

async function mcpRefreshNodeStatus() {
  if (_mcpAccountStatusPolling) return;
  _mcpAccountStatusPolling = true;
  const seq = ++_mcpAccountStatusSeq;
  try {
    const status = await window.orbit?.sivants?.getNodeMcpStatus?.();
    if (!_mcpAccountMounted || seq !== _mcpAccountStatusSeq) return;
    _mcpAccountState.status = status || { node_mcp_reachable: false, this_node_connected: false, active_sessions: 0 };
    if (_mcpAccountState.status?.error) {
      console.debug(`[node-mcp-status] poll failed: ${_mcpAccountState.status.error}`);
    }
    _mcpRenderStatusPill();
  } catch (err) {
    console.debug(`[node-mcp-status] poll failed: ${err?.message || err}`);
    if (!_mcpAccountMounted || seq !== _mcpAccountStatusSeq) return;
    _mcpAccountState.status = { node_mcp_reachable: false, this_node_connected: false, active_sessions: 0 };
    _mcpRenderStatusPill();
  } finally {
    _mcpAccountStatusPolling = false;
  }
}

function _mcpRenderStatusPill() {
  const status = _mcpAccountState.status || {};
  const pill = document.getElementById('mcp-node-status-pill');
  const text = document.getElementById('mcp-node-status-text');
  if (pill) {
    pill.className = `shrink-0 flex items-center gap-2 px-2.5 py-1.5 rounded-full border text-[10px] font-bold ${_mcpAccountStatusClass(status)}`;
  }
  if (text) {
    text.textContent = _mcpAccountStatusLabel(status);
  }
  const health = document.getElementById('mcp-local-config-health');
  if (health) {
    const alerts = _mcpLocalConfigAlerts(status);
    health.className = alerts.length ? 'space-y-2 p-3 rounded-xl border border-rose-300/60 bg-rose-50' : 'hidden';
    health.innerHTML = alerts.length ? `<div class="flex items-start gap-2"><span class="material-symbols-outlined text-rose-700 text-base" aria-hidden="true">warning</span><div class="space-y-2"><p class="text-xs font-bold uppercase tracking-[0.12em] text-rose-800">CLI MCP connection needs attention</p>${_mcpLocalConfigHealthBody(status)}</div></div>` : '';
  }
}

function _mcpRenderTokensBodyIntoDom() {
  const body = document.getElementById('mcp-tokens-body');
  if (!body) return;
  if (!_mcpAccountState.tokensOpen) return;
  body.innerHTML = _renderMcpTokensBody();
}

async function mcpLoadTokens(force = false) {
  if (!_mcpAccountMounted) return;
  const seq = ++_mcpTokenLoadSeq;
  if (_mcpAccountState.tokensLoading && !force) return;
  _mcpAccountState.tokensLoading = true;
  _mcpAccountState.tokensError = '';
  _mcpRenderTokensBodyIntoDom();
  try {
    const result = await window.orbit?.sivants?.listMcpTokens?.();
    if (!_mcpAccountMounted || seq !== _mcpTokenLoadSeq) return;
    if (!result?.ok) {
      _mcpAccountState.tokens = [];
      _mcpAccountState.tokensLoaded = false;
      _mcpAccountState.tokensError = 'Could not load tokens.';
    } else {
      _mcpAccountState.tokens = Array.isArray(result.tokens) ? result.tokens : [];
      _mcpAccountState.tokensLoaded = true;
      _mcpAccountState.tokensError = '';
      _mcpAccountState.tokenRowErrors = {};
    }
  } catch (err) {
    if (!_mcpAccountMounted || seq !== _mcpTokenLoadSeq) return;
    _mcpAccountState.tokens = [];
    _mcpAccountState.tokensLoaded = false;
    _mcpAccountState.tokensError = 'Could not load tokens.';
  } finally {
    if (!_mcpAccountMounted || seq !== _mcpTokenLoadSeq) return;
    _mcpAccountState.tokensLoading = false;
    _mcpRenderTokensBodyIntoDom();
  }
}

function mcpOpenIssueTokenModal() {
  _mcpAccountState.issueBusy = false;
  _mcpAccountState.issueError = '';
  openModal('Issue MCP Token', `
    <div class="space-y-4 max-w-sm">
      <div>
        <label class="text-xs font-semibold text-on-surface-variant mb-1 block">Label</label>
        <input id="mcp-token-label" type="text" placeholder="e.g. My Phone"
          style="font-size:16px"
          class="w-full px-3 py-2 border border-outline-variant/30 rounded-lg text-sm focus:outline-none focus:border-primary" />
      </div>
      <p class="text-xs text-on-surface-variant/60">This issues an <code>mcp:execute</code> token. The raw value is shown once.</p>
      <p id="mcp-token-issue-error" class="text-xs text-error hidden"></p>
      <button id="mcp-token-issue-btn" onclick="mcpSubmitIssueToken()"
        class="w-full bg-primary text-on-primary py-2.5 rounded-lg font-bold text-sm hover:brightness-110 transition-all">
        Issue token
      </button>
    </div>
  `);
  requestAnimationFrame(() => document.getElementById('mcp-token-label')?.focus());
}

async function mcpSubmitIssueToken() {
  const input = document.getElementById('mcp-token-label');
  const errEl = document.getElementById('mcp-token-issue-error');
  const btn = document.getElementById('mcp-token-issue-btn');
  const label = (input?.value || '').trim();
  if (!label) {
    if (errEl) {
      errEl.textContent = 'Label is required.';
      errEl.classList.remove('hidden');
    }
    return;
  }

  if (btn) btn.disabled = true;
  if (errEl) errEl.classList.add('hidden');

  try {
    const result = await window.orbit?.sivants?.issueMcpToken?.(label);
    if (!result?.ok || !result.token) {
      if (!_mcpAccountMounted) return;
      if (errEl) {
        errEl.textContent = `Failed to issue token: ${result?.error || 'Unknown error'}.`;
        errEl.classList.remove('hidden');
      }
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Try again';
      }
      return;
    }

    if (!_mcpAccountMounted) return;
    mcpOpenIssuedTokenModal(result.token, result.label || label);
    _mcpAccountState.tokensOpen = true;
    _mcpAccountState.issueBusy = false;
    mcpLoadTokens(true);
  } catch (err) {
    if (!_mcpAccountMounted) return;
    if (errEl) {
      errEl.textContent = `Failed to issue token: ${err.message}.`;
      errEl.classList.remove('hidden');
    }
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Try again';
    }
  }
}

function mcpOpenIssuedTokenModal(token, label) {
  openModal('MCP Token Created', `
    <div class="space-y-4 max-w-sm">
      <p class="text-sm text-on-surface-variant/70">Copy this token now. It cannot be shown again.</p>
      <p class="text-sm text-amber-700 font-semibold">Warning: This token cannot be shown again. Copy it before clicking Done.</p>
      <div class="bg-surface-container p-3 rounded-lg flex items-center gap-2" data-copy-slot="mcp-issued-token">
        <code id="mcp-issued-token-value" class="text-xs font-mono text-on-surface flex-1 break-all select-all">${esc(token)}</code>
        <button type="button" onclick="mcpCopyIssuedToken(this, '${esc(token)}')"
          class="shrink-0 text-xs bg-primary text-on-primary px-3 py-1 rounded-full font-semibold">Copy</button>
      </div>
      ${label ? `<p class="text-[10px] text-on-surface-variant/40">Label: ${esc(label)}</p>` : ''}
      <button type="button" onclick="mcpCloseIssuedTokenModal()"
        class="w-full mt-2 bg-surface-container text-on-surface py-2 rounded-lg font-semibold text-sm hover:bg-surface-container-high transition-colors">
        Done
      </button>
    </div>
  `, '', false, { lockDismiss: true });
  document.addEventListener('keydown', _mcpIssuedTokenEscHandler, true);
}

function _mcpIssuedTokenEscHandler(e) {
  const modal = document.getElementById('modal');
  if (!modal || modal.classList.contains('hidden')) return;
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
}

function mcpCloseIssuedTokenModal() {
  document.removeEventListener('keydown', _mcpIssuedTokenEscHandler, true);
  closeModal(true);
}

function mcpCopyIssuedToken(buttonEl, token) {
  const slot = buttonEl?.closest?.('[data-copy-slot="mcp-issued-token"]') || buttonEl?.parentElement;
  copyToClipboard(
    token,
    () => {
      if (buttonEl) {
        const prev = buttonEl.textContent;
        buttonEl.textContent = 'Copied!';
        setTimeout(() => { buttonEl.textContent = prev; }, 1500);
      }
    },
    (text) => showClipboardFallback(slot, text, 'Copy failed - select all and copy manually.')
  );
}

async function mcpRevokeToken(tokenId) {
  const previousTokens = Array.isArray(_mcpAccountState.tokens) ? _mcpAccountState.tokens.slice() : [];
  _mcpAccountState.tokens = previousTokens.filter((token) => token.id !== tokenId);
  _mcpAccountState.tokenRowErrors = { ...(_mcpAccountState.tokenRowErrors || {}) };
  delete _mcpAccountState.tokenRowErrors[tokenId];
  _mcpRenderTokensBodyIntoDom();

  try {
    const result = await window.orbit?.sivants?.revokeMcpToken?.(tokenId);
    if (!_mcpAccountMounted) return;
    if (!result?.ok) {
      _mcpAccountState.tokens = previousTokens;
      _mcpAccountState.tokenRowErrors[tokenId] = 'Could not revoke.';
      _mcpRenderTokensBodyIntoDom();
      return;
    }
    mcpLoadTokens(true);
  } catch {
    if (!_mcpAccountMounted) return;
    _mcpAccountState.tokens = previousTokens;
    _mcpAccountState.tokenRowErrors[tokenId] = 'Could not revoke.';
    _mcpRenderTokensBodyIntoDom();
  }
}

function mcpRetryRevokeToken(tokenId) {
  delete _mcpAccountState.tokenRowErrors[tokenId];
  _mcpRenderTokensBodyIntoDom();
  mcpRevokeToken(tokenId);
}

async function mcpAccountPanelInit() {
  _mcpAccountMounted = true;
  if (_mcpLocalStatusUnsubscribe) {
    _mcpLocalStatusUnsubscribe();
    _mcpLocalStatusUnsubscribe = null;
  }
  const onLocalMcpStatus = window.orbit?.sivants?.onLocalMcpStatus;
  if (typeof onLocalMcpStatus === 'function') {
    _mcpLocalStatusUnsubscribe = onLocalMcpStatus((localStatus) => {
      if (!_mcpAccountMounted) return;
      _mcpAccountState.status = {
        ...(_mcpAccountState.status || {}),
        local_mcp: localStatus?.local_mcp || localStatus || { clients: {}, alerts: [] },
      };
      _mcpRenderStatusPill();
    });
  }
  _mcpStopStatusPolling();
  document.removeEventListener('visibilitychange', _mcpOnDocumentVisibilityChange);
  document.addEventListener('visibilitychange', _mcpOnDocumentVisibilityChange);
  await Promise.all([
    mcpRefreshNodeUrl(),
    mcpRefreshNodeStatus(),
  ]);
  if (_mcpAccountState.tokensOpen && !_mcpAccountState.tokensLoaded && !_mcpAccountState.tokensLoading) {
    mcpLoadTokens();
  }
  _mcpStartStatusPolling();
}

function _mcpStopStatusPolling() {
  if (_mcpAccountStatusTimer) {
    clearInterval(_mcpAccountStatusTimer);
    _mcpAccountStatusTimer = null;
  }
}

function _mcpStartStatusPolling() {
  _mcpStopStatusPolling();
  if (!_mcpAccountMounted || document.hidden) return;
  _mcpAccountStatusTimer = setInterval(() => {
    if (!document.getElementById('mcp-node-status-pill')) {
      _mcpStopStatusPolling();
      return;
    }
    if (document.hidden) {
      _mcpStopStatusPolling();
      return;
    }
    mcpRefreshNodeStatus();
  }, _MCP_STATUS_POLL_INTERVAL_MS);
}

function _mcpOnDocumentVisibilityChange() {
  if (document.hidden) {
    _mcpStopStatusPolling();
    return;
  }
  if (!_mcpAccountMounted || !document.getElementById('mcp-node-status-pill')) return;
  mcpRefreshNodeStatus();
  _mcpStartStatusPolling();
}

function mcpAccountPanelDispose() {
  _mcpAccountMounted = false;
  _mcpAccountStatusSeq++;
  _mcpTokenLoadSeq++;
  _mcpAccountUrlSeq++;
  _mcpAccountState.tokensLoading = false;
  _mcpAccountState.issueBusy = false;
  if (_mcpLocalStatusUnsubscribe) {
    _mcpLocalStatusUnsubscribe();
    _mcpLocalStatusUnsubscribe = null;
  }
  document.removeEventListener('keydown', _mcpIssuedTokenEscHandler, true);
  document.removeEventListener('visibilitychange', _mcpOnDocumentVisibilityChange);
  _mcpStopStatusPolling();
}

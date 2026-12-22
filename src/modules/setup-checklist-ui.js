// src/modules/setup-checklist-ui.js
// Dashboard Setup Checklist Card UI (Phase S.5)

var _setupChecklistState = null;
var _setupPowerExpanded = false;
var _setupLastSseAt = Date.now();
var _setupPollingInterval = null;

const SETUP_ITEM_LABELS = {
  agent_configured:         "Coding agent configured",
  auth_mode_set:            "Claude auth mode",
  sivants_connected:        "Sivants connected",
  tunnel_active:            "Tunnel active",
  individual_mcp_added:     "Add MCP to Claude",
  first_real_prompt:        "First real project + prompt",
  node_mcp_added:           "Node MCP",
  second_machine_connected: "Second machine",
  mobile_pwa_installed:     "Mobile PWA",
  vault_keys_added:         "Vault keys"
};

const SETUP_ITEM_DESCS = {
  individual_mcp_added:     "Connects Claude Chat to Orbit so you can queue prompts by talking to Claude",
  sivants_connected:        "Your Sivants account links Orbit to the relay network and enables multi-machine support",
  tunnel_active:            "Your secure connection to the relay network",
  agent_configured:         "The AI coding tool Orbit uses to run prompts",
  node_mcp_added:           "One URL that routes to all your machines",
  second_machine_connected: "Run iOS builds on Mac, Windows on PC",
  mobile_pwa_installed:     "Approve prompts from your phone",
  vault_keys_added:         "API keys injected automatically into prompts"
};

/** Initial load + SSE wiring */
function initSetupChecklistUI() {
  _refreshSetupChecklist();

  if (typeof _sseRouter !== 'undefined') {
    _sseRouter.on('setup-checklist-updated', () => {
      _setupLastSseAt = Date.now();
      _refreshSetupChecklist();
      // S.2 — auto-detected setup progress reactivates the Apollo button pulse.
      _reactivateApolloAttentionFromSse();
    });
  }

  // Poll if SSE is dead (no events/heartbeat for 15s)
  _setupPollingInterval = setInterval(() => {
    if (Date.now() - _setupLastSseAt > 15000) {
      _refreshSetupChecklist();
    }
  }, 10000);

  // S.2 — Apollo minimize-to-button ghost animation + button attention state.
  _initApolloMinimizeAnimation();

  // #2845 — first-launch auto-open. Poll briefly until renderer state is ready,
  // then decide once. Stops as soon as a decision is made or after ~8s so it
  // never lingers. Fires within ~1-2s of a fresh dashboard load.
  if (location.hash !== '#apollo') {
    let ticks = 0;
    _apolloAutoOpenPoll = setInterval(() => {
      ticks += 1;
      _maybeAutoOpenApolloFirstLaunch();
      if (_apolloAutoOpenAttempted || ticks > 20) {
        clearInterval(_apolloAutoOpenPoll);
        _apolloAutoOpenPoll = null;
      }
    }, 400);
  }
}

async function _refreshSetupChecklist() {
  try {
    const res = await fetch('/api/setup-checklist');
    const state = await res.json();
    _updateSetupChecklistUI(state);
  } catch (err) {
    console.warn('[setup-checklist] refresh failed', err);
    // On failure, treat as not dismissed so user isn't stuck
    if (!_setupChecklistState) _updateSetupChecklistUI({ cardDismissed: false });
  }
}

function _updateSetupChecklistUI(newState) {
  const oldState = _setupChecklistState;
  _setupChecklistState = newState.agentSetupPending === true
    ? { ...newState, agentSetupStatus: oldState?.agentSetupStatus || newState.agentSetupStatus || '' }
    : { ...newState, agentSetupStatus: '' };

  // Diff-based update: if visibility rules changed, re-render everything
  const visibilityChanged = !oldState || 
    oldState.setupArcSkipped !== newState.setupArcSkipped ||
    oldState.cardDismissed !== newState.cardDismissed ||
    oldState.foundationComplete !== newState.foundationComplete ||
    oldState.powerTourBannerShown !== newState.powerTourBannerShown ||
    oldState.agentSetupPending !== newState.agentSetupPending ||
    oldState.agentTransport?.message !== newState.agentTransport?.message;

  if (visibilityChanged) {
    _renderSetupContainer();
    return;
  }

  // Otherwise, surgically update items and progress
  _updateSetupItemsSurgically(oldState, newState);
}

function _renderSetupContainer() {
  const container = document.getElementById('setup-checklist-container');
  if (!container) return;

  const s = _setupChecklistState;
  if (!s) return;

  // #3874 — server suppresses the checklist until onboarding completes. Render
  // nothing so a fresh install never sees the Setup Checklist before/instead of
  // the onboarding flow.
  if (s.suppressed) { container.innerHTML = ''; return; }

  if (s.foundationComplete && s.agentSetupPending) {
    container.innerHTML = _renderAgentSetupCard();
    return;
  }

  // Visibility Rules
  // 1. If skipped AND all power complete -> nothing
  const powerIncomplete = (s.power || []).some(i => !i.complete && !i.skippedByUser);
  if (s.setupArcSkipped && !powerIncomplete) { container.innerHTML = ''; return; }

  // 2. If skipped AND power incomplete AND tour not shown -> Power Tour Banner
  if (s.setupArcSkipped && powerIncomplete && !s.powerTourBannerShown) {
    container.innerHTML = _renderPowerTourBanner();
    return;
  }

  // 3. If skipped AND tour shown -> nothing
  if (s.setupArcSkipped && s.powerTourBannerShown) { container.innerHTML = ''; return; }

  // 6. If dismissed -> nothing
  if (s.cardDismissed) { container.innerHTML = ''; return; }

  // 4. If foundation incomplete -> Full Foundation Card
  if (!s.foundationComplete) {
    container.innerHTML = _renderFullFoundationCard();
    return;
  }

  // 5. If foundation complete -> Collapsed Bar
  container.innerHTML = _renderCollapsedBar();
  if (_setupPowerExpanded) _togglePowerItems(true);
}

function _renderFullFoundationCard() {
  const s = _setupChecklistState;
  const foundation = s.foundation || [];
  const completeCount = foundation.filter(i => i.complete).length;
  const percent = Math.round((completeCount / 6) * 100);

  return `
    <div class="setup-card" id="setup-foundation-card">
      <div class="setup-card-header">
        <span class="material-symbols-outlined" style="font-size:18px;color:var(--theme-ink-a50)">settings</span>
        <span class="setup-card-title">Get Orbit fully set up</span>
      </div>
      <div class="setup-card-progress-container">
        <div class="setup-card-progress-stats">
          <span>${completeCount} of 6 steps complete</span>
          <span>${percent}%</span>
        </div>
        <div class="setup-card-progress-bar-bg">
          <div class="setup-card-progress-bar-fill" style="width:${percent}%"></div>
        </div>
      </div>
      <div class="setup-card-items" id="setup-foundation-items">
        ${foundation.map(item => _renderItemRow(item, item.id === s.nextIncomplete)).join('')}
        ${_renderAgentTransportCheck()}
        ${_renderLinuxProjectSetupEntry()}
      </div>
    </div>
  `;
}

function _openLinuxProjectSetupGuide(returnFocus) {
  window.LinuxProjectSetupGuide?.open?.({
    initialStep: 'install',
    returnFocus: returnFocus || document.activeElement,
  });
}

function _renderAgentTransportCheck() {
  const health = _setupChecklistState?.agentTransport;
  if (!health) return '';
  return `<div class="setup-power-row" role="status">
    <div class="setup-power-info">
      <div class="setup-power-label">Agent launch check${health.available === false ? ' — needs attention' : ''}</div>
      <div class="setup-power-desc">${esc(health.message || '')}</div>
    </div>
  </div>`;
}

function _renderLinuxProjectSetupEntry() {
  return `<button type="button" class="setup-card-item incomplete" data-setup-linux-project
    onclick="_openLinuxProjectSetupGuide(this)" style="width:100%;border:0;text-align:left;cursor:pointer">
    <span class="setup-card-item-left">
      <span class="material-symbols-outlined setup-card-item-marker next" aria-hidden="true">computer</span>
      <span><span class="setup-card-item-label" style="display:block">Set up a Linux project</span>
      <span style="display:block;margin-top:2px;color:var(--theme-ink-variant-a66);font-size:11px;line-height:1.35">Learn where the project belongs, connect Ubuntu, and verify routing.</span></span>
    </span>
    <span class="material-symbols-outlined" aria-hidden="true" style="font-size:16px;color:#8d4b00">arrow_forward</span>
  </button>`;
}

const SETUP_AGENT_OPTIONS = [
  {
    id: 'claude',
    label: 'Claude Code',
    href: 'https://claude.ai/download',
    note: 'Open the download page',
  },
  {
    id: 'codex',
    label: 'Codex',
    href: 'https://www.npmjs.com/package/%40openai/codex',
    note: 'Open the install page',
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    href: 'https://antigravity.google.com/download',
    note: 'Open the download page',
  },
];

function _renderAgentSetupCard() {
  const s = _setupChecklistState || {};
  const status = typeof s.agentSetupStatus === 'string' ? s.agentSetupStatus : '';
  return `
    <div class="setup-card" id="setup-agent-card">
      <div class="setup-card-header">
        <span class="material-symbols-outlined" style="font-size:18px;color:var(--theme-ink-a50)">terminal</span>
        <span class="setup-card-title">Install your coding agent</span>
      </div>
      <p style="margin:8px 0 0;color:rgba(var(--md-on-surface-variant),0.82);font-size:13px;line-height:1.5">
        Orbit didn't find one yet. Pick the one you want to use next.
      </p>
      <p id="setup-agent-status" style="margin:8px 0 14px;color:rgba(var(--md-on-surface),0.68);font-size:12px;line-height:1.45">
        ${esc(status)}
      </p>
      <div class="setup-card-items" style="gap:10px">
        ${SETUP_AGENT_OPTIONS.map((item) => _renderAgentSetupOption(item)).join('')}
        ${_renderAgentTransportCheck()}
        ${_renderLinuxProjectSetupEntry()}
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
        <button class="setup-power-btn skip" onclick="skipCodingAgentSetup()">Skip for now</button>
      </div>
    </div>
  `;
}

function _renderAgentSetupOption(item) {
  const checkId = `setup-agent-check-${item.id}`;
  return `
    <div class="setup-power-row" style="align-items:center">
      <div class="setup-power-info">
        <div class="setup-power-label">${esc(item.label)}</div>
        <div class="setup-power-desc">${esc(item.note)}</div>
      </div>
      <div class="setup-power-actions" style="display:flex;gap:8px;align-items:center">
        <a class="setup-power-btn setup" href="${esc(item.href)}" target="_blank" rel="noopener">Install</a>
        <button id="${checkId}" class="setup-card-ask-btn" onclick="checkCodingAgentSetup()">Check again</button>
      </div>
    </div>
  `;
}

function _renderItemRow(item, isNext) {
  const label = SETUP_ITEM_LABELS[item.id] || item.id;
  const desc = SETUP_ITEM_DESCS[item.id] || '';
  
  let markerClass = 'future';
  let markerIcon = 'circle';
  let rowClass = 'incomplete';
  
  if (item.complete) {
    markerClass = 'complete';
    markerIcon = 'check_circle';
    rowClass = 'complete';
  } else if (isNext) {
    markerClass = 'next';
    markerIcon = 'arrow_forward';
    rowClass = 'next';
  }

  const badge = item.complete ? (item.override ? '<span class="setup-card-item-badge confirmed">confirmed</span>' : '<span class="setup-card-item-badge auto">auto</span>') : '';

  const tooltipAttr = desc ? `data-orbit-tooltip="${esc(desc)}"` : '';

  return `
    <div class="setup-card-item ${rowClass}" id="setup-item-${item.id}" ${tooltipAttr}>
      <div class="setup-card-item-left">
        <span class="setup-card-item-marker ${markerClass} ${item.complete ? 'setup-check-anim' : ''}">${markerIcon}</span>
        <span class="setup-card-item-label">${esc(label)}</span>
      </div>
      <div class="setup-card-item-right">
        ${badge}
      </div>
    </div>
  `;
}

function _updateSetupItemsSurgically(oldState, newState) {
  if (!oldState) return;
  
  // Newly completed items
  newState.foundation.forEach(item => {
    const oldItem = oldState.foundation.find(i => i.id === item.id);
    if (item.complete && (!oldItem || !oldItem.complete)) {
      const el = document.getElementById(`setup-item-${item.id}`);
      if (el) {
        const marker = el.querySelector('.setup-card-item-marker');
        if (marker) {
          marker.textContent = 'check_circle';
          marker.className = 'setup-card-item-marker complete setup-check-anim';
        }
        const badgeContainer = el.querySelector('.setup-card-item-right');
        if (badgeContainer) {
          badgeContainer.innerHTML = item.override ? '<span class="setup-card-item-badge confirmed">confirmed</span>' : '<span class="setup-card-item-badge auto">auto</span>';
        }
        el.className = 'setup-card-item complete';
      }
    }
  });

  // Next incomplete changed
  if (oldState.nextIncomplete !== newState.nextIncomplete) {
    if (oldState.nextIncomplete) {
      const oldNext = document.getElementById(`setup-item-${oldState.nextIncomplete}`);
      if (oldNext && !newState.foundation.find(i => i.id === oldState.nextIncomplete)?.complete) {
         // only reset if not newly complete (which is handled above)
         oldNext.className = 'setup-card-item incomplete';
         const marker = oldNext.querySelector('.setup-card-item-marker');
         if (marker) { marker.textContent = 'circle'; marker.className = 'setup-card-item-marker future'; }
         const right = oldNext.querySelector('.setup-card-item-right');
         if (right) right.innerHTML = '';
      }
    }
    if (newState.nextIncomplete) {
      const nextItem = newState.foundation.find(i => i.id === newState.nextIncomplete);
      if (nextItem) {
        const newNext = document.getElementById(`setup-item-${newState.nextIncomplete}`);
        if (newNext) {
          newNext.className = 'setup-card-item next';
          const marker = newNext.querySelector('.setup-card-item-marker');
          if (marker) { marker.textContent = 'arrow_forward'; marker.className = 'setup-card-item-marker next'; }
          const right = newNext.querySelector('.setup-card-item-right');
          if (right) right.innerHTML = '';
        }
      }
    }
  }

  // Progress bar
  const completeCount = newState.foundation.filter(i => i.complete).length;
  const percent = Math.round((completeCount / 6) * 100);
  const fill = document.querySelector('.setup-card-progress-bar-fill');
  if (fill) fill.style.width = `${percent}%`;
  const stats = document.querySelector('.setup-card-progress-stats span:first-child');
  if (stats) stats.textContent = `${completeCount} of 6 steps complete`;
  const percentLabel = document.querySelector('.setup-card-progress-stats span:last-child');
  if (percentLabel) percentLabel.textContent = `${percent}%`;

  // Transition to collapsed state
  if (!oldState.foundationComplete && newState.foundationComplete) {
    const card = document.getElementById('setup-foundation-card');
    if (card) {
      card.style.pointerEvents = 'none';
      card.style.opacity = '0.8';
      setTimeout(() => {
        _renderSetupContainer();
      }, 2000);
    }
  }
  
  // Tooltip re-binding (if any new items)
  if (typeof _bindOrbitTooltipTargets === 'function') _bindOrbitTooltipTargets();
}

function _renderCollapsedBar() {
  const s = _setupChecklistState;
  const allSet = s.allComplete || (s.power && s.power.every(i => i.complete || i.skippedByUser));
  return `
    <div class="setup-collapsed-container">
      <div class="setup-collapsed-bar">
        <div class="setup-collapsed-left">
          <span class="material-symbols-outlined" style="color:#2e7d32">check_circle</span>
          <span>${allSet ? 'All set ✓' : 'Orbit is set up'}</span>
        </div>
        <div class="setup-collapsed-right">
          <button type="button" class="setup-linux-guide-btn" onclick="_openLinuxProjectSetupGuide(this)">Set up a Linux project</button>
          ${allSet ? '' : `<button class="setup-more-btn" onclick="_togglePowerItems()">More setup</button>`}
          <div class="setup-dismiss-btn" onclick="dismissSetupCard()" title="Dismiss">
            <span class="material-symbols-outlined" style="font-size:16px">close</span>
          </div>
        </div>
      </div>
      ${_renderAgentTransportCheck()}
      <div id="setup-power-items" class="setup-power-expanded" style="display:none">
        ${(s.power || []).map(item => _renderPowerRow(item)).join('')}
      </div>
    </div>
  `;
}

function _updateAgentSetupStatus(message) {
  if (typeof message !== 'string') return;
  const status = document.getElementById('setup-agent-status');
  if (status) status.textContent = message;
  if (!_setupChecklistState) return;
  _setupChecklistState = { ..._setupChecklistState, agentSetupStatus: message };
}

async function checkCodingAgentSetup() {
  try {
    const result = await window.orbit?.firstLaunch?.checkCodingAgents?.({ skip: false });
    if (result?.message) _updateAgentSetupStatus(result.message);
    await _refreshSetupChecklist();
  } catch (err) {
    console.warn('[setup-checklist] agent recheck failed', err);
  }
}

async function skipCodingAgentSetup() {
  try {
    await window.orbit?.firstLaunch?.checkCodingAgents?.({ skip: true });
    await _refreshSetupChecklist();
  } catch (err) {
    console.warn('[setup-checklist] agent skip failed', err);
  }
}

function _renderPowerRow(item) {
  const label = SETUP_ITEM_LABELS[item.id] || item.id;
  const desc = SETUP_ITEM_DESCS[item.id] || '';
  const complete = item.complete;
  const skipped = item.skippedByUser;

  return `
    <div class="setup-power-row">
      <div class="setup-power-info">
        <div class="setup-power-label">
          ${esc(label)}
          ${complete ? (skipped ? '<span class="setup-card-item-badge skipped" style="margin-left:6px">skipped</span>' : '<span class="setup-card-item-badge auto" style="margin-left:6px">✓</span>') : ''}
        </div>
        <div class="setup-power-desc">${esc(desc)}</div>
      </div>
      <div class="setup-power-actions">
        ${!complete ? `
          <button class="setup-power-btn skip" onclick="skipPowerItem('${item.id}')">Skip</button>
        ` : ''}
      </div>
    </div>
  `;
}

function _togglePowerItems(forceShow = false) {
  _setupPowerExpanded = forceShow || !_setupPowerExpanded;
  const el = document.getElementById('setup-power-items');
  if (el) el.style.display = _setupPowerExpanded ? 'block' : 'none';
}

function _renderPowerTourBanner() {
  return `
    <div class="setup-tour-banner">
      <div class="setup-tour-header">
        <span class="setup-tour-title">New: Node MCP and multi-machine support</span>
        <div class="setup-dismiss-btn" onclick="dismissPowerTour()" title="Dismiss">
          <span class="material-symbols-outlined" style="font-size:16px">close</span>
        </div>
      </div>
      <div class="setup-tour-body">
        <span>Node MCP and multi-machine support are now available.</span>
      </div>
    </div>
  `;
}

async function dismissSetupCard() {
  try {
    await fetch('/api/setup-checklist/dismiss-card', { method: 'POST' });
    _refreshSetupChecklist();
  } catch (err) { console.warn('[setup-checklist] dismiss failed', err); }
}

async function dismissPowerTour() {
  try {
    await fetch('/api/setup-checklist/dismiss-power-tour', { method: 'POST' });
    _refreshSetupChecklist();
  } catch (err) { console.warn('[setup-checklist] dismiss tour failed', err); }
}

async function skipPowerItem(id) {
  try {
    await fetch('/api/setup-checklist/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, override: true, skippedByUser: true })
    });
    _refreshSetupChecklist();
  } catch (err) { console.warn('[setup-checklist] skip failed', err); }
}

async function showSetupCard() {
  await _refreshSetupChecklist();
}

window.showSetupCard = showSetupCard;

// ════════════════════════════════════════════════════════════════════════
// Apollo Minimize-to-Button Ghost Animation (Phase S.2)
// ════════════════════════════════════════════════════════════════════════
// When the Apollo window closes, the main process hands this renderer the
// window's screen bounds. We animate a "ghost" element from that position
// back toward the Apollo pill button so the user always sees where Apollo went.
// The reverse runs when Apollo reopens. The Apollo pill also carries an
// amber "attention" state while the setup Foundation is still incomplete.

var _apolloActiveGhost = null;            // the single in-flight ghost element
var _apolloAttentionPulseTimer = null;    // timer that ends the 10s attention pulse
var _apolloTooltipEl = null;              // the one-time minimize tooltip element
var _apolloBtnBaseAriaLabel = null;       // the pill's original aria-label, captured once
var _apolloAutoOpenAttempted = false;     // first-launch auto-open guard (once per session)
var _apolloAutoOpenPoll = null;           // bounded poller that waits for renderer state

const APOLLO_PILL_ID = 'apollo-pill-btn';

/** Wire the IPC listeners. Dashboard renderer only — never the Apollo window. */
function _initApolloMinimizeAnimation() {
  if (location.hash === '#apollo') return;       // skip inside the Apollo window
  if (!window.orbit) return;                     // browser-only mode — no IPC
  window.orbit.onApolloClosing?.((data) => { _onApolloClosing(data || {}); });
  window.orbit.onApolloOpening?.((data) => { _onApolloOpening(data || {}); });
}

/** Translate Apollo's screen-pixel bounds into dashboard DOM coordinates. */
async function _apolloScreenToDOM(screenBounds) {
  try {
    if (!screenBounds || !window.orbit?.getWindowScreenPosition) return null;
    const winPos = await window.orbit.getWindowScreenPosition();
    if (!winPos) return null;
    return {
      x: screenBounds.x - winPos.x,
      y: screenBounds.y - winPos.y,
      width: screenBounds.width,
      height: screenBounds.height,
    };
  } catch {
    return null;
  }
}

/** Create the shared ghost element (static styling lives in .apollo-ghost). */
function _createApolloGhost() {
  const ghost = document.createElement('div');
  ghost.className = 'apollo-ghost';
  ghost.setAttribute('aria-hidden', 'true');
  return ghost;
}

/** Close: ghost shrinks from the Apollo window position into the pill. */
async function _onApolloClosing(payload) {
  if (location.hash === '#apollo') return;
  const screenBounds = payload && payload.screenBounds;

  // Record the dismissal — the server increments the count only while the
  // setup Foundation is still incomplete. Fire-and-forget; the post-animation
  // GET (~220ms later) reads the updated count.
  if (payload?.recordDismissal !== false) {
    fetch('/api/setup-checklist/record-arc-dismiss', { method: 'POST' }).catch(() => {});
  }

  const apolloBtn = document.getElementById(APOLLO_PILL_ID);
  const domBounds = await _apolloScreenToDOM(screenBounds);

  if (!apolloBtn || !domBounds) {
    // Can't draw the ghost — still run the post-close button steps.
    _triggerApolloButtonPulseOnce();
    _onApolloCloseComplete();
    return;
  }

  // Cancel any in-flight ghost so only one ever exists in the DOM.
  if (_apolloActiveGhost) { _apolloActiveGhost.remove(); _apolloActiveGhost = null; }

  const btnRect = apolloBtn.getBoundingClientRect();
  const ghost = _createApolloGhost();
  ghost.style.left = `${domBounds.x}px`;
  ghost.style.top = `${domBounds.y}px`;
  ghost.style.width = `${domBounds.width}px`;
  ghost.style.height = `${domBounds.height}px`;
  ghost.style.borderRadius = '12px';
  ghost.style.transformOrigin = `${btnRect.left + btnRect.width / 2 - domBounds.x}px ${btnRect.top + btnRect.height / 2 - domBounds.y}px`;
  ghost.style.transform = 'scale(1)';
  ghost.style.opacity = '1';
  ghost.style.transition = 'transform 200ms cubic-bezier(0.4, 0, 0.2, 1), opacity 200ms cubic-bezier(0.4, 0, 0.2, 1)';
  document.body.appendChild(ghost);
  _apolloActiveGhost = ghost;

  // Double rAF forces a layout paint between the initial and final styles.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    ghost.style.transform = 'scale(0)';
    ghost.style.opacity = '0';
  }));

  setTimeout(() => {
    ghost.remove();
    if (_apolloActiveGhost === ghost) _apolloActiveGhost = null;
    _triggerApolloButtonPulseOnce();
    _onApolloCloseComplete();
  }, 220);
}

/** Open: ghost expands from the pill out to the Apollo window position. */
async function _onApolloOpening(payload) {
  if (location.hash === '#apollo') return;
  const screenBounds = payload && payload.screenBounds;

  if (_apolloActiveGhost) { _apolloActiveGhost.remove(); _apolloActiveGhost = null; }

  const apolloBtn = document.getElementById(APOLLO_PILL_ID);
  const domBounds = await _apolloScreenToDOM(screenBounds);
  if (!apolloBtn || !domBounds) return;

  const btnRect = apolloBtn.getBoundingClientRect();
  const ghost = _createApolloGhost();
  ghost.style.left = `${btnRect.left + btnRect.width / 2}px`;
  ghost.style.top = `${btnRect.top + btnRect.height / 2}px`;
  ghost.style.width = '0px';
  ghost.style.height = '0px';
  ghost.style.borderRadius = '50%';
  ghost.style.opacity = '0';
  document.body.appendChild(ghost);
  _apolloActiveGhost = ghost;

  requestAnimationFrame(() => requestAnimationFrame(() => {
    ghost.style.left = `${domBounds.x}px`;
    ghost.style.top = `${domBounds.y}px`;
    ghost.style.width = `${domBounds.width}px`;
    ghost.style.height = `${domBounds.height}px`;
    ghost.style.opacity = '1';
    ghost.style.borderRadius = '12px';
  }));

  setTimeout(() => {
    ghost.remove();
    if (_apolloActiveGhost === ghost) _apolloActiveGhost = null;
  }, 320);
}

/** One-shot 600ms pulse on the Apollo pill when Apollo animates in or out. */
function _triggerApolloButtonPulseOnce() {
  const btn = document.getElementById(APOLLO_PILL_ID);
  if (!btn) return;
  btn.classList.remove('apollo-btn--pulse-once');
  void btn.offsetWidth;                          // force reflow to restart it
  btn.classList.add('apollo-btn--pulse-once');
  // Independent timer — only ever clears the one-shot class, never the
  // sustained attention pulse.
  setTimeout(() => btn.classList.remove('apollo-btn--pulse-once'), 620);
}

/** Single post-close fetch — shared by the tooltip and attention state. */
async function _onApolloCloseComplete() {
  let checklist;
  try {
    const res = await fetch('/api/setup-checklist');
    checklist = await res.json();
  } catch {
    return;                                      // can't read state — skip silently
  }
  _maybeShowMinimizeTooltip(checklist);
  _updateApolloButtonAttentionState(checklist);
}

/** First close ever: show a 2s tooltip on the pill, then never again. */
function _maybeShowMinimizeTooltip(checklist) {
  if (!checklist || checklist.apolloMinimizeTooltipShown) return;
  const btn = document.getElementById(APOLLO_PILL_ID);
  if (!btn) return;
  _showApolloTooltip(btn, 'Apollo is here when you need it. Click any time to chat.');
  setTimeout(() => _hideApolloTooltip(), 2000);
  // Persist the flag — fire-and-forget; if it fails the tooltip shows again.
  fetch('/api/setup-checklist/mark-tooltip-shown', { method: 'POST' }).catch(() => {});
}

/** Drive the Apollo pill's amber attention state from checklist state. */
function _updateApolloButtonAttentionState(checklist) {
  const btn = document.getElementById(APOLLO_PILL_ID);
  if (!btn || !checklist) return;
  if (_apolloBtnBaseAriaLabel === null) {
    _apolloBtnBaseAriaLabel = btn.getAttribute('aria-label') || 'Open Apollo';
  }
  const dismissCount = checklist.setupArcDismissCount || 0;

  // Don't flash amber during active onboarding — the user is being guided already.
  // After exit, a fresh checklist fetch will re-drive this correctly.
  if (checklist.suppressed) {
    btn.classList.remove('apollo-btn--attention', 'apollo-btn--pulse-attention', 'orbit-highlight-pulse');
    if (_apolloAttentionPulseTimer) {
      clearTimeout(_apolloAttentionPulseTimer);
      _apolloAttentionPulseTimer = null;
    }
    btn.setAttribute('aria-label', _apolloBtnBaseAriaLabel);
    return;
  }

  if (checklist.foundationComplete) {
    // Foundation done — clear all attention state.
    btn.classList.remove('apollo-btn--attention', 'apollo-btn--pulse-attention', 'orbit-highlight-pulse');
    if (_apolloAttentionPulseTimer) {
      clearTimeout(_apolloAttentionPulseTimer);
      _apolloAttentionPulseTimer = null;
    }
    btn.setAttribute('aria-label', _apolloBtnBaseAriaLabel);
    return;
  }

  // Foundation incomplete — amber accent always on, and it must pulse (never a
  // flat static border) per the shared highlight rule (#2845).
  btn.classList.add('apollo-btn--attention', 'orbit-highlight-pulse');
  // Pulse for 10s after a close, but only until the user has dismissed Apollo
  // 3 times — past that the static accent stays but the nagging pulse stops.
  if (dismissCount < 3) {
    _startApolloAttentionPulse(btn);
  }
  btn.setAttribute('aria-label', 'Apollo (setup in progress — click to continue)');
}

function _clearApolloButtonAttentionState() {
  const btn = document.getElementById(APOLLO_PILL_ID);
  if (!btn) return;
  btn.classList.remove('apollo-btn--attention', 'apollo-btn--pulse-attention', 'orbit-highlight-pulse');
  if (_apolloAttentionPulseTimer) {
    clearTimeout(_apolloAttentionPulseTimer);
    _apolloAttentionPulseTimer = null;
  }
  if (_apolloBtnBaseAriaLabel !== null) {
    btn.setAttribute('aria-label', _apolloBtnBaseAriaLabel);
  }
}

/** Start (or restart) the 10s attention pulse, replacing any running timer. */
function _startApolloAttentionPulse(btn) {
  btn.classList.remove('apollo-btn--pulse-attention');
  void btn.offsetWidth;                          // force reflow to restart it
  btn.classList.add('apollo-btn--pulse-attention');
  // Tracked separately from the one-shot pulse so the 10s window is never cut
  // short by the 620ms one-shot cleanup.
  if (_apolloAttentionPulseTimer) clearTimeout(_apolloAttentionPulseTimer);
  _apolloAttentionPulseTimer = setTimeout(() => {
    btn.classList.remove('apollo-btn--pulse-attention');
    _apolloAttentionPulseTimer = null;
  }, 10000);
}

/**
 * First-launch auto-open (#2845): on a fresh install with no projects, open
 * Apollo automatically so onboarding starts with zero user action. Fires at
 * most once per session and never while the sign-in overlay is up — in that
 * flow the main process opens Apollo itself after OAuth.
 */
async function _maybeAutoOpenApolloFirstLaunch() {
  if (_apolloAutoOpenAttempted) return;
  if (location.hash === '#apollo') return;          // never inside the Apollo window
  if (!window.orbit?.firstLaunch?.openOrbit) return;
  if (window._orbitFirstLaunchApolloHandoffPending === true) return;

  // Never fight the first-launch sign-in overlay — main opens Apollo after OAuth.
  const overlay = document.getElementById('first-launch-overlay');
  if (overlay && overlay.dataset.visible === 'true') return;

  // Only a genuine first launch (onboarding never completed) qualifies.
  let fl = null;
  try { fl = await window.orbit.firstLaunch.getState?.(); } catch { /* ignore */ }
  if (fl && fl.firstLaunchCompleted === true) { _apolloAutoOpenAttempted = true; return; }

  // The overlay check above reads a DOM flag the overlay sets about itself, so it
  // is only true once the overlay has actually rendered. This runs on a 1s beat
  // after paint, which on a fresh install wins that race -- the flag is still
  // unset, the guard passes, and we auto-fire openOrbit() behind an overlay that
  // is about to take over the sign-in flow. Observed 2026-09-01: a Fresh Start
  // sandbox launch auto-opened, ran reset-full, failed, and left the user in the
  // dashboard having never been shown a sign-in screen or onboarding at all.
  // firstLaunch comes from main's own _getFirstLaunchState() and does not depend
  // on the renderer having painted anything, so it settles the race properly:
  // when main says this launch belongs to first-launch, the overlay owns it and
  // auto-open must stay out of the way. Deliberately NOT latching
  // _apolloAutoOpenAttempted here -- this is "not yet, someone else is driving",
  // not "already handled", and latching would permanently disable the legitimate
  // auto-open for the rest of the session.
  if (fl && fl.firstLaunch === true) return;

  // Only when the user has no projects yet — the true fresh-start signal.
  const statuses = (window.state && Array.isArray(window.state.statuses)) ? window.state.statuses : null;
  if (statuses === null) return;                    // state not loaded yet — retry next tick
  if (statuses.length > 0) { _apolloAutoOpenAttempted = true; return; }

  _apolloAutoOpenAttempted = true;
  // Small beat so the dashboard is visibly painted before Apollo appears.
  setTimeout(() => {
    try { window.orbit.firstLaunch.openOrbit(); } catch { /* main handles the open */ }
  }, 1000);
}

/** SSE: new auto-detected setup progress reactivates the attention pulse. */
async function _reactivateApolloAttentionFromSse() {
  if (location.hash === '#apollo') return;
  let checklist;
  try {
    const res = await fetch('/api/setup-checklist');
    checklist = await res.json();
  } catch {
    return;
  }
  _updateApolloButtonAttentionState(checklist);
}

/** Minimal one-time tooltip anchored just below the Apollo pill. */
function _showApolloTooltip(anchor, text) {
  _hideApolloTooltip();
  const tip = document.createElement('div');
  tip.className = 'apollo-minimize-tooltip';
  tip.setAttribute('role', 'tooltip');
  tip.textContent = text;
  document.body.appendChild(tip);
  const r = anchor.getBoundingClientRect();
  const tr = tip.getBoundingClientRect();
  let left = r.left + r.width / 2 - tr.width / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - tr.width - 8));
  tip.style.left = `${left}px`;
  tip.style.top = `${r.bottom + 8}px`;           // pill sits in the titlebar — open below
  requestAnimationFrame(() => tip.classList.add('visible'));
  _apolloTooltipEl = tip;
}

function _hideApolloTooltip() {
  if (!_apolloTooltipEl) return;
  const el = _apolloTooltipEl;
  _apolloTooltipEl = null;
  el.classList.remove('visible');
  setTimeout(() => el.remove(), 200);
}

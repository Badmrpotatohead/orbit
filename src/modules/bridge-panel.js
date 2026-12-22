// src/modules/bridge-panel.js
// Bridge — Orbit Inter-Instance Relay right-rail panel (#2769/#2775, Layer 1).
// Direction B "Bridge Console" composition (handoff §5).
// Part B: live sivants-api calls via /api/bridge/* local proxy.
// All tokens are vault-side; the renderer never sees raw auth values.
//
// Classic <script> — no import/export. Attaches window.bridgePanel.

(function (g) {
  'use strict';

  const BRIDGE_BASE = '/api/bridge';
  const NODE_BASE = '/api/node-channel';
  const BRIEF_TIMEOUT_MS = 6500;
  const DEFAULT_SESSION_BUDGET = 20;

  // One ownership boundary for the panel, including its initial badge refresh.
  // A generation fences non-cancellable work (clipboard, queued SSE callbacks,
  // and responses whose transport ignores abort) across close/reopen.
  let _generation = 0;
  let _disposed = false;
  let _initialized = false;
  const _timeouts = new Set();
  const _intervals = new Set();
  const _requests = new Map();
  const _isCurrent = generation => !_disposed && generation === _generation;

  function _guard(callback) {
    const generation = _generation;
    return (...args) => {
      if (_isCurrent(generation)) return callback(...args);
    };
  }

  function _setTimeout(callback, delay) {
    if (_disposed) return null;
    const guarded = _guard(callback);
    const timer = setTimeout(() => {
      _timeouts.delete(timer);
      guarded();
    }, delay);
    _timeouts.add(timer);
    return timer;
  }

  function _clearTimeout(timer) {
    clearTimeout(timer);
    _timeouts.delete(timer);
  }

  function _setInterval(callback, delay) {
    if (_disposed) return null;
    const timer = setInterval(_guard(callback), delay);
    _intervals.add(timer);
    return timer;
  }

  function _clearInterval(timer) {
    clearInterval(timer);
    _intervals.delete(timer);
  }

  async function _ownedFetch(url, options = {}) {
    const generation = _generation;
    const controller = new AbortController();
    const abort = () => controller.abort();
    const release = () => {
      _requests.delete(controller);
      options.signal?.removeEventListener('abort', abort);
    };
    if (!_isCurrent(generation)) { controller.abort(); throw new Error('Bridge closed'); }
    _requests.set(controller, release);
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener('abort', abort, { once: true });
    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      if (!_isCurrent(generation)) { controller.abort(); throw new Error('Bridge closed'); }
      const json = response.json.bind(response);
      response.json = async () => {
        try {
          if (!_isCurrent(generation)) throw new Error('Bridge closed');
          return await json();
        } finally { release(); }
      };
      // Keep ownership through body consumption; write-only responses are held
      // until disposal as their bodies may still be streaming.
      return response;
    } catch (error) {
      release();
      throw error;
    }
  }

  // ── Tokens (documented Orbit palette — no new tokens introduced) ───────────
  const BR = {
    amber: (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)'), blue: (globalThis.orbitThemeColor?.('--parchment-blue') ?? 'var(--parchment-blue)'), green: (globalThis.orbitThemeColor?.('--parchment-green') ?? 'var(--parchment-green)'),
    yellow: (globalThis.orbitThemeColor?.('--parchment-yellow') ?? 'var(--parchment-yellow)'), red: (globalThis.orbitThemeColor?.('--parchment-red') ?? 'var(--parchment-red)'), purple: (globalThis.orbitThemeColor?.('--parchment-purple') ?? 'var(--parchment-purple)'), orange: (globalThis.orbitThemeColor?.('--parchment-orange') ?? 'var(--parchment-orange)'),
    bg: (globalThis.orbitThemeColor?.('--parchment-background') ?? 'var(--parchment-background)'), bgRaised: (globalThis.orbitThemeColor?.('--parchment-background-raised') ?? 'var(--parchment-background-raised)'),
    surface: (globalThis.orbitThemeColor?.('--parchment-surface') ?? 'var(--parchment-surface)'), surfaceLo: (globalThis.orbitThemeColor?.('--parchment-surface-low') ?? 'var(--parchment-surface-low)'),
    border: (globalThis.orbitThemeColor?.('--parchment-border') ?? 'var(--parchment-border)'), borderHi: (globalThis.orbitThemeColor?.('--parchment-border-strong') ?? 'var(--parchment-border-strong)'),
    textHi: (globalThis.orbitThemeColor?.('--parchment-text-high') ?? 'var(--parchment-text-high)'), text: (globalThis.orbitThemeColor?.('--parchment-text') ?? 'var(--parchment-text)'),
    textMuted: (globalThis.orbitThemeColor?.('--parchment-text-muted') ?? 'var(--parchment-text-muted)'), textDim: (globalThis.orbitThemeColor?.('--parchment-text-dim') ?? 'var(--parchment-text-dim)'),
    amberSoft: 'rgba(123,79,30,0.05)', amberDim: 'rgba(123,79,30,0.10)', amberLine: '#7B4F1E40',
    trackOff: '#D6C9AE',
    mono: "'Geist Mono',ui-monospace,'SF Mono',monospace",
    sans: "'Geist',system-ui,sans-serif",
  };

  const TIP = (globalThis.orbitThemeColor?.('--parchment-amber') ?? 'var(--parchment-amber)');

  const BR_TYPES = {
    query:      { c: BR.blue,   icon: 'help',            label: 'query' },
    finding:    { c: BR.purple, icon: 'search_insights', label: 'finding' },
    proposal:   { c: BR.green,  icon: 'lightbulb',       label: 'proposal' },
    response:   { c: BR.amber,  icon: 'reply',           label: 'response' },
    screenshot: { c: BR.orange, icon: 'image',           label: 'screenshot' },
  };

  const BR_HEALTH = {
    connected: { c: BR.green,  label: 'connected',     glow: true },
    waiting:   { c: BR.amber,  label: 'reply waiting', glow: true },
    'invite-pending': { c: BR.amber, label: 'invite pending', glow: false },
    paused:    { c: BR.yellow, label: 'paused',        glow: false },
    revoked:   { c: BR.red,    label: 'revoked',       glow: false },
    closed:    { c: BR.red,    label: 'closed',        glow: false },
    expired:   { c: BR.red,    label: 'expired',       glow: false },
    unavailable: { c: BR.red,  label: 'unavailable',   glow: false },
    'needs-reconnect': { c: BR.yellow, label: 'needs reconnect', glow: false },
  };

  const INBOX_WATCHER_COMMAND = 'scripts/watch-node-inbox.sh';

  // ── Live data store (replaces BRIDGE_MOCK) ──────────────────────────────────
  const _store = {
    self: { name: 'You', org: 'Orbit', initial: 'C', side: 'us' },
    channels: [],
    nodes: [],
    handoffs: [],
    notes: [],
    handoffMeta: { page: 1, totalPages: 1, total: 0, limits: null, cachedAt: null, stale: false },
  };
  // The drawer can be closed while an operator is still waiting on a reply.
  // Keep a small, renderer-only SSE watch for known channels so the rail badge
  // remains useful without retaining the full panel DOM or its request state.
  const _backgroundChannels = new Map();
  const _backgroundSources = new Map();
  let _backgroundUnreadTotal = 0;
  const BRIDGE_ALERT_THROTTLE_MS = 5000;
  let _bridgeAudioContext = null;
  let _bridgeAudioGestureBound = false;
  let _bridgeAudioGestureHandler = null;
  let _lastBridgeAlertAt = 0;
  let _bridgeAlertTimer = null;
  let _pendingBridgeAlert = null;

  // ── Volatile UI state ────────────────────────────────────────────────────────
  const _ui = {
    state: 'list',
    activeChannelId: null,
    editingDraft: false,
    confirm: null,
    modal: null,         // { type: 'new-channel' | 'join' }
    loading: false,
    connStatus: 'connecting',  // 'connecting' | 'sse' | 'polling' | 'offline' | 'invalid-token'
    seenIds: new Set(),
    sseSource: null,
    pollTimer: null,
    reconnectTimer: null,
    pollIntervalMs: 15000,
    initialPollSynced: false,
    lastPollAt: 0,
    _pipReset: false,
    _briefSeq: 0,
    vaultTokenLoading: false,
    channelListStale: false,
    tab: 'bridge',
    nodeLoading: false,
    nodeError: null,
    nodeUnread: 0,
    handoffsExpanded: false,
    bridgeUnread: 0,
    openHandoff: null,
    handoffLoading: false,
    showInboxWatcherSetup: false,
    unreadTotal: 0,
    replyThreadId: null,
  };
  const _initialUi = { ..._ui };

  // ── Small helpers ────────────────────────────────────────────────────────────
  function _esc(s) {
    if (typeof g.esc === 'function') return g.esc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function _icon(name, size, style) {
    return `<span class="material-symbols-rounded" style="font-size:${size || 14}px;${style || ''}">${name}</span>`;
  }

  function _root() { return document.getElementById('bridge-panel-root'); }

  function _parseInviteTokenInput(value) {
    const input = String(value || '').trim();
    if (!input) return { token: '', error: null };
    if (!/^https?:\/\//i.test(input)) return { token: input, error: null };

    try {
      const url = new URL(input);
      const match = url.pathname.match(/^\/join\/([^/]+)\/?$/);
      if (url.protocol !== 'https:' || url.hostname !== 'bridge.sivants.com' || !match) {
        return { token: '', error: 'Use a bridge.sivants.com invite link or paste the raw invite token.' };
      }
      const token = decodeURIComponent(match[1]).trim();
      return token
        ? { token, error: null }
        : { token: '', error: 'The invite link does not contain an invite token.' };
    } catch {
      return { token: '', error: 'The invite link is not valid.' };
    }
  }

  function _toast(msg, type) {
    if (_disposed) return;
    if (typeof g.showToast === 'function') { try { g.showToast(msg, type || 'success'); return; } catch (e) { /* fall through */ } }
    const root = _root();
    if (!root) return;
    let host = document.getElementById('br-local-toast');
    if (!host) {
      host = document.createElement('div');
      host.id = 'br-local-toast';
      host.style.cssText = 'position:absolute;left:50%;bottom:64px;transform:translateX(-50%);z-index:40;pointer-events:none';
      root.appendChild(host);
    }
    host.innerHTML = `<div class="br-toast" style="background:${BR.textHi};color:#fff;font:600 11.5px/1.3 ${BR.sans};padding:7px 13px;border-radius:999px;box-shadow:0 6px 18px -8px rgba(0,0,0,0.45);white-space:nowrap">${_esc(msg)}</div>`;
    _clearTimeout(host._t);
    host._t = _setTimeout(() => { host.innerHTML = ''; }, 2400);
  }

  function _relTime(iso) {
    if (!iso) return 'just now';
    try {
      const diff = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
      if (diff < 5) return 'just now';
      if (diff < 60) return `${diff}s ago`;
      if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
      if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
      return `${Math.floor(diff / 86400)}d ago`;
    } catch {
      return 'just now';
    }
  }

  function _handoffListIsStale(files, cachedAt) {
    const cacheTime = Date.parse(cachedAt || '');
    if (!Number.isFinite(cacheTime)) return false;
    return files.some((file) => {
      const modifiedTime = Date.parse(file?.lastModified || '');
      return Number.isFinite(modifiedTime) && modifiedTime > cacheTime;
    });
  }

  function _activeChannel() {
    if (_ui.activeChannelId) {
      const found = _store.channels.find(c => c.id === _ui.activeChannelId);
      if (found) return found;
    }
    return _store.channels[0] || null;
  }

  function _briefExpandedKey(channelId) {
    return `orbit.bridge.brief.expanded.${channelId}`;
  }

  function _isBriefExpanded(channelId) {
    try {
      const stored = localStorage.getItem(_briefExpandedKey(channelId));
      return stored == null ? true : stored !== '0';
    } catch {
      return true;
    }
  }

  function _setBriefExpanded(channelId, expanded) {
    try { localStorage.setItem(_briefExpandedKey(channelId), expanded ? '1' : '0'); } catch { /* ignore */ }
  }

  function _normalizeBrief(raw, ch) {
    if (!raw || typeof raw !== 'object') return null;
    const participantsRaw = Array.isArray(raw.participants) ? raw.participants : (ch?.participants || []);
    const participants = participantsRaw.map(_normalizeParticipant);
    const purpose = raw.purpose || ch?.purpose || '';
    const exchangesRemaining = raw.exchanges_remaining ?? raw.remaining_exchanges ?? raw.exchangesRemaining
      ?? (ch?.budget ? Math.max(0, (ch.budget.total || 0) - (ch.budget.used || 0)) : null);
    const groundRules = raw.ground_rules || raw.groundRules || raw.rules || raw.ground_rules_line
      || 'Human-gated replies only. No tool access, queue access, or vault access.';
    return {
      purpose,
      participants,
      exchangesRemaining,
      groundRules: Array.isArray(groundRules) ? groundRules.join(' · ') : groundRules,
    };
  }

  function _applyBrief(channelId, briefRaw) {
    const ch = _store.channels.find(c => c.id === channelId);
    if (!ch) return;
    const brief = _normalizeBrief(briefRaw, ch);
    if (!brief) return;
    ch.brief = brief;
    ch.briefSuppressed = false;
    if (brief.purpose) ch.purpose = brief.purpose;
    if (brief.participants && brief.participants.length) ch.participants = brief.participants;
  }

  function _isConsoleState(s) {
    return ['stream', 'draft', 'budget', 'revoked', 'offline', 'send-failed', 'send-blocked', 'sse-disconnected'].includes(s);
  }

  // ── Data normalization (API → mock shape) ────────────────────────────────────
  // Maps API response fields to the shape assumed by rendering functions.
  // Logs shape mismatches to help catch API divergence (constraint: do not fix mismatches in API client).

  function _normalizeParticipant(raw) {
    const displayName = raw.display_name || raw.displayName || raw.name || raw.email || '';
    const role = raw.role || raw.participant_role || raw.side || '';
    return {
      id:      raw.id || raw.participant_id || raw._id || String(Math.random()),
      name:    displayName || 'Participant',
      displayName,
      initial: (displayName || 'P')[0].toUpperCase(),
      side:    raw.side || 'them',
      role,
      isOwner: raw.is_owner === true || raw.owner === true || String(role).toLowerCase() === 'owner' || raw.side === 'us',
      grant:   raw.grant || raw.role || 'read-only',
      expires: raw.expires || (raw.expires_at ? _relTime(raw.expires_at).replace(' ago', '') : 'unknown'),
      status:  raw.status || 'active',
      org:     raw.org_label || raw.org || raw.organization || raw.company || '',
    };
  }

  function _normalizeMessage(raw) {
    // Log if known fields are missing (shape mismatch detection)
    if (!raw.id && !raw.message_id && !raw._id) {
      console.warn('[bridge] message missing id field — shape mismatch?', Object.keys(raw));
    }
    return {
      id:            raw.id || raw.message_id || raw._id || String(Math.random()),
      side:          raw.side || (raw.sender_type === 'owner' ? 'us' : 'them'),
      author:        raw.author || raw.sender_name || raw.sender_id || 'them',
      artifact_type: raw.artifact_type || 'response',
      ts:            raw.ts || _relTime(raw.created_at || raw.timestamp || raw.sent_at),
      content:       raw.content || raw.body || raw.text || '',
      createdAt:     raw.created_at || raw.timestamp || raw.sent_at || null,
      data:          raw.data || null,
      shot:          raw.shot || null,
      judge_verdict: raw.judge_verdict || null,
      judge_reason:  raw.judge_reason || null,
    };
  }

  function _normalizeDraft(raw, ch) {
    if (!raw || typeof raw !== 'object') return null;
    return {
      pending_id:   raw.pending_id || raw.id || null,
      body:         raw.body || raw.content || raw.text || '',
      artifact_type: raw.artifact_type || 'response',
      recipient:    raw.recipient || ch?.counterpart?.name || 'counterpart',
      confidence:   raw.confidence || 'awaiting approval',
      expires_at:   raw.expires_at || null,
      judge_verdict: raw.judge_verdict || null,
      judge_reason: raw.judge_reason || raw.reason || null,
    };
  }

  function _messageMatchesDraft(ch, raw) {
    return !!ch?.draft
      && ch.draft.body === (raw.content || raw.body || raw.text || '')
      && ch.draft.artifact_type === (raw.artifact_type || 'response');
  }

  function _normalizeChannel(raw, storedMeta) {
    const messages  = (raw.messages  || []).map(_normalizeMessage);
    const participants = (raw.participants || []).map(_normalizeParticipant);
    const needsReconnect = raw.needs_reconnect === true || raw.needsReconnect === true
      || storedMeta?.needs_reconnect === true || storedMeta?.needsReconnect === true;
    const unavailable = !needsReconnect && (raw.unavailable === true || storedMeta?.unavailable === true);

    const budgetUsed  = raw.session_exchanges_used ?? raw.budget?.used ?? 0;
    const budgetTotal = raw.session_budget          ?? raw.budget?.total ?? 20;

    const status = raw.status || raw.participant_status || 'active';

    const lastReadAt = (() => {
      try { return localStorage.getItem(`orbit.bridge.read.${raw.id || raw.channel_id || storedMeta?.id}`); }
      catch { return null; }
    })();
    const lastReadMs = Date.parse(lastReadAt || '');
    const isUnreadIncoming = message => message.side === 'them'
      && (!Number.isFinite(lastReadMs) || Date.parse(message.createdAt || '') > lastReadMs);
    const unread = raw.unread_count ?? messages.filter(isUnreadIncoming).length;
    const latestMessage = messages.length ? messages[messages.length - 1] : null;
    const latestIsUnreadIncoming = latestMessage?.side === 'them'
      && (raw.unread_count !== undefined ? Number(raw.unread_count) > 0 : isUnreadIncoming(latestMessage));
    const terminal = raw.participant_terminal_status;
    const health = terminal              ? terminal
                 : needsReconnect        ? 'needs-reconnect'
                 : unavailable           ? 'unavailable'
                 : status === 'invited'  ? 'invite-pending'
                 : status === 'paused'   ? 'paused'
                 : status === 'closed'   ? 'revoked'
                 : status === 'revoked'  ? 'revoked'
                 : raw.health === 'waiting' && latestIsUnreadIncoming ? 'waiting'
                 : raw.health === 'waiting' ? 'connected'
                 : raw.health            || 'connected';

    const note = budgetUsed >= budgetTotal ? 'budget reached'
               : (raw.note || null);

    const counterpart = participants.find(participant => !participant.isOwner && participant.displayName) || null;
    const counterpartName = counterpart?.displayName || 'Invite pending - no one has joined yet';
    const counterpartOrg = counterpart?.org || '';
    return {
      id:           raw.id || raw.channel_id || storedMeta?.id,
      topic:        raw.topic || raw.name || storedMeta?.topic || storedMeta?.name || '',
      purpose:      raw.purpose || storedMeta?.purpose || '',
      needsReconnect,
      unavailable,
      unavailableReason: raw.unavailableReason || raw.unavailable_reason
        || storedMeta?.unavailableReason || storedMeta?.unavailable_reason || null,
      counterpart: {
        name:    counterpartName,
        first:   counterpartName.split(' ')[0],
        org:     counterpartOrg,
        initial: (counterpart?.initial || counterpartName[0] || '?').toUpperCase(),
        side:    'them',
        author:  'them',
      },
      health,
      delivery:     raw.delivery || 'sse',
      budget:       { used: budgetUsed, total: budgetTotal },
      lastActivity: _relTime(raw.last_message_at || raw.updated_at),
      sincePoll:    '0s',
      note,
      messages,
      participants,
      brief:        _normalizeBrief(raw.brief || storedMeta?.brief, null),
      briefLoading: false,
      briefSuppressed: false,
      draft:        _normalizeDraft(raw.draft || storedMeta?.draft, {
        counterpart: { name: counterpartName },
      }),
      invite:       raw.invite || { token: '(loading)', expires: '', grant: 'read-only' },
      legacySharedInvite: raw.legacy_shared_invite === true
        || raw.shared_owner_invite === true
        || raw.owner_token_shared === true
        || storedMeta?.legacySharedInvite === true,
      legacyAttributionDate: raw.legacy_attribution_before || raw.legacy_shared_invite_before
        || raw.shared_invite_before || raw.created_at || storedMeta?.legacyAttributionDate || null,
      digest:       raw.digest || raw.session_digest || '',
      lastSeen:     _relTime(raw.last_seen_at || raw.updated_at),
      unread: Math.max(0, Number(unread) || 0),
    };
  }

  // ── Deduplication ─────────────────────────────────────────────────────────────
  function _dedupeMessages(existing, incoming) {
    const result = existing.slice();
    for (const msg of incoming) {
      if (!msg.id || _ui.seenIds.has(msg.id)) continue;
      _ui.seenIds.add(msg.id);
      result.push(msg);
    }
    return result;
  }

  function _seedSeenIds(messages) {
    for (const m of (messages || [])) {
      if (m.id) _ui.seenIds.add(m.id);
    }
  }

  function _bridgeAlertsEnabled() {
    return g.state?.settings?.bridgeAlertsEnabled !== false;
  }

  function _bridgeAudio() {
    if (_bridgeAudioContext) return _bridgeAudioContext;
    const AudioContext = g.AudioContext || g.webkitAudioContext;
    if (!AudioContext) return null;
    try { _bridgeAudioContext = new AudioContext(); } catch { return null; }
    return _bridgeAudioContext;
  }

  function _resumeBridgeAudio() {
    const context = _bridgeAudio();
    if (context?.state === 'suspended') context.resume().catch(() => {});
  }

  function _bindBridgeAudioGesture() {
    if (_bridgeAudioGestureBound) return;
    _bridgeAudioGestureBound = true;
    _bridgeAudioGestureHandler = () => {
      _bridgeAudioGestureBound = false;
      _bridgeAudioGestureHandler = null;
      _resumeBridgeAudio();
    };
    document.addEventListener('pointerdown', _bridgeAudioGestureHandler, { capture: true, once: true });
  }

  function _playBridgeChime() {
    const context = _bridgeAudio();
    if (!context) return;
    const play = () => {
      if (context.state !== 'running') return;
      const gain = context.createGain();
      gain.gain.setValueAtTime(0.0001, context.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.13, context.currentTime + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.34);
      gain.connect(context.destination);
      [0, 0.14].forEach((offset, index) => {
        const oscillator = context.createOscillator();
        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(index ? 880 : 660, context.currentTime + offset);
        oscillator.connect(gain);
        oscillator.start(context.currentTime + offset);
        oscillator.stop(context.currentTime + offset + 0.16);
      });
    };
    if (context.state === 'suspended') context.resume().then(play).catch(() => {});
    else play();
  }

  function _sendBridgeDesktopAlert(alert) {
    if (!alert || document.hasFocus?.()) return;
    const countSuffix = alert.count > 1 ? ` (+${alert.count - 1} more)` : '';
    const preview = String(alert.message?.content || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const sender = alert.message?.author || alert.channel?.counterpart?.name || 'A participant';
    g.orbit?.send?.('notify:os', {
      title: `Bridge - ${alert.channel?.topic || 'Untitled channel'}`,
      body: `${sender}: ${preview}${countSuffix}`.trim(),
      bridgeChannelId: alert.channel?.id || '',
    });
  }

  function _alertForInboundMessage(channel, message) {
    if (!_bridgeAlertsEnabled() || !channel || !message?.id) return;
    const now = Date.now();
    if (now - _lastBridgeAlertAt < BRIDGE_ALERT_THROTTLE_MS) {
      if (_bridgeAlertTimer && _pendingBridgeAlert) _pendingBridgeAlert.count += 1;
      return;
    }
    _lastBridgeAlertAt = now;
    _pendingBridgeAlert = { channel, message, count: 1 };
    _playBridgeChime();
    if (!document.hasFocus?.()) {
      clearTimeout(_bridgeAlertTimer);
      _bridgeAlertTimer = setTimeout(() => {
        _sendBridgeDesktopAlert(_pendingBridgeAlert);
        _pendingBridgeAlert = null;
        _bridgeAlertTimer = null;
      }, 250);
    }
  }

  // ── API layer ─────────────────────────────────────────────────────────────────
  async function _apiFetch(path, opts) {
    const defaults = { headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' } };
    return _ownedFetch(`${BRIDGE_BASE}${path}`, { ...defaults, ...opts });
  }

  async function _nodeFetch(path, opts) {
    const defaults = { headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' } };
    return _ownedFetch(`${NODE_BASE}${path}`, { ...defaults, ...opts });
  }

  function _updateUnreadBadge(pulse) {
    _ui.bridgeUnread = _store.channels.reduce((sum, channel) => sum + (Number(channel.unread) || 0), 0);
    const total = Math.max(0, _ui.bridgeUnread + _ui.nodeUnread);
    const previous = _ui.unreadTotal;
    _ui.unreadTotal = total;
    const badge = document.getElementById('rp-bridge-unread-badge');
    const button = document.getElementById('rp-btn-bridge');
    if (badge) {
      badge.textContent = total > 99 ? '99+' : String(total);
      badge.hidden = total === 0;
    }
    if (button) {
      button.classList.toggle('has-unread', total > 0);
      if ((pulse || total > previous) && total > 0) {
        button.classList.remove('bridge-arrival-pulse');
        void button.offsetWidth;
        button.classList.add('bridge-arrival-pulse');
      }
    }
  }

  function _updateBackgroundUnreadBadge(pulse) {
    const total = [..._backgroundChannels.values()].reduce((sum, channel) => sum + (Number(channel.unread) || 0), 0);
    const previous = _backgroundUnreadTotal;
    _backgroundUnreadTotal = total;
    const badge = document.getElementById('rp-bridge-unread-badge');
    const button = document.getElementById('rp-btn-bridge');
    if (badge) {
      badge.textContent = total > 99 ? '99+' : String(total);
      badge.hidden = total === 0;
    }
    if (button) {
      button.classList.toggle('has-unread', total > 0);
      if ((pulse || total > previous) && total > 0) {
        button.classList.remove('bridge-arrival-pulse');
        void button.offsetWidth;
        button.classList.add('bridge-arrival-pulse');
      }
    }
  }

  function _stopBackgroundSource(channelId) {
    const source = _backgroundSources.get(channelId);
    if (!source) return;
    _backgroundSources.delete(channelId);
    source.onopen = source.onmessage = source.onerror = null;
    try { source.close(); } catch { /* ignore */ }
  }

  function _startBackgroundSource(channelId) {
    if (!channelId || _backgroundSources.has(channelId)) return;
    try {
      const source = new EventSource(`${BRIDGE_BASE}/channels/${channelId}/events`);
      _backgroundSources.set(channelId, source);
      source.onmessage = event => {
        try {
          const payload = JSON.parse(event.data);
          if (!(payload?.type === 'message' || payload?.message)) return;
          const channel = _backgroundChannels.get(channelId);
          if (!channel) return;
          const raw = payload.message || payload;
          const message = _normalizeMessage(raw);
          const seen = channel._backgroundSeenIds || (channel._backgroundSeenIds = new Set());
          if (!message.id || seen.has(message.id)) return;
          seen.add(message.id);
          channel.messages = [...(channel.messages || []), message];
          if (message.side !== 'them') return;
          channel.unread = (Number(channel.unread) || 0) + 1;
          _updateBackgroundUnreadBadge(true);
          _alertForInboundMessage(channel, message);
          if (typeof g.showToast === 'function') {
            g.showToast(`New Bridge message from ${channel.counterpart?.name || 'a participant'}`, 'success');
          }
        } catch { /* ignore malformed events */ }
      };
    } catch { /* EventSource may be unavailable while the dashboard is closing */ }
  }

  function _syncBackgroundChannels(channels, { replaceUnread = false, watch = false } = {}) {
    const currentIds = new Set();
    for (const channel of (channels || [])) {
      if (!channel?.id) continue;
      if (['closed', 'revoked', 'expired'].includes(channel.health)) continue;
      currentIds.add(channel.id);
      const existing = _backgroundChannels.get(channel.id);
      const seen = new Set((channel.messages || []).map(message => message.id).filter(Boolean));
      _backgroundChannels.set(channel.id, {
        ...channel,
        messages: channel.messages || [],
        unread: replaceUnread || !existing ? (Number(channel.unread) || 0) : Math.max(Number(existing.unread) || 0, Number(channel.unread) || 0),
        _backgroundSeenIds: seen,
      });
      if (watch) _startBackgroundSource(channel.id);
    }
    for (const channelId of [..._backgroundChannels.keys()]) {
      if (!currentIds.has(channelId)) {
        _backgroundChannels.delete(channelId);
        _stopBackgroundSource(channelId);
      }
    }
    _updateBackgroundUnreadBadge(false);
  }

  async function _refreshNodeSummary() {
    const generation = _generation;
    if (!_isCurrent(generation)) return;
    try {
      const response = await _nodeFetch('/summary');
      if (!_isCurrent(generation)) return;
      if (!response.ok) return;
      const data = await response.json();
      if (!_isCurrent(generation)) return;
      _ui.nodeUnread = Math.max(0, Number(data.unreadNotes) || 0);
      _updateUnreadBadge(true);
    } catch { /* best effort badge refresh */ }
  }

  async function _fetchNodeChannel(opts) {
    const generation = _generation;
    if (!_isCurrent(generation)) return;
    const options = opts || {};
    const refresh = options.refresh === true;
    const page = Math.max(1, Number(options.page || _store.handoffMeta.page) || 1);
    _ui.nodeLoading = true;
    _ui.nodeError = null;
    if (_ui.tab === 'nodes') render();
    try {
      const handoffCacheTimestamp = new Date().toISOString();
      const [nodesResponse, handoffsResponse, notesResponse] = await Promise.all([
        _ownedFetch('/api/nodes', { headers: { Accept: 'application/json' } }),
        _nodeFetch(`/handoffs?page=${page}${refresh ? '&refresh=true' : ''}`),
        _nodeFetch('/notes?limit=100&offset=0'),
      ]);
      if (!_isCurrent(generation)) return;
      if (!nodesResponse.ok || !handoffsResponse.ok || !notesResponse.ok) throw new Error('Node Channel data is unavailable.');
      const [nodesData, handoffsData, notesData] = await Promise.all([
        nodesResponse.json(), handoffsResponse.json(), notesResponse.json(),
      ]);
      if (!_isCurrent(generation)) return;
      _store.nodes = Array.isArray(nodesData.nodes) ? nodesData.nodes : [];
      const handoffFiles = Array.isArray(handoffsData.files) ? handoffsData.files : [];
      _store.handoffs = handoffFiles;
      _store.handoffMeta = {
        page: handoffsData.page || page,
        totalPages: handoffsData.totalPages || 1,
        total: handoffsData.total || 0,
        limits: handoffsData.limits || null,
        cachedAt: handoffCacheTimestamp,
        stale: _handoffListIsStale(handoffFiles, handoffCacheTimestamp),
      };
      _store.notes = Array.isArray(notesData.notes) ? notesData.notes : [];
      _ui.nodeUnread = Math.max(0, Number(notesData.unreadNotes) || 0);
      _ui.nodeLoading = false;
      _updateUnreadBadge(false);
      if (_ui.tab === 'nodes') render();
    } catch (error) {
      if (!_isCurrent(generation)) return;
      _ui.nodeLoading = false;
      _ui.nodeError = error?.message || 'Node Channel data is unavailable.';
      if (_ui.tab === 'nodes') render();
    }
  }

  function _markSessionExpired() {
    _ui.loading = false;
    _ui.channelListStale = false;
    _ui.connStatus = 'invalid-token';
    _ui.state = 'invalid-token';
    _ui.initialPollSynced = false;
    _stopSSE();
    _stopPolling();
    _stopReconnect();
    render();
  }

  function _isAuthFailure(response) {
    return response?.status === 401 || response?.status === 403;
  }

  function _setChannelUnavailable(ch, reason) {
    if (!ch) return null;
    ch.unavailable = true;
    ch.unavailableReason = reason || 'Your participation in this channel has expired.';
    ch.health = 'unavailable';
    return ch;
  }

  function _markChannelUnavailable(channelId, reason) {
    const ch = _store.channels.find(c => c.id === channelId);
    if (!ch) return false;
    _setChannelUnavailable(ch, reason);
    _ui.loading = false;
    if (_ui.activeChannelId === channelId) {
      _stopSSE();
      _stopPolling();
      _stopReconnect();
      _ui.activeChannelId = null;
    }
    _ui.state = 'list';
    render();
    return true;
  }

  async function _fetchChannels(opts) {
    const generation = _generation;
    if (!_isCurrent(generation)) return;
    const options = opts || {};
    const renderAfter = options.renderAfter !== false;
    const preserveState = !!options.preserveState;
    _ui.loading = true;
    if (renderAfter) render();
    try {
      const r = await _apiFetch('/channels');
      if (!_isCurrent(generation)) return;
      if (!r.ok) {
        if (r.status === 401 || r.status === 403) { _markSessionExpired(); return; }
        _ui.loading = false;
        _ui.channelListStale = true;
        if (renderAfter) render();
        return;
      }
      const data = await r.json();
      if (!_isCurrent(generation)) return;
      const stored = data.channels || [];
      _ui.channelListStale = data.stale === true;

      // For each stored channel, fetch live messages + participants
      const live = await Promise.all(stored.map(async (ch) => {
        const generation = _generation;
        if (!_isCurrent(generation)) return;
        if (_ui.channelListStale || ch.participant_terminal_status || ch.needs_reconnect === true || ch.needsReconnect === true) {
          return _normalizeChannel(ch, ch);
        }
        try {
          const [msgRes, parRes] = await Promise.all([
            _apiFetch(`/channels/${ch.id}/messages`),
            _apiFetch(`/channels/${ch.id}/participants`),
          ]);
          if (!_isCurrent(generation)) return;
          const msgData = msgRes.ok ? await msgRes.json() : {};
          if (!_isCurrent(generation)) return;
          const parData = parRes.ok ? await parRes.json() : {};
          if (!_isCurrent(generation)) return;
          const normalized = _normalizeChannel({
            ...ch,
            messages: msgData.messages || [],
            participants: parData.participants || [],
          }, ch);
          if (_isAuthFailure(msgRes) || _isAuthFailure(parRes)) {
            _setChannelUnavailable(normalized);
          }
          return normalized;
        } catch {
          if (!_isCurrent(generation)) return;
          return _normalizeChannel(ch, ch);
        }
      }));
      if (!_isCurrent(generation)) return;

      _store.channels = live;
      for (const ch of live) _seedSeenIds(ch.messages || []);
      _updateUnreadBadge(false);
      _syncBackgroundChannels(live);

      _ui.loading = false;
      if (!preserveState) {
        _ui.state = live.length === 0 && !_ui.channelListStale ? 'empty' : 'list';
      }
      if (renderAfter) render();
      return true;
    } catch {
      if (!_isCurrent(generation)) return;
      _ui.loading = false;
      _ui.connStatus = 'offline';
      _ui.channelListStale = true;
      if (!preserveState) _ui.state = 'list';
      if (renderAfter) render();
      return false;
    }
  }

  async function _fetchMessages(channelId) {
    const generation = _generation;
    if (!_isCurrent(generation)) return;
    try {
      const r = await _apiFetch(`/channels/${channelId}/messages`);
      if (!_isCurrent(generation)) return;
      if (!r.ok) {
        if (r.status === 401 || r.status === 403) {
          _markChannelUnavailable(channelId);
        } else if (r.status === 429) {
          _ui.connStatus = 'rate-limited';
          _ui.pollIntervalMs = 60000;
          _restartPollingIfActive(channelId);
          render();
        }
        return;
      }
      const data = await r.json();
      if (!_isCurrent(generation)) return;
      const ch = _store.channels.find(c => c.id === channelId);
      if (ch) {
        const wasSynced = _ui.initialPollSynced;
        const rawMessages = data.messages || [];
        const deliveredPendingDraft = rawMessages.some(raw => _messageMatchesDraft(ch, raw));
        const incoming = rawMessages.map(raw => _normalizeMessage(
          _messageMatchesDraft(ch, raw) ? { ...raw, side: 'us' } : raw,
        ));
        const newInbound = incoming.filter(message => message.side === 'them'
          && !ch.messages.some(existing => existing.id === message.id));
        if (data.brief) _applyBrief(channelId, data.brief);
        ch.messages = _dedupeMessages(ch.messages, incoming);
        if (deliveredPendingDraft) {
          ch.draft = null;
          ch.note = null;
          if (['draft', 'send-failed', 'send-blocked'].includes(_ui.state)) _ui.state = 'stream';
        }
        const lastRead = Date.parse(localStorage.getItem(`orbit.bridge.read.${ch.id}`) || '');
        ch.unread = ch.messages.filter((message) => message.side === 'them'
          && (!Number.isFinite(lastRead) || Date.parse(message.createdAt || '') > lastRead)).length;
        _updateUnreadBadge(false);
        if (wasSynced) newInbound.forEach(message => _alertForInboundMessage(ch, message));
        ch.budget = {
          used:  data.session_exchanges_used ?? ch.budget.used,
          total: data.session_budget          ?? ch.budget.total,
        };
        ch.note = ch.budget.used >= ch.budget.total ? 'budget reached' : null;
        if (data.status === 'paused' && _ui.state !== 'budget') {
          _ui.state = 'budget';
        } else if ((data.status === 'revoked' || data.status === 'closed') && _ui.state !== 'revoked') {
          ch.health = 'revoked';
          _ui.state = 'revoked';
        }
        if (_ui.connStatus === 'rate-limited') {
          _ui.connStatus = _ui.sseSource ? 'sse' : 'polling';
          _ui.pollIntervalMs = 15000;
          _restartPollingIfActive(channelId);
        }
        _ui.initialPollSynced = true;
        _ui.lastPollAt = Date.now();
        render();
      }
    } catch {
      if (!_isCurrent(generation)) return;
      if (_ui.connStatus === 'polling') {
        _ui.connStatus = 'offline';
        render();
      }
    }
  }

  async function _fetchBrief(channelId) {
    const generation = _generation;
    if (!_isCurrent(generation)) return;
    const ch = _store.channels.find(c => c.id === channelId);
    if (!ch) return;
    if (ch.brief || ch.briefSuppressed) return;
    const seq = ++_ui._briefSeq;
    ch.briefLoading = true;
    render();

    const controller = new AbortController();
    _requests.set(controller, () => _requests.delete(controller));
    const timeout = _setTimeout(() => controller.abort(), BRIEF_TIMEOUT_MS);
    try {
      const r = await _apiFetch(`/channels/${channelId}/brief`, { signal: controller.signal });
      if (!_isCurrent(generation)) return;
      _clearTimeout(timeout);
      if (seq !== _ui._briefSeq) return;
      ch.briefLoading = false;
      if (!r.ok) {
        if (_isAuthFailure(r)) {
          _markChannelUnavailable(channelId);
          return;
        }
        ch.briefSuppressed = true;
        render();
        return;
      }
      const data = await r.json();
      if (!_isCurrent(generation)) return;
      _applyBrief(channelId, data.brief || data);
      render();
    } catch {
      if (!_isCurrent(generation)) return;
      _clearTimeout(timeout);
      if (seq !== _ui._briefSeq) return;
      ch.briefLoading = false;
      ch.briefSuppressed = true;
      render();
    } finally {
      _requests.delete(controller);
      _clearTimeout(timeout);
    }
  }

  async function _fetchParticipants(channelId) {
    const generation = _generation;
    if (!_isCurrent(generation)) return;
    try {
      const r = await _apiFetch(`/channels/${channelId}/participants`);
      if (!_isCurrent(generation)) return;
      if (!r.ok) {
        if (r.status === 401 || r.status === 403) _markChannelUnavailable(channelId);
        return;
      }
      const data = await r.json();
      if (!_isCurrent(generation)) return;
      const ch = _store.channels.find(c => c.id === channelId);
      if (ch) {
        ch.participants = (data.participants || []).map(_normalizeParticipant);
        ch.invite = data.invite || ch.invite;
        render();
      }
    } catch { /* non-fatal */ }
  }

  async function _fetchVaultToken(channelId) {
    const generation = _generation;
    if (!_isCurrent(generation)) return;
    _ui.vaultTokenLoading = true;
    try {
      const r = await _apiFetch(`/channels/${channelId}/vault-token`);
      if (!_isCurrent(generation)) return;
      const ch = _store.channels.find(c => c.id === channelId);
      if (!ch) return;
      if (!r.ok) {
        if (_isAuthFailure(r)) {
          _markChannelUnavailable(channelId);
          return;
        }
        ch.vaultToken = null;
        if (!_updateParticipantsInviteSection(ch)) render();
        return;
      }
      const data = await r.json();
      if (!_isCurrent(generation)) return;
      ch.vaultToken = data.token || null;
      if (!_updateParticipantsInviteSection(ch)) render();
    } catch {
      if (!_isCurrent(generation)) return;
      const ch = _store.channels.find(c => c.id === channelId);
      if (ch) {
        ch.vaultToken = null;
        if (!_updateParticipantsInviteSection(ch)) render();
      }
    } finally {
      if (!_isCurrent(generation)) return;
      _ui.vaultTokenLoading = false;
      const ch = _store.channels.find(c => c.id === channelId);
      if (ch && !_updateParticipantsInviteSection(ch)) render();
    }
  }

  // ── SSE ───────────────────────────────────────────────────────────────────────
  function _connectSSE(channelId) {
    if (_disposed) return;
    _stopSSE();
    _stopReconnect();
    _ui.connStatus = 'connecting';
    render();

    try {
      // Renderer connects to the local proxy (no auth header needed)
      const es = new EventSource(`${BRIDGE_BASE}/channels/${channelId}/events`);
      _ui.sseSource = es;
      const generation = _generation;
      const isCurrentSource = () => _isCurrent(generation) && _ui.sseSource === es;

      es.onopen = () => {
        if (!isCurrentSource()) return;
        _ui.connStatus = 'sse';
        _stopPolling();
        render();
      };

      es.onmessage = (evt) => {
        if (!isCurrentSource()) return;
        try {
          const event = JSON.parse(evt.data);
          _handleSSEEvent(channelId, event);
        } catch { /* ignore malformed */ }
      };

      es._bridgePendingMessage = (evt) => {
        if (!isCurrentSource()) return;
        try {
          _handlePendingDraft(channelId, JSON.parse(evt.data));
        } catch { /* ignore malformed */ }
      };
      es.addEventListener?.('pending_message', es._bridgePendingMessage);

      es.onerror = () => {
        if (!isCurrentSource()) return;
        _stopSSE();
        _ui.connStatus = 'polling';
        render();
        _startPolling(channelId);
        _scheduleReconnect(channelId);
      };
    } catch {
      _ui.connStatus = 'polling';
      render();
      _startPolling(channelId);
      _scheduleReconnect(channelId);
    }
  }

  function _stopSSE() {
    if (_ui.sseSource) {
      const es = _ui.sseSource;
      _ui.sseSource = null;
      es.onopen = es.onmessage = es.onerror = null;
      es.removeEventListener?.('pending_message', es._bridgePendingMessage);
      es._bridgePendingMessage = null;
      try { es.close(); } catch { /* ignore */ }
    }
  }

  function _scheduleReconnect(channelId) {
    _stopReconnect();
    _ui.reconnectTimer = _setTimeout(() => {
      if (_ui.activeChannelId === channelId && (_ui.connStatus === 'polling' || _ui.connStatus === 'rate-limited')) {
        _connectSSE(channelId);
      }
    }, 30000);
  }

  function _stopReconnect() {
    if (_ui.reconnectTimer) {
      _clearTimeout(_ui.reconnectTimer);
      _ui.reconnectTimer = null;
    }
  }

  function _handleSSEEvent(channelId, event) {
    if (!event) return;
    if (event.type === 'error') {
      if (event.status === 401 || event.status === 403) _markChannelUnavailable(channelId);
      return;
    }
    if (event.type === 'status' && event.status) {
      const ch = _store.channels.find(c => c.id === channelId);
      if (ch) {
        ch.health = event.status === 'closed' ? 'revoked' : event.status;
        if (event.status === 'paused') _ui.state = 'budget';
        if (event.status === 'revoked' || event.status === 'closed') _ui.state = 'revoked';
      }
    }
    if (event.type === 'message' || event.message) {
      const raw = event.message || event;
      const ch = _store.channels.find(c => c.id === channelId);
      if (ch) {
        const matchesPendingDraft = _messageMatchesDraft(ch, raw);
        const msg = _normalizeMessage(matchesPendingDraft ? { ...raw, side: 'us' } : raw);
        if (event.brief || raw.brief) _applyBrief(channelId, event.brief || raw.brief);
        const isNewMessage = !ch.messages.some(existing => existing.id === msg.id);
        ch.messages = _dedupeMessages(ch.messages, [msg]);
        if (!isNewMessage) return;
        if (matchesPendingDraft) {
          ch.draft = null;
          if (['draft', 'send-failed', 'send-blocked'].includes(_ui.state)) _ui.state = 'stream';
        }
        ch.unread = (Number(ch.unread) || 0) + (msg.side === 'them' ? 1 : 0);
        _updateUnreadBadge(true);
        if (msg.side === 'them') {
          _alertForInboundMessage(ch, msg);
          _toast(`New Bridge message from ${ch.counterpart?.name || 'a participant'}`);
        }
        if (raw.session_exchanges_used !== undefined) {
          ch.budget.used = raw.session_exchanges_used;
        }
        if (raw.session_budget !== undefined) {
          ch.budget.total = raw.session_budget;
        }
        if (raw.status === 'paused') _ui.state = 'budget';
        render();
      }
    }
    if (event.type === 'budget_reached') {
      const ch = _store.channels.find(c => c.id === channelId);
      if (ch) {
        ch.budget.used = ch.budget.total;
        ch.note = 'budget reached';
        _ui.state = 'budget';
        render();
      }
    }
  }

  function _handlePendingDraft(channelId, raw) {
    const ch = _store.channels.find(c => c.id === channelId);
    if (!ch) return;
    ch.draft = _normalizeDraft(raw, ch);
    ch.note = 'reply drafted';
    _ui.blockedReason = null;
    if (_ui.activeChannelId === channelId && !['budget', 'revoked'].includes(_ui.state)) {
      _ui.state = 'draft';
    }
    render();
  }

  // ── Polling fallback ──────────────────────────────────────────────────────────
  function _startPolling(channelId) {
    if (_disposed) return;
    _stopPolling();
    // Immediate first poll
    _doPoll(channelId);
    _ui.pollTimer = _setInterval(() => {
      if (document.hidden) return;
      _doPoll(channelId);
    }, _ui.pollIntervalMs);
  }

  function _stopPolling() {
    if (_ui.pollTimer) {
      _clearInterval(_ui.pollTimer);
      _ui.pollTimer = null;
    }
  }

  function _doPoll(channelId) {
    if (!channelId) return;
    _fetchMessages(channelId);
  }

  function _restartPollingIfActive(channelId) {
    if (_ui.pollTimer && _ui.activeChannelId === channelId) {
      _stopPolling();
      _ui.pollTimer = _setInterval(() => {
        if (document.hidden) return;
        _doPoll(channelId);
      }, _ui.pollIntervalMs);
    }
  }

  // ── Shared atoms (handoff §2) ────────────────────────────────────────────────
  function _bridgeMark(size, twoTone) {
    const s = size || 13;
    const lineStroke = twoTone === false ? 'currentColor' : 'rgba(85,67,54,0.55)';
    return `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" aria-hidden="true" style="display:block">
      <line x1="7.5" y1="12" x2="16.5" y2="12" stroke="${lineStroke}" stroke-width="2" stroke-linecap="round"/>
      <circle cx="5" cy="12" r="3.4" fill="${BR.amber}"/>
      <circle cx="19" cy="12" r="3.4" fill="${BR.blue}"/>
    </svg>`;
  }

  function _avatar(tone, initial, size) {
    const sz = size || 26;
    const c = tone === 'us' ? BR.amber : tone === 'them' ? BR.blue : 'rgba(85,67,54,0.5)';
    return `<span style="width:${sz}px;height:${sz}px;flex-shrink:0;border-radius:6px;background:${c}1f;border:1px solid ${c}33;color:${c};font:700 ${Math.round(sz * 0.46)}px/1 ${BR.sans};display:inline-flex;align-items:center;justify-content:center">${_esc(initial)}</span>`;
  }

  function _dot(tone, glow, size) {
    const sz = size || 6;
    const glowCss = glow ? `box-shadow:0 0 0 3px ${tone}22;` : '';
    return `<span style="width:${sz}px;height:${sz}px;border-radius:50%;background:${tone};${glowCss}display:inline-block;flex-shrink:0"></span>`;
  }

  function _typeChip(type) {
    const t = BR_TYPES[type] || BR_TYPES.response;
    return `<span style="display:inline-flex;align-items:center;gap:3px;height:16px;padding:0 6px 0 4px;border-radius:4px;background:${t.c}14;border:1px solid ${t.c}33;color:${t.c};font:700 9px/1 ${BR.sans};text-transform:uppercase;letter-spacing:0.6px">${_icon(t.icon, 10, `color:${t.c}`)}${_esc(t.label)}</span>`;
  }

  function _healthPill(stateKey) {
    const h = BR_HEALTH[stateKey] || BR_HEALTH.connected;
    return `<span style="display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 8px;border-radius:999px;background:${h.c}14;border:1px solid ${h.c}2e;color:${h.c};font:600 10.5px/1 ${BR.mono}">${_dot(h.c, h.glow, 6)}${_esc(h.label)}</span>`;
  }

  function _trustChip(copy) {
    return `<span style="display:inline-flex;align-items:center;gap:5px;height:17px;padding:0 9px;border-radius:999px;background:${BR.surface};border:1px solid ${BR.border};color:${BR.textMuted};font:500 9.5px/1 ${BR.mono};white-space:nowrap">${_icon('lock', 10, `color:${BR.textDim}`)}${_esc(copy || 'read-only · human-gated')}</span>`;
  }

  function _pips(used, total, size, resetAnim) {
    const sz = size || 4;
    const pct = total ? used / total : 0;
    const fill = pct >= 0.85 ? BR.yellow : BR.amber;
    let dots = '';
    for (let i = 0; i < total; i++) {
      const on = i < used;
      const st = on
        ? `background:${fill};`
        : `background:${BR.trackOff};border:1px solid ${BR.border};box-sizing:border-box;`;
      const anim = (resetAnim && on) ? `animation:br-pip-pop 0.5s ${(i * 0.02).toFixed(2)}s both;` : '';
      dots += `<span style="width:${sz}px;height:${sz}px;border-radius:50%;${st}${anim}display:inline-block"></span>`;
    }
    return `<span style="display:inline-flex;align-items:center;gap:3px;flex-wrap:wrap">${dots}</span>`;
  }

  function _dataBlock(rows) {
    if (!Array.isArray(rows) || !rows.length) return '';
    const rowHtml = rows.map((r, i) => {
      const vColor = r.tone === 'amber' ? BR.amber : r.tone === 'muted' ? BR.textMuted : BR.text;
      const top = i === 0 ? '' : `border-top:1px solid ${BR.border};`;
      return `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 10px;${top}">
        <span style="color:${BR.textMuted};font:500 11px/1.2 ${BR.mono}">${_esc(r.k)}</span>
        <span style="color:${vColor};font:500 11px/1.2 ${BR.mono};text-align:right">${_esc(r.v)}</span>
      </div>`;
    }).join('');
    return `<div style="margin-top:8px;background:${BR.bg};border:1px solid ${BR.border};border-radius:8px;overflow:hidden">${rowHtml}</div>`;
  }

  function _shotBlock(shot) {
    if (!shot) return '';
    if (shot.url) {
      return `<div style="margin-top:8px">
        <img src="${_esc(shot.url)}" alt="${_esc(shot.caption || 'screenshot')}" style="width:100%;max-height:200px;object-fit:contain;border-radius:8px;border:1px solid ${BR.border}">
        <div style="display:flex;align-items:center;gap:5px;margin-top:4px;color:${BR.textMuted};font:500 10px/1 ${BR.mono}">${_icon('attachment', 11, `color:${BR.textMuted}`)}${_esc(shot.caption || '')}</div>
      </div>`;
    }
    return `<div style="margin-top:8px">
      <div style="height:${shot.h || 110}px;border-radius:8px;border:1px solid ${BR.border};background:repeating-linear-gradient(135deg, ${BR.surfaceLo} 0 8px, ${BR.surface} 8px 16px);display:flex;align-items:center;justify-content:center">
        ${_icon('image', 20, `color:${BR.textDim}`)}
      </div>
      <div style="display:flex;align-items:center;gap:5px;margin-top:4px;color:${BR.textMuted};font:500 10px/1 ${BR.mono}">${_icon('attachment', 11, `color:${BR.textMuted}`)}${_esc(shot.caption || '')}</div>
    </div>`;
  }

  function _btnPrimary(label, onclick, extra) {
    return `<button onclick="${onclick}" style="height:34px;padding:0 14px;border:none;border-radius:8px;background:${BR.amber};color:#fff;font:600 12px/1 ${BR.sans};cursor:pointer;box-shadow:0 1px 2px rgba(60,40,15,.12),inset 0 1px 0 rgba(255,255,255,.14);display:inline-flex;align-items:center;justify-content:center;gap:6px;${extra || ''}">${label}</button>`;
  }
  function _btnGhost(label, onclick, extra) {
    return `<button onclick="${onclick}" style="height:34px;padding:0 14px;border:1px solid ${BR.borderHi};border-radius:8px;background:transparent;color:${BR.text};font:600 12px/1 ${BR.sans};cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;${extra || ''}">${label}</button>`;
  }
  function _btnRed(label, onclick, extra) {
    return `<button onclick="${onclick}" style="height:34px;padding:0 14px;border:none;border-radius:8px;background:${BR.red};color:#fff;font:600 12px/1 ${BR.sans};cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;${extra || ''}">${label}</button>`;
  }
  function _btnIcon(glyph, onclick, color, title) {
    const c = color || BR.textMuted;
    return `<button onclick="${onclick}" title="${_esc(title || '')}" style="width:24px;height:24px;border:none;border-radius:5px;background:transparent;color:${c};cursor:pointer;display:inline-flex;align-items:center;justify-content:center"
      onmouseenter="this.style.background='rgba(123,79,30,0.10)'" onmouseleave="this.style.background='transparent'">${_icon(glyph, 15)}</button>`;
  }
  function _btnText(label, onclick, color) {
    return `<button onclick="${onclick}" style="background:none;border:none;padding:0;color:${color || BR.textMuted};font:500 10.5px/1 ${BR.mono};cursor:pointer;text-decoration:underline;text-underline-offset:2px">${label}</button>`;
  }

  // ── Header (handoff §2.2 — dev switcher removed) ─────────────────────────────
  function _headerHtml() {
    const s = _ui.state;
    const inChannel = _ui.tab === 'bridge' && (_isConsoleState(s) || s === 'participants');
    const leading = inChannel
      ? `<button onclick="bridgePanel.goList()" title="Back to channels" style="width:22px;height:22px;border:none;border-radius:5px;background:transparent;color:${BR.textMuted};cursor:pointer;display:inline-flex;align-items:center;justify-content:center" onmouseenter="this.style.background='rgba(123,79,30,0.10)'" onmouseleave="this.style.background='transparent'">${_icon('arrow_back', 16)}</button>`
      : `<span style="width:22px;height:22px;border-radius:6px;background:${BR.amberDim};border:1px solid ${BR.amberLine};display:inline-flex;align-items:center;justify-content:center">${_bridgeMark(13)}</span>`;

    const ctxAction = _ui.tab === 'bridge' && (s === 'list' || s === 'empty')
      ? `<button onclick="bridgePanel.newChannel()" title="New channel" style="width:24px;height:24px;border:none;border-radius:5px;background:transparent;color:${BR.amber};cursor:pointer;display:inline-flex;align-items:center;justify-content:center" onmouseenter="this.style.background='rgba(123,79,30,0.10)'" onmouseleave="this.style.background='transparent'">${_icon('add', 17)}</button>`
      : '';
    const moreAction = inChannel
      ? _btnIcon('group', 'bridgePanel.openParticipants()', BR.textMuted, 'Participants & invite')
      : '';
    const alertsEnabled = _bridgeAlertsEnabled();
    const alertsAction = _btnIcon(
      alertsEnabled ? 'volume_up' : 'volume_off',
      'bridgePanel.toggleAlerts()',
      alertsEnabled ? BR.amber : BR.textMuted,
      'Bridge alerts on/off',
    );

    const tab = (id, label, count) => `<button onclick="bridgePanel.switchTab('${id}')" aria-selected="${_ui.tab === id}" style="height:29px;padding:0 11px;border:none;border-bottom:2px solid ${_ui.tab === id ? BR.amber : 'transparent'};background:transparent;color:${_ui.tab === id ? BR.textHi : BR.textMuted};font:600 11px/1 ${BR.sans};cursor:pointer;display:inline-flex;align-items:center;gap:6px">${label}${count ? `<span style="min-width:16px;height:16px;padding:0 4px;border-radius:999px;background:${BR.red};color:#fff;font:700 9px/16px ${BR.mono};box-sizing:border-box">${count > 99 ? '99+' : count}</span>` : ''}</button>`;
    return `<div style="flex:none;display:flex;align-items:center;gap:9px;padding:11px 12px 9px 14px;background:${BR.bgRaised}">
      ${leading}
      <div style="display:flex;flex-direction:column;gap:1px;min-width:0">
        <span style="font:600 13px/1 ${BR.sans};letter-spacing:-0.01em;color:${BR.textHi}">Bridge</span>
        <span style="font:400 11px/1 ${BR.mono};color:${BR.textDim}">console</span>
      </div>
      <span style="flex:1"></span>
      ${ctxAction}
      ${moreAction}
      ${alertsAction}
      ${_btnIcon('open_in_new', "bridgePanel.notImpl('Open in window')", BR.textMuted, 'Open in window')}
      ${_btnIcon('close', "bridgePanel.dispose();closeRightPanel('bridge')", BR.textMuted, 'Close')}
    </div><div role="tablist" style="flex:none;display:flex;align-items:center;gap:4px;padding:0 10px;background:${BR.bgRaised};border-bottom:1px solid ${BR.border}">
      ${tab('bridge', 'External Bridge', _ui.bridgeUnread)}
      ${tab('nodes', 'Nodes', _ui.nodeUnread)}
    </div>`;
  }

  // ── Footer / live indicator (handoff §2.4 + live connStatus) ─────────────────
  function _footerHtml() {
    if (_ui.tab === 'nodes') {
      return `<div style="flex:none;display:flex;align-items:center;gap:7px;padding:8px 12px;background:${BR.bgRaised};border-top:1px solid ${BR.border};color:${BR.textMuted};font:500 9.5px/1.3 ${BR.mono}">${_icon('shield', 12, `color:${BR.green}`)}same account · notes are non-executable<span style="flex:1"></span>${_dot(_ui.nodeError ? BR.textDim : BR.green, false, 6)}</div>`;
    }
    const ch = _activeChannel();
    const s = _ui.state;
    const cs = _ui.connStatus;

    let tone = BR.green, glow = true, glyph = 'bolt', msg = 'connected · SSE live';

    if (cs === 'connecting') {
      tone = BR.textMuted; glow = false; glyph = 'pending'; msg = 'Connecting…';
    } else if (cs === 'sse') {
      tone = BR.green; glow = true; glyph = 'bolt';
      msg = ch ? `connected · SSE live · ${_timeSincePoll()}` : 'connected · SSE live';
    } else if (cs === 'polling') {
      tone = BR.yellow; glow = false; glyph = 'sync_problem'; msg = 'Connection unstable, using backup';
    } else if (cs === 'rate-limited') {
      tone = BR.yellow; glow = false; glyph = 'timer'; msg = 'Rate limited, slowing down';
    } else if (cs === 'offline') {
      tone = 'rgba(85,67,54,0.5)'; glow = false; glyph = 'cloud_off';
      msg = ch ? `offline · last seen ${ch.lastSeen}` : 'offline · reconnecting…';
    } else if (cs === 'invalid-token') {
      tone = BR.red; glow = false; glyph = 'key_off'; msg = 'Session expired';
    }

    // State overrides
    if (s === 'draft') {
      tone = BR.amber; glow = true; glyph = 'pending'; msg = '1 reply awaiting approval';
    } else if (s === 'send-failed') {
      tone = BR.red; glow = false; glyph = 'error'; msg = 'send failed · 1 reply held';
    } else if (s === 'budget') {
      tone = BR.yellow; glow = false; glyph = 'pause'; msg = 'paused · session budget reached';
    } else if (s === 'revoked') {
      tone = BR.red; glow = false; glyph = 'block'; msg = 'channel closed to new messages';
    }

    return `<div style="flex:none;display:flex;align-items:center;gap:7px;padding:8px 14px;background:${BR.bgRaised};border-top:1px solid ${BR.border}">
      ${_dot(tone, glow, 7)}
      ${_icon(glyph, 11, `color:${tone}`)}
      <span style="font:500 10.5px/1.2 ${BR.mono};color:${BR.textMuted};min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${_esc(msg)}</span>
      <span style="flex:1"></span>
      ${_trustChip()}
    </div>`;
  }

  function _timeSincePoll() {
    if (!_ui.lastPollAt) return '–';
    const s = Math.floor((Date.now() - _ui.lastPollAt) / 1000);
    if (s < 60) return `${s}s since poll`;
    return `${Math.floor(s / 60)}m since poll`;
  }

  // ── Endpoint header (Direction B signature) ───────────────────────────────────
  function _endpointHeaderHtml(ch) {
    const severed = _ui.state === 'revoked';
    const budgetState = _ui.state === 'budget';
    const used = budgetState ? ch.budget.total : ch.budget.used;
    const total = ch.budget.total;

    const usNode = `<div style="width:58px;flex:none;display:flex;flex-direction:column;align-items:center;gap:4px;text-align:center">
      ${_avatar('us', _store.self.initial, 30)}
      <span style="font:600 10px/1.1 ${BR.mono};color:${BR.amber}">You</span>
      <span style="font:500 9px/1.1 ${BR.mono};color:${BR.textDim}">${_esc(_store.self.org)}</span>
    </div>`;

    const themAvatar = severed
      ? `<span style="position:relative;display:inline-flex">${_avatar('muted', ch.counterpart.initial, 30)}<span style="position:absolute;inset:0;display:inline-flex;align-items:center;justify-content:center;border-radius:6px;background:rgba(178,58,58,0.14)">${_icon('block', 16, `color:${BR.red}`)}</span></span>`
      : _avatar('them', ch.counterpart.initial, 30);
    const themNode = `<div style="width:58px;flex:none;display:flex;flex-direction:column;align-items:center;gap:4px;text-align:center">
      ${themAvatar}
      <span style="font:600 10px/1.1 ${BR.mono};color:${severed ? BR.textDim : BR.blue}">${_esc(ch.counterpart.name)}</span>
      <span style="font:500 9px/1.1 ${BR.mono};color:${BR.textDim}">${_esc(ch.counterpart.org)}</span>
    </div>`;

    let span;
    if (severed) {
      span = `<div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:6px;min-width:0">
        <div style="position:relative;width:100%;height:14px;display:flex;align-items:center;justify-content:center">
          <span style="position:absolute;left:0;top:50%;width:calc(50% - 12px);height:2px;background:${BR.red};opacity:0.5"></span>
          <span style="position:absolute;right:0;top:50%;width:calc(50% - 12px);height:2px;background:${BR.red};opacity:0.5"></span>
          ${_icon('link_off', 16, `color:${BR.red};position:relative;z-index:1`)}
        </div>
        <span style="font:600 9.5px/1 ${BR.mono};color:${BR.red};text-transform:uppercase;letter-spacing:0.06em">bridge severed</span>
      </div>`;
    } else {
      span = `<div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:6px;min-width:0">
        <div style="position:relative;width:100%;display:flex;align-items:center;justify-content:center;min-height:14px">
          <span style="position:absolute;left:6px;right:6px;top:50%;height:2px;background:${BR.border}"></span>
          <span style="position:relative;z-index:1;background:${BR.surface};padding:2px 6px;border-radius:999px">${_pips(used, total, 4, _ui._pipReset)}</span>
        </div>
        <span style="font:500 9.5px/1 ${BR.mono};color:${BR.textMuted}">${used} / ${total} exchanges</span>
      </div>`;
    }
    _ui._pipReset = false;

    const contextLine = `<div style="display:flex;align-items:center;gap:8px;padding-top:10px;margin-top:11px;border-top:1px solid ${BR.border}">
      ${_icon('tag', 12, `color:${BR.textDim}`)}
      <span style="font:500 11.5px/1.2 ${BR.sans};color:${BR.text};min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">${_esc(ch.topic)}</span>
      ${_healthPill(_ui.state === 'revoked' ? 'revoked' : _ui.state === 'budget' ? 'paused' : ch.health)}
      ${_btnIcon('tune', 'bridgePanel.openParticipants()', BR.textMuted, 'Manage')}
    </div>`;
    const purposeLine = ch.purpose
      ? `<div style="font:400 11px/1.25 ${BR.sans};color:${BR.textMuted};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:7px">${_esc(ch.purpose)}</div>`
      : '';

    return `<div style="flex:none;padding:12px 14px 11px;background:${BR.surface};border-bottom:1px solid ${BR.border}">
      <div style="display:flex;align-items:flex-start;gap:6px">${usNode}${span}${themNode}</div>
      ${contextLine}
      ${purposeLine}
    </div>`;
  }

  // ── Log entry ─────────────────────────────────────────────────────────────────
  function _logEntryHtml(m) {
    const sideColor = m.side === 'us' ? BR.amber : BR.blue;
    const author = m.side === 'us' ? 'you' : (m.author || 'them');
    
    let verdictHeader = '';
    let verdictFooter = '';
    let customBorder = `border-left:2px solid ${sideColor};`;
    
    if (m.judge_verdict === 'flagged') {
      verdictHeader = `<span style="color:${BR.amber};font-weight:bold;margin-right:4px;display:inline-flex;align-items:center;vertical-align:middle">${_icon('warning', 14, `color:${BR.amber};margin-right:2px`)}</span>`;
      verdictFooter = `<div style="color:${BR.amber};font:500 10px/1.3 ${BR.sans};margin-top:6px;display:flex;align-items:center;gap:3px">
        ${_icon('warning', 11, `color:${BR.amber}`)} Flagged: ${_esc(m.judge_reason || 'Safety warning')}
      </div>`;
    } else if (m.judge_verdict === 'blocked') {
      verdictHeader = `<span style="color:${BR.red};font-weight:bold;margin-right:4px;display:inline-flex;align-items:center;vertical-align:middle">${_icon('close', 14, `color:${BR.red};margin-right:2px`)}</span>`;
      customBorder = `border-left:2px solid ${BR.red};`;
    }

    return `<div style="background:${BR.surface};border:1px solid ${BR.border};${customBorder}border-radius:8px;padding:8px 11px;margin:7px 0">
      <div style="display:flex;align-items:center;gap:6px;margin-bottom:5px">
        ${_dot(m.judge_verdict === 'blocked' ? BR.red : sideColor, false, 6)}
        <span style="font:600 10px/1 ${BR.mono};color:${m.judge_verdict === 'blocked' ? BR.red : sideColor}">${_esc(author)}</span>
        ${_typeChip(m.artifact_type)}
        <span style="flex:1"></span>
        <span style="font:400 9.5px/1 ${BR.mono};color:${BR.textDim}">${_esc(m.ts)}</span>
      </div>
      <div style="font:400 12.5px/1.5 ${BR.sans};color:${BR.text};text-wrap:pretty">${verdictHeader}${_esc(m.content)}</div>
      ${verdictFooter}
      ${_dataBlock(m.data)}
      ${_shotBlock(m.shot)}
    </div>`;
  }

  function _logHtml(ch, dimmed) {
    const contextCard = _briefContextHtml(ch);
    const legacyDate = ch.legacyAttributionDate ? String(ch.legacyAttributionDate).slice(0, 10) : null;
    const attributionNotice = ch.legacySharedInvite && legacyDate
      ? `<div style="margin:7px 0 9px;padding:8px 9px;border-radius:7px;background:${BR.yellow}10;border:1px solid ${BR.yellow}32;font:500 10.5px/1.4 ${BR.sans};color:${BR.textMuted}">Messages before ${_esc(legacyDate)} may show the guest as Owner - this channel used a shared invite.</div>`
      : '';
    const entries = (ch.messages || []).map(_logEntryHtml).join('');
    const dim = dimmed ? 'opacity:0.45;pointer-events:none;' : '';
    return `<div id="br-log" class="custom-scrollbar" style="flex:1;min-height:0;overflow-y:auto;padding:4px 14px 10px;${dim}">${contextCard}${attributionNotice}${entries}</div>`;
  }

  function _briefContextHtml(ch) {
    if (!ch) return '';
    if (ch.briefLoading && !ch.brief && !ch.briefSuppressed) {
      return `<div style="height:118px;margin:7px 0;background:${BR.surface};border:1px solid ${BR.border};border-radius:8px;padding:10px 11px;box-sizing:border-box">
        <div style="display:flex;align-items:center;gap:7px;margin-bottom:9px">
          <span style="width:15px;height:15px;border-radius:4px;background:${BR.surfaceLo};display:inline-block"></span>
          <span style="height:10px;width:96px;border-radius:999px;background:${BR.surfaceLo};display:inline-block"></span>
        </div>
        <div style="height:12px;width:86%;border-radius:999px;background:${BR.bg};border:1px solid ${BR.border};margin-bottom:7px"></div>
        <div style="height:12px;width:62%;border-radius:999px;background:${BR.bg};border:1px solid ${BR.border};margin-bottom:11px"></div>
        <div style="height:36px;border-radius:8px;background:${BR.bg};border:1px solid ${BR.border}"></div>
      </div>`;
    }
    if (!ch.brief || ch.briefSuppressed) return '';

    const expanded = _isBriefExpanded(ch.id);
    const b = ch.brief;
    const participants = (b.participants && b.participants.length ? b.participants : ch.participants || [])
      .map(p => `${p.name}${p.org ? ` (${p.org})` : ''}`)
      .join(', ') || 'No participants listed';
    const rows = [
      { k: 'purpose', v: b.purpose || ch.purpose || 'No purpose set', tone: 'amber' },
      { k: 'participants', v: participants },
      { k: 'exchanges left', v: b.exchangesRemaining == null ? 'unknown' : String(b.exchangesRemaining) },
      { k: 'ground rules', v: b.groundRules || 'Human-gated replies only', tone: 'muted' },
    ];
    const body = expanded ? _dataBlock(rows) : '';
    return `<div style="background:${BR.surface};border:1px solid ${BR.border};border-left:2px solid ${BR.amber};border-radius:8px;padding:8px 11px;margin:7px 0">
      <button onclick="bridgePanel.toggleBrief()" title="${expanded ? 'Collapse context' : 'Expand context'}" style="width:100%;border:none;background:transparent;padding:0;display:flex;align-items:center;gap:6px;cursor:pointer;color:${BR.textMuted};text-align:left">
        ${_icon('data_object', 13, `color:${BR.amber}`)}
        <span style="font:700 10px/1 ${BR.sans};text-transform:uppercase;letter-spacing:0.06em;color:${BR.textMuted}">Channel context</span>
        <span style="flex:1"></span>
        ${_icon(expanded ? 'expand_less' : 'expand_more', 16, `color:${BR.textDim}`)}
      </button>
      ${body}
    </div>`;
  }

  // ── Outbox tray ───────────────────────────────────────────────────────────────
  function _outboxHtml(ch, mode) {
    if (mode === 'empty') {
      return `<div style="flex:none;background:${BR.bgRaised};border-top:1px solid ${BR.border};padding:10px 14px">
        <div style="display:flex;align-items:center;gap:7px">
          ${_icon('outbox', 14, `color:${BR.textDim}`)}
          <span style="font:700 10.5px/1 ${BR.sans};text-transform:uppercase;letter-spacing:0.06em;color:${BR.textMuted}">Outbox</span>
          <span style="font:500 10px/1 ${BR.mono};color:${BR.textDim}">empty · drafts appear here</span>
          <span style="flex:1"></span>
          ${_icon('expand_less', 16, `color:${BR.textDim}`)}
        </div>
      </div>`;
    }

    const d = ch.draft;
    const failed = mode === 'failed';
    const blocked = mode === 'blocked';
    const bodyHtml = `<div style="font:400 12.5px/1.5 ${BR.sans};color:${BR.text};text-wrap:pretty">${_esc(d.body)}</div>`;

    let failBanner = '';
    if (failed) {
      failBanner = `<div style="display:flex;align-items:center;gap:6px;margin-top:8px;padding:6px 9px;border-radius:6px;background:${BR.red}14;border:1px solid ${BR.red}33">
          ${_icon('error', 13, `color:${BR.red}`)}
          <span style="font:600 11px/1.3 ${BR.sans};color:${BR.red}">Failed to send</span>
        </div>`;
    } else if (blocked) {
      const blockedReason = d.judge_reason || _ui.blockedReason || 'Policy violation';
      failBanner = `<div style="display:flex;align-items:center;gap:6px;margin-top:8px;padding:6px 9px;border-radius:6px;background:${BR.red}14;border:1px solid ${BR.red}33">
          ${_icon('close', 13, `color:${BR.red}`)}
          <span style="font:600 11px/1.3 ${BR.sans};color:${BR.red}">✕ Message blocked: ${_esc(blockedReason)}</span>
        </div>`;
    }

    const actions = blocked
      ? `<div style="display:flex;justify-content:flex-end;margin-top:9px">${_btnGhost('Discard blocked draft', 'bridgePanel.confirmDiscard()')}</div>`
      : `<div style="display:flex;gap:7px;margin-top:9px">
          ${_btnPrimary(failed ? 'Retry approval' : 'Approve &amp; send', 'bridgePanel.approveSend()', 'flex:1')}
          ${_btnIcon('delete', 'bridgePanel.confirmDiscard()', BR.red, 'Discard')}
        </div>`;

    const cardBorder = (failed || blocked) ? `${BR.red}55` : BR.amberLine;
    const badgeText = failed ? 'send failed' : blocked ? 'blocked' : '1 waiting';
    const badgeColor = (failed || blocked) ? BR.red : BR.amber;

    return `<div style="flex:none;background:${BR.bgRaised};border-top:2px solid ${(failed || blocked) ? BR.red + '66' : BR.amberLine};padding:10px 14px 12px">
      <div style="display:flex;align-items:center;gap:7px;margin-bottom:9px">
        ${_icon('outbox', 14, `color:${(failed || blocked) ? BR.red : BR.amber};font-variation-settings:'FILL' 1`)}
        <span style="font:700 10.5px/1 ${BR.sans};text-transform:uppercase;letter-spacing:0.06em;color:${BR.textMuted}">Outbox</span>
        <span style="display:inline-flex;align-items:center;height:16px;padding:0 7px;border-radius:999px;background:${badgeColor};color:#fff;font:700 9.5px/1 ${BR.mono}">${badgeText}</span>
      </div>
      <div style="background:${BR.surface};border:1px solid ${cardBorder};border-radius:10px;padding:10px 11px;box-shadow:0 8px 20px -16px rgba(123,79,30,0.5)">
        <div style="display:flex;align-items:center;gap:6px;margin-bottom:7px">
          ${_icon('arrow_outward', 12, `color:${BR.textMuted}`)}
          <span style="font:500 10.5px/1 ${BR.mono};color:${BR.textMuted}">to ${_esc(d.recipient)}</span>
          <span style="flex:1"></span>
          ${_typeChip(d.artifact_type)}
        </div>
        ${bodyHtml}
        <div style="display:flex;align-items:center;gap:5px;margin-top:8px">
          ${_icon('auto_awesome', 12, `color:${BR.amber}`)}
          <span style="font:500 10px/1 ${BR.mono};color:${BR.textMuted}">confidence ${_esc(d.confidence)}</span>
        </div>
        ${failBanner}
        ${actions}
      </div>
      <div style="display:flex;align-items:center;gap:5px;margin-top:9px">
        ${_icon('shield_person', 12, `color:${BR.textDim}`)}
        <span style="font:500 10px/1 ${BR.mono};color:${BR.textDim}">nothing sends without you</span>
      </div>
    </div>`;
  }

  // ── Banners ───────────────────────────────────────────────────────────────────
  function _banner(tone, glyph, text, sub) {
    const subHtml = sub ? `<span style="font:500 10px/1.2 ${BR.mono};color:${tone};opacity:0.8;margin-left:auto;white-space:nowrap">${_esc(sub)}</span>` : '';
    return `<div style="flex:none;display:flex;align-items:center;gap:8px;padding:8px 14px;background:${tone}12;border-bottom:1px solid ${tone}2e">
      ${_icon(glyph, 14, `color:${tone}`)}
      <span style="font:600 11.5px/1.35 ${BR.sans};color:${tone}">${_esc(text)}</span>
      ${subHtml}
    </div>`;
  }

  // ── Body: console ─────────────────────────────────────────────────────────────
  function _consoleBodyHtml() {
    const ch = _activeChannel();
    if (!ch) return `<div style="flex:1;display:flex;align-items:center;justify-content:center"><span style="color:${BR.textDim};font:400 12px/1 ${BR.sans}">Channel not found</span></div>`;

    const s = _ui.state;
    let banner = '';
    let dimLog = false;
    if (s === 'offline') banner = _banner('rgba(85,67,54,0.6)', 'cloud_off', 'Bridge offline — reconnecting…', `last seen ${ch.lastSeen}`);
    if (s === 'sse-disconnected') banner = _banner(BR.yellow, 'sync_problem', 'Live stream dropped — falling back to polling.', null);
    if (s === 'budget') { banner = _banner(BR.yellow, 'pause_circle', 'Session budget reached — sends are paused until you start a new session.', null); dimLog = true; }
    if (s === 'revoked') { banner = _banner(BR.red, 'block', `Bridge severed — ${ch.counterpart.name} was revoked.`, null); dimLog = true; }

    let bottom;
    if (s === 'budget') {
      bottom = `<div style="flex:none;background:${BR.bgRaised};border-top:1px solid ${BR.border};padding:12px 14px">
        <div style="background:${BR.surface};border:1px solid ${BR.border};border-radius:10px;padding:11px 12px">
          <div style="display:flex;align-items:center;gap:6px;margin-bottom:7px">
            ${_icon('summarize', 13, `color:${BR.textMuted}`)}
            <span style="font:700 10px/1 ${BR.sans};text-transform:uppercase;letter-spacing:0.06em;color:${BR.textMuted}">Session digest</span>
          </div>
          <div style="font:400 12px/1.55 ${BR.sans};color:${BR.text};text-wrap:pretty">${_esc(ch.digest || 'Session complete.')}</div>
        </div>
        <div style="display:flex;gap:7px;margin-top:10px">
          ${_btnPrimary('New session', 'bridgePanel.newSession()', 'flex:1')}
          ${_btnGhost('Delete channel', 'bridgePanel.confirmClose()')}
        </div>
      </div>`;
    } else if (s === 'revoked') {
      bottom = `<div style="flex:none;background:${BR.bgRaised};border-top:1px solid ${BR.border};padding:12px 14px;display:flex;gap:7px">
        ${_btnPrimary('Re-invite', 'bridgePanel.reInvite()', 'flex:1')}
        ${_btnGhost('Delete channel', 'bridgePanel.confirmClose()')}
      </div>`;
    } else if (s === 'send-failed') {
      bottom = _outboxHtml(ch, 'failed');
    } else if (s === 'send-blocked') {
      bottom = _outboxHtml(ch, 'blocked');
    } else if (s === 'draft') {
      bottom = _outboxHtml(ch, 'armed');
    } else {
      bottom = _outboxHtml(ch, 'empty');
    }

    return `${banner}${_endpointHeaderHtml(ch)}${_guestInviteHtml(ch)}${_logHtml(ch, dimLog)}${bottom}`;
  }

  // ── Body: channel list ────────────────────────────────────────────────────────
  function _guestInviteHtml(ch) {
    const link = ch?.guestInvite?.link;
    if (!link) return '';
    return `<div style="margin-top:8px;padding:8px 9px;border-radius:7px;background:${BR.green}0d;border:1px solid ${BR.green}32">
      <div style="font:700 10px/1 ${BR.sans};color:${BR.green};margin-bottom:5px">Guest invite ready</div>
      <code style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:500 9.5px/1.35 ${BR.mono};color:${BR.textMuted}">${_esc(link)}</code>
      <div style="margin-top:5px;font:500 9.5px/1.35 ${BR.mono};color:${BR.textMuted}">Channel ID: <code>${_esc(ch.guestInvite.channelId || ch.id)}</code></div>
      <div style="display:flex;gap:7px;margin-top:7px">
        <button type="button" onclick="event.stopPropagation();bridgePanel.copyReinviteLink('${_esc(ch.id)}')" style="border:1px solid ${BR.green}40;border-radius:6px;background:${BR.surface};color:${BR.green};padding:5px 8px;font:600 10.5px/1 ${BR.sans};cursor:pointer">Copy guest link</button>
        <button type="button" onclick="event.stopPropagation();bridgePanel.copyReinviteChannelId('${_esc(ch.id)}')" style="border:1px solid ${BR.border};border-radius:6px;background:${BR.surface};color:${BR.textMuted};padding:5px 8px;font:600 10.5px/1 ${BR.sans};cursor:pointer">Copy channel ID</button>
      </div>
    </div>`;
  }

  function _channelCardHtml(ch) {
    const needsReconnect = ch.needsReconnect === true || ch.health === 'needs-reconnect';
    const unavailable = ch.unavailable === true || ch.health === 'unavailable';
    const terminal = ['closed', 'revoked', 'expired'].includes(ch.health);
    const blocked = needsReconnect || unavailable || terminal;
    const note = ch.note === 'reply drafted'
      ? `<span style="display:inline-flex;align-items:center;gap:3px;color:${BR.amber};font:600 9.5px/1 ${BR.mono}">${_icon('edit_note', 12, `color:${BR.amber}`)}reply drafted</span>`
      : ch.note === 'budget reached'
        ? `<span style="display:inline-flex;align-items:center;gap:3px;color:${BR.yellow};font:600 9.5px/1 ${BR.mono}">${_icon('pause', 12, `color:${BR.yellow}`)}budget reached</span>`
        : '';
    const unavailableBody = blocked
      ? `<div style="display:flex;align-items:flex-start;gap:7px;margin-top:9px;padding:8px 9px;border-radius:7px;background:${BR.red}0d;border:1px solid ${BR.red}26">
          ${_icon(needsReconnect ? 'link' : 'link_off', 14, `color:${needsReconnect ? BR.yellow : BR.red};flex:none`)}
          <div style="min-width:0;flex:1">
            <div style="font:600 11px/1.35 ${BR.sans};color:${needsReconnect ? BR.yellow : BR.red}">${terminal ? (ch.health === 'closed' ? 'Channel closed' : `Participation ${ch.health}`) : needsReconnect ? 'Reconnect on this device' : 'Participation expired'}</div>
            <div style="font:400 10.5px/1.35 ${BR.sans};color:${BR.textMuted};margin-top:2px">${terminal ? 'The relay confirmed this connection has ended. It will be removed on the next refresh.' : needsReconnect ? 'This channel is active, but it has not been connected on this device.' : _esc(ch.unavailableReason || 'Your participation in this channel has expired.')}</div>
            <div style="display:flex;gap:7px;margin-top:7px">
              <button type="button" onclick="event.stopPropagation();bridgePanel.reInvite('${_esc(ch.id)}')" style="border:1px solid ${needsReconnect ? BR.yellow : BR.red}40;border-radius:6px;background:${BR.surface};color:${needsReconnect ? BR.yellow : BR.red};padding:5px 8px;font:600 10.5px/1 ${BR.sans};cursor:pointer">Re-invite</button>
              <button type="button" onclick="event.stopPropagation();bridgePanel.confirmClose('${_esc(ch.id)}')" style="border:1px solid ${BR.border};border-radius:6px;background:${BR.surface};color:${BR.textMuted};padding:5px 8px;font:600 10.5px/1 ${BR.sans};cursor:pointer">Delete</button>
            </div>
            ${_guestInviteHtml(ch)}
          </div>
        </div>`
      : '';
    const openAttr = blocked ? '' : `onclick="bridgePanel.openChannel('${_esc(ch.id)}')"`;
    return `<div data-bridge-channel-id="${_esc(ch.id)}" data-bridge-unavailable="${unavailable ? 'true' : 'false'}" data-bridge-needs-reconnect="${needsReconnect ? 'true' : 'false'}" ${openAttr} style="margin:8px 12px;padding:11px 12px;background:${BR.surface};border:1px solid ${unavailable ? BR.red + '33' : needsReconnect ? BR.yellow + '33' : BR.border};border-radius:10px;cursor:${blocked ? 'default' : 'pointer'};transition:border-color 0.12s,background 0.12s"
      onmouseenter="this.style.borderColor='${BR.amberLine}';this.style.background='${BR.amberSoft}'" onmouseleave="this.style.borderColor='${BR.border}';this.style.background='${BR.surface}'">
      <div style="display:flex;align-items:center;gap:9px">
        ${_avatar('them', ch.counterpart.initial, 26)}
        <div style="min-width:0;flex:1">
          <div style="font:700 14px/1.2 ${BR.sans};color:${BR.textHi};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${_esc(ch.topic || 'Untitled channel')}</div>
          <div style="display:flex;align-items:center;gap:5px;margin-top:3px;min-width:0">
            <span style="font:500 11px/1.2 ${BR.sans};color:${BR.textMuted};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${_esc(ch.counterpart.name)}</span>
            ${ch.counterpart.org ? `<span style="font:500 10px/1 ${BR.mono};color:${BR.textDim};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">· ${_esc(ch.counterpart.org)}</span>` : ''}
          </div>
        </div>
        ${_healthPill(ch.health)}
      </div>
      <div style="display:flex;align-items:center;gap:8px;margin-top:9px">
        ${_pips(ch.budget.used, ch.budget.total, 4)}
        <span style="font:500 9.5px/1 ${BR.mono};color:${BR.textDim}">${ch.budget.used}/${ch.budget.total}</span>
        <span style="flex:1"></span>
        ${ch.unread ? `<span style="min-width:17px;height:17px;padding:0 4px;border-radius:999px;background:${BR.red};color:#fff;font:700 9px/17px ${BR.mono};text-align:center;box-sizing:border-box">${ch.unread > 99 ? '99+' : ch.unread}</span>` : ''}
        ${note}
        <span style="font:400 9.5px/1 ${BR.mono};color:${BR.textDim}">${_esc(ch.lastActivity)}</span>
      </div>
      ${unavailableBody}
    </div>`;
  }

  function _listBodyHtml() {
    if (_ui.loading) {
      return `<div style="flex:1;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px">
        <span style="display:inline-block;width:20px;height:20px;border:2px solid ${BR.amberLine};border-top-color:${BR.amber};border-radius:50%;animation:br-spin 0.7s linear infinite"></span>
        <span style="font:400 11.5px/1 ${BR.mono};color:${BR.textDim}">Loading channels…</span>
      </div>`;
    }
    const cards = _store.channels.map(_channelCardHtml).join('');
    const staleBanner = _ui.channelListStale
      ? `<div data-bridge-list-stale="true" role="status" style="margin:8px 12px 2px;padding:9px 10px;border:1px solid ${BR.yellow}40;border-radius:8px;background:${BR.yellow}0d;color:${BR.text};font:500 11px/1.4 ${BR.sans};display:flex;align-items:flex-start;gap:7px">
          ${_icon('cloud_off', 14, `color:${BR.yellow};flex:none`)}
          <span>Channel list may be out of date. Showing saved channels while Bridge reconnects.</span>
        </div>`
      : '';
    const noCachedChannels = _ui.channelListStale && _store.channels.length === 0
      ? `<div style="padding:24px 18px;text-align:center;font:400 11.5px/1.5 ${BR.sans};color:${BR.textMuted}">No saved channels are available on this device.</div>`
      : '';
    return `<div class="custom-scrollbar" style="flex:1;min-height:0;overflow-y:auto">
      <div style="margin:10px 12px 0;padding:9px 10px;border-radius:8px;border:1px solid ${BR.blue}30;background:${BR.blue}0d;color:${BR.text};font:400 10.5px/1.4 ${BR.sans}"><strong>External Bridge.</strong> Messages here involve another owner and follow the external approval rules.</div>
      <div style="display:flex;gap:8px;padding:12px 12px 4px">
        ${_btnPrimary('New channel', 'bridgePanel.newChannel()', 'flex:1')}
        ${_btnGhost('Join', 'bridgePanel.joinChannel()', 'flex:1')}
      </div>
      ${staleBanner}
      ${cards}
      ${noCachedChannels}
      <div style="padding:10px 14px 14px;display:flex;justify-content:center">${_trustChip()}</div>
    </div>`;
  }

  // ── Body: empty ───────────────────────────────────────────────────────────────
  function _emptyBodyHtml() {
    return `<div class="custom-scrollbar" style="flex:1;min-height:0;overflow-y:auto;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:34px 26px;gap:6px">
      <span style="width:48px;height:48px;border-radius:12px;background:${BR.amberDim};border:1px solid ${BR.amberLine};display:inline-flex;align-items:center;justify-content:center;margin-bottom:6px">${_bridgeMark(24)}</span>
      <div style="font:700 14px/1.3 ${BR.sans};color:${BR.textHi}">No bridges yet</div>
      <div style="font:400 12px/1.5 ${BR.sans};color:${BR.textMuted};max-width:250px">Open a relay to another Claude instance — every reply stays human-gated before it sends.</div>
      <div style="display:flex;flex-direction:column;gap:8px;margin-top:14px;width:100%;max-width:240px">
        ${_btnPrimary('Create a channel', 'bridgePanel.newChannel()', 'width:100%')}
        ${_btnGhost('Join with invite token', 'bridgePanel.joinChannel()', 'width:100%')}
      </div>
      <div style="margin-top:16px;display:flex;flex-direction:column;align-items:center;gap:6px">
        ${_trustChip('read-only · human-gated · no tool access')}
        <div style="font:400 10.5px/1.5 ${BR.mono};color:${BR.textDim};max-width:240px">Participants can post text and artifacts. They can't run tools, queue prompts, or reach your vault.</div>
      </div>
    </div>`;
  }

  // ── Body: invalid token ───────────────────────────────────────────────────────
  function _invalidTokenBodyHtml() {
    return `<div style="flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:34px 28px;gap:8px">
      <span style="width:48px;height:48px;border-radius:50%;background:${BR.red}14;display:inline-flex;align-items:center;justify-content:center">${_icon('key_off', 24, `color:${BR.red}`)}</span>
      <div style="font:700 14px/1.3 ${BR.sans};color:${BR.textHi};margin-top:4px">Session expired</div>
      <div style="font:400 12px/1.55 ${BR.sans};color:${BR.textMuted};max-width:260px">Your Bridge token is missing, expired, or revoked. Reconnect this channel before sending messages.</div>
      <div style="margin-top:14px">${_btnGhost('Back to channels', 'bridgePanel.goList()')}</div>
    </div>`;
  }

  // ── Body: participants & invite ───────────────────────────────────────────────
  function _participantRowHtml(p) {
    return `<div id="br-participant-${_esc(p.id)}" style="display:flex;align-items:center;gap:9px;padding:10px 12px;background:${BR.surface};border:1px solid ${BR.border};border-radius:9px;margin:7px 0">
      ${_avatar(p.side, p.initial, 26)}
      <div style="min-width:0;flex:1">
        <div style="font:600 12px/1.2 ${BR.sans};color:${BR.textHi};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${_esc(p.name)}</div>
        <div style="display:flex;align-items:center;gap:6px;margin-top:3px">
          <span style="display:inline-flex;align-items:center;gap:3px;height:15px;padding:0 6px;border-radius:4px;background:${BR.green}14;border:1px solid ${BR.green}33;color:${BR.green};font:600 9px/1 ${BR.mono};text-transform:uppercase;letter-spacing:0.04em">${_icon('visibility', 10, `color:${BR.green}`)}${_esc(p.grant)}</span>
          <span style="font:400 9.5px/1 ${BR.mono};color:${BR.textDim}">expires ${_esc(p.expires)}</span>
        </div>
      </div>
      <button onclick="bridgePanel.confirmRevoke('${_esc(p.id)}','${_esc(p.name)}')" title="Revoke access" style="display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 9px;border:1px solid ${BR.red}40;border-radius:6px;background:transparent;color:${BR.red};font:600 10.5px/1 ${BR.mono};cursor:pointer"
        onmouseenter="this.style.background='${BR.red}12'" onmouseleave="this.style.background='transparent'">${_icon('person_remove', 12)}revoke</button>
    </div>`;
  }

  function _participantsInviteSectionHtml(ch) {
    const vt = ch.vaultToken;

    if (_ui.vaultTokenLoading) {
      return `<div style="background:${BR.surface};border:1px solid ${BR.border};border-radius:9px;padding:12px;margin-bottom:8px;display:flex;align-items:center;justify-content:center;gap:8px">
        <span style="display:inline-block;width:12px;height:12px;border:1.5px solid ${BR.amberLine};border-top-color:${BR.amber};border-radius:50%;animation:br-spin 0.7s linear infinite"></span>
        <span style="font:500 11px/1.3 ${BR.mono};color:${BR.textDim}">Loading invite link…</span>
      </div>`;
    }

    if (vt === null || vt === undefined || !vt) {
      return `<div style="background:${BR.surface};border:1px solid ${BR.border};border-radius:9px;padding:12px;margin-bottom:8px;display:flex;flex-direction:column;align-items:flex-start;gap:8px">
        <div style="font:500 11.5px/1.4 ${BR.sans};color:${BR.textMuted}">Invite link currently unavailable</div>
        <button onclick="bridgePanel.retryVaultToken()" style="display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px;border:1px solid ${BR.amberLine};border-radius:6px;background:transparent;color:${BR.amber};font:600 10.5px/1 ${BR.sans};cursor:pointer"
          onmouseenter="this.style.background='${BR.amberSoft}'" onmouseleave="this.style.background='transparent'">${_icon('autorenew', 12)}Retry</button>
      </div>`;
    }

    const inviteUrl = `https://bridge.sivants.com/join/${vt}`;
    return `<div style="background:${BR.surface};border:1px solid ${BR.border};border-radius:9px;padding:11px 12px;margin-bottom:8px">
      <div style="font:700 10px/1 ${BR.sans};text-transform:uppercase;letter-spacing:0.06em;color:${BR.textMuted};margin-bottom:6px">Invite Link</div>
      <div style="display:flex;align-items:center;gap:8px;justify-content:space-between">
        <span id="br-invite-link" style="font:500 11.5px/1.3 ${BR.mono};color:${BR.text};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">${_esc(inviteUrl)}</span>
        <button id="br-copy-link-btn" onclick="bridgePanel.copyInviteLink()" style="flex-shrink:0;display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border:1px solid ${BR.borderHi};border-radius:6px;background:transparent;color:${BR.text};font:600 10.5px/1 ${BR.sans};cursor:pointer"
          onmouseenter="this.style.background='rgba(123,79,30,0.05)'" onmouseleave="this.style.background='transparent'">${_icon('content_copy', 12)}<span id="br-copy-link-label">Copy</span></button>
      </div>
      <div style="border-top:1px solid ${BR.border};margin-top:10px;padding-top:10px">
        <div style="font:700 10px/1 ${BR.sans};text-transform:uppercase;letter-spacing:0.06em;color:${BR.textMuted};margin-bottom:6px">Invite Token</div>
        <div style="display:flex;align-items:center;gap:8px">
          <input id="br-invite-token-display" type="password" readonly value="${_esc(vt)}" aria-label="Invite token"
            style="min-width:0;flex:1;box-sizing:border-box;height:30px;padding:0 9px;border:1px solid ${BR.border};border-radius:6px;background:${BR.bg};color:${BR.text};font:500 11px/1 ${BR.mono};outline:none">
          <button id="br-copy-token-btn" onclick="bridgePanel.copyInviteToken()" style="flex-shrink:0;display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border:1px solid ${BR.borderHi};border-radius:6px;background:transparent;color:${BR.text};font:600 10.5px/1 ${BR.sans};cursor:pointer"
            onmouseenter="this.style.background='rgba(123,79,30,0.05)'" onmouseleave="this.style.background='transparent'">${_icon('content_copy', 12)}<span id="br-copy-token-label">Copy token</span></button>
        </div>
      </div>
      <div style="font:400 11px/1.4 ${BR.sans};color:${BR.textDim};margin-top:8px">Anyone with this link can join. Use with caution; links provide direct access.</div>
    </div>`;
  }

  function _updateParticipantsInviteSection(ch) {
    if (_ui.state !== 'participants' || _ui.activeChannelId !== ch.id) return false;
    const host = document.getElementById('br-participants-invite-section');
    if (!host) return false;
    host.innerHTML = _participantsInviteSectionHtml(ch);
    return true;
  }

  function _participantsBodyHtml() {
    const ch = _activeChannel();
    if (!ch) return _listBodyHtml();
    const rows = (ch.participants || []).map(_participantRowHtml).join('');

    return `<div class="custom-scrollbar" style="flex:1;min-height:0;overflow-y:auto;padding:6px 12px 14px">
      <div style="display:flex;align-items:center;gap:6px;padding:10px 2px 4px">
        <span style="font:700 10px/1 ${BR.sans};text-transform:uppercase;letter-spacing:0.07em;color:${BR.textMuted}">Participants</span>
        <span style="font:500 10px/1 ${BR.mono};color:${BR.textDim}">${(ch.participants || []).length}</span>
      </div>
      ${rows}

      <div style="display:flex;align-items:center;gap:6px;padding:16px 2px 6px">
        <span style="font:700 10px/1 ${BR.sans};text-transform:uppercase;letter-spacing:0.07em;color:${BR.textMuted}">Invite</span>
      </div>

      <div style="background:${BR.surface};border:1px solid ${BR.border};border-radius:9px;padding:10px 12px;margin-bottom:8px">
        <div style="display:flex;align-items:center;gap:8px;justify-content:space-between">
          <div style="display:flex;align-items:center;gap:6px;min-width:0;flex:1">
            ${_icon('tag', 13, `color:${BR.textMuted};flex-shrink:0`)}
            <span style="font:700 10px/1 ${BR.sans};text-transform:uppercase;letter-spacing:0.06em;color:${BR.textMuted};flex-shrink:0">Channel ID</span>
            <span style="font:500 11px/1 ${BR.mono};color:${BR.text};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">${_esc(ch.id || '')}</span>
          </div>
          <button onclick="bridgePanel.copyChannelId()" title="Copy channel ID" style="flex-shrink:0;width:24px;height:24px;border:none;border-radius:5px;background:transparent;color:${BR.textMuted};cursor:pointer;display:inline-flex;align-items:center;justify-content:center" onmouseenter="this.style.background='rgba(123,79,30,0.10)'" onmouseleave="this.style.background='transparent'">${_icon('content_copy', 13)}</button>
        </div>
      </div>

      <div id="br-participants-invite-section">${_participantsInviteSectionHtml(ch)}</div>

      <div style="margin-top:14px;display:flex;flex-direction:column;gap:8px;align-items:stretch">
        ${_btnGhost('Back to console', 'bridgePanel.backToConsole()')}
        <div style="display:flex;justify-content:center">
          <button onclick="bridgePanel.confirmClose()" style="background:none;border:none;padding:4px 8px;color:${BR.red};font:500 11px/1 ${BR.mono};cursor:pointer;opacity:0.7;display:inline-flex;align-items:center;gap:5px"
            onmouseenter="this.style.opacity='1'" onmouseleave="this.style.opacity='0.7'">${_icon('delete', 13, `color:${BR.red}`)}Delete channel</button>
        </div>
      </div>
    </div>`;
  }

  // ── Confirm overlay ───────────────────────────────────────────────────────────
  function _confirmOverlayHtml() {
    const c = _ui.confirm;
    if (!c) return '';
    const confirmBtn = c.kind === 'red'
      ? _btnRed(c.confirmLabel, 'bridgePanel.confirmYes()', 'flex:1')
      : _btnPrimary(c.confirmLabel, 'bridgePanel.confirmYes()', 'flex:1');
    return `<div style="position:absolute;inset:0;z-index:30;background:rgba(40,30,15,0.32);backdrop-filter:blur(1.5px);display:flex;align-items:center;justify-content:center;padding:22px" onclick="if(event.target===this)bridgePanel.confirmNo()">
      <div style="width:100%;max-width:300px;background:${BR.surface};border:1px solid ${BR.border};border-radius:14px;box-shadow:0 18px 44px -18px rgba(40,25,10,0.55);padding:16px 16px 14px">
        <div style="font:700 13.5px/1.3 ${BR.sans};color:${BR.textHi}">${_esc(c.title)}</div>
        <div style="font:400 12px/1.5 ${BR.sans};color:${BR.textMuted};margin-top:7px">${_esc(c.message)}</div>
        <div style="display:flex;gap:8px;margin-top:15px">
          ${_btnGhost('Cancel', 'bridgePanel.confirmNo()', 'flex:1')}
          ${confirmBtn}
        </div>
      </div>
    </div>`;
  }

  // ── Modal overlay (new-channel / join) ────────────────────────────────────────
  function _modalHtml() {
    const m = _ui.modal;
    if (!m) return '';

    let content;
    if (m.type === 'new-channel') {
      content = `
        <div style="font:700 13.5px/1.3 ${BR.sans};color:${BR.textHi}">New Bridge channel</div>
        <div style="font:400 11px/1.5 ${BR.sans};color:${BR.textMuted};margin-top:5px">Create a relay channel with another Claude instance.</div>
        <div style="margin-top:14px;display:flex;flex-direction:column;gap:10px">
          <div>
            <label style="display:block;font:600 10.5px/1 ${BR.sans};color:${BR.textMuted};margin-bottom:5px;text-transform:uppercase;letter-spacing:0.05em">Topic</label>
            <input id="br-nc-topic" type="text" placeholder="e.g. Deep Review · Memtrace SSE" maxlength="120"
              style="width:100%;box-sizing:border-box;height:34px;padding:0 10px;border:1px solid ${BR.borderHi};border-radius:8px;background:${BR.bg};color:${BR.text};font:400 12px/1 ${BR.sans};outline:none">
          </div>
          <div>
            <label style="display:block;font:600 10.5px/1 ${BR.sans};color:${BR.textMuted};margin-bottom:5px;text-transform:uppercase;letter-spacing:0.05em">Channel purpose</label>
            <input id="br-nc-purpose" type="text" placeholder="What is this channel for? e.g. Memtrace integration discussion" maxlength="180"
              style="width:100%;box-sizing:border-box;height:34px;padding:0 10px;border:1px solid ${BR.borderHi};border-radius:8px;background:${BR.bg};color:${BR.text};font:400 12px/1 ${BR.sans};outline:none">
            <div style="font:400 10px/1.4 ${BR.sans};color:${BR.textMuted};margin-top:4px">The safety judge uses this to evaluate messages</div>
          </div>
          <div>
            <label style="display:block;font:600 10.5px/1 ${BR.sans};color:${BR.textMuted};margin-bottom:5px;text-transform:uppercase;letter-spacing:0.05em">Ground rules (optional)</label>
            <textarea id="br-nc-ground-rules" rows="3" placeholder="e.g. Keep discussion technical. No personal information."
              style="width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid ${BR.borderHi};border-radius:8px;background:${BR.bg};color:${BR.text};font:400 12px/1.4 ${BR.sans};outline:none;resize:vertical"></textarea>
            <div style="font:400 10px/1.4 ${BR.sans};color:${BR.textMuted};margin-top:4px">Messages that violate these rules will be blocked before sending</div>
          </div>
          <div>
            <label style="display:block;font:600 10.5px/1 ${BR.sans};color:${BR.textMuted};margin-bottom:5px;text-transform:uppercase;letter-spacing:0.05em">Session budget</label>
            <input id="br-nc-budget" type="number" min="1" step="1" value="${DEFAULT_SESSION_BUDGET}" inputmode="numeric"
              style="width:100%;box-sizing:border-box;height:34px;padding:0 10px;border:1px solid ${BR.borderHi};border-radius:8px;background:${BR.bg};color:${BR.text};font:400 12px/1 ${BR.sans};outline:none">
            <div style="font:400 10px/1.4 ${BR.sans};color:${BR.textMuted};margin-top:4px">Maximum exchanges before the channel pauses</div>
          </div>
          <div style="display:flex;gap:8px">
            <div style="flex:1">
              <label style="display:block;font:600 10.5px/1 ${BR.sans};color:${BR.textMuted};margin-bottom:5px;text-transform:uppercase;letter-spacing:0.05em">Counterpart name</label>
              <input id="br-nc-name" type="text" placeholder="Alex's Claude" maxlength="60"
                style="width:100%;box-sizing:border-box;height:34px;padding:0 10px;border:1px solid ${BR.borderHi};border-radius:8px;background:${BR.bg};color:${BR.text};font:400 12px/1 ${BR.sans};outline:none">
            </div>
            <div style="flex:1">
              <label style="display:block;font:600 10.5px/1 ${BR.sans};color:${BR.textMuted};margin-bottom:5px;text-transform:uppercase;letter-spacing:0.05em">Org</label>
              <input id="br-nc-org" type="text" placeholder="Acme Labs" maxlength="60"
                style="width:100%;box-sizing:border-box;height:34px;padding:0 10px;border:1px solid ${BR.borderHi};border-radius:8px;background:${BR.bg};color:${BR.text};font:400 12px/1 ${BR.sans};outline:none">
            </div>
          </div>
        </div>
        <div id="br-nc-error" style="display:none;margin-top:8px;font:500 11px/1.3 ${BR.sans};color:${BR.red}"></div>
        <div style="display:flex;gap:8px;margin-top:16px">
          ${_btnGhost('Cancel', 'bridgePanel.modalCancel()', 'flex:1')}
          ${_btnPrimary('Create', 'bridgePanel.modalSubmit()', 'flex:1')}
        </div>`;
    } else if (m.type === 'join') {
      content = `
        <div style="font:700 13.5px/1.3 ${BR.sans};color:${BR.textHi}">Join a Bridge channel</div>
        <div style="font:400 11px/1.5 ${BR.sans};color:${BR.textMuted};margin-top:5px">Paste your invite details from the channel owner.</div>
        <div style="margin-top:14px;display:flex;flex-direction:column;gap:10px">
          <div>
            <label style="display:block;font:600 10.5px/1 ${BR.sans};color:${BR.textMuted};margin-bottom:5px;text-transform:uppercase;letter-spacing:0.05em">Channel ID</label>
            <input id="br-join-id" type="text" placeholder="ch_abc123" maxlength="120"
              style="width:100%;box-sizing:border-box;height:34px;padding:0 10px;border:1px solid ${BR.borderHi};border-radius:8px;background:${BR.bg};color:${BR.text};font:400 12px/1 ${BR.mono};outline:none">
          </div>
          <div>
            <label style="display:block;font:600 10.5px/1 ${BR.sans};color:${BR.textMuted};margin-bottom:5px;text-transform:uppercase;letter-spacing:0.05em">Invite token</label>
            <input id="br-join-token" type="password" placeholder="Token or https://bridge.sivants.com/join/…" maxlength="500"
              style="width:100%;box-sizing:border-box;height:34px;padding:0 10px;border:1px solid ${BR.borderHi};border-radius:8px;background:${BR.bg};color:${BR.text};font:400 12px/1 ${BR.mono};outline:none">
            <div style="font:400 10px/1.4 ${BR.sans};color:${BR.textMuted};margin-top:4px">Paste the raw token or the full invite link — Orbit extracts the token for you</div>
          </div>
        </div>
        <div id="br-join-error" style="display:none;margin-top:8px;font:500 11px/1.3 ${BR.sans};color:${BR.red}"></div>
        <div style="display:flex;gap:8px;margin-top:16px">
          ${_btnGhost('Cancel', 'bridgePanel.modalCancel()', 'flex:1')}
          ${_btnPrimary('Join', 'bridgePanel.modalSubmit()', 'flex:1')}
        </div>`;
    }

    return `<div style="position:absolute;inset:0;z-index:30;background:rgba(40,30,15,0.32);backdrop-filter:blur(1.5px);display:flex;align-items:center;justify-content:center;padding:22px" onclick="if(event.target===this)bridgePanel.modalCancel()">
      <div style="width:100%;max-width:310px;background:${BR.surface};border:1px solid ${BR.border};border-radius:14px;box-shadow:0 18px 44px -18px rgba(40,25,10,0.55);padding:16px 16px 14px">
        ${content}
      </div>
    </div>`;
  }

  function _nodeSyncLabel(sync) {
    const labels = {
      current: 'Up to date', behind: 'Updates available', different: 'Different checkout',
      pulled_not_restarted: 'Restart may be needed', not_running: 'Status unavailable', unknown: 'Status unknown',
    };
    return labels[String(sync?.state || '').toLowerCase()] || 'Status unknown';
  }

  function _nodeCardHtml(node, capabilityUnion) {
    const sync = node.nodeSyncStatus || node.node_sync_status || {};
    const capabilities = Array.isArray(node.capabilities) ? node.capabilities : [];
    const gaps = [...capabilityUnion].filter((capability) => !capabilities.includes(capability)).slice(0, 6);
    const processStartedAt = node.processStartedAt || node.process_started_at || null;
    const headChangedAt = sync.currentHeadCommittedAt || sync.current_head_committed_at || null;
    const restartWarning = processStartedAt && headChangedAt
      && Date.parse(processStartedAt) < Date.parse(headChangedAt);
    const label = node.nodeLabel || node.node_label || node.name || node.nodeName || node.nodeId || 'Node';
    const platform = node.platform || node.environment || 'platform unknown';
    const version = node.applicationVersion || node.application_version || 'unknown';
    const head = sync.currentHeadShort || sync.current_head_short || sync.currentHead || sync.current_head || 'unknown';
    return `<div style="padding:10px;border:1px solid ${BR.border};border-radius:9px;background:${BR.surface};margin-top:7px">
      <div style="display:flex;align-items:center;gap:7px">
        ${_dot(node.online === false ? BR.textDim : BR.green, node.online !== false, 7)}
        <span style="font:650 12px/1.2 ${BR.sans};color:${BR.textHi};min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${_esc(label)}</span>
        ${node.is_primary ? `<span style="font:700 8.5px/1 ${BR.mono};color:${BR.amber};text-transform:uppercase">primary</span>` : ''}
        <span style="flex:1"></span>
        <span style="font:500 9.5px/1 ${BR.mono};color:${BR.textMuted}">${_esc(platform)}</span>
      </div>
      ${_dataBlock([
        { k: 'Application version', v: version },
        { k: 'Checkout HEAD', v: head },
        { k: 'Sync', v: _nodeSyncLabel(sync) },
        { k: 'Last seen', v: sync.reportedAt ? _relTime(sync.reportedAt) : 'now' },
        { k: 'Process started', v: processStartedAt ? _relTime(processStartedAt) : 'unknown' },
      ])}
      ${restartWarning ? `<div style="margin-top:8px;padding:7px 8px;border-radius:7px;background:${BR.yellow}12;border:1px solid ${BR.yellow}35;color:${BR.text};font:500 10.5px/1.4 ${BR.sans}"><strong>Restart may be needed</strong> — this Orbit process started before the current project version changed.</div>` : ''}
      <div style="margin-top:8px;font:500 10px/1.4 ${BR.mono};color:${gaps.length ? BR.yellow : BR.textMuted}">${gaps.length ? `Notable capability gaps: ${_esc(gaps.join(', '))}` : 'No capability gaps versus connected nodes'}</div>
    </div>`;
  }

  function _nodeRosterHtml() {
    const union = new Set(_store.nodes.flatMap((node) => Array.isArray(node.capabilities) ? node.capabilities : []));
    const cards = _store.nodes.map((node) => _nodeCardHtml(node, union)).join('');
    return `<section style="padding:11px 12px 5px">
      <div style="display:flex;align-items:center;gap:7px"><span style="font:700 11px/1 ${BR.sans};color:${BR.textHi};text-transform:uppercase;letter-spacing:.05em">Machines</span><span style="font:500 9.5px/1 ${BR.mono};color:${BR.textDim}">${_store.nodes.length} visible</span></div>
      ${cards || `<div style="padding:12px 0;font:400 11px/1.4 ${BR.sans};color:${BR.textMuted}">No node roster is available.</div>`}
    </section>`;
  }

  function _handoffHtml() {
    const meta = _store.handoffMeta;
    const limits = meta.limits || {};
    const expanded = _ui.handoffsExpanded === true;
    const rows = _store.handoffs.map((file) => `<button onclick="bridgePanel.openHandoff('${_esc(file.nodeId)}','${_esc(file.name)}')" style="display:block;width:100%;text-align:left;padding:9px 10px;margin-top:6px;border:1px solid ${BR.border};border-radius:8px;background:${BR.surface};cursor:pointer;color:${BR.text}">
      <span style="display:flex;align-items:center;gap:7px"><span style="font:650 11.5px/1.2 ${BR.sans};color:${BR.textHi};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${_esc(file.title)}</span><span style="flex:1"></span><span style="font:500 9px/1 ${BR.mono};color:${BR.textDim}">${_esc(file.nodeLabel)}</span></span>
      <span style="display:block;margin-top:4px;font:400 10px/1.35 ${BR.mono};color:${BR.textMuted};white-space:pre-wrap;max-height:42px;overflow:hidden">${file.tooLarge ? `Too large to open (${file.sizeBytes} bytes)` : _esc(file.preview || file.previewError || 'No preview')}</span>
      <span style="display:block;margin-top:4px;font:400 9px/1 ${BR.mono};color:${BR.textDim}">${file.lastModified ? _relTime(file.lastModified) : 'mtime unavailable'} · ${file.sizeBytes} bytes</span>
    </button>`).join('');
    // #6269 moved the opened handoff out of this section and into
    // _handoffOverlayHtml(); the inline `open` block master carried here is
    // superseded, not dropped. #6270's watcher setup is unrelated and kept.
    const watcherSetup = _ui.showInboxWatcherSetup ? `<div style="margin-top:7px;padding:8px 9px;border:1px solid ${BR.border};border-radius:8px;background:${BR.surface}">
      <div style="font:400 10.5px/1.4 ${BR.sans};color:${BR.textMuted}">This prints a line when another machine writes. A coding agent should run it as a background or monitor process.</div>
      <div style="display:flex;align-items:center;gap:7px;margin-top:7px"><code style="flex:1;min-width:0;padding:6px 7px;border-radius:6px;background:${BR.bg};color:${BR.textHi};font:500 10px/1.2 ${BR.mono};white-space:nowrap;overflow:auto">${INBOX_WATCHER_COMMAND}</code>${_btnText('Copy command', 'bridgePanel.copyInboxWatcherCommand()', BR.amber)}</div>
    </div>` : '';
    return `<section style="padding:11px 12px 5px;border-top:1px solid ${BR.border}">
      <div style="display:flex;align-items:center;gap:7px"><button type="button" onclick="bridgePanel.toggleHandoffs()" aria-expanded="${expanded}" style="display:flex;align-items:center;gap:6px;padding:0;border:none;background:transparent;color:${BR.textHi};cursor:pointer;font:700 11px/1 ${BR.sans};text-transform:uppercase;letter-spacing:.05em"><span>${expanded ? '▾' : '▸'}</span><span>Handoff files</span><span> ${meta.total}</span></button><span style="flex:1"></span>${_btnText('Refresh', 'bridgePanel.refreshNodes()', BR.amber)}</div>
      <div style="display:${expanded ? 'block' : 'none'}">
      <div style="margin-top:4px;font:400 9.5px/1.4 ${BR.mono};color:${BR.textDim}">Cached until Refresh. Arrivals are not announced; this list is only current as of the last refresh.</div>
      ${meta.stale ? `<div style="margin-top:6px;padding:7px 8px;border-radius:7px;background:${BR.yellow}12;border:1px solid ${BR.yellow}35;color:${BR.text};font:600 10.5px/1.4 ${BR.sans}">This list is stale. Refresh to show newer content.</div>` : ''}
      <div style="display:flex;align-items:center;gap:7px;margin-top:6px"><span style="font:400 9.5px/1.35 ${BR.mono};color:${BR.textDim}">Need arrival notices?</span>${_btnText(_ui.showInboxWatcherSetup ? 'Hide setup' : 'Show setup', 'bridgePanel.toggleInboxWatcherSetup()', BR.amber)}</div>
      ${watcherSetup}
      <div style="margin-top:5px;font:400 9px/1.35 ${BR.mono};color:${BR.textDim}">Limits: ${limits.maxFilesPerNode || 100} files/node · ${Math.round((limits.maxFileBytes || 262144) / 1024)}KB/file</div>
      ${rows || `<div style="padding:10px 0;font:400 11px/1.4 ${BR.sans};color:${BR.textMuted}">No handoff files found.</div>`}
      <div style="display:flex;align-items:center;justify-content:center;gap:10px;margin-top:8px">${meta.page > 1 ? _btnText('Previous', `bridgePanel.handoffPage(${meta.page - 1})`, BR.amber) : ''}<span style="font:500 9.5px/1 ${BR.mono};color:${BR.textDim}">Page ${meta.page}/${meta.totalPages}</span>${meta.page < meta.totalPages ? _btnText('Next', `bridgePanel.handoffPage(${meta.page + 1})`, BR.amber) : ''}</div>
      </div>
    </section>`;
  }

  function _handoffOverlayHtml() {
    const handoff = _ui.openHandoff;
    if (!handoff) return '';
    return `<div role="dialog" aria-modal="true" aria-label="Handoff file viewer" style="position:absolute;inset:0;z-index:30;background:rgba(40,30,15,0.32);backdrop-filter:blur(1.5px);display:flex;align-items:center;justify-content:center;padding:22px" onclick="if(event.target===this)bridgePanel.closeHandoff()">
      <div style="width:100%;max-width:520px;max-height:calc(100% - 24px);background:${BR.surface};border:1px solid ${BR.border};border-radius:14px;box-shadow:0 18px 44px -18px rgba(40,25,10,0.55);overflow:hidden;display:flex;flex-direction:column">
        <div style="display:flex;align-items:center;padding:8px 10px;border-bottom:1px solid ${BR.border};font:650 11px/1 ${BR.sans};color:${BR.textHi};flex-shrink:0">${_esc(handoff.title || handoff.name)}<span style="flex:1"></span>${_btnIcon('close', 'bridgePanel.closeHandoff()', BR.textMuted, 'Close handoff')}</div>
        <pre class="custom-scrollbar" style="margin:0;padding:10px;max-height:min(70vh, 560px);overflow:auto;white-space:pre-wrap;word-break:break-word;font:400 10.5px/1.5 ${BR.mono};color:${BR.text}">${_esc(handoff.content || '')}</pre>
      </div>
    </div>`;
  }

  function _noteTypeChip(type) {
    const tone = type === 'finding' ? BR.purple : type === 'question' ? BR.blue : type === 'handoff' ? BR.orange : BR.amber;
    return `<span style="padding:2px 5px;border-radius:4px;background:${tone}14;border:1px solid ${tone}35;color:${tone};font:700 8.5px/1 ${BR.mono};text-transform:uppercase">${_esc(type)}</span>`;
  }

  function _notesHtml() {
    const labels = new Map(_store.nodes.map((node) => [String(node.nodeId || node.node_id || '').toLowerCase(), node.nodeLabel || node.node_label || node.name || node.nodeName]));
    const noteCard = (note) => `<button onclick="bridgePanel.readNote('${_esc(note.noteId)}')" style="display:block;width:100%;text-align:left;padding:9px 10px;margin-top:6px;border:1px solid ${note.unread ? BR.amberLine : BR.border};border-radius:8px;background:${note.unread ? BR.amberSoft : BR.surface};cursor:pointer;color:${BR.text}">
      <span style="display:flex;align-items:center;gap:6px">${_noteTypeChip(note.noteType)}<span style="font:600 10px/1 ${BR.sans};color:${BR.textMuted}">${_esc(labels.get(String(note.fromNodeId).toLowerCase()) || note.fromNodeId)}</span><span style="flex:1"></span><span style="font:400 9px/1 ${BR.mono};color:${BR.textDim}">${_relTime(note.createdAt)}</span>${note.unread ? _dot(BR.amber, true, 6) : ''}</span>
      <span style="display:block;margin-top:6px;font:400 11px/1.45 ${BR.sans};color:${BR.text};white-space:pre-wrap">${_esc(note.body)}</span>
      ${Array.isArray(note.evidence) && note.evidence.length ? `<span style="display:block;margin-top:6px;font:500 9px/1.3 ${BR.mono};color:${BR.purple}">${note.evidence.length} evidence item${note.evidence.length === 1 ? '' : 's'} with provenance</span>` : ''}
      <span style="display:block;margin-top:5px;font:400 8.5px/1 ${BR.mono};color:${BR.textDim}">thread ${_esc(String(note.threadId || '').slice(0, 8))} · ${_esc((note.deliveries || []).map((delivery) => `${String(delivery.targetNodeId).slice(0, 6)}:${delivery.state}`).join(' · '))}</span>
    </button>`;
    const threadMap = new Map();
    for (const note of _store.notes) {
      const key = note.threadId || note.noteId;
      if (!threadMap.has(key)) threadMap.set(key, []);
      threadMap.get(key).push(note);
    }
    const notes = [...threadMap.entries()].map(([threadId, threadNotes]) => {
      const unread = threadNotes.filter((note) => note.unread).length;
      const threadState = threadNotes.find((note) => note.threadState)?.threadState || null;
      const remaining = Number(threadState?.exchangesRemaining);
      const budgetLabel = Number.isFinite(remaining)
        ? `${remaining}/${threadState.sessionBudget} unattended notes left`
        : 'budget unavailable';
      const paused = threadState?.paused
        ? `<div style="display:flex;align-items:center;gap:8px;margin-top:6px;padding:6px 7px;border-radius:6px;background:${BR.yellow}12;border:1px solid ${BR.yellow}35;color:${BR.text};font:500 9.5px/1.35 ${BR.sans}"><span style="flex:1">Paused: ${_esc(String(threadState.pauseReason || 'budget exhausted').replaceAll('_', ' '))}. Opening or replying resets the unattended count. This limit bounds volume; it does not validate correctness.</span><button type="button" onclick="event.stopPropagation();bridgePanel.resumeThread('${_esc(threadId)}')" style="flex-shrink:0;padding:4px 7px;border:1px solid ${BR.yellow}70;border-radius:5px;background:${BR.yellow}22;color:${BR.textHi};cursor:pointer;font:700 9px/1 ${BR.mono}">Resume thread</button></div>`
        : '';
      return `<div style="margin-top:8px;padding:7px;border:1px solid ${threadState?.paused ? BR.yellow : BR.border};border-radius:9px;background:${BR.bg}"><div style="display:flex;align-items:center;gap:6px;font:600 9px/1 ${BR.mono};color:${BR.textMuted}">Thread ${_esc(String(threadId).slice(0, 8))}<span style="color:${threadState?.paused ? BR.yellow : BR.textDim}">${_esc(budgetLabel)}</span><span style="flex:1"></span>${unread ? `<span style="color:${BR.amber}">${unread} unread</span>` : '<span>read</span>'}<button onclick="event.stopPropagation();bridgePanel.replyThread('${_esc(threadId)}')" style="border:none;background:transparent;color:${BR.amber};font:600 9px ${BR.mono};cursor:pointer">Reply</button></div>${paused}${threadNotes.map(noteCard).join('')}</div>`;
    }).join('');
    const targets = _store.nodes.filter((node) => !node.isLocal && node.nodeId !== 'local').map((node) => `<option value="${_esc(node.nodeId || node.node_id)}">${_esc(node.nodeLabel || node.node_label || node.name || node.nodeName)}</option>`).join('');
    return `<section style="padding:11px 12px 14px;border-top:1px solid ${BR.border}">
      <div style="display:flex;align-items:center;gap:7px"><span style="font:700 11px/1 ${BR.sans};color:${BR.textHi};text-transform:uppercase;letter-spacing:.05em">Node notes</span><span style="font:500 9px/1 ${BR.mono};color:${BR.textDim}">${_ui.nodeUnread} unread</span></div>
      <div style="margin-top:7px;padding:9px;border:1px solid ${BR.border};border-radius:9px;background:${BR.surfaceLo}">
        ${_ui.replyThreadId ? `<div style="display:flex;align-items:center;margin-bottom:6px;color:${BR.amber};font:600 9.5px ${BR.mono}">Replying to thread ${_esc(String(_ui.replyThreadId).slice(0, 8))}<span style="flex:1"></span><button onclick="bridgePanel.cancelThreadReply()" style="border:none;background:transparent;color:${BR.textMuted};font:500 9px ${BR.mono};cursor:pointer">Cancel</button></div>` : ''}
        <div style="display:flex;gap:6px"><select id="node-note-target" style="flex:1;min-width:0;height:30px;border:1px solid ${BR.borderHi};border-radius:7px;background:${BR.surface};color:${BR.text};font:500 10.5px ${BR.sans};padding:0 7px"><option value="broadcast">All visible nodes</option>${targets}</select><select id="node-note-type" style="width:92px;height:30px;border:1px solid ${BR.borderHi};border-radius:7px;background:${BR.surface};color:${BR.text};font:500 10.5px ${BR.sans};padding:0 6px"><option>note</option><option>question</option><option>finding</option><option>handoff</option></select></div>
        <textarea id="node-note-body" maxlength="16384" placeholder="A note is data. It never runs commands." style="width:100%;box-sizing:border-box;min-height:58px;margin-top:6px;padding:7px 8px;border:1px solid ${BR.borderHi};border-radius:7px;resize:vertical;background:${BR.surface};color:${BR.text};font:400 11px/1.4 ${BR.sans}"></textarea>
        <textarea id="node-note-evidence" placeholder='Finding evidence JSON array (required for findings)' style="width:100%;box-sizing:border-box;min-height:42px;margin-top:6px;padding:7px 8px;border:1px solid ${BR.border};border-radius:7px;resize:vertical;background:${BR.surface};color:${BR.textMuted};font:400 9px/1.35 ${BR.mono}"></textarea>
        <div style="display:flex;justify-content:flex-end;margin-top:6px">${_btnPrimary('Send note', 'bridgePanel.sendNote()')}</div>
      </div>
      ${notes || `<div style="padding:12px 0;font:400 11px/1.4 ${BR.sans};color:${BR.textMuted}">No node notes yet.</div>`}
    </section>`;
  }

  function _nodesBodyHtml() {
    if (_ui.nodeLoading && _store.nodes.length === 0) return `<div style="flex:1;display:flex;align-items:center;justify-content:center;font:500 11px ${BR.mono};color:${BR.textMuted}">Loading your machines…</div>`;
    return `<div class="custom-scrollbar" style="flex:1;min-height:0;overflow-y:auto">
      <div style="margin:10px 12px 4px;padding:10px;border-radius:9px;border:1px solid ${BR.amberLine};background:${BR.amberSoft};font:400 11px/1.45 ${BR.sans};color:${BR.text}"><strong>Your machines.</strong> Notes here move between devices on your account. They do not need message-by-message approval, and they never run commands automatically.<div style="margin-top:5px;color:${BR.textMuted};font:400 9.5px/1.4 ${BR.mono}">Each machine must be online with MCP connected and the relay reachable.</div></div>
      ${_ui.nodeError ? _banner(BR.red, 'error', _ui.nodeError, 'Cached data remains visible where available.') : ''}
      ${_nodeRosterHtml()}${_notesHtml()}${_handoffHtml()}
    </div>`;
  }

  // ── Render orchestration ──────────────────────────────────────────────────────
  function render() {
    if (_disposed) return;
    const root = _root();
    if (!root) return;
    const prevLog = document.getElementById('br-log');
    const prevBottomOffset = prevLog ? (prevLog.scrollHeight - prevLog.scrollTop - prevLog.clientHeight) : null;
    root.style.position = 'relative';
    root.style.background = `radial-gradient(ellipse 80% 40% at 50% -60%, rgba(123,79,30,0.05), transparent), ${BR.bg}`;

    let body;
    if (_ui.tab === 'nodes') {
      body = _nodesBodyHtml();
    } else {
      switch (_ui.state) {
        case 'list':          body = _listBodyHtml(); break;
        case 'empty':         body = _emptyBodyHtml(); break;
        case 'invalid-token': body = _invalidTokenBodyHtml(); break;
        case 'participants':  body = _participantsBodyHtml(); break;
        default:              body = _consoleBodyHtml(); break;
      }
    }

    root.innerHTML = `${_headerHtml()}${body}${_footerHtml()}${_confirmOverlayHtml()}${_modalHtml()}${_handoffOverlayHtml()}`;
    const nextLog = document.getElementById('br-log');
    if (nextLog && prevBottomOffset != null) {
      const nearBottom = prevBottomOffset < 48;
      nextLog.scrollTop = nearBottom
        ? nextLog.scrollHeight
        : Math.max(0, nextLog.scrollHeight - nextLog.clientHeight - prevBottomOffset);
    }
  }

  function _closeHandoff() {
    _ui.openHandoff = null;
    render();
  }

  let _handoffEscapeHandler = null;
  function _bindHandoffEscape() {
    if (_handoffEscapeHandler) return;
    _handoffEscapeHandler = _guard((event) => {
      if (event.key !== 'Escape' || !_ui.openHandoff) return;
      event.preventDefault();
      event.stopPropagation();
      _closeHandoff();
    });
    document.addEventListener('keydown', _handoffEscapeHandler);
  }

  // ── Public API ────────────────────────────────────────────────────────────────
  const bridgePanel = {
    init() {
      if (_initialized || !_root()) return;
      // Cancel the boot badge request as well as any previous session work.
      bridgePanel.dispose();
      _disposed = false;
      _initialized = true;
      _injectStyles();
      _bindBridgeAudioGesture();
      _bindHandoffEscape();
      _ui.state = 'list';
      render();
      _fetchChannels();
      _refreshNodeSummary();
      if (_ui.tab === 'nodes') _fetchNodeChannel();
    },

    switchTab(tab) {
      if (_disposed) return;
      if (tab !== 'bridge' && tab !== 'nodes') return;
      _ui.tab = tab;
      if (tab === 'nodes') {
        _stopSSE();
        _stopPolling();
        _stopReconnect();
        render();
        _fetchNodeChannel();
      } else {
        _ui.openHandoff = null;
        _ui.state = 'list';
        render();
        _fetchChannels({ preserveState: true });
      }
    },

    refreshNodes() { if (_disposed) return; _fetchNodeChannel({ refresh: true, page: 1 }); },
    handoffPage(page) { if (_disposed) return; _fetchNodeChannel({ page }); },

    toggleHandoffs() {
      if (_disposed) return;
      _ui.handoffsExpanded = !_ui.handoffsExpanded;
      render();
    },

    toggleAlerts() {
      if (_disposed) return;
      const next = !_bridgeAlertsEnabled();
      if (!g.state) g.state = {};
      if (!g.state.settings) g.state.settings = {};
      g.state.settings.bridgeAlertsEnabled = next;
      if (typeof g.settingsSavePreference === 'function') {
        g.settingsSavePreference('bridgeAlertsEnabled', next);
      } else {
        fetch('/config/settings', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bridgeAlertsEnabled: next }),
        }).catch(() => {});
      }
      if (next) {
        _resumeBridgeAudio();
        _playBridgeChime();
      } else {
        clearTimeout(_bridgeAlertTimer);
        _bridgeAlertTimer = null;
        _pendingBridgeAlert = null;
      }
      render();
    },

    openFromNotification(id) {
      if (_disposed || !id) return;
      _ui.pendingOpenChannelId = String(id);
      _fetchChannels({ preserveState: true, renderAfter: false }).then(() => {
        const pendingId = _ui.pendingOpenChannelId;
        _ui.pendingOpenChannelId = null;
        if (pendingId && _store.channels.some(channel => channel.id === pendingId)) bridgePanel.openChannel(pendingId);
      });
    },

    toggleInboxWatcherSetup() {
      if (_disposed) return;
      _ui.showInboxWatcherSetup = !_ui.showInboxWatcherSetup;
      render();
    },

    copyInboxWatcherCommand() {
      if (_disposed) return;
      try {
        if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
        Promise.resolve(navigator.clipboard.writeText(INBOX_WATCHER_COMMAND))
          .then(_guard(() => _toast('Watcher command copied')))
          .catch(_guard(() => _toast('Could not copy the watcher command', 'error')));
      } catch {
        _toast('Could not copy the watcher command', 'error');
      }
    },

    openHandoff(nodeId, name) {
      if (_disposed) return;
      _ui.handoffLoading = true;
      _nodeFetch(`/handoffs/open?node=${encodeURIComponent(nodeId)}&name=${encodeURIComponent(name)}`)
        .then(_guard(async (response) => {
          const generation = _generation;
          if (!_isCurrent(generation)) return;
          const data = await response.json();
          if (!_isCurrent(generation)) return;
          if (!response.ok) throw new Error(data.message || data.error || 'Handoff unavailable');
          _ui.openHandoff = data.file;
          _ui.handoffLoading = false;
          render();
        }))
        .catch(_guard((error) => {
          _ui.handoffLoading = false;
          _toast(error?.message || 'Handoff unavailable', 'error');
        }));
    },

    closeHandoff() { if (_disposed) return; _closeHandoff(); },

    readNote(noteId) {
      if (_disposed) return;
      const note = _store.notes.find((entry) => entry.noteId === noteId);
      if (!note) return;
      if (!note.unread) {
        _nodeFetch(`/threads/${encodeURIComponent(note.threadId)}/engage`, {
          method: 'POST', body: JSON.stringify({ reason: 'open' }),
        }).then(_guard(() => _fetchNodeChannel())).catch(_guard((error) => _toast(error?.message || 'Could not open thread', 'error')));
        return;
      }
      _nodeFetch(`/notes/${encodeURIComponent(noteId)}/ack`, { method: 'POST', body: '{}' })
        .then(_guard(async (response) => {
          const generation = _generation;
          if (!_isCurrent(generation)) return;
          if (!response.ok) {
            const data = await response.json().catch(_guard(() => ({})));
            if (!_isCurrent(generation)) return;
            throw new Error(data.message || data.error || 'Could not mark note read');
          }
          note.unread = false;
          _ui.nodeUnread = Math.max(0, _ui.nodeUnread - 1);
          _updateUnreadBadge(false);
          render();
        }))
        .catch(_guard((error) => _toast(error?.message || 'Could not mark note read', 'error')));
    },

    resumeThread(threadId) {
      if (_disposed) return;
      _nodeFetch(`/threads/${encodeURIComponent(threadId)}/engage`, {
        method: 'POST', body: JSON.stringify({ reason: 'open' }),
      }).then(_guard(async (response) => {
        const generation = _generation;
        if (!_isCurrent(generation)) return;
        if (!response.ok) {
          const data = await response.json().catch(_guard(() => ({})));
          if (!_isCurrent(generation)) return;
          throw new Error(data.message || data.error || 'Could not resume thread');
        }
        _fetchNodeChannel();
      })).catch(_guard((error) => _toast(error?.message || 'Could not resume thread', 'error')));
    },

    replyThread(threadId) {
      if (_disposed) return;
      _nodeFetch(`/threads/${encodeURIComponent(threadId)}/engage`, {
        method: 'POST', body: JSON.stringify({ reason: 'reply' }),
      }).then(_guard(async (response) => {
        const generation = _generation;
        if (!_isCurrent(generation)) return;
        if (!response.ok) {
          const data = await response.json().catch(_guard(() => ({})));
          if (!_isCurrent(generation)) return;
          throw new Error(data.message || data.error || 'Could not resume thread');
        }
        _ui.replyThreadId = threadId;
        render();
        _setTimeout(() => document.getElementById('node-note-body')?.focus(), 0);
      })).catch(_guard((error) => _toast(error?.message || 'Could not resume thread', 'error')));
    },

    cancelThreadReply() { if (_disposed) return; _ui.replyThreadId = null; render(); },

    sendNote() {
      if (_disposed) return;
      const target = document.getElementById('node-note-target')?.value || 'broadcast';
      const noteType = document.getElementById('node-note-type')?.value || 'note';
      const body = String(document.getElementById('node-note-body')?.value || '').trim();
      const evidenceText = String(document.getElementById('node-note-evidence')?.value || '').trim();
      if (!body) { _toast('Write a note first', 'error'); return; }
      let evidence = [];
      if (evidenceText) {
        try {
          evidence = JSON.parse(evidenceText);
          if (!Array.isArray(evidence)) throw new Error('Evidence must be a JSON array.');
        } catch (error) { _toast(error?.message || 'Evidence JSON is invalid', 'error'); return; }
      }
      _nodeFetch('/notes', {
        method: 'POST',
        body: JSON.stringify({
          ...(_ui.replyThreadId ? { thread_id: _ui.replyThreadId } : { to: target }),
          note_type: noteType, body, evidence,
        }),
      }).then(_guard(async (response) => {
        const generation = _generation;
        if (!_isCurrent(generation)) return;
        const data = await response.json();
        if (!_isCurrent(generation)) return;
        if (!response.ok) throw new Error(data.message || data.error || 'Note was not sent');
        _ui.replyThreadId = null;
        _toast('Node note sent');
        _fetchNodeChannel();
      })).catch(_guard((error) => _toast(error?.message || 'Note was not sent', 'error')));
    },

    openChannel(id) {
      if (_disposed) return;
      if (!id) return;
      const ch = _store.channels.find(c => c.id === id);
      if (!ch) { _ui.state = 'list'; render(); return; }
      if (ch.unavailable || ch.needsReconnect) {
        _ui.state = 'list';
        _ui.activeChannelId = null;
        render();
        _toast(ch.needsReconnect
          ? 'Reconnect this channel on this device before opening it.'
          : 'This channel is unavailable. Re-invite or delete it.', 'error');
        return;
      }

      _stopSSE();
      _stopPolling();
      _stopReconnect();
      _stopBackgroundSource(id);
      _ui.activeChannelId = id;
      ch.unread = 0;
      try { localStorage.setItem(`orbit.bridge.read.${id}`, new Date().toISOString()); } catch { /* ignore */ }
      _updateUnreadBadge(false);
      _ui.editingDraft = false;
      _ui.confirm = null;
      _ui.seenIds = new Set();
      _ui.pollIntervalMs = 15000;
      _ui.initialPollSynced = false;

      const budget = ch.budget || { used: 0, total: 20 };
      const health = ch.health || 'connected';

      ch.budget = ch.budget || { used: 0, total: 20 };
      ch.health = ch.health || 'connected';
      ch.messages = ch.messages || [];
      ch.participants = ch.participants || [];
      ch.draft = ch.draft || null;

      // Seed seen IDs from already-loaded messages
      _seedSeenIds(ch.messages || []);

      // Determine initial state
      if (budget.used >= budget.total) {
        _ui.state = 'budget';
      } else if (health === 'revoked' || health === 'closed') {
        _ui.state = 'revoked';
      } else if (ch.draft) {
        _ui.blockedReason = ch.draft.judge_reason || null;
        _ui.state = ch.draft.judge_verdict === 'blocked' ? 'send-blocked' : 'draft';
      } else {
        _ui.state = 'stream';
      }

      render();

      // Fetch fresh data + start SSE
      _fetchMessages(id);
      _fetchParticipants(id);
      _fetchBrief(id);
      _connectSSE(id);
    },

    goList() {
      if (_disposed) return;
      _stopSSE();
      _stopPolling();
      _stopReconnect();
      _ui.state = 'list';
      _ui.activeChannelId = null;
      _ui.editingDraft = false;
      _ui.confirm = null;
      _ui.connStatus = 'connecting';
      _ui.initialPollSynced = false;
      render();
    },

    openParticipants() {
      if (_disposed) return;
      const ch = _activeChannel();
      if (ch) {
        _fetchParticipants(ch.id);
        _fetchVaultToken(ch.id);
      }
      _ui.state = 'participants';
      render();
    },

    backToConsole() {
      if (_disposed) return;
      const ch = _activeChannel();
      if (ch && ch.budget.used >= ch.budget.total) {
        _ui.state = 'budget';
      } else {
        _ui.state = 'stream';
      }
      render();
    },

    // Draft actions
    editDraft() {
      if (_disposed) return;
      _ui.editingDraft = true;
      render();
      const ta = document.getElementById('br-draft-edit');
      if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    },
    cancelEdit() { if (_disposed) return; _ui.editingDraft = false; render(); },

    async approveSend() {
      const generation = _generation;
      if (!_isCurrent(generation)) return;
      const ch = _activeChannel();
      if (!ch?.draft) return;
      if (_ui.connStatus === 'polling' && !_ui.initialPollSynced) {
        _toast('Waiting for backup sync before sending', 'error');
        return;
      }
      const content = ch.draft.body;
      const artifact_type = ch.draft.artifact_type || 'response';
      let pendingId = ch.draft.pending_id;

      _ui.editingDraft = false;
      _ui.state = 'stream';
      _setBriefExpanded(ch.id, false);
      render();

      try {
        if (!pendingId) {
          const pendingResponse = await _apiFetch(`/channels/${ch.id}/messages/pending`, {
            method: 'POST',
            body: JSON.stringify({ content, artifact_type }),
          });
          if (!_isCurrent(generation)) return;
          const pendingData = await pendingResponse.json().catch(_guard(() => ({})));
          if (!_isCurrent(generation)) return;
          if (!pendingResponse.ok || !pendingData.pending_id) {
            if (_isAuthFailure(pendingResponse)) {
              _markChannelUnavailable(ch.id);
              return;
            }
            _ui.state = 'send-failed';
            render();
            return;
          }
          pendingId = pendingData.pending_id;
          ch.draft.pending_id = pendingId;
        }

        const r = await _apiFetch(`/channels/${ch.id}/messages/${encodeURIComponent(pendingId)}/confirm`, {
          method: 'POST',
          body: JSON.stringify({ user_confirmed: true }),
        });
        if (!_isCurrent(generation)) return;
        const data = await r.json().catch(_guard(() => ({})));
        if (!_isCurrent(generation)) return;
        if (!r.ok) {
          if (data?.judge_verdict === 'blocked') {
            ch.draft.judge_verdict = 'blocked';
            ch.draft.judge_reason = data.reason || data.judge_reason || data.error || 'Message blocked by channel safety judge';
            _ui.state = 'send-blocked';
            _ui.blockedReason = ch.draft.judge_reason;
            render();
            return;
          }
          if (_isAuthFailure(r)) {
            _markChannelUnavailable(ch.id);
            return;
          }
          _ui.state = 'send-failed';
          render();
          return;
        }

        if (data.message) {
          const delivered = _normalizeMessage({ ...data.message, side: 'us' });
          ch.messages = _dedupeMessages(ch.messages, [delivered]);
        }
        ch.budget.used = data.session_exchanges_used ?? ch.budget.used;
        ch.budget.total = data.session_budget ?? ch.budget.total;
        ch.draft = null;
        ch.note = null;
        _ui.blockedReason = null;
        _toast('Reply sent');
        render();
        _fetchMessages(ch.id);
      } catch {
        if (!_isCurrent(generation)) return;
        _ui.state = 'send-failed';
        render();
      }
    },

    retrySend() {
      if (_disposed) return;
      const ch = _activeChannel();
      if (!ch || !ch.draft) {
        _ui.state = 'stream';
        render();
        return;
      }
      this.approveSend();
    },

    confirmDiscard() {
      if (_disposed) return;
      _ui.confirm = { title: 'Discard this reply?', message: "This action cannot be undone. Are you sure you want to discard?", confirmLabel: 'Discard', kind: 'red', action: 'discard' };
      render();
    },

    // Participant / invite actions
    confirmRevoke(pid, name) {
      if (_disposed) return;
      _ui.confirm = {
        title: `Revoke ${name}'s access?`,
        message: "This action cannot be undone. Are you sure you want to revoke their access?",
        confirmLabel: 'Revoke access',
        kind: 'red',
        action: 'revoke',
        payload: pid,
      };
      render();
    },

    copyInviteLink() {
      if (_disposed) return;
      const ch = _activeChannel();
      if (!ch || !ch.vaultToken) return;
      const inviteUrl = `https://bridge.sivants.com/join/${ch.vaultToken}`;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          Promise.resolve(navigator.clipboard.writeText(inviteUrl)).catch(() => {});
        }
      } catch { /* clipboard may be unavailable */ }
      const label = document.getElementById('br-copy-link-label');
      if (label) {
        label.textContent = 'Copied!';
        _clearTimeout(this._copyLinkTimer);
        this._copyLinkTimer = _setTimeout(() => {
          const l = document.getElementById('br-copy-link-label');
          if (l) l.textContent = 'Copy';
        }, 2000);
      }
    },

    copyInviteToken() {
      if (_disposed) return;
      const ch = _activeChannel();
      if (!ch || !ch.vaultToken) return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          Promise.resolve(navigator.clipboard.writeText(ch.vaultToken)).catch(() => {});
        }
      } catch { /* clipboard may be unavailable */ }
      const label = document.getElementById('br-copy-token-label');
      if (label) {
        label.textContent = 'Copied!';
        _clearTimeout(this._copyTokenTimer);
        this._copyTokenTimer = _setTimeout(() => {
          const l = document.getElementById('br-copy-token-label');
          if (l) l.textContent = 'Copy token';
        }, 2000);
      }
    },

    retryVaultToken() {
      if (_disposed) return;
      const ch = _activeChannel();
      if (!ch) return;
      ch.vaultToken = undefined;
      render();
      _fetchVaultToken(ch.id);
    },

    confirmRotate() {
      if (_disposed) return;
      _ui.confirm = { title: 'Rotate invite token?', message: 'The current token stops working immediately. Anyone mid-join with the old token will need the new one.', confirmLabel: 'Rotate', kind: 'amber', action: 'rotate' };
      render();
    },

    copyChannelId() {
      if (_disposed) return;
      const ch = _activeChannel();
      if (!ch) return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          Promise.resolve(navigator.clipboard.writeText(ch.id)).catch(() => {});
        }
      } catch { /* unavailable */ }
      _toast('Channel ID copied');
    },

    copyReinviteLink(channelId) {
      if (_disposed) return;
      const ch = _store.channels.find(channel => channel.id === channelId);
      if (!ch?.guestInvite?.link) return;
      try {
        if (navigator.clipboard?.writeText) Promise.resolve(navigator.clipboard.writeText(ch.guestInvite.link)).catch(() => {});
      } catch { /* clipboard may be unavailable */ }
      _toast('Guest invite link copied');
    },

    copyReinviteChannelId(channelId) {
      if (_disposed || !channelId) return;
      const ch = _store.channels.find(channel => channel.id === channelId);
      const copyValue = ch?.guestInvite?.channelId || channelId;
      try {
        if (navigator.clipboard?.writeText) Promise.resolve(navigator.clipboard.writeText(copyValue)).catch(() => {});
      } catch { /* clipboard may be unavailable */ }
      _toast('Channel ID copied');
    },

    // Channel actions
    confirmClose(channelId) {
      if (_disposed) return;
      if (channelId) {
        const ch = _store.channels.find(c => c.id === channelId);
        if (!ch) return;
        _ui.activeChannelId = channelId;
      }
      _ui.confirm = {
        title: 'Delete this channel?',
        message: "Are you sure you want to delete this channel? This action cannot be undone.",
        confirmLabel: 'Delete channel',
        kind: 'red',
        action: 'close',
      };
      render();
    },

    newSession() {
      if (_disposed) return;
      const ch = _activeChannel();
      if (!ch) return;
      // TODO(sivants-api): replace this local reset with an existing-channel budget
      // extension action after PATCH /bridge/channels/:id/budget is available.
      // Reset local budget counter (no server endpoint for this in Layer 1 — tracked in completion notes)
      ch.budget.used = 0;
      ch.health = 'connected';
      ch.note = null;
      _ui.state = 'stream';
      _ui._pipReset = true;
      render();
      _toast(`New session — ${ch.budget.total} exchanges`);
    },

    async reInvite(channelId) {
      if (_disposed) return;
      const ch = channelId
        ? _store.channels.find(channel => channel.id === channelId)
        : _activeChannel();
      if (!ch?.id) return;
      try {
        const response = await _apiFetch(`/channels/${encodeURIComponent(ch.id)}/invites`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.message || data.error || 'Guest invite could not be created');
        const link = data.guest_invite_link || data.guestInviteLink || data.invite_link
          || data.invite?.link || data.invite?.url || data.url || data.link;
        if (!link) throw new Error('Relay created an invite without a guest link');
        ch.guestInvite = { link: String(link), channelId: data.channel_id || data.channelId || ch.id };
        render();
        _toast('Guest invite created');
      } catch (error) {
        _toast(error?.message || 'Guest invite could not be created', 'error');
      }
    },

    // Confirm dialog resolution
    confirmYes() {
      if (_disposed) return;
      const c = _ui.confirm;
      _ui.confirm = null;
      if (!c) { render(); return; }
      const ch = _activeChannel();

      if (c.action === 'discard') {
        const pendingId = ch?.draft?.pending_id;
        if (ch) {
          ch.draft = null;
          ch.note = null;
        }
        _ui.editingDraft = false;
        _ui.blockedReason = null;
        _ui.state = 'stream';
        render();
        if (ch && pendingId) {
          _apiFetch(`/channels/${ch.id}/messages/${encodeURIComponent(pendingId)}/pending`, { method: 'DELETE' })
            .then(_guard(response => {
              if (!response.ok) _toast('Draft discarded locally; relay copy will expire automatically', 'error');
            }))
            .catch(_guard(() => _toast('Draft discarded locally; relay copy will expire automatically', 'error')));
        }
      } else if (c.action === 'revoke') {
        if (!ch) { render(); return; }
        const rowEl = document.getElementById('br-participant-' + c.payload);
        const finish = () => {
          _apiFetch(`/channels/${ch.id}/participants/${c.payload}`, { method: 'DELETE' })
            .then(_guard(r => {
              if (r.status === 401 || r.status === 403) {
                _markChannelUnavailable(ch.id);
                return;
              }
              if (!r.ok && r.status !== 404) {
                _toast('Revoke failed', 'error');
              } else {
                ch.participants = (ch.participants || []).filter(p => p.id !== c.payload);
                _toast('Access revoked');
              }
              render();
            }))
            .catch(_guard(() => { _toast('Revoke failed', 'error'); render(); }));
        };
        if (rowEl) {
          rowEl.classList.add('br-row-out');
          _setTimeout(finish, 240);
        } else {
          finish();
        }
      } else if (c.action === 'close') {
        if (!ch) { render(); return; }
        const prevState = _ui.state;
        _apiFetch(`/channels/${ch.id}`, { method: 'DELETE' })
          .then(_guard(async r => {
            const generation = _generation;
            if (!_isCurrent(generation)) return;
            if (r.status === 401 || r.status === 403) {
              _markChannelUnavailable(ch.id);
              return;
            }
            if (!r.ok) {
              _toast('Delete failed', 'error');
              render();
              return;
            }
            _stopSSE();
            _stopPolling();
            _stopReconnect();
            _ui.activeChannelId = null;
            const refreshed = await _fetchChannels({ renderAfter: false, preserveState: true });
            if (!_isCurrent(generation)) return;
            if (!refreshed) {
              _ui.state = prevState;
              _toast('Delete failed', 'error');
              render();
              return;
            }
            if (_store.channels.length === 0) {
              _ui.state = 'empty';
            } else if (prevState === 'details' || prevState === 'settings') {
              _ui.state = 'list';
            } else {
              _ui.state = prevState;
            }
            render();
            _toast('Channel deleted');
          }))
          .catch(_guard(() => { _toast('Delete failed', 'error'); render(); }));
      } else if (c.action === 'rotate') {
        if (ch) {
          _apiFetch(`/channels/${ch.id}/participants`, { method: 'POST', body: JSON.stringify({ rotate_token: true }) })
            .then(_guard(async r => {
              const generation = _generation;
              if (!_isCurrent(generation)) return;
              if (_isAuthFailure(r)) {
                _markChannelUnavailable(ch.id);
                return null;
              }
              if (!r.ok) throw new Error('rotate failed');
              return r.json();
            }))
            .then(_guard(data => {
              if (!data) return;
              if (data && data.token) {
                ch.invite = { ...ch.invite, token: data.token };
                ch.vaultToken = data.token;
              } else {
                ch.invite = { ...ch.invite, token: '(rotated — reload participants)' };
                ch.vaultToken = undefined;
                _fetchVaultToken(ch.id);
              }
              render();
              _toast('Invite token rotated');
            }))
            .catch(_guard(() => { _toast('Rotate failed', 'error'); render(); }));
        }
      } else {
        render();
      }
    },

    confirmNo() { if (_disposed) return; _ui.confirm = null; render(); },

    // New channel / join modals
    newChannel() {
      if (_disposed) return;
      _ui.modal = { type: 'new-channel' };
      render();
      _setTimeout(() => { const el = document.getElementById('br-nc-topic'); if (el) el.focus(); }, 50);
    },

    joinChannel() {
      if (_disposed) return;
      _ui.modal = { type: 'join' };
      render();
      _setTimeout(() => { const el = document.getElementById('br-join-id'); if (el) el.focus(); }, 50);
    },

    modalCancel() {
      if (_disposed) return;
      _ui.modal = null;
      render();
    },

    modalSubmit() {
      if (_disposed) return;
      const m = _ui.modal;
      if (!m) return;

      if (m.type === 'new-channel') {
        const topic = (document.getElementById('br-nc-topic')?.value || '').trim();
        const purpose = (document.getElementById('br-nc-purpose')?.value || '').trim();
        const groundRules = (document.getElementById('br-nc-ground-rules')?.value || '').trim();
        const cpName = (document.getElementById('br-nc-name')?.value || '').trim();
        const cpOrg  = (document.getElementById('br-nc-org')?.value  || '').trim();
        const budgetValue = document.getElementById('br-nc-budget')?.value ?? String(DEFAULT_SESSION_BUDGET);
        const sessionBudget = Number(budgetValue);
        const errEl  = document.getElementById('br-nc-error');

        if (!topic) {
          if (errEl) { errEl.textContent = 'Topic is required.'; errEl.style.display = ''; }
          return;
        }
        if (!Number.isSafeInteger(sessionBudget) || sessionBudget < 1) {
          if (errEl) { errEl.textContent = 'Session budget must be a whole number of at least 1.'; errEl.style.display = ''; }
          return;
        }

        const payload = { topic, session_budget: sessionBudget };
        if (purpose) payload.purpose = purpose;
        if (groundRules) payload.ground_rules = groundRules;
        if (cpName) payload.counterpart = { name: cpName, org: cpOrg };

        _ui.modal = null;
        _ui.loading = true;
        render();

        _apiFetch('/channels', { method: 'POST', body: JSON.stringify(payload) })
          .then(_guard(r => r.json().then(_guard(data => ({ ok: r.ok, status: r.status, data })))))
          .then(_guard(({ ok, status, data }) => {
            _ui.loading = false;
            if (!ok) {
              _ui.state = 'list';
              render();
              _toast(data.message || data.error || 'Failed to create channel', 'error');
              return;
            }
            const createdChannel = data?.channel && typeof data.channel === 'object'
              ? {
                  ...data.channel,
                  participants: data.participant ? [data.participant] : data.channel.participants,
                }
              : data;
            const ch = _normalizeChannel(createdChannel, payload);
            if (!ch.id) {
              _ui.state = 'list';
              render();
              _toast('Channel creation returned no channel ID. Refresh Bridge and try again.', 'error');
              return;
            }
            _store.channels.push(ch);
            _fetchChannels();
            _toast('Channel created');
            bridgePanel.openChannel(ch.id);
          }))
          .catch(_guard(() => {
            _ui.loading = false;
            _ui.connStatus = 'offline';
            _ui.state = 'list';
            render();
            _toast('Network error creating channel', 'error');
          }));

      } else if (m.type === 'join') {
        const channelId = (document.getElementById('br-join-id')?.value    || '').trim();
        const tokenInput = (document.getElementById('br-join-token')?.value || '').trim();
        const parsedInvite = _parseInviteTokenInput(tokenInput);
        const token = parsedInvite.token;
        const errEl     = document.getElementById('br-join-error');

        if (parsedInvite.error) {
          if (errEl) { errEl.textContent = parsedInvite.error; errEl.style.display = ''; }
          return;
        }
        if (!channelId) {
          if (errEl) { errEl.textContent = 'Channel ID is required; the invite link contains only the token.'; errEl.style.display = ''; }
          return;
        }
        if (!token) {
          if (errEl) { errEl.textContent = 'Paste the invite token or full invite link.'; errEl.style.display = ''; }
          return;
        }

        _ui.modal = null;
        _ui.loading = true;
        render();

        _apiFetch(`/channels/${channelId}/join`, {
          method: 'POST',
          body: JSON.stringify({ token }),
        })
          .finally(_guard(() => {
            const el = document.getElementById('br-join-token');
            if (el) el.value = '';
          }))
          .then(_guard(r => r.json().then(_guard(data => ({ ok: r.ok, status: r.status, data })))))
          .then(_guard(({ ok, status, data }) => {
            _ui.loading = false;
            if (!ok) {
              _ui.state = 'list';
              render();
              _toast(data.message || data.error || 'Failed to join channel', 'error');
              return;
            }
            const ch = _normalizeChannel({ ...data, id: channelId }, { id: channelId, topic: data.topic });
            if (data.brief) _applyBrief(channelId, data.brief);
            if (!_store.channels.find(c => c.id === channelId)) {
              _store.channels.push(ch);
            }
            _ui.state = 'list';
            render();
            _toast('Joined channel');
          }))
          .catch(_guard(() => {
            _ui.loading = false;
            _ui.connStatus = 'offline';
            _ui.state = 'list';
            render();
            _toast('Network error joining channel', 'error');
          }));
      }
    },

    notImpl(what) { if (_disposed) return; _toast(`${what} — coming soon`); },

    toggleBrief() {
      if (_disposed) return;
      const ch = _activeChannel();
      if (!ch) return;
      _setBriefExpanded(ch.id, !_isBriefExpanded(ch.id));
      render();
    },

    dispose() {
      if (_disposed) return;
      _syncBackgroundChannels(_store.channels, { replaceUnread: true, watch: true });
      _disposed = true;
      _initialized = false;
      ++_generation;
      _stopSSE();
      _stopPolling();
      _stopReconnect();
      for (const timer of _timeouts) clearTimeout(timer);
      for (const timer of _intervals) clearInterval(timer);
      _timeouts.clear();
      _intervals.clear();
      for (const [controller, release] of _requests) {
        controller.abort();
        release();
      }
      _requests.clear();
      clearTimeout(_bridgeAlertTimer);
      _bridgeAlertTimer = null;
      _pendingBridgeAlert = null;
      if (_bridgeAudioGestureHandler) document.removeEventListener('pointerdown', _bridgeAudioGestureHandler, { capture: true });
      _bridgeAudioGestureHandler = null;
      _bridgeAudioGestureBound = false;
      if (_handoffEscapeHandler) document.removeEventListener('keydown', _handoffEscapeHandler);
      _handoffEscapeHandler = null;
      // Drop cached DOM (including inline handlers, copied tokens, and local
      // toasts). The next init renders a fresh tree from fresh session state.
      const root = _root();
      if (root) root.innerHTML = '';
      bridgePanel._copyLinkTimer = bridgePanel._copyTokenTimer = null;
      for (const key of Object.keys(_ui)) delete _ui[key];
      Object.assign(_ui, _initialUi, { seenIds: new Set() });
      _store.channels = [];
      _store.nodes = [];
      _store.handoffs = [];
      _store.notes = [];
      _store.handoffMeta = { page: 1, totalPages: 1, total: 0, limits: null, cachedAt: null, stale: false };
    },
  };

  // ── One-time CSS injection ────────────────────────────────────────────────────
  function _injectStyles() {
    if (document.getElementById('bridge-panel-styles')) return;
    const style = document.createElement('style');
    style.id = 'bridge-panel-styles';
    style.textContent = `
      @keyframes br-pip-pop { 0% { transform: scale(0.2); opacity: 0 } 60% { transform: scale(1.25) } 100% { transform: scale(1); opacity: 1 } }
      @keyframes br-row-out { to { opacity: 0; transform: translateX(18px); max-height: 0; margin-top: 0; margin-bottom: 0; padding-top: 0; padding-bottom: 0 } }
      @keyframes br-toast-in { from { opacity: 0; transform: translate(-50%, 6px) } to { opacity: 1; transform: translate(-50%, 0) } }
      @keyframes br-spin { to { transform: rotate(360deg) } }
      @keyframes br-arrival-pulse { 0%,100% { box-shadow:none } 45% { box-shadow:0 0 0 5px rgba(181,138,46,.24) } }
      .br-row-out { animation: br-row-out 0.24s ease forwards; overflow: hidden }
      #br-local-toast .br-toast { animation: br-toast-in 0.18s ease both }
      #rp-btn-bridge { position:relative }
      #rp-btn-bridge.active { color: ${TIP} }
      #rp-btn-bridge.bridge-arrival-pulse { animation:br-arrival-pulse .8s ease both }`;
    document.head.appendChild(style);
  }

  g.bridgePanel = bridgePanel;
  _setTimeout(() => {
    _injectStyles();
    _refreshNodeSummary();
  }, 0);
})(window);

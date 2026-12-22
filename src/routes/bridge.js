// src/routes/bridge.js
// Bridge inter-instance relay proxy routes (#2775).
// Proxies /api/bridge/* to sivants-api /bridge/*.
// Auth is vault-side: owner channels use the account JWT while participant
// channels use their own bridge_token_{id}. Tokens never reach the renderer.
// Relay owner membership is authoritative; invite membership is checked with
// its participant token. Device-local channel state is persisted
// in vault under VAULT_CHANNELS_KEY (JSON).

import { deleteSecret, getSecret, isVaultInitialized, setSecret } from '../vault.js';

const SIVANTS_API = (process.env.SIVANTS_API_BASE_URL || 'https://api.sivants.com').replace(/\/+$/, '');
const VAULT_CHANNELS_KEY = 'bridge_channels';
const BRIDGE_ERROR_RESPONSE = { error: 'bridge_disconnected', message: 'Bridge disconnected. Check your network connection and retry.' };
const BRIDGE_CHANNEL_LIST_TIMEOUT_MS = 4_000;
// Vault decryption is synchronous and expensive. Keep plaintext tokens only in
// this process, and invalidate them whenever this module changes the vault or
// the relay rejects a channel credential.
const _tokenCache = new Map();
const _channelRoles = new Map();
const _participantChecks = new Map();
let _ownerTokenMigrationComplete = false;
const LOCAL_CHANNEL_STATE_FIELDS = [
  'brief',
  'counterpart',
  'delivery',
  'digest',
  'draft',
  'invite',
  'lastSeen',
  'last_seen_at',
  'messages',
  'note',
  'participants',
  'seen',
  'seenIds',
  'seen_ids',
  'vaultToken',
];

function bridgeError(extra = {}) {
  return { ...extra, ...BRIDGE_ERROR_RESPONSE };
}

function _clearTokenCache(channelId = null) {
  if (channelId) _tokenCache.delete(`bridge_token_${channelId}`);
  else _tokenCache.clear();
}

function _readCachedToken(key) {
  if (!isVaultInitialized()) {
    _tokenCache.clear();
    return null;
  }
  if (_tokenCache.has(key)) return _tokenCache.get(key);
  try {
    const token = getSecret(key) || null;
    // A missing secret is recoverable (for example, after reconnecting this
    // device). Never cache null indefinitely.
    if (token) _tokenCache.set(key, token);
    return token;
  } catch {
    _tokenCache.delete(key);
    return null;
  }
}

function _channelRole(channelId) {
  if (!channelId) return null;
  const remembered = _channelRoles.get(channelId);
  if (remembered) return remembered;
  return _loadStoredChannels().find(channel => _channelId(channel) === channelId)?.role || null;
}

function _channelAuth(channelId) {
  if (!channelId) return { token: _readCachedToken('sivants-jwt'), source: 'account-jwt' };
  const role = _channelRole(channelId);
  if (role === 'owner') return { token: _readCachedToken('sivants-jwt'), source: 'owner-jwt' };

  const channelToken = _readCachedToken(`bridge_token_${channelId}`);
  if (channelToken) return { token: channelToken, source: role === 'participant' ? 'participant-token' : 'legacy-channel-token' };

  // The relay list is the authority for owner access. Until it has classified
  // an old local row, do not silently grant it the account's authority.
  return { token: null, source: role === 'participant' ? 'participant-token' : 'unknown-channel' };
}

function _channelToken(channelId) {
  return _channelAuth(channelId).token;
}

function _hasLocalChannelToken(channelId) {
  return !!(channelId && _readCachedToken(`bridge_token_${channelId}`));
}

function _hasChannelAuth(channelId) {
  const role = _channelRole(channelId);
  if (role === 'owner') return !!_readCachedToken('sivants-jwt');
  if (role === 'participant') return _hasLocalChannelToken(channelId);
  return !!_channelToken(channelId);
}

async function _setChannelToken(channelId, token, label) {
  if (!channelId || !token || !isVaultInitialized()) return false;
  try {
    await setSecret(`bridge_token_${channelId}`, token, label);
    _tokenCache.set(`bridge_token_${channelId}`, token);
    return true;
  } catch {
    _clearTokenCache(channelId);
    return false;
  }
}

async function _deleteChannelToken(channelId) {
  if (!channelId || !isVaultInitialized()) return false;
  try {
    const deleted = (await deleteSecret(`bridge_token_${channelId}`)).ok === true;
    if (deleted) _clearTokenCache(channelId);
    return deleted;
  } catch {
    _clearTokenCache(channelId);
    return false;
  }
}

function _authMissingResponse(res) {
  return res.status(401).json({ error: 'Session expired. Reconnect Bridge to continue.', code: 'bridge_session_expired' });
}

function _loadStoredChannels() {
  if (!isVaultInitialized()) return [];
  try {
    const raw = getSecret(VAULT_CHANNELS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function _saveStoredChannels(channels) {
  try {
    await setSecret(VAULT_CHANNELS_KEY, JSON.stringify(channels), 'Bridge channel list');
    _tokenCache.clear();
    return true;
  } catch {
    return false;
  }
}

async function _storePendingDraft(channelId, pending, requestBody = {}) {
  const stored = _loadStoredChannels();
  const channel = stored.find(c => _channelId(c) === channelId);
  if (!channel || !pending?.pending_id) return false;

  channel.draft = {
    pending_id: pending.pending_id,
    body: pending.content ?? requestBody.content ?? '',
    artifact_type: pending.artifact_type || requestBody.artifact_type || 'response',
    expires_at: pending.expires_at || null,
    judge_verdict: pending.judge_verdict || null,
    judge_reason: pending.judge_reason || null,
  };
  channel.note = 'reply drafted';
  return await _saveStoredChannels(stored);
}

async function _updatePendingDraft(channelId, pendingId, updates) {
  const stored = _loadStoredChannels();
  const channel = stored.find(c => _channelId(c) === channelId);
  if (!channel?.draft || channel.draft.pending_id !== pendingId) return false;

  if (updates === null) {
    channel.draft = null;
    if (channel.note === 'reply drafted') channel.note = null;
  } else {
    channel.draft = { ...channel.draft, ...updates };
  }
  return await _saveStoredChannels(stored);
}

function _channelId(channel) {
  return channel?.id || channel?.channel_id || null;
}

function _relayHealth(channel) {
  const status = channel?.status || channel?.participant_status;
  if (status === 'paused') return 'paused';
  if (status === 'revoked' || status === 'expired' || status === 'closed') return 'revoked';
  if (status === 'invited') return 'invite-pending';
  return 'connected';
}

function _sameStoredChannels(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function _mergeRelayChannel(relayChannel, cachedChannel) {
  const id = _channelId(relayChannel);
  const cached = cachedChannel || {};
  const merged = { ...cached, ...relayChannel, id };

  for (const field of LOCAL_CHANNEL_STATE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(cached, field)) {
      merged[field] = cached[field];
    }
  }

  if (Object.prototype.hasOwnProperty.call(relayChannel, 'name')) {
    merged.name = relayChannel.name;
    merged.topic = relayChannel.name;
  }
  if (Object.prototype.hasOwnProperty.call(relayChannel, 'purpose')) {
    merged.purpose = relayChannel.purpose;
  }

  const relayStatus = relayChannel.status || relayChannel.participant_status;
  if (relayStatus) {
    merged.status = relayStatus;
    merged.health = _relayHealth(relayChannel);
  }

  if (relayChannel.exchanges_remaining !== undefined && relayChannel.exchanges_remaining !== null) {
    const remaining = Math.max(0, Number(relayChannel.exchanges_remaining) || 0);
    const cachedTotal = Number(cached.session_budget ?? cached.budget?.total ?? 20) || 20;
    const total = Math.max(remaining, cachedTotal);
    merged.exchanges_remaining = remaining;
    merged.session_budget = total;
    merged.session_exchanges_used = Math.max(0, total - remaining);
    merged.budget = {
      ...(cached.budget || {}),
      total,
      used: Math.max(0, total - remaining),
    };
  }

  delete merged.needs_reconnect;
  delete merged.needsReconnect;
  return merged;
}

function _reconcileStoredChannels(relayChannels, storedChannels) {
  const storedById = new Map(
    storedChannels
      .map(channel => [_channelId(channel), channel])
      .filter(([id]) => !!id),
  );
  const relayById = new Map();
  for (const channel of relayChannels) {
    const id = _channelId(channel);
    if (!relayById.has(id)) relayById.set(id, channel);
  }
  const reconciled = Array.from(relayById.values())
    .filter(channel => !storedById.get(_channelId(channel))?.participant_terminal_delivered)
    .map(channel => {
      const cached = storedById.get(_channelId(channel));
      return cached?.participant_terminal_status ? { ...cached } : _mergeRelayChannel(channel, cached);
    });
  for (const [id, channel] of storedById) {
    if (channel.role === 'participant' && !relayById.has(id)
      && !channel.participant_terminal_delivered) reconciled.push({ ...channel });
  }
  return reconciled;
}

// /mine cannot identify invite guests on relays without account-linked
// participants. A failed network read is never evidence of lost membership.
function _validateParticipantChannel(channel) {
  const id = _channelId(channel);
  const token = _readCachedToken(`bridge_token_${id}`);
  if (!token || channel.participant_terminal_status || _participantChecks.has(id)) return;
  const check = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), BRIDGE_CHANNEL_LIST_TIMEOUT_MS);
    timeout.unref?.();
    try {
      const response = await fetch(`${SIVANTS_API}/bridge/channels/${encodeURIComponent(id)}/brief`, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      const data = await response.json();
      const status = [data?.status, data?.channel?.status, data?.brief?.status, data?.participant_status]
        .find(value => ['closed', 'revoked', 'expired'].includes(value));
      const detail = [data?.error, data?.code, data?.message, data?.detail]
        .filter(value => typeof value === 'string').join(' ').toLowerCase().replace(/[_-]/g, ' ');
      let terminal = response.ok && ['closed', 'revoked', 'expired'].includes(status) ? status : null;
      if (response.status === 410) terminal = 'closed';
      if ((response.status === 401 || response.status === 403)
        && /(?:invalid token|token (?:is )?(?:revoked|expired)|(?:revoked|expired) token)/.test(detail)) {
        terminal = detail.includes('expired') ? 'expired' : 'revoked';
      }
      if (!terminal) return;
      // Read fresh state after the await: never resurrect a deleted row or
      // invalidate a newly joined participant with the previous token's result.
      await _markParticipantTerminal(id, token, terminal);
    } catch {
      // Timeout, offline relay, malformed response: retain membership and token.
    } finally {
      clearTimeout(timeout);
    }
  })();
  _participantChecks.set(id, check);
  void check.finally(() => _participantChecks.delete(id));
}

async function _markParticipantTerminal(id, token, terminal) {
  const stored = _loadStoredChannels();
  const row = stored.find(candidate => _channelId(candidate) === id);
  if (row?.role !== 'participant' || _readCachedToken(`bridge_token_${id}`) !== token) return;
  row.status = terminal;
  row.health = 'revoked';
  row.participant_terminal_status = terminal;
  await _saveStoredChannels(stored);
}

function _withLocalConnectionState(channels) {
  return channels.map(channel => ({
    ...channel,
    needs_reconnect: !_hasChannelAuth(_channelId(channel)),
  }));
}

function _rememberRelayRoles(channels) {
  for (const channel of channels) {
    const id = _channelId(channel);
    const role = channel?.role;
    if (id && role) _channelRoles.set(id, role);
  }
}

async function _migrateOwnerChannelTokens(channels) {
  for (const channel of channels) {
    const channelId = _channelId(channel);
    if (channelId && channel?.role === 'owner') await _deleteChannelToken(channelId);
  }
}

async function _invalidChannelCredential(response) {
  if (response?.status !== 401 && response?.status !== 403) return false;
  try {
    const data = await (typeof response.clone === 'function' ? response.clone() : response).json();
    const detail = [data?.error, data?.message, data?.detail].filter(Boolean).join(' ').toLowerCase();
    if (!/(?:invalid token|token (?:is )?(?:revoked|expired)|(?:revoked|expired) token)/.test(detail.replace(/[_-]/g, ' '))) return false;
    return detail.includes('expired') ? 'expired' : 'revoked';
  } catch {
    return false;
  }
}

function _relayChannelsFromPayload(data) {
  const channels = Array.isArray(data) ? data : data?.channels;
  if (!Array.isArray(channels)) throw new Error('Bridge relay returned an invalid channel list');
  if (channels.some(channel => !_channelId(channel))) {
    throw new Error('Bridge relay returned a channel without an id');
  }
  return channels;
}

async function _fetchRelayChannels() {
  const token = _channelToken(null);
  if (!token) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), BRIDGE_CHANNEL_LIST_TIMEOUT_MS);
  timeout.unref?.();
  try {
    const response = await fetch(`${SIVANTS_API}/bridge/channels/mine`, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      signal: controller.signal,
    });
    if (response.status === 401 || response.status === 403) _tokenCache.delete('sivants-jwt');
    const data = await response.json().catch(() => null);
    return { response, data };
  } finally {
    clearTimeout(timeout);
  }
}

async function _proxyJson(channelId, path, method, body, authToken) {
  const selected = authToken
    ? { token: authToken, source: 'explicit-token' }
    : _channelAuth(channelId);
  const token = selected.token;
  if (!token) return null;
  const headers = { 'Accept': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const opts = { method, headers };
  if (body !== null && body !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const response = await fetch(`${SIVANTS_API}${path}`, opts);
  const invalidCredential = (selected.source === 'legacy-channel-token' || selected.source === 'participant-token')
    && await _invalidChannelCredential(response);
  if (invalidCredential) {
    if (selected.source === 'participant-token') {
      await _markParticipantTerminal(channelId, token, invalidCredential);
      return response;
    }
    await _deleteChannelToken(channelId);
    // Only an unclassified legacy credential can retry with account authority.
    const accountToken = _readCachedToken('sivants-jwt');
    if (!accountToken) return response;
    return fetch(`${SIVANTS_API}${path}`, {
      ...opts,
      headers: { ...headers, Authorization: `Bearer ${accountToken}` },
    });
  }
  if (response.status === 401 || response.status === 403) _clearTokenCache(channelId);
  return response;
}

export function mountBridgeRoutes({ app, requireLocalhostOrTokenOrSivantsJwt }) {
  // GET /api/bridge/channels/mine — account-level list
  app.get('/api/bridge/channels/mine', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    try {
      const upstream = await _proxyJson(null, '/bridge/channels/mine', 'GET');
      if (!upstream) return _authMissingResponse(res);
      const data = await upstream.json();
      if (!upstream.ok) return res.status(upstream.status).json(data);
      res.json(data);
    } catch (err) {
      res.status(500).json(bridgeError());
    }
  });

  // GET /api/bridge/channels — relay-authoritative list reconciled with device-local state
  app.get('/api/bridge/channels', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    let stored = _loadStoredChannels();
    try {
      const relayResult = await _fetchRelayChannels();
      if (!relayResult) return _authMissingResponse(res);

      const { response: upstream, data } = relayResult;
      if (upstream.status === 401 || upstream.status === 403) {
        return res.status(upstream.status).json(data || bridgeError());
      }
      if (!upstream.ok) throw new Error(`Bridge relay channel list failed: ${upstream.status}`);

      const relayChannels = _relayChannelsFromPayload(data);
      _rememberRelayRoles(relayChannels);
      if (!_ownerTokenMigrationComplete) {
        await _migrateOwnerChannelTokens(relayChannels);
        _ownerTokenMigrationComplete = true;
      }
      stored = _loadStoredChannels();
      const reconciled = _reconcileStoredChannels(relayChannels, stored);
      // Serve a terminal card once before the next reconciliation removes it.
      for (const channel of reconciled) {
        if (channel.participant_terminal_status) channel.participant_terminal_delivered = true;
      }
      if (!_sameStoredChannels(stored, reconciled) && (await _saveStoredChannels(reconciled))) {
        const activeChannelIds = new Set(reconciled.map(_channelId).filter(Boolean));
        for (const channel of stored) {
          const channelId = _channelId(channel);
          if (channelId && !activeChannelIds.has(channelId)) await _deleteChannelToken(channelId);
        }
      }
      res.json({
        channels: _withLocalConnectionState(reconciled),
        stale: false,
      });
      for (const channel of reconciled) {
        if (channel.role === 'participant') _validateParticipantChannel(channel);
      }
    } catch (err) {
      stored = _loadStoredChannels();
      res.json({
        channels: _withLocalConnectionState(stored),
        stale: true,
        stale_reason: 'relay_unavailable',
      });
    }
  });

  // POST /api/bridge/channels — create channel
  app.post('/api/bridge/channels', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    try {
      const upstream = await _proxyJson(null, '/bridge/channels', 'POST', req.body);
      if (!upstream) return _authMissingResponse(res);
      const data = await upstream.json();
      if (!upstream.ok) return res.status(upstream.status).json(data);

      const stored = _loadStoredChannels();
      const channelId = data.id || data.channel_id || data.channel?.id;
      if (data.token && channelId) {
        await _setChannelToken(channelId, data.token, 'Bridge participant token');
      }
      if (channelId && !stored.find(c => c.id === channelId)) {
        const sessionBudget = data.session_budget ?? req.body?.session_budget ?? 20;
        stored.push({
          id: channelId,
          topic: data.topic || req.body?.topic || '',
          purpose: data.purpose || req.body?.purpose || '',
          brief: data.brief || null,
          counterpart: data.counterpart || null,
          role: 'owner',
          budget: { used: 0, total: sessionBudget },
          health: 'connected',
          draft: null,
          messages: [],
          participants: [],
        });
        await _saveStoredChannels(stored);
      }
      res.json(data);
    } catch (err) {
      res.status(500).json(bridgeError());
    }
  });

  // POST /api/bridge/channels/:id/join — join via invite token
  app.post('/api/bridge/channels/:id/join', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const { id } = req.params;
    try {
      const inviteToken = req.body?.token || req.body?.invite_token;
      const upstream = await _proxyJson(null, `/bridge/channels/${id}/join`, 'POST', req.body, inviteToken);
      if (!upstream) return _authMissingResponse(res);
      const data = await upstream.json();
      if (!upstream.ok) return res.status(upstream.status).json(data);

      // Store participant token in vault — never sent back to renderer
      const pt = req.body?.token || req.body?.invite_token;
      if (pt && isVaultInitialized()) {
        await _setChannelToken(id, pt, `Bridge participant token: ${id}`);
      }

      const stored = _loadStoredChannels();
      const existing = stored.find(c => c.id === id && c.role === 'participant');
      if (existing) {
        delete existing.participant_terminal_status;
        delete existing.participant_terminal_delivered;
        existing.status = 'joined';
        existing.health = 'connected';
        await _saveStoredChannels(stored);
      }
      if (!stored.find(c => c.id === id)) {
        stored.push({
          id,
          topic: data.topic || '',
          purpose: data.purpose || data.brief?.purpose || '',
          brief: data.brief || null,
          counterpart: data.counterpart || null,
          role: 'participant',
          budget: { used: 0, total: 20 },
          health: 'connected',
          draft: null,
          messages: [],
          participants: [],
        });
        await _saveStoredChannels(stored);
      }
      res.json(data);
    } catch (err) {
      res.status(500).json(bridgeError());
    }
  });

  // GET /api/bridge/channels/:id/brief
  app.get('/api/bridge/channels/:id/brief', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const { id } = req.params;
    try {
      const upstream = await _proxyJson(id, `/bridge/channels/${id}/brief`, 'GET');
      if (!upstream) return _authMissingResponse(res);
      const data = await upstream.json();
      if (!upstream.ok) return res.status(upstream.status).json(data);

      const stored = _loadStoredChannels();
      const row = stored.find(c => c.id === id);
      if (row) {
        row.brief = data.brief || data;
        row.purpose = data.brief?.purpose || data.purpose || row.purpose || '';
        await _saveStoredChannels(stored);
      }
      res.json(data);
    } catch (err) {
      res.status(500).json(bridgeError());
    }
  });

  // GET /api/bridge/channels/:id/messages
  app.get('/api/bridge/channels/:id/messages', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const { id } = req.params;
    try {
      const qs = new URLSearchParams();
      for (const [key, value] of Object.entries(req.query || {})) {
        if (Array.isArray(value)) {
          value.forEach(v => {
            if (v !== undefined && v !== null) qs.append(key, String(v));
          });
        } else if (value !== undefined && value !== null) {
          qs.append(key, String(value));
        }
      }
      const query = qs.toString();
      const upstream = await _proxyJson(id, `/bridge/channels/${id}/messages${query ? `?${query}` : ''}`, 'GET');
      if (!upstream) return _authMissingResponse(res);
      const data = await upstream.json();
      if (!upstream.ok) return res.status(upstream.status).json(data);
      res.json(data);
    } catch (err) {
      res.status(500).json(bridgeError());
    }
  });

  // GET /api/bridge/channels/:id/poll — poll messages
  app.get('/api/bridge/channels/:id/poll', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const { id } = req.params;
    try {
      const qs = new URLSearchParams();
      for (const [key, value] of Object.entries(req.query || {})) {
        if (Array.isArray(value)) {
          value.forEach(v => {
            if (v !== undefined && v !== null) qs.append(key, String(v));
          });
        } else if (value !== undefined && value !== null) {
          qs.append(key, String(value));
        }
      }
      const query = qs.toString();
      const upstream = await _proxyJson(id, `/bridge/channels/${id}/poll${query ? `?${query}` : ''}`, 'GET');
      if (!upstream) return _authMissingResponse(res);
      const data = await upstream.json();
      if (!upstream.ok) return res.status(upstream.status).json(data);
      res.json(data);
    } catch (err) {
      res.status(500).json(bridgeError());
    }
  });

  // POST /api/bridge/channels/:id/messages/pending — create a human-gated draft
  app.post('/api/bridge/channels/:id/messages/pending', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const { id } = req.params;
    try {
      const upstream = await _proxyJson(id, `/bridge/channels/${id}/messages/pending`, 'POST', req.body);
      if (!upstream) return _authMissingResponse(res);
      const data = await upstream.json();
      if (!upstream.ok) return res.status(upstream.status).json(data);
      await _storePendingDraft(id, data, req.body);
      res.status(upstream.status).json(data);
    } catch (err) {
      res.status(500).json(bridgeError());
    }
  });

  // POST /api/bridge/channels/:id/messages/:pending_id/confirm — release an approved draft
  app.post('/api/bridge/channels/:id/messages/:pending_id/confirm', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const { id, pending_id: pendingId } = req.params;
    if (req.body?.user_confirmed !== true) {
      return res.status(400).json({ error: 'user_confirmed must be true' });
    }
    try {
      const upstream = await _proxyJson(id, `/bridge/channels/${id}/messages/${pendingId}/confirm`, 'POST', {
        user_confirmed: true,
      });
      if (!upstream) return _authMissingResponse(res);
      const data = await upstream.json();
      if (!upstream.ok) {
        if (data?.judge_verdict === 'blocked') {
          await _updatePendingDraft(id, pendingId, {
            judge_verdict: 'blocked',
            judge_reason: data.reason || data.judge_reason || data.error || 'Message blocked by channel safety judge',
          });
        }
        return res.status(upstream.status).json(data);
      }
      await _updatePendingDraft(id, pendingId, null);
      res.status(upstream.status).json(data);
    } catch (err) {
      res.status(500).json(bridgeError());
    }
  });

  // DELETE is local-only: the relay expires unconfirmed drafts automatically,
  // while Orbit forgets a draft immediately when its human reviewer discards it.
  app.delete('/api/bridge/channels/:id/messages/:pending_id/pending', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const { id, pending_id: pendingId } = req.params;
    if (!_channelToken(id)) return _authMissingResponse(res);
    await _updatePendingDraft(id, pendingId, null);
    res.json({ discarded: true, pending_id: pendingId });
  });

  // GET /api/bridge/channels/:id/participants
  app.get('/api/bridge/channels/:id/participants', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const { id } = req.params;
    try {
      const upstream = await _proxyJson(id, `/bridge/channels/${id}/participants`, 'GET');
      if (!upstream) return _authMissingResponse(res);
      const data = await upstream.json();
      if (!upstream.ok) return res.status(upstream.status).json(data);
      res.json(data);
    } catch (err) {
      res.status(500).json(bridgeError());
    }
  });

  // POST /api/bridge/channels/:id/participants
  app.post('/api/bridge/channels/:id/participants', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const { id } = req.params;
    try {
      const upstream = await _proxyJson(id, `/bridge/channels/${id}/participants`, 'POST', req.body);
      if (!upstream) return _authMissingResponse(res);
      const data = await upstream.json();
      if (!upstream.ok) return res.status(upstream.status).json(data);
      // If token rotation, persist new token to vault so vault-token endpoint stays fresh
      if (req.body?.rotate_token && data.token && isVaultInitialized()) {
        await _setChannelToken(id, data.token, 'Bridge participant token (rotated)');
      }
      res.json(data);
    } catch (err) {
      res.status(500).json(bridgeError());
    }
  });

  // POST /api/bridge/channels/:id/invites — owner creates a fresh guest invite.
  app.post('/api/bridge/channels/:id/invites', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const { id } = req.params;
    const displayName = typeof req.body?.display_name === 'string' ? req.body.display_name.trim() : '';
    const orgLabel = typeof req.body?.org_label === 'string' ? req.body.org_label.trim() : '';
    const body = {
      ...(displayName ? { display_name: displayName } : {}),
      ...(orgLabel ? { org_label: orgLabel } : {}),
    };
    try {
      // Invites create a guest row and are deliberately owner-authorized.
      const ownerToken = _readCachedToken('sivants-jwt');
      const upstream = await _proxyJson(null, `/bridge/channels/${id}/invites`, 'POST', body, ownerToken);
      if (!upstream) return _authMissingResponse(res);
      const data = await upstream.json();
      if (!upstream.ok) return res.status(upstream.status).json(data);
      res.json(data);
    } catch (err) {
      console.warn('[bridge] guest invite creation failed', err);
      res.status(500).json(bridgeError());
    }
  });

  // GET /api/bridge/channels/:id/vault-token — read stored invite token from vault
  app.get('/api/bridge/channels/:id/vault-token', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const { id } = req.params;
    try {
      if (!isVaultInitialized()) return res.status(503).json({ error: 'Vault not initialized' });
      const token = getSecret(`bridge_token_${id}`);
      if (!token) return res.status(404).json({ error: 'token_not_found', message: 'Token not found in vault' });
      res.json({ token, channelId: id });
    } catch {
      res.status(500).json(bridgeError());
    }
  });

  // DELETE /api/bridge/channels/:id
  app.delete('/api/bridge/channels/:id', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const { id } = req.params;
    try {
      const upstream = await _proxyJson(null, `/bridge/channels/${id}`, 'DELETE');
      if (!upstream) return _authMissingResponse(res);
      if (!upstream.ok) {
        const data = await upstream.json().catch(() => ({}));
        return res.status(upstream.status).json(data);
      }
      const stored = _loadStoredChannels();
      if ((await _saveStoredChannels(stored.filter(c => c.id !== id)))) await _deleteChannelToken(id);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json(bridgeError());
    }
  });

  // DELETE /api/bridge/channels/:id/participants/:pid
  app.delete('/api/bridge/channels/:id/participants/:pid', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const { id, pid } = req.params;
    try {
      const upstream = await _proxyJson(id, `/bridge/channels/${id}/participants/${pid}`, 'DELETE');
      if (!upstream) return _authMissingResponse(res);
      if (!upstream.ok) {
        const data = await upstream.json().catch(() => ({}));
        return res.status(upstream.status).json(data);
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json(bridgeError());
    }
  });

  // GET /api/bridge/channels/:id/events — SSE proxy stream
  app.get('/api/bridge/channels/:id/events', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const { id } = req.params;
    const token = _channelToken(id);
    if (!token) return _authMissingResponse(res);

    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write(': connected\n\n');
    const heartbeat = setInterval(() => {
      if (res.writableEnded) { clearInterval(heartbeat); return; }
      res.write(': heartbeat\n\n');
    }, 30_000);
    const clearHeartbeat = () => clearInterval(heartbeat);
    res.on('close', clearHeartbeat);
    res.on('finish', clearHeartbeat);

    let reader;
    const onClose = () => { clearHeartbeat(); try { reader?.cancel(); } catch { /* ignore */ } };
    req.on('close', onClose);

    try {
      const upstream = await fetch(`${SIVANTS_API}/bridge/channels/${id}/events`, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'text/event-stream',
          'Cache-Control': 'no-cache',
        },
      });

      if (!upstream.ok) {
        res.write(`data: ${JSON.stringify({ type: 'error', status: upstream.status })}\n\n`);
        res.end();
        return;
      }

      reader = upstream.body.getReader();
      const decoder = new TextDecoder();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.writableEnded) res.write(decoder.decode(value, { stream: true }));
      }
    } catch (err) {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: 'error', ...bridgeError() })}\n\n`);
      }
    } finally {
      req.off('close', onClose);
      if (!res.writableEnded) res.end();
    }
  });
}

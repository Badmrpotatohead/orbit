// src/modules/state.js
// Global-scope state store for Phase 3d architecture.
// No import/export — loaded via <script src> for global-scope sharing.

const _NOTIFICATION_STORAGE_KEY = 'orbit.notifications.v1';
const _NOTIFICATION_DEDUPE_WINDOW_MS = 2000;
const _NOTIFICATION_MAX_ITEMS = 50;
const _DEPLOYMENT_NOTIFICATION_MAX_ITEMS = 20;
const _NOTIFICATION_DEDUPE_MAX_AGE_MS = 60000;
// Seven days keeps the bell useful for recent operations while retaining older
// failures in the persisted history view. Do not replace this with a list cap:
// every actionable failure must remain reachable from history.
const _NOTIFICATION_LIVE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const _ACTIONABLE_NOTIFICATION_CATEGORIES = new Set([
  'deploy-failure',
  'prompt-failure',
  'prompt-stuck',
  'prompt-ghost',
  'queue-paused',
  'qa-failure',
]);

function _readNotificationStorage() {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(_NOTIFICATION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch (_err) {
    return null;
  }
}

function _rehydrateNotificationItem(input) {
  if (!input || typeof input !== 'object') return null;
  const timestamp = input.timestamp instanceof Date
    ? input.timestamp
    : new Date(input.timestamp || Date.now());
  if (Number.isNaN(timestamp.getTime())) return null;
  return {
    id: String(input.id || `notif-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
    type: ['error', 'success', 'warning', 'info'].includes(input.type) ? input.type : 'success',
    message: String(input.message ?? ''),
    timestamp,
    isRead: Boolean(input.isRead),
    category: input.category ? String(input.category) : undefined,
    dedupeKey: input.dedupeKey ? String(input.dedupeKey) : undefined,
    repeatCount: Math.max(1, Number(input.repeatCount) || 1),
    meta: input.meta && typeof input.meta === 'object' ? input.meta : undefined,
    // #7592 — this row came out of storage, not off the wire. The notification
    // centre keeps it as history, and quotaWarningIsHistoryReplay() in
    // dashboard.html refuses to let any surface re-show it as a live warning.
    rehydrated: true,
  };
}

function _notificationDedupeKey(input = {}) {
  const type = ['error', 'success', 'warning', 'info'].includes(input.type) ? input.type : 'success';
  const category = input.category ? String(input.category) : '';
  const source = input.source ? String(input.source) : category;
  const message = String(input.message ?? '');
  return [source || 'toast', type, category || 'default', message].join('|');
}

function _isActionableNotification(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.meta?.actionable === true) return true;
  const category = String(item.category || item.meta?.kind || '').trim().toLowerCase();
  if (_ACTIONABLE_NOTIFICATION_CATEGORIES.has(category)) return true;
  if (category === 'build' && item.type === 'error') return true;
  return false;
}

function _isDeploymentNotification(item) {
  return Boolean(item && (
    item.category === 'deploy-failure' ||
    item.source === 'deploy' ||
    item.meta?.kind === 'deploy-failure'
  ));
}

function _cleanupNotificationItems(items = []) {
  const cleaned = [];
  let deploymentCount = 0;

  for (const item of items) {
    if (_isDeploymentNotification(item)) {
      deploymentCount += 1;
      if (deploymentCount > _DEPLOYMENT_NOTIFICATION_MAX_ITEMS) continue;
    }
    cleaned.push(item);
  }

  if (cleaned.length <= _NOTIFICATION_MAX_ITEMS) return cleaned;

  const dropCount = cleaned.length - _NOTIFICATION_MAX_ITEMS;
  const removableIndexes = [];
  const protectedIndexes = [];
  cleaned.forEach((item, index) => {
    if (_isActionableNotification(item)) protectedIndexes.push(index);
    else removableIndexes.push(index);
  });

  const toDrop = new Set();
  let remaining = dropCount;
  for (let i = removableIndexes.length - 1; i >= 0 && remaining > 0; i -= 1) {
    toDrop.add(removableIndexes[i]);
    remaining -= 1;
  }
  // Actionable entries, especially prompt failures, are the history. If they
  // are the only entries over the soft cap, keep them all instead of silently
  // losing an operator's record of what happened.
  if (removableIndexes.length < dropCount) return cleaned.filter((_, index) => !toDrop.has(index));

  for (let i = protectedIndexes.length - 1; i >= 0 && remaining > 0; i -= 1) {
    toDrop.add(protectedIndexes[i]);
    remaining -= 1;
  }

  return cleaned.filter((_, index) => !toDrop.has(index));
}

function _cleanupNotificationDedupes(state) {
  const now = Date.now();
  const liveIds = new Set(state.notifications.items.map(item => item.id));
  for (const [key, entry] of state._notificationDedupes.entries()) {
    if (!entry || !liveIds.has(entry.id) || now - Number(entry.timestamp || 0) > _NOTIFICATION_DEDUPE_MAX_AGE_MS) {
      state._notificationDedupes.delete(key);
    }
  }
}

function _persistNotificationState(state) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(_NOTIFICATION_STORAGE_KEY, JSON.stringify({
      items: state.notifications.items.map(item => ({
        id: item.id,
        type: item.type,
        message: item.message,
        timestamp: item.timestamp instanceof Date ? item.timestamp.toISOString() : new Date(item.timestamp || Date.now()).toISOString(),
        isRead: Boolean(item.isRead),
        category: item.category,
        dedupeKey: item.dedupeKey,
        repeatCount: item.repeatCount || 1,
        meta: item.meta,
        ...(item.rehydrated === true ? { rehydrated: true } : {}),
      })),
      showAllEvents: Boolean(state.notifications.showAllEvents),
    }));
  } catch (_err) {
    // Persistence is best-effort only.
  }
}

function _loadInitialNotifications() {
  const stored = _readNotificationStorage();
  const items = Array.isArray(stored?.items)
    ? stored.items.map(_rehydrateNotificationItem).filter(Boolean)
    : [];
  return {
    items: _cleanupNotificationItems(items),
    showAllEvents: Boolean(stored?.showAllEvents),
  };
}

const _storedNotifications = _loadInitialNotifications();
const _storedAgentCompletionIds = new Set(
  _storedNotifications.items
    .filter(item => item.category === 'agent-completion')
    .map(item => item.id)
);
const _storedSeenAgentCompletions = new Set(
  _storedNotifications.items
    .map(item => String(item.meta?.queueRowId || '').trim())
    .filter(Boolean)
);

const _orbitNotificationBus = (() => {
  const listeners = new Set();
  const emit = (event) => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (err) {
        console.warn('[notifications] bus listener failed', err);
      }
    }
  };
  return {
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish(event) {
      emit(event);
    },
    publishToast(payload = {}) {
      emit({ kind: 'toast', payload });
    },
  };
})();

if (typeof window !== 'undefined') {
  window.orbitNotificationBus = _orbitNotificationBus;
}

const _orbitMemtraceStore = (() => {
  const listeners = new Set();
  const state = { enabled: undefined, onboardingRequired: false, loaded: false, pending: false, error: null };
  const notify = () => listeners.forEach(listener => {
    try { listener({ ...state }); } catch (err) { console.warn('[memtrace] store listener failed', err); }
  });
  return {
    getSnapshot() {
      return { ...state };
    },
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setLocal(enabled, extra = {}) {
      if (typeof enabled !== 'undefined') state.enabled = !!enabled;
      const previousOnboardingRequired = state.onboardingRequired;
      if (Object.prototype.hasOwnProperty.call(extra, 'onboardingRequired')) {
        state.onboardingRequired = !!extra.onboardingRequired;
      }
      state.loaded = true;
      state.pending = Boolean(extra.pending);
      state.error = extra.error || null;
      notify();
      if (previousOnboardingRequired !== state.onboardingRequired && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('orbit:memtraceOnboardingRequired', {
          detail: { required: state.onboardingRequired },
        }));
      }
    },
    async load() {
      if (!window.orbit?.memtrace?.getEnabled) return this.getSnapshot();
      try {
        const [enabled, onboardingRequired] = await Promise.all([
          window.orbit.memtrace.getEnabled(),
          window.orbit.memtrace.getOnboardingRequired ? window.orbit.memtrace.getOnboardingRequired() : false,
        ]);
        this.setLocal(enabled, { onboardingRequired });
      } catch (err) {
        state.error = err?.message || 'Unable to load Memtrace enabled state';
        notify();
      }
      return this.getSnapshot();
    },
    async setEnabled(enabled) {
      if (!window.orbit?.memtrace?.setEnabled) throw new Error('Memtrace controls are unavailable. Try reloading Orbit.');
      state.pending = true;
      state.enabled = !!enabled;
      notify();
      try {
        const result = await window.orbit.memtrace.setEnabled(!!enabled);
        if (result?.ok === false) {
          const error = new Error(result.error || 'Failed to update Memtrace');
          error.reason = result.reason || null;
          throw error;
        }
        this.setLocal(enabled);
        return result;
      } catch (err) {
        state.pending = false;
        state.error = err?.message || 'Failed to update Memtrace';
        notify();
        throw err;
      }
    },
  };
})();

if (typeof window !== 'undefined') {
  window.orbitMemtraceStore = _orbitMemtraceStore;
  window.orbit?.memtrace?.onEnabledChanged?.((enabled) => {
    _orbitMemtraceStore.setLocal(enabled);
  });
  window.orbit?.memtrace?.onOnboardingRequiredChanged?.((required) => {
    _orbitMemtraceStore.setLocal(undefined, { onboardingRequired: required });
  });
}

const _dashState = {
  pipeline: { items: new Map(), fingerprint: '', lastFetch: 0 },
  completions: new Map(),
  coordinators: new Map(),
  projects: new Map(),
  notifications: {
    items: _storedNotifications.items,
    panelOpen: false,
    showAllEvents: _storedNotifications.showAllEvents,
  },
  _notificationAgentCompletionIds: _storedAgentCompletionIds,
  _notificationSeenAgentCompletions: _storedSeenAgentCompletions,
  _notificationDedupes: new Map(),
  relay: { nodes: new Map(), lastUpdate: 0 },
  _subs: new Map(),
  _pendingEvents: [],

  subscribe(key, fn) {
    if (!this._subs.has(key)) this._subs.set(key, new Set());
    this._subs.get(key).add(fn);
  },

  _notify(key) {
    (this._subs.get(key) || new Set()).forEach(fn => fn(this));
  },

  setPipelineItem(item) {
    const canonical = typeof OrbitPipelineItemContract !== 'undefined' && typeof OrbitPipelineItemContract.normalizePipelineItem === 'function'
      ? OrbitPipelineItemContract.normalizePipelineItem(item)
      : item;
    const key = canonical.queueRowId ?? canonical.renderKey;
    const previous = this.pipeline.items.get(key);
    this.pipeline.items.set(key, canonical);
    this.pipeline.fingerprint = [...this.pipeline.items.values()]
      .map(i => i._fingerprint).join('|');
    this._reconcilePromptVerdictFromPipeline(canonical);
    this._captureAgentCompletionNotification(canonical, previous);
    this._notify('pipeline');
  },

  removePipelineItem(identity) {
    this.pipeline.items.delete(identity);
    this.pipeline.items.delete(Number(identity));
    this.pipeline.items.delete(String(identity));
    this._notify('pipeline');
  },

  setProjectStatus(slug, status) {
    this.projects.set(slug, status);
    this._notify('projects');
  },

  addNotification(input = {}) {
    const type = ['error', 'success', 'warning', 'info'].includes(input.type) ? input.type : 'success';
    const message = String(input.message ?? '');
    if (!message.trim()) return null;
    const timestamp = input.timestamp instanceof Date ? input.timestamp : new Date(input.timestamp || Date.now());
    if (Number.isNaN(timestamp.getTime())) return null;
    const dedupeKey = input.dedupeKey || _notificationDedupeKey({ type, message, category: input.category, source: input.source });
    const now = timestamp.getTime();
    const existingEntry = dedupeKey ? this._notificationDedupes.get(dedupeKey) : null;
    const activeExisting = input.dedupeActive && dedupeKey
      ? this.notifications.items.find(item => item.dedupeKey === dedupeKey)
      : null;
    if ((existingEntry && now - existingEntry.timestamp <= _NOTIFICATION_DEDUPE_WINDOW_MS) || activeExisting) {
      if (activeExisting && !existingEntry) {
        this._notificationDedupes.set(dedupeKey, { id: activeExisting.id, timestamp: now });
      }
      const existing = (existingEntry ? this.notifications.items.find(item => item.id === existingEntry.id) : null)
        || activeExisting;
      if (existing) {
        const reportedOccurrenceCount = Number(input.occurrenceCount);
        const updated = {
          ...existing,
          type,
          message,
          category: input.category ? String(input.category) : existing.category,
          meta: input.meta && typeof input.meta === 'object'
            ? { ...(existing.meta && typeof existing.meta === 'object' ? existing.meta : {}), ...input.meta }
            : existing.meta,
          timestamp,
          repeatCount: Number.isFinite(reportedOccurrenceCount) && reportedOccurrenceCount > 0
            ? Math.max(existing.repeatCount || 1, Math.floor(reportedOccurrenceCount))
            : (existing.repeatCount || 1) + 1,
          isRead: this.notifications.panelOpen ? true : (input.markUnreadOnRepeat ? false : existing.isRead),
        };
        this.notifications.items = _cleanupNotificationItems([updated, ...this.notifications.items.filter(item => item.id !== updated.id)]);
        this._notificationDedupes.set(dedupeKey, { id: updated.id, timestamp: now });
        _cleanupNotificationDedupes(this);
        _persistNotificationState(this);
        this._notify('notifications');
        return updated;
      }
    }

    const notification = {
      id: input.id || `notif-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      type,
      message,
      timestamp,
      isRead: this.notifications.panelOpen ? true : Boolean(input.isRead),
      category: input.category ? String(input.category) : undefined,
      dedupeKey,
      repeatCount: Number.isFinite(Number(input.occurrenceCount)) && Number(input.occurrenceCount) > 0
        ? Math.floor(Number(input.occurrenceCount))
        : 1,
      meta: input.meta && typeof input.meta === 'object' ? input.meta : undefined,
    };

    this.notifications.items = _cleanupNotificationItems([notification, ...this.notifications.items.filter(item => item.id !== notification.id)]);
    if (input.category === 'agent-completion') {
      this._notificationAgentCompletionIds.add(notification.id);
    }
    if (dedupeKey) this._notificationDedupes.set(dedupeKey, { id: notification.id, timestamp: now });
    _cleanupNotificationDedupes(this);
    _persistNotificationState(this);
    this._notify('notifications');
    return notification;
  },

  reconcileNeedsInputNotification({ project, queueRowId, notification } = {}) {
    const key = `needs-input:${project}:${queueRowId}`;
    const existing = this.notifications.items.find(item => item.dedupeKey === key);
    if (notification) {
      return this.addNotification({ ...notification, category: 'needs-input', dedupeKey: key,
        dedupeActive: true, occurrenceCount: 1,
        meta: { ...notification.meta, actionable: true, resolved: false, project, queueRowId } });
    }
    if (!existing || existing.meta?.resolved) return null;
    this.notifications.items = this.notifications.items.map(item => item.id === existing.id
      ? { ...item, isRead: true, meta: { ...item.meta, actionable: false, resolved: true } } : item);
    _persistNotificationState(this);
    this._notify('notifications');
    return null;
  },

  dismissPromptNotifications(promptToastKey) {
    const key = String(promptToastKey || '').trim();
    if (!key) return false;
    const before = this.notifications.items.length;
    this.notifications.items = this.notifications.items.filter(item => (
      item.meta?.promptToastKey !== key || item.category === 'operator-error'
    ));
    if (this.notifications.items.length === before) return false;
    _cleanupNotificationDedupes(this);
    _persistNotificationState(this);
    this._notify('notifications');
    return true;
  },

  dismissAuditNotifications(auditId) {
    const id = String(auditId ?? '').trim();
    if (!id) return false;
    const before = this.notifications.items.length;
    this.notifications.items = this.notifications.items.filter(item => (
      String(item.meta?.auditId ?? '') !== id
    ));
    if (this.notifications.items.length === before) return false;
    _cleanupNotificationDedupes(this);
    _persistNotificationState(this);
    this._notify('notifications');
    return true;
  },

  reconcilePromptVerdict({ promptToastKey, terminalState, notification } = {}) {
    const key = String(promptToastKey || '').trim();
    const state = String(terminalState || '').trim().toUpperCase();
    if (!key || !state) return null;

    if (['SHIPPED', 'COMPLETED', 'COMPLETE', 'PARTIAL', 'PARTIAL_AWAITING_LIVE_ACCEPTANCE'].includes(state)) {
      this.dismissPromptNotifications(key);
      return null;
    }

    if (state !== 'FAILED') return null;
    this.dismissPromptNotifications(key);
    const operatorError = this.notifications.items.find(item => item.category === 'operator-error' && item.meta?.promptToastKey === key);
    if (operatorError) return operatorError;
    return this.addNotification({
      ...notification,
      type: 'error',
      meta: {
        ...(notification?.meta && typeof notification.meta === 'object' ? notification.meta : {}),
        promptToastKey: key,
        terminal: true,
      },
    });
  },

  _reconcilePromptVerdictFromPipeline(item) {
    if (!item || typeof item !== 'object') return null;
    const terminalState = String(item.terminalReason?.state || item.finalState || item.final_state || '').trim().toUpperCase();
    if (!terminalState) return null;
    const queueRowId = item.queueRowId ?? item.queue_row_id ?? item.id;
    const promptNumber = item.promptNumber ?? item.prompt_number ?? item.number;
    const promptToastKey = queueRowId != null && String(queueRowId).trim()
      ? `queue:${String(queueRowId).trim()}`
      : (promptNumber != null ? `prompt:${String(item.project || item.slug || '').trim().toLowerCase()}:${String(promptNumber).trim()}` : null);
    const project = String(item.projectName || item.project || item.slug || 'Project').trim() || 'Project';
    const number = promptNumber ?? queueRowId ?? '?';
    const reason = String(item.terminalReason?.headline || item.error || 'Prompt execution failed').trim();
    return this.reconcilePromptVerdict({
      promptToastKey,
      terminalState,
      notification: terminalState === 'FAILED' ? {
        message: `${project} #${number} failed — ${reason}`,
        category: 'prompt-failure',
        source: 'queue',
        dedupeKey: `prompt-incident|${promptToastKey}`,
        meta: {
          kind: 'prompt-failure',
          projectName: project,
          promptNumber: String(number),
          queueRowId,
          promptTitle: item.description || item.title || item.promptTitle || 'Prompt',
          reason,
          promptToastKey,
        },
      } : null,
    });
  },

  markNotificationsRead() {
    let changed = false;
    this.notifications.items = this.notifications.items.map(n => {
      if (n.isRead || !this.shouldShowNotification(n)) return n;
      changed = true;
      return { ...n, isRead: true };
    });
    if (changed) {
      _persistNotificationState(this);
      this._notify('notifications');
    }
  },

  clearNotifications() {
    this.notifications.items = [];
    this._notificationAgentCompletionIds.clear();
    this._notificationDedupes.clear();
    _persistNotificationState(this);
    this._notify('notifications');
  },

  setNotificationsPanelOpen(open) {
    const next = Boolean(open);
    if (this.notifications.panelOpen === next) return;
    this.notifications.panelOpen = next;
    if (next) {
      let changed = false;
      this.notifications.items = this.notifications.items.map(item => {
        if (item.isRead || !this.shouldShowNotification(item)) return item;
        changed = true;
        return { ...item, isRead: true };
      });
      if (changed) _persistNotificationState(this);
    }
    if (!this.notifications.panelOpen) {
      this._notify('notifications');
      return;
    }
    this._notify('notifications');
  },

  setNotificationShowAllEvents(show) {
    this.notifications.showAllEvents = Boolean(show);
    _persistNotificationState(this);
    this._notify('notifications');
  },

  setNotificationAgentFilter(show) {
    this.setNotificationShowAllEvents(show);
  },

  resolveLedgerRenewals(activeKeys) {
    const active=new Set(activeKeys);let changed=false;
    this.notifications.items=this.notifications.items.map(item=>{
      if(item.category!=='ledger-renewal' || active.has(item.dedupeKey) || item.meta?.resolved)return item;
      changed=true;return {...item,meta:{...item.meta,resolved:true}};
    });
    if(changed){_persistNotificationState(this);this._notify('notifications');}
  },

  shouldShowNotification(item) {
    if (!item) return false;
    if (this.notifications.showAllEvents) return true;
    if (item.category === 'needs-input' && item.meta?.resolved) return false;
    if (item.category === 'ledger-renewal') {
      if(item.meta?.resolved)return false;
      const day=new Date().toISOString().slice(0,10),end=new Date();end.setUTCDate(end.getUTCDate()+14);
      return item.meta?.nextRenewal>=day && item.meta.nextRenewal<=end.toISOString().slice(0,10);
    }
    const timestamp = item.timestamp instanceof Date ? item.timestamp : new Date(item.timestamp);
    return !Number.isNaN(timestamp.getTime()) && Date.now() - timestamp.getTime() <= _NOTIFICATION_LIVE_WINDOW_MS;
  },

  getVisibleNotifications() {
    return this.notifications.items.filter(item => this.shouldShowNotification(item));
  },

  isAgentCompletionNotification(id) {
    return this._notificationAgentCompletionIds.has(id);
  },

  // #7592 — history, not a live surface. A row that came out of localStorage is
  // re-shown by the panel and nothing else; a caller that could turn one into a
  // toast or popup must check this first.
  isRehydratedNotification(item) {
    return Boolean(item && item.rehydrated === true);
  },

  _captureAgentCompletionNotification(item, previous) {
    if (!item || !item.queueRowId) return;
    const status = String(item.status || item.code_status || '').toLowerCase();
    const previousStatus = String(previous?.status || previous?.code_status || '').toLowerCase();
    const isComplete = ['completed', 'complete', 'shipped', 'success', 'succeeded', 'done'].some(s => status.includes(s));
    const wasComplete = ['completed', 'complete', 'shipped', 'success', 'succeeded', 'done'].some(s => previousStatus.includes(s));
    if (!isComplete || wasComplete) return;

    const key = String(item.queueRowId);
    if (this._notificationSeenAgentCompletions.has(key)) return;
    this._notificationSeenAgentCompletions.add(key);

    const number = item.number || item.promptNumber || item.displayNumber || item.queueRowId;
    const title = item.description || item.title || item.prompt_title || 'Agent completed work';
    this.addNotification({
      type: 'success',
      message: `Agent completed #${number}: ${title}`,
      category: 'agent-completion',
      meta: { queueRowId: key },
    });
  },

  triggerFullReconcile() {
    this._notify('reconcile:full');
    // Calls the function defined in dashboard.html wiring block
    window.performFullDashboardSync();
  },
};

if (typeof window !== 'undefined') {
  window.orbitNotificationStore = _dashState;
  _orbitNotificationBus.subscribe((event) => {
    if (!event || event.kind !== 'toast') return;
    const payload = event.payload || {};
    try {
      _dashState.addNotification({
        type: payload.type,
        message: payload.message,
        category: payload.category || 'toast',
        source: payload.source || 'toast',
        dedupeKey: payload.dedupeKey,
        timestamp: payload.timestamp,
        meta: payload.meta,
      });
    } catch (err) {
      console.warn('[notifications] Failed to mirror toast', err);
    }
  });
}

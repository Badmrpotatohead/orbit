// Mirror the backend's durable Security events into Orbit's existing persistent
// notification center even while another mode is active. No new polling timer.
export function createSecurityNotificationBridge({ fetchImpl, getStore }) {
  let cursor = 0;
  let inflight = null;
  let pending = false;
  async function refresh() {
    if (inflight) { pending = true; return inflight; }
    const store = getStore();
    if (!store?.addNotification) return;
    inflight = (async () => {
      // A reconnect can leave more than one page waiting. Drain the backlog in
      // bounded batches; progress must advance before another page is requested.
      for (let page = 0; page < 5; page += 1) {
        const previousCursor = cursor;
        const response = await fetchImpl(`/api/security/notifications?after=${cursor}`);
        if (!response.ok) return;
        const body = await response.json();
        const items = Array.isArray(body.notifications) ? body.notifications : [];
        for (const item of items) {
          if (!Number.isSafeInteger(item.sequence) || item.sequence <= cursor || item.category !== 'security') continue;
          if (!store.notifications?.items?.some(existing => existing.id === item.id)) store.addNotification(item);
          cursor = item.sequence;
        }
        if (items.length < 100 || cursor === previousCursor) return;
      }
      pending = true;
    })().catch(() => { /* Backlog remains in the backend for the next update/reconnect. */ })
      .finally(() => { inflight = null; if (pending) { pending = false; void refresh(); } });
    return inflight;
  }
  return { refresh };
}

if (typeof window !== 'undefined') {
  const bridge = createSecurityNotificationBridge({ fetchImpl: (...args) => window.fetch(...args), getStore: () => window.orbitNotificationStore });
  window.OrbitSecurityNotifications = bridge;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { void bridge.refresh(); }, { once: true });
  else void bridge.refresh();
}

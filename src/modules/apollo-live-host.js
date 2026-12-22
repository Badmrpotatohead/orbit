/* #8152 — meeting events reveal the existing Apollo window without touching Chat. */
(function (scope) {
  'use strict';
  const validId = value => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
  const terminal = status => ['stopped', 'ended', 'cleared', 'expired'].includes(status);
  function create({ bridge, readStatus, openReview, notify = () => {}, isApollo = false }) {
    let revision = 0, currentId = null, destroyed = false;
    const requested = new Set();
    async function open(payload = {}, automatic = false) {
      if (destroyed || !bridge?.open || !validId(payload.sessionId)) throw new Error('Apollo Live window is unavailable.');
      const expectedRevision = revision;
      const snapshot = await readStatus();
      const session = snapshot?.session;
      if (destroyed || session?.id !== payload.sessionId || !session.assistant
        || (automatic && (revision !== expectedRevision || !session.assistant.enabled || terminal(session.status) || session.status === 'join_failed'))) {
        throw new Error('This meeting is no longer available in Apollo Live.');
      }
      const result = await bridge.open({ sessionId: session.id, focus: !automatic && payload.focus !== false });
      if (result?.ok === false) throw new Error(result.error || 'Apollo Live could not be opened.');
      return { ok: true };
    }
    async function onState(event) {
      if (destroyed || isApollo || event?.pluginId !== 'orbit-apollo-live' || !validId(event.sessionId)) return;
      if (currentId !== event.sessionId || terminal(event.status)) { currentId = event.sessionId; revision += 1; }
      if (!event.requestOpen || requested.has(event.sessionId) || !bridge?.open || terminal(event.status)) return;
      requested.add(event.sessionId);
      try { await open({ sessionId: event.sessionId }, true); }
      catch (error) { if (!destroyed) notify(error.message); }
    }
    const unsubscribe = !isApollo && bridge?.onReview?.(payload => {
      if (!destroyed && validId(payload?.sessionId) && validId(payload?.draftId)) openReview?.({ sessionId: payload.sessionId, draftId: payload.draftId });
    });
    return { open, onState, destroy() { destroyed = true; revision += 1; unsubscribe?.(); } };
  }
  scope.ApolloLiveHostFactory = { create };
  if (!scope.document) return;
  const host = create({
    bridge: scope.orbit?.apolloLive,
    isApollo: scope.location.hash === '#apollo',
    async readStatus() {
      const response = await scope.fetch('/api/plugins/orbit-apollo-live/call-tool', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: 'apollo_live_status', args: {} }), signal: AbortSignal.timeout(10000),
      });
      const data = await response.json();
      if (!response.ok || data.ok === false) throw new Error('Meeting status is unavailable.');
      return Object.prototype.hasOwnProperty.call(data, 'result') ? data.result : data;
    },
    openReview: payload => scope.apolloLiveOpenReview?.(payload),
    notify: message => scope.showToast?.(message, 'warning'),
  });
  scope.ApolloLiveHost = host;
  scope.addEventListener('pagehide', () => host.destroy(), { once: true });
})(globalThis);

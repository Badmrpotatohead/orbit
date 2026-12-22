import { useEffect } from 'react';

// Pipeline-relevant SSE event types. The server publishes many more event types
// over /events/stream (codex-event, gemini-event, deploy, ...); mobile surfaces
// queue mutations plus output chunks needed by the Pipeline running-detail tail
// view. prompt-started is included for forward-compat; the desktop dashboard
// listens for it even though the server does not emit it yet.
const PIPELINE_EVENT_TYPES = new Set<string>([
  'output',
  'queue:changed',
  'queue:approval',
  'queue:completed',
  'queue:needs_input',
  'queue-updated',
  'prompt-started',
  'prompt-completed',
  'prompt-failed',
  'config-updated',
]);

export const SSE_EVENT = 'orbit:sse';

// Real-time transport for the mobile app. Opens a Server-Sent Events stream to
// /events/stream (the same sequenced feed the desktop dashboard consumes) and
// re-broadcasts pipeline-relevant typed events as a window 'orbit:sse'
// CustomEvent. Replaces the legacy WebSocket transport.
export function useEventStream(token: string | null): void {
  useEffect(() => {
    if (!token) return;

    let destroyed = false;
    let es: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (destroyed) return;
      // EventSource cannot set an Authorization header, so the token rides as a
      // query param — the multi-token middleware accepts ?token= for SSE.
      const url = `${window.location.origin}/events/stream?token=${encodeURIComponent(token)}`;
      es = new EventSource(url);

      es.onmessage = (e: MessageEvent) => {
        let data: { type?: string } | null = null;
        try {
          data = JSON.parse(e.data);
        } catch {
          return; // keepalive padding / non-JSON frame
        }
        if (!data || typeof data.type !== 'string') return;
        if (!PIPELINE_EVENT_TYPES.has(data.type)) return;
        window.dispatchEvent(new CustomEvent(SSE_EVENT, { detail: data }));
      };

      es.onerror = () => {
        // EventSource auto-reconnects while in CONNECTING. Only intervene once it
        // has given up entirely (CLOSED) — then drive a manual fixed backoff.
        if (es && es.readyState === EventSource.CLOSED) {
          try { es.close(); } catch { /* already closed */ }
          es = null;
          if (!destroyed && !reconnectTimer) {
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              connect();
            }, 5000);
          }
        }
      };
    };

    connect();

    return () => {
      destroyed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (es) {
        es.onmessage = null;
        es.onerror = null;
        es.close();
      }
    };
  }, [token]);
}

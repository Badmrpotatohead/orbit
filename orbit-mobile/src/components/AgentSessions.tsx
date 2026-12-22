import { mobileCredential } from '../services/accountSession';
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { api, type MobileAgentChoice, type MobileAgentSessionSummary } from '../services/api';
import {
  agentSessionConversationModel,
  type ConversationItem,
  type ConversationState,
} from '../lib/agentSessionConversation';
import { orbitTokens } from './mobile/tokens';

const model = agentSessionConversationModel();

type LeaseState = {
  hasLease: boolean;
  holder: { kind: 'desktop' | 'mobile'; label: string } | null;
  readOnly: boolean;
};

function socketUrl(sessionId: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams({ session: sessionId });
  const token = mobileCredential();
  if (token) params.set('token', token);
  return `${protocol}//${window.location.host}/api/mobile/agent-sessions/attach?${params}`;
}

function cardStyle(border: string = orbitTokens.border): CSSProperties {
  return {
    border: `1px solid ${border}`,
    borderRadius: 14,
    background: orbitTokens.surface,
    padding: 13,
    color: orbitTokens.textHi,
    overflowWrap: 'anywhere',
  };
}

function AgentSessionMark({ size = 16 }: { size?: number }) {
  return <span aria-hidden="true" style={{ width: size, height: size, borderRadius: 999, flexShrink: 0, background: 'radial-gradient(circle at 32% 30%, #dbeafe 0%, #64748b 60%, #334155 100%)' }} />;
}

function ConversationCard({ item, refresh, answer, canWrite, openSession }: {
  item: ConversationItem;
  refresh: () => void;
  answer: (requestId: string, decision: 'allow' | 'deny') => void;
  canWrite: boolean;
  openSession: (sessionId: string) => void;
}) {
  if (item.kind === 'separator') {
    return <div style={{ color: orbitTokens.textMuted, textAlign: 'center', fontSize: 11 }}>Session ended</div>;
  }
  if (item.kind === 'user') {
    return <div style={{ ...cardStyle(orbitTokens.amberLine), marginLeft: 32, background: orbitTokens.amberDim }}>
      {item.handoffMarker ? <button type="button" onClick={() => item.linkSessionId && openSession(item.linkSessionId)} style={{ display: 'block', border: 0, padding: 0, marginBottom: 7, background: 'transparent', color: orbitTokens.amber, fontSize: 11, fontWeight: 700, textAlign: 'left' }}>{item.handoffMarker || 'Sent by Orbit from the previous session'} · {item.linkLabel || 'previous session'}</button> : null}
      {item.text}
      {item.delivery === 'uncertain' ? <div style={{ marginTop: 6, fontSize: 11 }}>Delivery unconfirmed — this message will not be resent.</div> : null}
    </div>;
  }
  if (item.kind === 'prose') {
    return <div style={{ ...cardStyle(), whiteSpace: 'pre-wrap', lineHeight: 1.55 }}>{item.text}</div>;
  }
  if (item.kind === 'notice') {
    return (
      <div style={{ ...cardStyle(item.tone === 'danger' ? '#b91c1c' : orbitTokens.amberLine), fontSize: 12 }}>
        <strong>{item.text}</strong>{item.linkSessionId ? <button type="button" onClick={() => openSession(item.linkSessionId!)} style={{ display: 'block', border: 0, padding: 0, marginTop: 6, background: 'transparent', color: orbitTokens.amber, fontWeight: 700 }}>{item.linkLabel || 'Open linked session'}</button> : null}{item.detail ? <div style={{ marginTop: 5, color: orbitTokens.textMuted }}>{item.detail}</div> : null}
      </div>
    );
  }
  if (item.kind === 'tool') {
    const status = model.toolCardStatus(item);
    return (
      <button
        type="button"
        onClick={() => { item.expanded = !item.expanded; refresh(); }}
        style={{ ...cardStyle(), display: 'block', width: '100%', textAlign: 'left', fontFamily: orbitTokens.sans }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
          <strong>{model.toolCardLabel(item)}</strong>
          <span style={{ color: orbitTokens.textMuted, fontSize: 11 }}>{status}</span>
        </div>
        {model.toolCardMeta(item) ? <div style={{ color: orbitTokens.textMuted, fontSize: 11, marginTop: 4 }}>{model.toolCardMeta(item)}</div> : null}
        {item.expanded ? <pre style={{ whiteSpace: 'pre-wrap', fontSize: 11, margin: '10px 0 0', color: orbitTokens.text }}>{model.toolRawText(item)}</pre> : null}
      </button>
    );
  }
  if (item.kind === 'ask' && item.ask) {
    const pending = item.status === 'pending';
    return (
      <div style={cardStyle(orbitTokens.amber)}>
        <div style={{ fontSize: 11, color: orbitTokens.amber, fontWeight: 700, textTransform: 'uppercase' }}>Permission requested</div>
        <strong style={{ display: 'block', marginTop: 5 }}>{item.ask.displayName || item.ask.toolName || 'Agent action'}</strong>
        {item.ask.preview ? <div style={{ marginTop: 7, whiteSpace: 'pre-wrap', fontSize: 12 }}>{item.ask.preview}</div> : null}
        {item.ask.input != null ? <pre style={{ whiteSpace: 'pre-wrap', fontSize: 11 }}>{JSON.stringify(item.ask.input, null, 2)}</pre> : null}
        {pending ? (
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            <button type="button" disabled={!canWrite} onClick={() => answer(item.ask!.requestId, 'allow')} style={{ flex: 1, border: 0, borderRadius: 9, padding: 10, background: orbitTokens.amber, color: '#fff', fontWeight: 700 }}>Allow</button>
            <button type="button" disabled={!canWrite} onClick={() => answer(item.ask!.requestId, 'deny')} style={{ flex: 1, border: `1px solid ${orbitTokens.border}`, borderRadius: 9, padding: 10, background: orbitTokens.bgRaised, color: orbitTokens.textHi, fontWeight: 700 }}>No</button>
          </div>
        ) : <div style={{ marginTop: 9, color: orbitTokens.textMuted, fontSize: 12 }}>Answered: {item.status}{item.undelivered ? ' — the agent may not have received it' : ''}</div>}
      </div>
    );
  }
  return null;
}

export default function AgentSessions({ initialSessionId = null, onBack, onNewSession }: { initialSessionId?: string | null; onBack?: () => void; onNewSession?: () => void }) {
  const [sessions, setSessions] = useState<MobileAgentSessionSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(initialSessionId);
  const [conversation, setConversation] = useState<ConversationState>(() => model.createConversation());
  const conversationRef = useRef(conversation);
  const socketRef = useRef<WebSocket | null>(null);
  const [lease, setLease] = useState<LeaseState>({ hasLease: false, holder: null, readOnly: false });
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [handoffModalOpen, setHandoffModalOpen] = useState(false);
  const [handoffDismissed, setHandoffDismissed] = useState(false);
  const [handoffAgents, setHandoffAgents] = useState<MobileAgentChoice[]>([]);
  const [handoffAgentId, setHandoffAgentId] = useState('');
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);

  const refreshConversation = useCallback(() => {
    setConversation({ ...conversationRef.current, items: [...conversationRef.current.items] });
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      const result = await api.getMobileAgentSessions();
      setSessions(result.sessions);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load Agent Sessions.');
    }
  }, []);

  useEffect(() => { void refreshSessions(); }, [refreshSessions]);
  useEffect(() => { if (initialSessionId) setSelectedId(initialSessionId); }, [initialSessionId]);
  useEffect(() => {
    setHandoffDismissed(false);
    setHandoffModalOpen(false);
    setHandoffError(null);
  }, [selectedId]);
  useEffect(() => {
    const pct = conversation.context?.pct;
    if (!handoffDismissed && typeof pct === 'number' && pct >= 0.7) setHandoffModalOpen(true);
  }, [conversation.context?.pct, handoffDismissed]);
  useEffect(() => {
    if (!handoffModalOpen) return;
    void api.getMobileAgentChoices().then(result => {
      const available = result.agents.filter(agent => agent.launchable !== false);
      setHandoffAgents(available);
      setHandoffAgentId(current => current || available[0]?.runnerId || '');
    }).catch(cause => setHandoffError(cause instanceof Error ? cause.message : 'Could not load agent choices.'));
  }, [handoffModalOpen]);

  useEffect(() => {
    socketRef.current?.close();
    setConnected(false);
    setLease({ hasLease: false, holder: null, readOnly: false });
    const nextConversation = model.createConversation();
    conversationRef.current = nextConversation;
    setConversation(nextConversation);
    if (!selectedId) return;

    const socket = new WebSocket(socketUrl(selectedId));
    socketRef.current = socket;
    socket.onopen = () => { if (socketRef.current === socket) setConnected(true); };
    socket.onmessage = (event) => {
      if (socketRef.current !== socket) return;
      let frame: Record<string, unknown>;
      try { frame = JSON.parse(String(event.data)) as Record<string, unknown>; } catch { return; }
      if (frame.type === 'node-unreachable' || frame.type === 'owner-runtime-gone') {
        setConnected(false);
        setLease({ hasLease: false, holder: null, readOnly: true });
      }
      if (frame.type === 'lease') {
        setLease({
          hasLease: frame.hasLease === true,
          holder: frame.holder as LeaseState['holder'],
          readOnly: frame.readOnly === true,
        });
      }
      if (frame.type === 'attached') {
        setConnected(true);
        setLease(current => ({ ...current, hasLease: frame.stale !== true && frame.hasLease === true }));
      }
      if (frame.type === 'handoff-trigger') setHandoffModalOpen(true);
      if (frame.type === 'error') setError(String(frame.reason || 'Could not attach to this Session.'));
      const outcome = model.reduceFrame(conversationRef.current, frame);
      // #7062 — a refused send gives the operator their words back. The phone clears the
      // draft optimistically because the wire has no positive acknowledgement for a
      // message; a refusal is the only thing that ever comes back, so it must refill.
      if (frame.type === 'message-refused' && outcome.restoreText) {
        setDraft(current => (current.trim() ? outcome.restoreText + '\n\n' + current : outcome.restoreText) as string);
      }
      refreshConversation();
    };
    socket.onerror = () => { if (socketRef.current === socket) setError('The Session connection could not be opened.'); };
    socket.onclose = () => {
      if (socketRef.current !== socket) return;
      setConnected(false); setLease({ hasLease: false, holder: null, readOnly: true });
      model.reduceFrame(conversationRef.current, { type: 'node-unreachable' });
      refreshConversation();
    };
    return () => { socket.close(); if (socketRef.current === socket) socketRef.current = null; };
  }, [refreshConversation, selectedId]);

  const send = (frame: Record<string, unknown>) => {
    const socket = socketRef.current;
    if (!connected || !socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(frame));
    return true;
  };

  const answer = (requestId: string, decision: 'allow' | 'deny') => {
    if (!lease.hasLease || !model.settleAsk(conversationRef.current, requestId, decision)) return;
    send({ type: 'permission-answer', requestId, decision });
    refreshConversation();
  };

  const sendMessage = () => {
    const text = draft.trim();
    if (!text || !connected || !lease.hasLease || conversation.ended || conversation.inputBlocked) return;
    if (!send({ type: 'message', text })) return;
    model.appendUserTurn(conversationRef.current, text);
    setDraft('');
    refreshConversation();
  };

  const dismissHandoff = () => {
    setHandoffDismissed(true);
    setHandoffModalOpen(false);
    if (selectedId) void api.dismissMobileAgentSessionHandoff(selectedId).catch(() => {});
  };

  const confirmHandoff = async () => {
    if (!selectedId || handoffBusy) return;
    setHandoffBusy(true);
    setHandoffError(null);
    try {
      const result = await api.handoffMobileAgentSession(selectedId, handoffAgentId ? { agentId: handoffAgentId } : {});
      if (!result.ok || !result.newSessionId) throw new Error(result.reason || result.error || 'The handoff could not be completed.');
      setHandoffModalOpen(false);
      setHandoffDismissed(true);
      await refreshSessions();
      setSelectedId(result.newSessionId);
    } catch (cause) {
      setHandoffError(cause instanceof Error ? cause.message : 'The handoff could not be completed.');
    } finally {
      setHandoffBusy(false);
    }
  };

  const selected = sessions.find(session => session.sessionId === selectedId) || null;
  if (!selected) {
    return (
      <div style={{ height: '100%', overflow: 'auto', padding: 16, fontFamily: orbitTokens.sans }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div><h2 style={{ margin: 0, color: orbitTokens.textHi }}>Agent Sessions</h2><p style={{ margin: '5px 0 0', color: orbitTokens.textMuted, fontSize: 12 }}>Conversation Sessions running on your desktop.</p></div>
          <button type="button" onClick={() => void refreshSessions()} style={{ border: `1px solid ${orbitTokens.border}`, borderRadius: 9, background: orbitTokens.surface, padding: '8px 11px' }}>Refresh</button>
        </div>
        <div style={{ marginTop: 14, display: 'grid', gap: 10 }}>
          {sessions.length === 0 ? <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: orbitTokens.textMuted, fontSize: 12 }}><span>No sessions running.</span>{onNewSession ? <button type="button" onClick={onNewSession} style={emptyLinkStyle}>New session</button> : null}</div> : sessions.map(session => (
            <button key={session.sessionId} type="button" disabled={!session.conversationAvailable} onClick={() => setSelectedId(session.sessionId)} style={{ ...cardStyle(), textAlign: 'left', opacity: session.conversationAvailable ? 1 : 0.55 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><AgentSessionMark /><strong>{session.projectName || session.projectId}</strong></div>
              <div style={{ color: orbitTokens.textMuted, fontSize: 12, marginTop: 4 }}>{session.agentLabel} · {session.nodeLabel || 'This machine'} · {session.conversationAvailable ? 'Conversation' : 'Raw terminal unavailable on phone'}</div>
              <div style={{ color: orbitTokens.textMuted, fontSize: 11, marginTop: 4 }}>{session.leaseHolder === 'desktop' ? 'Desktop has control' : session.leaseHolder === 'mobile' ? 'Phone has control' : 'No current controller'}</div>
            </button>
          ))}
        </div>
        {error ? <div style={{ color: '#b91c1c', marginTop: 12 }}>{error}</div> : null}
      </div>
    );
  }

  const holderCopy = conversation.linkState === 'runtime-gone'
    ? 'The owner no longer has this Session runtime. Start a new Session to continue.'
    : conversation.linkState === 'unreachable'
      ? 'Owner unreachable — the agent may still be running. Input delivery is unconfirmed.'
      : lease.hasLease ? 'This phone has control.' : lease.holder?.kind === 'desktop' ? 'Desktop has control. This phone is read-only.' : lease.holder ? `${lease.holder.label} has control.` : 'No viewer has control.';
  const inputDisabled = !lease.hasLease || !connected || conversation.ended || Boolean(conversation.inputBlocked);

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', fontFamily: orbitTokens.sans }}>
      <div style={{ padding: '10px 12px', borderBottom: `1px solid ${orbitTokens.border}`, background: orbitTokens.bgRaised }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button type="button" aria-label={onBack ? 'Back to Apollo' : 'Back to Agent Sessions'} onClick={() => onBack ? onBack() : setSelectedId(null)} style={{ border: 0, background: 'transparent', fontSize: 22 }}>‹</button>
          <div style={{ flex: 1, minWidth: 0 }}><div style={{ display: 'flex', alignItems: 'center', gap: 7 }}><AgentSessionMark /><strong>{selected.agentLabel}</strong></div><div style={{ color: orbitTokens.textMuted, fontSize: 11, marginTop: 2 }}>{selected.nodeLabel || 'This machine'} · {selected.projectName || selected.projectId}</div>{conversation.continuation ? <button type="button" onClick={() => setSelectedId(conversation.continuation!.sessionId)} style={{ border: 0, padding: 0, marginTop: 4, background: 'transparent', color: orbitTokens.amber, fontSize: 11, fontWeight: 700 }}>Continued from {conversation.continuation.title}</button> : null}</div>
          <button type="button" onClick={() => send({ type: lease.hasLease ? 'release-lease' : 'take-lease' })} style={{ border: `1px solid ${orbitTokens.amberLine}`, borderRadius: 9, background: orbitTokens.surface, padding: '8px 10px', color: orbitTokens.amber, fontWeight: 700 }}>{lease.hasLease ? 'Release' : 'Take control'}</button>
        </div>
        {conversation.context?.pct != null ? <div aria-label={`Context ${Math.round(conversation.context.pct * 100)}%`} style={{ height: 5, marginTop: 8, borderRadius: 4, background: orbitTokens.border, overflow: 'hidden' }}><div style={{ width: `${Math.round(Math.max(0, Math.min(1, conversation.context.pct)) * 100)}%`, height: '100%', background: orbitTokens.amber }} /></div> : null}
        <div role="status" style={{ color: lease.readOnly ? orbitTokens.amber : orbitTokens.textMuted, fontSize: 11, marginTop: 7 }}>{holderCopy}</div>
      </div>

      <div style={{ flex: 1, overflow: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
        {conversation.items.length === 0 ? <div style={{ color: orbitTokens.textMuted, textAlign: 'center', marginTop: 30 }}>Waiting for the conversation…</div> : conversation.items.map(item => <ConversationCard key={item.id} item={item} refresh={refreshConversation} answer={answer} canWrite={lease.hasLease} openSession={setSelectedId} />)}
      </div>

      <div style={{ padding: 10, borderTop: `1px solid ${orbitTokens.border}`, background: orbitTokens.bgRaised }}>
        <textarea aria-label="Message to the agent" value={draft} disabled={inputDisabled} onChange={event => setDraft(event.target.value)} placeholder={lease.hasLease ? 'Reply to the agent…' : holderCopy} rows={2} style={{ width: '100%', resize: 'none', boxSizing: 'border-box', border: `1px solid ${orbitTokens.border}`, borderRadius: 10, padding: 10, background: orbitTokens.surface, color: orbitTokens.textHi }} />
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <button type="button" disabled={inputDisabled} onClick={() => send({ type: 'interrupt' })} style={{ border: `1px solid ${orbitTokens.border}`, borderRadius: 9, background: orbitTokens.surface, padding: '9px 12px' }}>Stop</button>
          <button type="button" disabled={inputDisabled || !draft.trim()} onClick={sendMessage} style={{ flex: 1, border: 0, borderRadius: 9, background: orbitTokens.amber, color: '#fff', fontWeight: 700 }}>Send</button>
        </div>
        <div style={{ color: orbitTokens.textMuted, fontSize: 10, marginTop: 6 }}>[UNVERIFIED] Orbit can send Stop; the agent may not confirm it stopped.</div>
      </div>

      {handoffModalOpen ? <div role="dialog" aria-modal="true" aria-label="Hand off Agent Session" style={{ position: 'fixed', inset: 0, display: 'grid', placeItems: 'center', padding: 18, background: 'rgba(15, 23, 42, 0.48)', zIndex: 20 }}>
        <div style={{ ...cardStyle(orbitTokens.amberLine), width: 'min(100%, 390px)', background: orbitTokens.bgRaised }}>
          <strong style={{ fontSize: 17 }}>Continue in a new Session?</strong>
          <p style={{ color: orbitTokens.textMuted, lineHeight: 1.45, fontSize: 12 }}>Orbit will ask the current agent to write its handoff file, then start the selected agent with a pointer to that file.</p>
          <label style={{ display: 'block', color: orbitTokens.textMuted, fontSize: 11, marginBottom: 5 }} htmlFor="mobile-handoff-agent">Agent</label>
          <select id="mobile-handoff-agent" value={handoffAgentId} onChange={event => setHandoffAgentId(event.target.value)} style={{ width: '100%', boxSizing: 'border-box', padding: 9, borderRadius: 9, border: `1px solid ${orbitTokens.border}`, background: orbitTokens.surface, color: orbitTokens.textHi }}>
            {handoffAgents.length ? handoffAgents.map(agent => <option key={agent.runnerId} value={agent.runnerId}>{agent.label}</option>) : <option value="">Current agent</option>}
          </select>
          {handoffError ? <div style={{ color: '#b91c1c', marginTop: 9, fontSize: 12 }}>{handoffError}</div> : null}
          <div style={{ display: 'flex', gap: 8, marginTop: 15 }}>
            <button type="button" onClick={dismissHandoff} disabled={handoffBusy} style={{ flex: 1, border: `1px solid ${orbitTokens.border}`, borderRadius: 9, padding: 10, background: orbitTokens.surface, color: orbitTokens.textHi }}>Not now</button>
            <button type="button" onClick={() => void confirmHandoff()} disabled={handoffBusy} style={{ flex: 1, border: 0, borderRadius: 9, padding: 10, background: orbitTokens.amber, color: '#fff', fontWeight: 700 }}>{handoffBusy ? 'Handing off…' : 'Hand off'}</button>
          </div>
        </div>
      </div> : null}
    </div>
  );
}

const emptyLinkStyle = { border: 0, padding: 0, background: 'transparent', color: orbitTokens.amber, font: `600 12px ${orbitTokens.sans}`, textDecoration: 'underline', cursor: 'pointer' };

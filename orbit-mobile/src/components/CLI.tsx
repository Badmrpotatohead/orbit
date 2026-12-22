import { mobileCredential } from '../services/accountSession';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { api, type QueueEntry } from '../services/api';
import { SSE_EVENT } from '../hooks/useEventStream';
import { Icon } from './mobile/Icon';
import { orbitTokens } from './mobile/tokens';

let _ws: WebSocket | null = null;
let _wsType: 'shell' | 'agent' = 'shell';
let _agentSessionId: string | null = null;
let _termInstance: import('@xterm/xterm').Terminal | null = null;
let _fitAddon: import('@xterm/addon-fit').FitAddon | null = null;

type ConnectionKind = 'shell' | 'agent';
type BannerKind = 'connecting' | 'error' | 'exit' | 'reconnect';

interface RunningEntry extends QueueEntry {
  sessionId?: string;
  description?: string;
  slug?: string;
  promptNumber?: number | string;
  queueRowId?: number | string;
}

interface LastSessionsMapItem {
  sessionId?: string;
  activeSessionId?: string | null;
  ts?: number;
  kind?: ConnectionKind;
  promptNumber?: string | number;
  description?: string;
  project?: string;
}

const LAST_SESSIONS_STORAGE_KEY = 'orbit_cli_last_sessions';
const MOBILE_SESSION_KEY = 'orbit-mobile:cli';
const LAST_SESSIONS_MAX = 50;

declare global {
  interface Window {
    __orbitCliCanLeave?: () => boolean;
  }
}

function getToken(): string | null {
  return mobileCredential();
}

function getWsBase(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}`;
}

function buildShellWsUrl(): string {
  const params = new URLSearchParams();
  const token = getToken();
  if (token) params.set('token', token);
  const qs = params.toString();
  return `${getWsBase()}/terminal${qs ? `?${qs}` : ''}`;
}

function buildAgentWsUrl(sessionId: string): string {
  const params = new URLSearchParams();
  const token = getToken();
  if (sessionId) params.set('session', sessionId);
  if (token) params.set('token', token);
  return `${getWsBase()}/agent/terminal?${params.toString()}`;
}

function isIOS(): boolean {
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function projectColor(project: string | undefined): string {
  if (!project) return '#6B7280';
  let hash = 0;
  for (let i = 0; i < project.length; i += 1) hash = ((hash << 5) - hash) + project.charCodeAt(i);
  const colors = ['#0EA5E9', '#8B5CF6', '#F59E0B', '#10B981', '#EF4444', '#EC4899', '#6366F1'];
  return colors[Math.abs(hash) % colors.length];
}

function readLastSession(): LastSessionsMapItem | null {
  try {
    const map = JSON.parse(localStorage.getItem(LAST_SESSIONS_STORAGE_KEY) || '{}') as Record<string, LastSessionsMapItem>;
    const item = map[MOBILE_SESSION_KEY];
    const sessionId = item?.activeSessionId || item?.sessionId;
    return sessionId ? { ...item, sessionId } : null;
  } catch {
    return null;
  }
}

function rememberLastSession(item: LastSessionsMapItem): void {
  const sessionId = item.activeSessionId || item.sessionId;
  if (!sessionId) return;
  try {
    const map = JSON.parse(localStorage.getItem(LAST_SESSIONS_STORAGE_KEY) || '{}') as Record<string, LastSessionsMapItem>;
    map[MOBILE_SESSION_KEY] = { ...item, sessionId, activeSessionId: sessionId, ts: Date.now() };
    const entries = Object.entries(map).sort((a, b) => (a[1].ts || 0) - (b[1].ts || 0));
    if (entries.length > LAST_SESSIONS_MAX) {
      entries.slice(0, entries.length - LAST_SESSIONS_MAX).forEach(([key]) => { delete map[key]; });
    }
    localStorage.setItem(LAST_SESSIONS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Best effort only; the terminal should still work without persistence.
  }
}

function sessionIdFor(entry: RunningEntry): string | null {
  if (entry.sessionId) return String(entry.sessionId);
  const id = String(entry.id || '');
  return id.startsWith('running-') ? id.slice(8) : `${entry.project}--q${id}`;
}

function promptNumberFor(entry: RunningEntry): string | number {
  return entry.promptNumber || entry.number || entry.queueRowId || entry.id;
}

function descriptionFor(entry: RunningEntry): string {
  return entry.description || entry.title || entry.prompt?.split('\n')[0] || 'Running agent';
}

function getTerminalSingleton(): { terminal: Terminal; fitAddon: FitAddon; created: boolean } {
  if (_termInstance && _fitAddon) {
    return { terminal: _termInstance, fitAddon: _fitAddon, created: false };
  }

  const terminal = new Terminal({
    cursorBlink: true,
    convertEol: true,
    fontFamily: 'var(--ob-mono, "Geist Mono", Consolas, monospace)',
    fontSize: 12,
    lineHeight: 1.35,
    theme: {
      background: '#1B1C19',
      foreground: '#E2D7BD',
      cursor: '#ffb77d',
      selectionBackground: '#3A8758',
    },
  });
  const fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);
  _termInstance = terminal;
  _fitAddon = fitAddon;
  return { terminal, fitAddon, created: true };
}

function attachTerminalToHost(terminal: Terminal, host: HTMLDivElement | null): void {
  if (!host) return;
  const element = terminal.element;
  if (element) {
    if (element.parentElement !== host) host.appendChild(element);
    return;
  }
  terminal.open(host);
}

function detachTerminalFromHost(terminal: Terminal | null, host: HTMLDivElement | null): void {
  const element = terminal?.element;
  if (element && host && element.parentElement === host) host.removeChild(element);
}

export default function CLI() {
  const termHostRef = useRef<HTMLDivElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const connectionKindRef = useRef<ConnectionKind>('shell');
  const intentionalCloseRef = useRef(false);
  const mountedRef = useRef(true);
  const connectRef = useRef<(kind: ConnectionKind, sessionId?: string, entry?: RunningEntry | null) => void>(() => {});

  const [banner, setBanner] = useState<{ kind: BannerKind; message: string; action?: string } | null>({
    kind: 'connecting',
    message: 'Connecting...',
  });
  const [attachedEntry, setAttachedEntry] = useState<RunningEntry | null>(null);
  const [runningEntries, setRunningEntries] = useState<RunningEntry[]>([]);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [terminalEpoch, setTerminalEpoch] = useState(0);
  const [tapOverlay, setTapOverlay] = useState(() => isIOS());
  const [toast, setToast] = useState<string | null>(null);

  const connectedShellLive = useCallback(() => {
    const ws = _ws;
    return _wsType === 'shell' && !!ws && ws.readyState < WebSocket.CLOSING;
  }, []);

  const confirmShellClose = useCallback(() => {
    if (!connectedShellLive()) return true;
    return window.confirm('Closing will end this shell session. Continue?');
  }, [connectedShellLive]);

  const sendFrame = useCallback((frame: unknown) => {
    const ws = _ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try { ws.send(JSON.stringify(frame)); } catch { /* noop */ }
  }, []);

  const fitAndResize = useCallback(() => {
    const terminal = terminalRef.current;
    const host = termHostRef.current;
    if (!terminal || !host) return;
    const fitAndSendWhenLaidOut = (attemptsRemaining: number) => {
      if (host.clientWidth <= 0 || host.clientHeight <= 0) {
        if (attemptsRemaining > 0) requestAnimationFrame(() => fitAndSendWhenLaidOut(attemptsRemaining - 1));
        return;
      }
      try {
        fitAddonRef.current?.fit();
        sendFrame({ type: 'resize', data: { cols: terminal.cols, rows: terminal.rows } });
      } catch {
        // Resize failures are transient while layout is settling.
        if (attemptsRemaining > 0) requestAnimationFrame(() => fitAndSendWhenLaidOut(attemptsRemaining - 1));
      }
    };
    // The first rAF can still run before the PWA pane transition has measured.
    // Keep trying briefly; ResizeObserver supplies later changes as well.
    requestAnimationFrame(() => fitAndSendWhenLaidOut(8));
  }, [sendFrame]);

  const ensureTerminal = useCallback(() => {
    const { terminal, fitAddon, created } = getTerminalSingleton();
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;
    if (created) setTerminalEpoch((value) => value + 1);
    return terminal;
  }, []);

  const openTerminal = useCallback(() => {
    const terminal = ensureTerminal();
    attachTerminalToHost(terminal, termHostRef.current);
    return terminal;
  }, [ensureTerminal]);

  const closeSocket = useCallback((requireConfirm: boolean) => {
    if (requireConfirm && !confirmShellClose()) return false;
    const ws = _ws;
    _ws = null;
    _agentSessionId = null;
    _wsType = 'shell';
    wsRef.current = null;
    connectionKindRef.current = 'shell';
    if (ws) {
      intentionalCloseRef.current = true;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try { ws.close(); } catch { /* noop */ }
    }
    return true;
  }, [confirmShellClose]);

  const closeTerminalSession = useCallback((requireConfirm: boolean) => {
    if (!closeSocket(requireConfirm)) return false;
    if (_termInstance) {
      try { _termInstance.dispose(); } catch { /* noop */ }
    }
    _termInstance = null;
    _fitAddon = null;
    terminalRef.current = null;
    fitAddonRef.current = null;
    setAttachedEntry(null);
    setBanner({ kind: 'exit', message: 'Session closed', action: 'New Shell' });
    return true;
  }, [closeSocket]);

  const attachSocketHandlers = useCallback((ws: WebSocket, kind: ConnectionKind, sessionId?: string, entry?: RunningEntry | null) => {
    ws.onopen = () => {
      // Do not send xterm's construction default here. fitAndResize waits for
      // a real host measurement and sends the fitted terminal dimensions.
      fitAndResize();
      if (!mountedRef.current) return;
      setBanner(null);
      if (kind === 'agent' && sessionId) {
        rememberLastSession({
          sessionId,
          activeSessionId: sessionId,
          kind,
          promptNumber: entry ? promptNumberFor(entry) : undefined,
          description: entry ? descriptionFor(entry) : undefined,
          project: entry?.project || entry?.slug,
        });
      }
    };

    ws.onmessage = (event: MessageEvent) => {
      let msg: { type?: string; data?: string };
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.type === 'data') {
        _termInstance?.write(msg.data || '');
      } else if (msg.type === 'heartbeat') {
        return;
      } else if (msg.type === 'error') {
        if (!mountedRef.current) return;
        setBanner({ kind: 'error', message: msg.data || 'Session not available', action: 'Retry' });
        if (connectionKindRef.current === 'agent') {
          setToast('Agent not PTY-backed — starting fresh shell');
          setTimeout(() => setToast(null), 2800);
          connectRef.current('shell');
        }
      } else if (msg.type === 'exit') {
        if (!mountedRef.current) return;
        setBanner({ kind: 'exit', message: 'Session ended', action: 'New Shell' });
      }
    };

    ws.onerror = () => {
      if (mountedRef.current) setBanner({ kind: 'error', message: 'Connection error', action: 'Reconnect' });
    };
    ws.onclose = () => {
      if (intentionalCloseRef.current || _ws !== ws) return;
      if (!mountedRef.current) return;
      setBanner({ kind: 'reconnect', message: 'Connection lost', action: 'Reconnect' });
    };
  }, [fitAndResize, sendFrame]);

  const connect = useCallback((kind: ConnectionKind, sessionId?: string, entry?: RunningEntry | null) => {
    closeSocket(false);
    openTerminal();
    connectionKindRef.current = kind;
    _wsType = kind;
    _agentSessionId = kind === 'agent' && sessionId ? sessionId : null;
    intentionalCloseRef.current = false;
    setBanner({ kind: 'connecting', message: 'Connecting...' });
    setAttachedEntry(kind === 'agent' ? entry || null : null);

    const url = kind === 'agent' && sessionId ? buildAgentWsUrl(sessionId) : buildShellWsUrl();
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      setBanner({ kind: 'error', message: 'Connection error', action: 'Reconnect' });
      return;
    }
    _ws = ws;
    wsRef.current = ws;
    attachSocketHandlers(ws, kind, sessionId, entry);
  }, [attachSocketHandlers, closeSocket, openTerminal]);

  connectRef.current = connect;

  const refreshRunningEntries = useCallback(async () => {
    try {
      const entries = await api.getQueueAll();
      setRunningEntries(entries.filter((entry) => String(entry.status).toLowerCase() === 'running') as RunningEntry[]);
    } catch {
      setRunningEntries([]);
    }
  }, []);

  useEffect(() => {
    void refreshRunningEntries();
    const onSse = () => { void refreshRunningEntries(); };
    window.addEventListener(SSE_EVENT, onSse);
    return () => window.removeEventListener(SSE_EVENT, onSse);
  }, [refreshRunningEntries]);

  useEffect(() => {
    mountedRef.current = true;
    const terminal = openTerminal();
    const keyDisposable = terminal.onKey(() => setTapOverlay(false));

    if (wrapRef.current && typeof ResizeObserver !== 'undefined') {
      resizeObserverRef.current = new ResizeObserver(fitAndResize);
      resizeObserverRef.current.observe(wrapRef.current);
    }

    if (_ws && _ws.readyState < WebSocket.CLOSING) {
      wsRef.current = _ws;
      connectionKindRef.current = _wsType;
      attachSocketHandlers(_ws, _wsType, _agentSessionId || undefined);
      if (_wsType === 'agent' && _agentSessionId) {
        const remembered = readLastSession();
        setAttachedEntry({
          id: `running-${_agentSessionId}`,
          project: remembered?.project || '',
          prompt: remembered?.description || 'Running agent',
          status: 'running',
          section: 'running',
          sessionId: _agentSessionId,
          promptNumber: remembered?.promptNumber,
          description: remembered?.description,
        });
      } else {
        setAttachedEntry(null);
      }
      setBanner(_ws.readyState === WebSocket.OPEN ? null : { kind: 'connecting', message: 'Connecting...' });
      fitAndResize();
    } else {
      const remembered = readLastSession();
      if (remembered?.sessionId) {
        connect('agent', remembered.sessionId, {
          id: `running-${remembered.sessionId}`,
          project: remembered.project || '',
          prompt: remembered.description || 'Running agent',
          status: 'running',
          section: 'running',
          sessionId: remembered.sessionId,
          promptNumber: remembered.promptNumber,
          description: remembered.description,
        });
      } else {
        connect('shell');
      }
    }

    return () => {
      keyDisposable.dispose();
      resizeObserverRef.current?.disconnect();
      resizeObserverRef.current = null;
      detachTerminalFromHost(terminalRef.current, termHostRef.current);
      terminalRef.current = null;
      fitAddonRef.current = null;
      mountedRef.current = false;
    };
  }, [attachSocketHandlers, connect, fitAndResize, openTerminal]);

  useEffect(() => {
    const disposable = terminalRef.current?.onData((data) => {
      sendFrame({ type: 'input', data });
    });
    return () => disposable?.dispose();
  }, [sendFrame, terminalEpoch]);

  useEffect(() => {
    window.__orbitCliCanLeave = confirmShellClose;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!connectedShellLive()) return;
      event.preventDefault();
      event.returnValue = 'Closing will end this shell session.';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      if (window.__orbitCliCanLeave === confirmShellClose) delete window.__orbitCliCanLeave;
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [confirmShellClose, connectedShellLive]);

  useEffect(() => {
    fitAndResize();
  }, [fitAndResize]);

  const cwdLabel = attachedEntry
    ? `agent/#${promptNumberFor(attachedEntry)}`
    : '~/orbit';
  const tabLabel = attachedEntry ? `Agent #${promptNumberFor(attachedEntry)}` : 'Shell 1';

  const visibleRunningEntries = useMemo(
    () => runningEntries.filter((entry) => !!sessionIdFor(entry)),
    [runningEntries],
  );

  const attachToEntry = (entry: RunningEntry) => {
    const sessionId = sessionIdFor(entry);
    if (!sessionId) return;
    setSheetOpen(false);
    terminalRef.current?.clear();
    connect('agent', sessionId, entry);
    setToast('Attached to agent — shell history cleared');
    setTimeout(() => setToast(null), 2600);
  };

  return (
    <section className="ob-cli-mobile flex h-full min-h-0 flex-col overflow-hidden bg-[#1B1C19] text-[#E2D7BD]">
      <style>{`
        @keyframes ob-pulse {
          0% { transform: scale(1); opacity: 1; }
          70% { transform: scale(1.7); opacity: .35; }
          100% { transform: scale(1); opacity: 1; }
        }
        .ob-cli-mobile .xterm { height: 100%; }
        .ob-cli-mobile .xterm-viewport { background: #1B1C19 !important; }
        .ob-cli-banner {
          flex-shrink: 0;
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 8px 10px;
          font-size: 12px;
          font-weight: 650;
        }
        .ob-cli-banner-connecting { background: #252420; color: #B5A788; }
        .ob-cli-banner-error { background: rgba(178,58,58,0.16); color: #F3B6B6; }
        .ob-cli-banner-exit,
        .ob-cli-banner-reconnect { background: rgba(181,138,46,0.18); color: #F2D391; }
      `}</style>
      <div className="flex items-center gap-1.5 shrink-0 overflow-x-auto px-2 pt-2 bg-[#1B1C19] border-b border-[#0F0F0E]">
        <div className="inline-flex items-center gap-1.5 rounded-t-lg bg-[#252420] px-2.5 py-2 text-[11px] font-semibold text-[#E2D7BD] border-0 border-b-2 border-[#3A8758]">
          <span className="h-1.5 w-1.5 rounded-full bg-[#7BE5A2] shadow-[0_0_0_2px_rgba(123,229,162,0.20)] [animation:ob-pulse_1.6s_ease-out_infinite]" />
          {tabLabel}
          <button
            type="button"
            aria-label="Close shell session"
            className="ml-1 grid h-[18px] w-[18px] place-items-center rounded-full border-0 bg-transparent p-0 text-[#B5A788] hover:bg-[#3a3025] hover:text-[#E2D7BD]"
            onClick={(event) => {
              event.stopPropagation();
              closeTerminalSession(true);
            }}
          >
            <Icon name="x" size={12} />
          </button>
        </div>
        <button
          type="button"
          onClick={() => setSheetOpen(true)}
          className="ml-auto inline-flex h-[29px] items-center gap-1 rounded-lg border border-[#3a3025] bg-[#252420] px-2.5 text-xs font-semibold text-[#E2D7BD]"
        >
          Attach
        </button>
      </div>

      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-[#D9CCB1] bg-[#EDE5D2] px-3 text-[#4A3F30]">
        <div className="min-w-0 truncate font-mono text-[11.5px] font-semibold" title={cwdLabel}>{cwdLabel}</div>
        <span className="ml-auto inline-flex items-center gap-1 rounded-full border border-[#D9CCB1] bg-white px-2 py-1 text-[11px] font-bold text-[#7B4F1E]">
          <Icon name="terminal" size={13} />
          kbd
        </span>
      </div>

      {banner && (
        <div className={`ob-cli-banner ob-cli-banner-${banner.kind}`}>
          {banner.kind === 'connecting' && <span className="h-3 w-3 rounded-full border-2 border-[#E2D7BD]/25 border-t-[#7BE5A2] [animation:spin_.75s_linear_infinite]" />}
          <span>{banner.message}</span>
          {banner.action && (
            <button type="button" onClick={() => connect('shell')} className="ml-auto h-7 rounded-lg border border-white/20 bg-white/10 px-2.5 text-xs font-bold text-inherit">
              {banner.action}
            </button>
          )}
        </div>
      )}

      <div
        ref={wrapRef}
        className="relative min-h-0 flex-1 bg-[#1B1C19]"
        onClick={() => {
          terminalRef.current?.focus();
          setTapOverlay(false);
        }}
      >
        <div ref={termHostRef} className="absolute inset-0 box-border p-2.5" />
        {tapOverlay && (
          <div className="absolute inset-0 z-10" style={{ pointerEvents: 'none' }}>
            <button
              style={{ pointerEvents: 'auto' }}
              onClick={(event) => {
                event.stopPropagation();
                setTapOverlay(false);
                terminalRef.current?.focus();
              }}
            >
              <span>Tap to type</span>
            </button>
          </div>
        )}
      </div>

      {sheetOpen && (
        <div className="fixed inset-0 z-[95000] flex items-end justify-center bg-[rgba(27,20,8,0.45)] p-4" onClick={() => setSheetOpen(false)}>
          <div
            className="w-full max-w-[420px] overflow-auto rounded-t-[18px] rounded-b-xl bg-orbit-surface shadow-2xl"
            style={{ maxHeight: 'calc(var(--orbit-viewport-height, 100dvh) * 0.72)' }}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center gap-2 border-b border-orbit-border p-3.5">
              <Icon name="terminal" size={18} color={orbitTokens.amber} />
              <div className="text-[15px] font-bold text-orbit-text">Attach to running agent</div>
              <button type="button" className="ml-auto grid h-[34px] w-[34px] place-items-center rounded-lg border border-orbit-border bg-transparent text-orbit-text" onClick={() => setSheetOpen(false)} aria-label="Close">
                <Icon name="x" size={18} />
              </button>
            </div>
            {visibleRunningEntries.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 px-5 py-9 text-center text-sm text-orbit-muted">
                <Icon name="terminal" size={24} color={orbitTokens.amber} />
                <div>No agents running</div>
              </div>
            ) : visibleRunningEntries.map((entry) => (
              <button key={entry.id} type="button" className="flex w-full items-center gap-2 border-0 border-b border-orbit-border bg-orbit-bg px-3.5 py-3 text-left" onClick={() => attachToEntry(entry)}>
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: projectColor(entry.project || entry.slug) }} />
                <span className="font-mono text-[11px] font-bold text-orbit-muted">#{promptNumberFor(entry)}</span>
                <span className="min-w-0 flex-1 truncate text-[13px] font-semibold leading-snug text-orbit-text">{descriptionFor(entry)}</span>
                <Icon name="chevron_right" size={16} color={orbitTokens.textMuted} />
              </button>
            ))}
          </div>
        </div>
      )}

      {toast && (
        <div className="fixed left-4 right-4 z-[96000] rounded-xl bg-[#252420] px-4 py-3 text-center text-sm font-semibold text-[#E2D7BD] shadow-xl" style={{ bottom: 'calc(88px + var(--orbit-safe-area-bottom, 0px))' }}>
          {toast}
        </div>
      )}
    </section>
  );
}

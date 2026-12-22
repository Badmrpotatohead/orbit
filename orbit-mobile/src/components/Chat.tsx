import { mobileCredential } from '../services/accountSession';
import { FormEvent, MouseEvent, ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiHttpError, ApolloFolder, ChatMessage, Conversation, Project } from '../services/api';
import { Icon } from './mobile/Icon';
import { apolloMobileTokens as AP } from './mobile/apolloTokens';
import MobileAgentSessionSheet from './MobileAgentSessionSheet';
import { apolloHeaderSubtitle } from '../services/apolloModelLabel.js';

interface CreditEstimate {
  estimate: number;
  balance: number;
}

interface CreditActual {
  cost: number;
  balance: number;
}

interface LowBalance {
  balance: number;
  outOfCredits: boolean;
}

type ContextDepth = 'light' | 'standard' | 'full';
// #8053 - the header names the model the server reported for the last Apollo
// turn (stream `done` event), never a hard-coded name that goes stale.
const APOLLO_LAST_MODEL_KEY = 'orbit.apollo.lastReportedModel';

function readStoredApolloModel(): string | null {
  try {
    const stored = localStorage.getItem(APOLLO_LAST_MODEL_KEY);
    return stored && stored.trim() ? stored.trim() : null;
  } catch {
    return null;
  }
}

const FOLDER_COLOR_PALETTE = [
  '#00897B', '#F59E0B', '#6366F1', '#F43F5E',
  '#10B981', '#F97316', '#8B5CF6', '#0EA5E9',
];

type VoiceGateState = 'checking' | 'ready' | 'insecure' | 'unsupported' | 'no-key' | 'error';

const MAX_RECORDING_MS = 120_000;

const RECORDING_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/ogg;codecs=opus',
  'audio/ogg',
  'audio/wav',
  'audio/mpeg',
];

interface ChatError {
  message: string;
  prompt: string;
}

function readStoredBoolean(key: string, fallback: boolean): boolean {
  const stored = localStorage.getItem(key);
  if (stored === 'true') return true;
  if (stored === 'false') return false;
  return fallback;
}

function readStoredChoice<T extends string>(key: string, fallback: T, allowed: readonly T[]): T {
  const stored = localStorage.getItem(key) as T | null;
  return stored && allowed.includes(stored) ? stored : fallback;
}

function normalizeRole(role: ChatMessage['role']): 'user' | 'assistant' {
  return role === 'user' ? 'user' : 'assistant';
}

function formatTime(value?: string): string {
  if (!value) return 'now';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'now';
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function formatDate(value?: string): string {
  if (!value) return 'today';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'today';
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function extractText(message: ChatMessage): string {
  if (typeof message.content === 'string') return message.content;
  return String(message.content || '');
}

function getSupportedRecordingMime(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
  return RECORDING_MIME_CANDIDATES.find((mimeType) => MediaRecorder.isTypeSupported(mimeType)) || '';
}

function appendMobileToken(url: string): string {
  const token = mobileCredential();
  if (!token) return url;
  try {
    const parsed = new URL(url, window.location.origin);
    if (parsed.origin !== window.location.origin) return url;
    if (!parsed.searchParams.has('token')) parsed.searchParams.set('token', token);
    return parsed.toString();
  } catch {
    return url;
  }
}

function sessionIdFromUrl(url: string): string | null {
  try {
    return new URL(url, window.location.origin).searchParams.get('sessionId');
  } catch {
    return null;
  }
}

function isRecoverableTts(envelope: { ok?: boolean; status?: string; error?: string }): boolean {
  const status = String(envelope.status || envelope.error || '').toLowerCase();
  return envelope.ok === false && status.includes('failed_recoverable')
    || status === 'failed_recoverable';
}

function trimMessagesForContext(messages: ChatMessage[], depth: ContextDepth): ChatMessage[] {
  if (depth === 'full') return messages;
  const limit = depth === 'light' ? 5 : 20;
  return messages.slice(-limit);
}

function formatRelativeTime(value?: string): string {
  if (!value) return 'now';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'now';
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return 'now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return formatDate(value);
}

function VoiceWaveform() {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, height: 18 }}>
      {[8, 14, 18, 12, 16].map((height, index) => (
        <span
          key={`${height}-${index}`}
          style={{
            width: 3,
            height,
            borderRadius: 999,
            background: AP.primary,
            opacity: 0.45 + (index % 3) * 0.18,
          }}
        />
      ))}
    </span>
  );
}

function ApolloOrb({ size = 16 }: { size?: number }) {
  return (
    <span
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        borderRadius: 999,
        flexShrink: 0,
        background: `radial-gradient(circle at 32% 30%, ${AP.glow} 0%, ${AP.primaryContainer} 55%, ${AP.primary} 100%)`,
        boxShadow: '0 0 0 1px rgba(0,0,0,0.06)',
      }}
    />
  );
}

function AgentSessionMark({ size = 12 }: { size?: number }) {
  return <span aria-hidden="true" style={{ width: size, height: size, borderRadius: 999, flexShrink: 0, background: 'radial-gradient(circle at 32% 30%, #dbeafe 0%, #64748b 60%, #334155 100%)' }} />;
}

function ApolloTopBar({
  onMenu,
  onSpeak,
  ttsPlaying,
  canSpeak,
  onHandoff,
  canHandoff,
  reportedModel,
  answerMetadata,
}: {
  onMenu: () => void;
  onSpeak: () => void;
  ttsPlaying: boolean;
  canSpeak: boolean;
  onHandoff: () => void;
  canHandoff: boolean;
  reportedModel: string | null;
  answerMetadata: { covered?: boolean; fallbackFrom?: string | null };
}) {
  return (
    <div
      style={{
        flexShrink: 0,
        padding: '8px 10px 7px',
        background: AP.bg,
        borderBottom: `1px solid ${AP.outlineFaint}`,
        display: 'flex',
        fontFamily: AP.sans,
      }}
    >
      <div style={{ height: 32, display: 'flex', alignItems: 'center', gap: 8, width: '100%', minWidth: 0 }}>
        <button
          type="button"
          aria-label="Open conversations"
          onClick={onMenu}
          style={apolloHeaderIconButtonStyle}
        >
          <Icon name="menu" size={22} />
        </button>

        <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 3, flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
          <ApolloOrb />
          <span style={{ fontSize: 15, fontWeight: 700, color: AP.onSurface, lineHeight: 1 }}>Apollo</span>
          </div>
          <span style={{ fontSize: 10.5, color: AP.onSurfaceMuted, lineHeight: 1.1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{apolloHeaderSubtitle(reportedModel, answerMetadata)}</span>
        </div>

        <button
          type="button"
          aria-label={!canSpeak ? 'Speak last Apollo response unavailable: no Apollo response to speak' : ttsPlaying ? 'Stop Apollo voice' : 'Speak last Apollo response'}
          aria-describedby={!canSpeak ? 'apollo-speak-disabled-reason' : undefined}
          title={!canSpeak ? 'No Apollo response is available to speak' : ttsPlaying ? 'Stop Apollo voice' : 'Speak last Apollo response'}
          disabled={!canSpeak}
          onClick={onSpeak}
          style={{
            ...apolloHeaderIconButtonStyle,
            width: 30,
            height: 30,
            color: ttsPlaying ? AP.primary : AP.onSurfaceVariant,
            animation: ttsPlaying ? 'ob-status-pulse 1.1s ease-in-out infinite' : undefined,
            cursor: canSpeak ? 'pointer' : 'not-allowed',
            opacity: canSpeak ? 1 : 0.4,
          }}
        >
          <Icon name={ttsPlaying ? 'graphic_equalizer' : 'volume_up'} size={18} />
        </button>
        {!canSpeak && (
          <span id="apollo-speak-disabled-reason" className="sr-only">
            The voice button becomes available after Apollo has responded.
          </span>
        )}

        <button
          type="button"
          aria-label="Hand off conversation"
          onClick={onHandoff}
          disabled={!canHandoff}
          title={canHandoff ? 'Continue this conversation in a new chat' : 'Send a message and wait for Apollo to finish before handing off'}
          style={{
            marginLeft: 'auto',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            height: 30,
            padding: '0 10px 0 9px',
            borderRadius: 999,
            background: 'transparent',
            border: `1px solid ${AP.outlineVariant}`,
            color: AP.onSurfaceVariant,
            fontSize: 11,
            fontWeight: 600,
            fontFamily: AP.sans,
            whiteSpace: 'nowrap',
          }}
        >
          <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M3 9 L9 3 M9 3 H4 M9 3 V8" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          Hand off
        </button>
      </div>

      <style>
        {`
          @keyframes ob-status-pulse {
            0% { box-shadow: 0 0 0 0 rgba(141,75,0,0.34); }
            70% { box-shadow: 0 0 0 7px rgba(141,75,0,0); }
            100% { box-shadow: 0 0 0 0 rgba(141,75,0,0); }
          }
        `}
      </style>
    </div>
  );
}

const apolloHeaderIconButtonStyle = {
  width: 30,
  height: 30,
  borderRadius: 8,
  background: 'transparent',
  border: `1px solid transparent`,
  display: 'grid',
  placeItems: 'center',
  cursor: 'pointer',
  color: AP.onSurfaceVariant,
  padding: 0,
} as const;

function DateSep({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        textAlign: 'center',
        fontFamily: AP.sans,
        fontSize: 10,
        fontVariant: 'small-caps',
        letterSpacing: '0.14em',
        fontWeight: 600,
        color: AP.onSurfaceMuted,
        padding: '8px 0 4px',
        marginTop: 4,
      }}
    >
      . {children} .
    </div>
  );
}

function ApolloEdge({ footer }: { footer?: ReactNode }) {
  return (
    <div
      style={{
        position: 'absolute',
        left: 0,
        top: 4,
        bottom: footer ? 28 : 4,
        width: 6,
        display: 'flex',
        flexDirection: 'column',
        filter: 'drop-shadow(0 0 6px rgba(255,183,125,0.50))',
        pointerEvents: 'none',
      }}
    >
      <svg width="6" height="6" viewBox="0 0 6 6" aria-hidden="true">
        <path d="M 6 1 Q 1 1 1 6" stroke={AP.glow} strokeWidth="2" fill="none" strokeLinecap="round" />
      </svg>
      <span style={{ width: 2, flex: 1, background: `linear-gradient(180deg, ${AP.glow} 0%, ${AP.primaryContainer} 100%)`, marginLeft: 2 }} />
      <svg width="6" height="6" viewBox="0 0 6 6" aria-hidden="true">
        <path d="M 1 0 Q 1 5 6 5" stroke={AP.primaryContainer} strokeWidth="2" fill="none" strokeLinecap="round" />
      </svg>
    </div>
  );
}

function ApolloMsg({ children, footer }: { children: ReactNode; footer?: ReactNode }) {
  return (
    <div style={{ position: 'relative', paddingLeft: 4 }}>
      <ApolloEdge footer={footer} />
      <div
        style={{
          background: AP.msgBg,
          borderRadius: 12,
          padding: '10px 14px 10px 18px',
          fontFamily: AP.sans,
          fontSize: 13.5,
          lineHeight: 1.5,
          color: AP.onSurface,
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
        }}
      >
        {children}
      </div>
      {footer}
    </div>
  );
}

function UserMsg({ children }: { children: ReactNode }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
      <div
        style={{
          background: AP.surfaceHigh,
          color: AP.onSurface,
          padding: '10px 14px',
          borderRadius: '20px 20px 6px 20px',
          maxWidth: '82%',
          fontSize: 13.5,
          lineHeight: 1.45,
          fontFamily: AP.sans,
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
        }}
      >
        {children}
      </div>
    </div>
  );
}

function ResolvedChip({ kind = 'ok', children }: { kind?: 'ok' | 'error'; children: ReactNode }) {
  const color = kind === 'ok' ? AP.outline : AP.error;
  return (
    <div
      style={{
        marginTop: 2,
        marginLeft: 18,
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        fontFamily: AP.mono,
        fontSize: 11,
        color,
        lineHeight: 1.4,
        letterSpacing: '0.005em',
      }}
    >
      <svg width="11" height="11" viewBox="0 0 11 11" aria-hidden="true">
        {kind === 'ok'
          ? <path d="M2 6 L4.5 8.5 L9 3" stroke="currentColor" strokeWidth="2.4" fill="none" strokeLinecap="round" strokeLinejoin="round" />
          : <path d="M2.5 2.5 L8.5 8.5 M8.5 2.5 L2.5 8.5" stroke="currentColor" strokeWidth="2.4" fill="none" strokeLinecap="round" />}
      </svg>
      {children}
    </div>
  );
}

function ApolloThinking() {
  return (
    <ApolloMsg>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', color: AP.onSurfaceVariant, fontStyle: 'italic' }}>
        Apollo is thinking
        <span style={{ display: 'inline-flex', gap: 4 }}>
          {[0, 1, 2].map((i) => (
            <span key={i} style={{ width: 5, height: 5, borderRadius: 999, background: AP.primary, opacity: 0.35 + i * 0.25 }} />
          ))}
        </span>
      </div>
    </ApolloMsg>
  );
}

function ConversationDrawer({
  open,
  conversations,
  folders,
  activeId,
  loading,
  foldersLoading,
  foldersUnavailable,
  notice,
  onClose,
  onOpen,
  onToggleStar,
  onDelete,
  onRename,
  onMoveSoon,
  onOpenSettings,
  onCreateFolder,
  onPatchFolder,
  onDeleteFolder,
  agentSessions,
  onOpenSession,
  onNewAgentSession,
  onNewApolloThread,
}: {
  open: boolean;
  conversations: Conversation[];
  folders: ApolloFolder[];
  activeId: string | null;
  loading: boolean;
  foldersLoading: boolean;
  foldersUnavailable: boolean;
  notice: string | null;
  onClose: () => void;
  onOpen: (id: string) => void;
  onToggleStar: (id: string) => void;
  onDelete: (id: string) => void;
  onRename: (id: string) => void;
  onMoveSoon: () => void;
  onOpenSettings: () => void;
  onCreateFolder: (name: string, color: string) => Promise<void>;
  onPatchFolder: (id: string, patch: { name?: string; color?: string }) => Promise<void>;
  onDeleteFolder: (id: string) => Promise<void>;
  agentSessions: import('../services/api').MobileAgentSessionSummary[];
  onOpenSession: (sessionId: string) => void;
  onNewAgentSession: () => void;
  onNewApolloThread: (name?: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [apolloName, setApolloName] = useState('');
  const [apolloHistoryExpanded, setApolloHistoryExpanded] = useState(false);
  const [surfaceTab, setSurfaceTab] = useState<'apollo' | 'sessions'>(() => {
    try { return localStorage.getItem('orbit-mobile-apollo-surface-tab') === 'sessions' ? 'sessions' : 'apollo'; } catch { return 'apollo'; }
  });
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem('orbit-mobile-apollo-folder-open') || '{}');
    } catch {
      return {};
    }
  });
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [folderEditor, setFolderEditor] = useState<{ id: string | null; name: string; color: string } | null>(null);

  if (!open) return null;

  const folderMap = new Map(folders.map((folder) => [folder.id, folder]));
  const normalizedQuery = query.trim().toLowerCase();
  const matchesQuery = (conversation: Conversation) => {
    if (!normalizedQuery) return true;
    return String(conversation.title || conversation.preview || 'Conversation').toLowerCase().includes(normalizedQuery);
  };
  const visibleConversations = conversations.filter(matchesQuery);
  const starred = visibleConversations.filter((conversation) => conversation.starred);
  const uncategorized = visibleConversations.filter((conversation) => (
    !conversation.starred
    && (!conversation.folder || (!foldersUnavailable && !folderMap.has(conversation.folder)))
  ));
  const activeMenuConversation = menu ? conversations.find((conversation) => conversation.id === menu.id) : null;
  const chooseSurfaceTab = (tab: 'apollo' | 'sessions') => {
    setSurfaceTab(tab);
    try { localStorage.setItem('orbit-mobile-apollo-surface-tab', tab); } catch { /* memory-only fallback */ }
  };
  const sessionFolder = (value: string) => value.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() || 'folder';
  const sessionGroups = new Map<string, typeof agentSessions>();
  agentSessions.forEach((session) => {
    const key = session.projectId || session.workspacePath || session.sessionId;
    if (!sessionGroups.has(key)) sessionGroups.set(key, []);
    sessionGroups.get(key)!.push(session);
  });

  const toggleFolder = (id: string) => {
    setExpanded((current) => {
      const next = { ...current, [id]: current[id] === false };
      localStorage.setItem('orbit-mobile-apollo-folder-open', JSON.stringify(next));
      return next;
    });
  };

  const openConversationMenu = (event: MouseEvent<HTMLButtonElement>, conversation: Conversation) => {
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({
      id: conversation.id,
      x: Math.min(rect.left - 132, window.innerWidth - 188),
      y: Math.min(rect.bottom + 4, window.innerHeight - 240),
    });
  };

  const closeMenu = () => setMenu(null);

  const commitFolderEditor = async () => {
    if (!folderEditor) return;
    const name = folderEditor.name.trim();
    if (!name) return;
    if (folderEditor.id) {
      await onPatchFolder(folderEditor.id, { name, color: folderEditor.color });
    } else {
      await onCreateFolder(name, folderEditor.color);
    }
    setFolderEditor(null);
  };

  return (
    <div style={{ position: 'absolute', inset: 0, zIndex: 20, background: 'rgba(40,28,16,0.30)' }}>
      <button type="button" aria-label="Close conversations" onClick={onClose} style={{ position: 'absolute', inset: 0, border: 0, background: 'transparent' }} />
      <aside
        style={{
          position: 'absolute',
          top: 0,
          bottom: 0,
          left: 0,
          width: '85%',
          maxWidth: 340,
          background: AP.sidebarBg,
          borderRight: `1px solid ${AP.outlineVariant}`,
          display: 'flex',
          flexDirection: 'column',
          fontFamily: AP.sans,
        }}
        onClick={() => closeMenu()}
      >
        <div style={{ padding: '10px 10px 4px' }}>
          <div role="tablist" aria-label="Apollo workspace" style={{ display: 'flex', gap: 4, padding: '2px 2px 7px', borderBottom: `1px solid ${AP.outlineFaint}` }}>
            {(['apollo', 'sessions'] as const).map((tab) => <button key={tab} type="button" role="tab" aria-selected={surfaceTab === tab} onClick={() => chooseSurfaceTab(tab)} style={{ ...drawerRowStyle, flex: 1, justifyContent: 'center', color: surfaceTab === tab ? AP.primary : AP.onSurfaceMuted, fontWeight: surfaceTab === tab ? 800 : 600, background: surfaceTab === tab ? AP.surfaceContainer : 'transparent' }}>{tab === 'apollo' ? 'Apollo' : 'Sessions'}</button>)}
          </div>
          {surfaceTab === 'apollo' && <input value={apolloName} onChange={(event) => setApolloName(event.target.value)} onClick={(event) => event.stopPropagation()} maxLength={200} placeholder="Name (optional)" aria-label="Apollo chat name" style={{ width: '100%', boxSizing: 'border-box', minHeight: 32, margin: '6px 0', border: `1px solid ${AP.outlineVariant}`, borderRadius: 8, padding: '6px 9px', background: AP.surfaceHigh, color: AP.onSurface, fontFamily: AP.sans, fontSize: 12 }} />}
          <button type="button" onClick={() => { if (surfaceTab === 'apollo') { onNewApolloThread(apolloName.trim() || undefined); setApolloName(''); } else onNewAgentSession(); }} style={drawerNewStyle}>
            <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
              <path d="M7 1V13 M1 7H13" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" />
            </svg>
            {surfaceTab === 'sessions' ? 'New session' : 'New chat'}
          </button>
        </div>
        <div style={{ padding: '8px 10px 0' }}>
          <div style={{ height: 30, padding: '0 10px', background: AP.surfaceHigh, borderRadius: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
            <Icon name="search" size={13} />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onClick={(event) => event.stopPropagation()}
              placeholder={surfaceTab === 'sessions' ? 'Search sessions...' : 'Search Apollo threads...'}
              style={{
                flex: 1,
                minWidth: 0,
                border: 'none',
                outline: 'none',
                background: 'transparent',
                color: AP.onSurface,
                fontFamily: AP.sans,
                fontSize: 12.5,
              }}
            />
          </div>
        </div>
        {notice && (
          <div style={{ margin: '8px 10px 0', padding: '7px 9px', borderRadius: 8, background: '#fff4df', color: AP.primary, fontSize: 11.5, lineHeight: 1.35 }}>
            {notice}
          </div>
        )}
        <div style={{ flex: 1, overflow: 'auto', padding: '4px 0 10px' }}>
          {loading && <div style={drawerEmptyStyle}>Loading...</div>}
          {!loading && conversations.length === 0 && <div style={drawerEmptyStyle}>No conversations yet</div>}
          {!loading && visibleConversations.length === 0 && conversations.length > 0 && <div style={drawerEmptyStyle}>No matching conversations</div>}

          {surfaceTab === 'apollo' && <>
          <button type="button" onClick={() => setApolloHistoryExpanded((current) => !current)} aria-expanded={apolloHistoryExpanded} style={{ ...drawerRowStyle, width: '100%', padding: '5px 14px 2px', color: AP.onSurfaceMuted, fontSize: 10.5 }}>
            <span>{apolloHistoryExpanded ? 'Hide prior threads' : 'Prior threads'}</span><span style={{ marginLeft: 'auto' }}>{visibleConversations.length}</span><span aria-hidden="true">{apolloHistoryExpanded ? '⌃' : '⌄'}</span>
          </button>
          {apolloHistoryExpanded && <>
          <DrawerSection label="Starred" count={starred.length} starred>
            {starred.map((conversation) => (
              <DrawerConvoRow
                key={`starred-${conversation.id}`}
                conversation={conversation}
                active={activeId === conversation.id}
                onOpen={onOpen}
                onMenu={openConversationMenu}
              />
            ))}
          </DrawerSection>

          <DrawerSection
            label="Folders"
            count={foldersUnavailable ? undefined : folders.length}
            action={foldersUnavailable ? undefined : (
              <button
                type="button"
                aria-label="Create folder"
                onClick={(event) => {
                  event.stopPropagation();
                  setFolderEditor({ id: null, name: '', color: FOLDER_COLOR_PALETTE[0] });
                }}
                style={drawerSmallButtonStyle}
              >
                +
              </button>
            )}
          >
            {foldersLoading && <div style={drawerEmptyStyle}>Loading folders...</div>}
            {foldersUnavailable && <div style={drawerFolderUnavailableStyle}>Folders unavailable. Starred and uncategorized history remain available.</div>}
            {folderEditor && folderEditor.id === null && (
              <FolderEditor
                editor={folderEditor}
                onChange={setFolderEditor}
                onCancel={() => setFolderEditor(null)}
                onSave={commitFolderEditor}
              />
            )}
            {!foldersUnavailable && folders.map((folder) => {
              const isOpen = expanded[folder.id] !== false;
              const folderConversations = visibleConversations.filter((conversation) => (
                !conversation.starred && conversation.folder === folder.id
              ));
              return (
                <div key={folder.id}>
                  <button type="button" onClick={() => toggleFolder(folder.id)} style={drawerFolderStyle}>
                    <span style={{ width: 12, color: AP.onSurfaceMuted }}>{isOpen ? '▾' : '▸'}</span>
                    <span style={{ width: 6, height: 6, borderRadius: 2, background: folder.color, opacity: 0.85, flex: 'none' }} />
                    <span style={drawerFolderNameStyle}>{folder.name}</span>
                    <span style={drawerFolderCountStyle}>{folderConversations.length || ''}</span>
                    <span
                      role="button"
                      tabIndex={0}
                      aria-label={`Edit ${folder.name}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        setFolderEditor({ id: folder.id, name: folder.name, color: folder.color });
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          event.stopPropagation();
                          setFolderEditor({ id: folder.id, name: folder.name, color: folder.color });
                        }
                      }}
                      style={drawerFolderEditStyle}
                    >
                      ···
                    </span>
                  </button>
                  {folderEditor && folderEditor.id === folder.id && (
                    <FolderEditor
                      editor={folderEditor}
                      onChange={setFolderEditor}
                      onCancel={() => setFolderEditor(null)}
                      onSave={commitFolderEditor}
                      onDelete={async () => {
                        await onDeleteFolder(folder.id);
                        setFolderEditor(null);
                      }}
                    />
                  )}
                  {isOpen && folderConversations.map((conversation) => (
                    <DrawerConvoRow
                      key={`${folder.id}-${conversation.id}`}
                      conversation={conversation}
                      active={activeId === conversation.id}
                      nested
                      onOpen={onOpen}
                      onMenu={openConversationMenu}
                    />
                  ))}
                </div>
              );
            })}
          </DrawerSection>

          <DrawerSection label="Uncategorized" count={uncategorized.length}>
            {uncategorized.map((conversation) => (
              <DrawerConvoRow
                key={`uncategorized-${conversation.id}`}
                conversation={conversation}
                active={activeId === conversation.id}
                onOpen={onOpen}
                onMenu={openConversationMenu}
              />
            ))}
          </DrawerSection>
          </>}
          </>}
          {surfaceTab === 'sessions' && <DrawerSection label="Projects" count={agentSessions.length}>
            {agentSessions.length === 0 && <div style={drawerEmptyStyle}>No sessions running.</div>}
            {[...sessionGroups.entries()].map(([project, sessions]) => <div key={project}>{sessions.length > 1 && <div style={{ padding: '9px 14px 4px', color: AP.onSurfaceMuted, fontSize: 10.5, fontWeight: 800 }}>{project}</div>}{sessions.map((session) => { const folder = session.workspacePath || session.projectName || session.projectId; const title = session.title || `${session.agentLabel || 'Agent'} in ${sessionFolder(folder)}`; return <button key={session.sessionId} type="button" disabled={!session.conversationAvailable} onClick={() => onOpenSession(session.sessionId)} style={{ width: '100%', display: 'flex', alignItems: 'flex-start', gap: 8, textAlign: 'left', border: 0, background: 'transparent', padding: '9px 14px', color: AP.onSurface, fontFamily: AP.sans, opacity: session.conversationAvailable ? 1 : .55 }}><AgentSessionMark /><span style={{ minWidth: 0 }}><strong style={{ display: 'block', fontSize: 12.5 }}>{title}</strong><span style={{ display: 'block', marginTop: 2, color: AP.onSurfaceMuted, fontSize: 11 }}>{session.nodeLabel || 'This machine'} · {session.agentLabel || 'Agent'} · {sessionFolder(folder)}</span></span></button>; })}</div>)}
          </DrawerSection>}
        </div>

        <div style={{ borderTop: `1px solid ${AP.outlineFaint}`, padding: '8px', flex: 'none' }}>
            <button
              type="button"
              aria-label="Apollo settings"
              onClick={onOpenSettings}
              style={{
                width: 30,
                height: 30,
                borderRadius: 8,
                border: `1px solid ${AP.outlineVariant}`,
                background: 'transparent',
                color: AP.onSurfaceVariant,
                display: 'grid',
                placeItems: 'center',
              }}
            >
              <Icon name="settings" size={18} />
            </button>
        </div>
      </aside>
      {menu && activeMenuConversation && (
        <div
          style={{ ...drawerMenuStyle, left: Math.max(8, menu.x), top: Math.max(8, menu.y) }}
          onClick={(event) => event.stopPropagation()}
        >
          <button type="button" style={drawerMenuItemStyle} onClick={() => { closeMenu(); onToggleStar(activeMenuConversation.id); }}>
            <span style={{ width: 14, color: activeMenuConversation.starred ? AP.primary : AP.onSurfaceVariant }}>{activeMenuConversation.starred ? '★' : '☆'}</span>
            {activeMenuConversation.starred ? 'Unstar' : 'Star'}
          </button>
          <button type="button" style={drawerMenuItemStyle} onClick={() => { closeMenu(); onRename(activeMenuConversation.id); }}>
            <span style={{ width: 14, color: AP.onSurfaceVariant }}>Aa</span>
            Rename
          </button>
          <button type="button" style={drawerMenuItemStyle} onClick={() => { closeMenu(); onMoveSoon(); }}>
            <span style={{ width: 14, color: AP.onSurfaceVariant }}>↪</span>
            Move to folder
          </button>
          <div style={{ height: 1, margin: '4px 8px', background: AP.outlineFaint }} />
          <button type="button" style={{ ...drawerMenuItemStyle, color: AP.error }} onClick={() => { closeMenu(); onDelete(activeMenuConversation.id); }}>
            <span style={{ width: 14, color: AP.error }}>×</span>
            Delete
          </button>
        </div>
      )}
    </div>
  );
}

function DrawerSection({
  label,
  count,
  starred,
  action,
  children,
}: {
  label: string;
  count?: number;
  starred?: boolean;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section>
      <div style={drawerSectionHeaderStyle}>
        {starred && <span style={{ color: AP.primary, fontSize: 9 }}>★</span>}
        <span>{label}</span>
        {typeof count === 'number' && <span style={drawerSectionCountStyle}>{count}</span>}
        {action}
      </div>
      {children}
    </section>
  );
}

function DrawerConvoRow({
  conversation,
  active,
  nested,
  onOpen,
  onMenu,
}: {
  conversation: Conversation;
  active: boolean;
  nested?: boolean;
  onOpen: (id: string) => void;
  onMenu: (event: MouseEvent<HTMLButtonElement>, conversation: Conversation) => void;
}) {
  const timestamp = conversation.updated || conversation.timestamp || conversation.created;
  return (
    <button
      type="button"
      onClick={() => onOpen(conversation.id)}
      style={{
        ...drawerConvoStyle,
        padding: nested ? '0 8px 0 26px' : '0 8px 0 14px',
        background: active ? AP.surfaceHigh : 'transparent',
        color: active ? AP.onSurface : AP.onSurfaceVariant,
        fontWeight: active ? 600 : 500,
      }}
    >
      {conversation.starred && <span style={{ color: AP.primary, opacity: 0.85, fontSize: 10 }}>★</span>}
      <span style={{ ...drawerConvoTitleStyle, display: 'flex', flexDirection: 'column', gap: 1 }}>
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {conversation.title || conversation.preview || 'Conversation'}
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontFamily: AP.mono, fontSize: 10, fontWeight: 500, color: AP.onSurfaceMuted }}>
          <ApolloOrb size={8} />
          {conversation.project || 'Apollo'} · {formatRelativeTime(timestamp)}
        </span>
      </span>
      <button type="button" aria-label="Conversation options" onClick={(event) => onMenu(event, conversation)} style={drawerMoreStyle}>
        ⋮
      </button>
    </button>
  );
}

function FolderEditor({
  editor,
  onChange,
  onCancel,
  onSave,
  onDelete,
}: {
  editor: { id: string | null; name: string; color: string };
  onChange: (next: { id: string | null; name: string; color: string }) => void;
  onCancel: () => void;
  onSave: () => void;
  onDelete?: () => void;
}) {
  return (
    <div style={drawerFolderEditorStyle} onClick={(event) => event.stopPropagation()}>
      <input
        value={editor.name}
        onChange={(event) => onChange({ ...editor, name: event.target.value })}
        onKeyDown={(event) => {
          if (event.key === 'Enter') onSave();
          if (event.key === 'Escape') onCancel();
        }}
        placeholder="Folder name"
        style={drawerFolderInputStyle}
      />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6 }}>
        {FOLDER_COLOR_PALETTE.map((color) => (
          <button
            key={color}
            type="button"
            aria-label={color}
            onClick={() => onChange({ ...editor, color })}
            style={{
              height: 24,
              borderRadius: 7,
              border: color === editor.color ? `2px solid ${AP.onSurface}` : '2px solid transparent',
              background: color,
            }}
          />
        ))}
      </div>
      <div style={{ display: 'flex', gap: 6 }}>
        {onDelete && <button type="button" onClick={onDelete} style={{ ...drawerEditorButtonStyle, color: AP.error, borderColor: 'rgba(186,26,26,0.28)' }}>Delete</button>}
        <button type="button" onClick={onCancel} style={drawerEditorButtonStyle}>Cancel</button>
        <button type="button" onClick={onSave} style={{ ...drawerEditorButtonStyle, background: AP.primary, color: '#fff', borderColor: AP.primary, marginLeft: 'auto' }}>Save</button>
      </div>
    </div>
  );
}

function ApolloSheet({
  title,
  open,
  onClose,
  children,
}: {
  title: string;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  if (!open) return null;
  return (
    <div style={apolloSheetScrimStyle}>
      <button type="button" aria-label={`Close ${title}`} onClick={onClose} style={{ position: 'absolute', inset: 0, border: 0, background: 'transparent' }} />
      <div style={apolloSheetStyle} onClick={(event) => event.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'center', padding: '8px 0 2px' }}>
          <span style={{ width: 38, height: 5, borderRadius: 999, background: AP.outlineVariant }} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 14px 12px', borderBottom: `1px solid ${AP.outlineFaint}` }}>
          <div style={{ fontSize: 18, fontWeight: 700, color: AP.onSurface }}> {title}</div>
          <button
            type="button"
            onClick={onClose}
            aria-label={`Close ${title}`}
            style={{
              marginLeft: 'auto',
              width: 32,
              height: 32,
              borderRadius: 999,
              background: AP.surfaceContainer,
              border: 'none',
              color: AP.onSurfaceVariant,
              display: 'grid',
              placeItems: 'center',
            }}
          >
            <Icon name="close" size={18} />
          </button>
        </div>
        <div style={{ flex: 1, minHeight: 0, overflow: 'auto', paddingBottom: 'calc(18px + var(--orbit-safe-area-bottom, 0px))' }}>
          {children}
        </div>
      </div>
    </div>
  );
}

function SheetLabel({ children }: { children: ReactNode }) {
  return (
    <div style={{ padding: '16px 16px 6px', fontSize: 10.5, fontWeight: 700, color: AP.onSurfaceMuted, textTransform: 'uppercase', letterSpacing: 1.2 }}>
      {children}
    </div>
  );
}

function SheetCard({ children }: { children: ReactNode }) {
  return (
    <div style={{ margin: '0 12px', background: '#fff', borderRadius: 14, border: `1px solid ${AP.outlineFaint}`, overflow: 'hidden' }}>
      {children}
    </div>
  );
}

function ToggleSwitch({ on }: { on: boolean }) {
  return (
    <span
      style={{
        width: 44,
        height: 26,
        borderRadius: 999,
        background: on ? AP.primary : AP.surfaceHighest,
        padding: 3,
        display: 'flex',
        justifyContent: on ? 'flex-end' : 'flex-start',
        transition: '120ms cubic-bezier(.4,0,.2,1)',
      }}
    >
      <span style={{ width: 20, height: 20, borderRadius: 999, background: '#fff', boxShadow: '0 1px 3px rgba(0,0,0,0.18)' }} />
    </span>
  );
}

function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div style={{ display: 'flex', gap: 4, padding: 3, borderRadius: 10, background: AP.surfaceContainer }}>
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            onClick={() => onChange(option.value)}
            style={{
              minHeight: 30,
              padding: '0 9px',
              borderRadius: 8,
              border: 'none',
              background: selected ? '#fff' : 'transparent',
              color: selected ? AP.primary : AP.onSurfaceVariant,
              fontFamily: AP.sans,
              fontSize: 11.5,
              fontWeight: 700,
              boxShadow: selected ? '0 1px 0 rgba(255,255,255,0.8) inset, 0 4px 10px -8px rgba(40,28,16,0.4)' : 'none',
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

function SettingLine({
  label,
  detail,
  children,
  onClick,
  isLast,
}: {
  label: string;
  detail?: string;
  children?: ReactNode;
  onClick?: () => void;
  isLast?: boolean;
}) {
  const content = (
    <>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: 'block', fontSize: 13.5, fontWeight: 700, color: AP.onSurface }}>{label}</span>
        {detail && <span style={{ display: 'block', marginTop: 2, fontSize: 11.5, lineHeight: 1.35, color: AP.onSurfaceMuted }}>{detail}</span>}
      </span>
      {children}
    </>
  );
  const style = {
    width: '100%',
    minHeight: 54,
    padding: '10px 12px',
    border: 'none',
    borderBottom: isLast ? 'none' : `1px solid ${AP.outlineFaint}`,
    background: AP.bg,
    display: 'flex',
    alignItems: 'center',
    gap: 12,
    textAlign: 'left',
    fontFamily: AP.sans,
  } as const;
  if (onClick) {
    return (
      <button type="button" onClick={onClick} style={{ ...style, cursor: 'pointer' }}>
        {content}
      </button>
    );
  }
  return <div style={style}>{content}</div>;
}

function ApolloSettingsSheet({
  open,
  autoSpeak,
  projects,
  selectedProject,
  contextDepth,
  onClose,
  onAutoSpeakChange,
  onDefaultProjectChange,
  onContextDepthChange,
}: {
  open: boolean;
  autoSpeak: boolean;
  projects: Project[];
  selectedProject: string;
  contextDepth: ContextDepth;
  onClose: () => void;
  onAutoSpeakChange: (enabled: boolean) => void;
  onDefaultProjectChange: (project: string) => void;
  onContextDepthChange: (depth: ContextDepth) => void;
}) {
  return (
    <ApolloSheet title="Apollo settings" open={open} onClose={onClose}>
      <SheetLabel>Voice</SheetLabel>
      <SheetCard>
        <SettingLine
          label="Speak responses"
          detail="Automatically read new Apollo responses on this device."
          onClick={() => onAutoSpeakChange(!autoSpeak)}
        >
          <ToggleSwitch on={autoSpeak} />
        </SettingLine>
        <div style={{ fontSize: 12, color: AP.textDim, marginTop: 4, fontStyle: 'italic' }}>Audio engine powered by ElevenLabs.</div>
      </SheetCard>

      <SheetLabel>Defaults</SheetLabel>
      <SheetCard>
        <SettingLine label="Default project" detail="Fallback for actions only. A project named in your message takes priority.">
          <select
            aria-label="Apollo default project"
            value={selectedProject}
            onChange={(event) => onDefaultProjectChange(event.target.value)}
            style={{
              maxWidth: 150,
              height: 32,
              borderRadius: 9,
              border: `1px solid ${AP.outlineVariant}`,
              background: AP.surfaceContainer,
              color: AP.onSurfaceVariant,
              fontFamily: AP.sans,
              fontSize: 11.5,
              fontWeight: 700,
              outline: 'none',
            }}
          >
            {projects.map((project) => (
              <option key={project.slug} value={project.slug}>{project.name || project.slug}</option>
            ))}
          </select>
        </SettingLine>
        <SettingLine label="Context depth" detail="Controls how much prior chat history is sent with each request." isLast>
          <SegmentedControl<ContextDepth>
            value={contextDepth}
            options={[
              { value: 'light', label: 'Light (5 msgs)' },
              { value: 'standard', label: 'Standard (20 msgs)' },
              { value: 'full', label: 'Full (all)' },
            ]}
            onChange={onContextDepthChange}
          />
        </SettingLine>
      </SheetCard>
    </ApolloSheet>
  );
}

const drawerNewStyle = {
  width: '100%',
  height: 44,
  padding: '0 10px 0 12px',
  background: AP.primaryContainer,
  border: `1px solid ${AP.primaryContainer}`,
  borderRadius: 10,
  // #8053 - AP.primary on AP.primaryContainer was dark orange on orange in the
  // light theme, so the primary "New session" / "New chat" action read as
  // disabled. The on-container token keeps it legible as an enabled button.
  color: AP.onPrimaryContainer,
  fontSize: 13,
  fontWeight: 700,
  fontFamily: AP.sans,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 10,
  cursor: 'pointer',
  boxShadow: '0 1px 0 rgba(255,255,255,0.6) inset, 0 4px 12px -8px rgba(141,75,0,0.35)',
} as const;

const drawerRowStyle = {
  minHeight: 30,
  padding: '0 8px',
  border: 0,
  borderRadius: 8,
  background: 'transparent',
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  textAlign: 'left',
  fontFamily: AP.sans,
  cursor: 'pointer',
} as const;

const drawerEmptyStyle = {
  color: AP.onSurfaceMuted,
  fontSize: 12.5,
  padding: '14px 8px',
} as const;

const drawerSectionHeaderStyle = {
  padding: '10px 16px 6px',
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  fontSize: 10,
  fontWeight: 700,
  fontVariant: 'small-caps',
  letterSpacing: '0.14em',
  color: AP.onSurfaceMuted,
} as const;

const drawerSectionCountStyle = {
  marginLeft: 'auto',
  fontFamily: AP.mono,
  fontSize: 10,
  fontWeight: 500,
  opacity: 0.7,
} as const;

const drawerSmallButtonStyle = {
  marginLeft: 'auto',
  width: 22,
  height: 22,
  borderRadius: 6,
  border: `1px solid ${AP.outlineVariant}`,
  background: '#fff',
  color: AP.primary,
  fontWeight: 700,
  lineHeight: 1,
} as const;

const drawerConvoStyle = {
  width: 'calc(100% - 16px)',
  minHeight: 44,
  margin: '1px 8px',
  borderRadius: 6,
  border: 'none',
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  cursor: 'pointer',
  fontFamily: AP.sans,
  fontSize: 12.5,
  letterSpacing: 0,
  textAlign: 'left',
} as const;

const drawerConvoTitleStyle = {
  flex: 1,
  minWidth: 0,
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
} as const;

const drawerMoreStyle = {
  width: 28,
  height: 28,
  flex: 'none',
  border: 'none',
  background: 'transparent',
  color: AP.onSurfaceVariant,
  borderRadius: 7,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  cursor: 'pointer',
  fontSize: 18,
  lineHeight: 1,
  letterSpacing: 0,
} as const;

const drawerFolderStyle = {
  width: 'calc(100% - 16px)',
  height: 28,
  margin: '1px 8px',
  padding: '0 8px 0 10px',
  borderRadius: 6,
  border: 'none',
  background: 'transparent',
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  cursor: 'pointer',
  color: AP.onSurfaceVariant,
  fontFamily: AP.sans,
  fontSize: 12.5,
  fontWeight: 600,
  letterSpacing: 0,
  textAlign: 'left',
} as const;

const drawerFolderNameStyle = {
  flex: 1,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
} as const;

const drawerFolderCountStyle = {
  minWidth: 10,
  textAlign: 'right',
  fontFamily: AP.mono,
  fontSize: 10,
  color: AP.onSurfaceMuted,
  fontWeight: 500,
} as const;

const drawerFolderEditStyle = {
  width: 22,
  height: 22,
  borderRadius: 5,
  display: 'grid',
  placeItems: 'center',
  color: AP.onSurfaceMuted,
  fontSize: 13,
} as const;

const drawerFolderUnavailableStyle = {
  margin: '2px 8px 8px',
  padding: '8px 10px',
  borderRadius: 8,
  background: '#fff4df',
  color: AP.primary,
  fontSize: 11.5,
  lineHeight: 1.35,
} as const;

const drawerFolderEditorStyle = {
  margin: '2px 8px 8px',
  padding: 8,
  borderRadius: 8,
  border: `1px solid ${AP.outlineVariant}`,
  background: '#fff',
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
} as const;

const drawerFolderInputStyle = {
  height: 30,
  borderRadius: 7,
  border: `1px solid ${AP.outlineVariant}`,
  background: AP.bg,
  color: AP.onSurface,
  fontFamily: AP.sans,
  fontSize: 12.5,
  padding: '0 9px',
  outline: 'none',
} as const;

const drawerEditorButtonStyle = {
  height: 28,
  padding: '0 10px',
  borderRadius: 7,
  border: `1px solid ${AP.outlineVariant}`,
  background: 'transparent',
  color: AP.onSurfaceVariant,
  fontFamily: AP.sans,
  fontSize: 12,
  fontWeight: 600,
} as const;

const drawerMenuStyle = {
  position: 'fixed',
  width: 180,
  background: '#fff',
  border: `1px solid ${AP.outlineVariant}`,
  borderRadius: 10,
  padding: '5px 0',
  boxShadow: '0 1px 0 rgba(255,255,255,0.6) inset, 0 12px 32px -12px rgba(40,28,16,0.28), 0 2px 6px -2px rgba(40,28,16,0.18)',
  zIndex: 30,
  fontFamily: AP.sans,
} as const;

const drawerMenuItemStyle = {
  width: '100%',
  height: 30,
  padding: '0 10px',
  border: 'none',
  background: 'transparent',
  display: 'flex',
  alignItems: 'center',
  gap: 10,
  color: AP.onSurface,
  fontFamily: AP.sans,
  fontSize: 12.5,
  fontWeight: 500,
  textAlign: 'left',
} as const;

const apolloSheetScrimStyle = {
  position: 'absolute',
  inset: 0,
  zIndex: 40,
  background: 'rgba(40,28,16,0.36)',
  display: 'flex',
  alignItems: 'flex-end',
  justifyContent: 'center',
  fontFamily: AP.sans,
} as const;

const apolloSheetStyle = {
  position: 'relative',
  width: '100%',
  maxHeight: 'calc(var(--orbit-viewport-height, 100dvh) * 0.92)',
  background: AP.bg,
  borderRadius: '22px 22px 0 0',
  borderTop: `1px solid ${AP.outlineVariant}`,
  boxShadow: '0 -8px 32px rgba(60,40,15,0.18), 0 -1px 0 rgba(255,255,255,0.6) inset',
  display: 'flex',
  flexDirection: 'column',
  minHeight: 0,
  overflow: 'hidden',
} as const;

export default function Chat({ onOpenSession, openAgentSessionSheet = false, onAgentSessionSheetOpened }: { onOpenSession?: (sessionId: string) => void; openAgentSessionSheet?: boolean; onAgentSessionSheetOpened?: () => void }) {
  const [selected, setSelected] = useState(() => localStorage.getItem('apollo-default-project') || '');
  const [projects, setProjects] = useState<Project[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [folders, setFolders] = useState<ApolloFolder[]>([]);
  const [currentConversationId, setCurrentConversationId] = useState<string | null>(null);
  const [newApolloName, setNewApolloName] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [showDrawer, setShowDrawer] = useState(false);
  const [showApolloSettings, setShowApolloSettings] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [foldersLoading, setFoldersLoading] = useState(false);
  const [chatError, setChatError] = useState<ChatError | null>(null);
  const [foldersUnavailable, setFoldersUnavailable] = useState(false);
  const [agentSessions, setAgentSessions] = useState<import('../services/api').MobileAgentSessionSummary[]>([]);
  const [showAgentSessionSheet, setShowAgentSessionSheet] = useState(false);
  const [drawerNotice, setDrawerNotice] = useState<string | null>(null);
  const [creditEstimate, setCreditEstimate] = useState<CreditEstimate | null>(null);
  const [creditActual, setCreditActual] = useState<CreditActual | null>(null);
  const [byok, setByok] = useState(false);
  const [reportedApolloModel, setReportedApolloModel] = useState<string | null>(() => readStoredApolloModel());
  const [answerMetadata, setAnswerMetadata] = useState<{ covered?: boolean; fallbackFrom?: string | null }>({});
  const [lowBalance, setLowBalance] = useState<LowBalance | null>(null);

  useEffect(() => {
    if (!openAgentSessionSheet) return;
    setShowAgentSessionSheet(true);
    onAgentSessionSheetOpened?.();
  }, [onAgentSessionSheetOpened, openAgentSessionSheet]);
  const [voiceGate, setVoiceGate] = useState<VoiceGateState>('checking');
  const [voiceStatus, setVoiceStatus] = useState('Checking voice...');
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [autoSpeakEnabled, setAutoSpeakEnabled] = useState(() => readStoredBoolean('apollo-auto-speak', false));
  const [contextDepth, setContextDepth] = useState<ContextDepth>(() => readStoredChoice<ContextDepth>('apollo-context-depth', 'standard', ['light', 'standard', 'full']));
  const [ttsPlaying, setTtsPlaying] = useState(false);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [showHandoff, setShowHandoff] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordMimeRef = useRef('');
  const recordTimerRef = useRef<number | null>(null);
  const transcribeOnStopRef = useRef(false);
  const mountedRef = useRef(true);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const ttsGenerationRef = useRef(0);
  const ttsSessionRef = useRef<string | null>(null);

  const lastAssistantText = useMemo(() => {
    const lastAssistant = [...messages].reverse().find((message) => normalizeRole(message.role) === 'assistant' && extractText(message).trim());
    return lastAssistant ? extractText(lastAssistant).trim() : '';
  }, [messages]);

  function clearRecordingTimer() {
    if (recordTimerRef.current !== null) {
      window.clearTimeout(recordTimerRef.current);
      recordTimerRef.current = null;
    }
  }

  function releaseMicStream() {
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    mediaStreamRef.current = null;
  }

  function stopRecording(transcribe: boolean) {
    transcribeOnStopRef.current = transcribe;
    clearRecordingTimer();
    if (mountedRef.current) setListening(false);
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch { /* recorder may already be stopped by the browser */ }
    }
    mediaRecorderRef.current = null;
    releaseMicStream();
    if (!transcribe) {
      recordChunksRef.current = [];
      if (mountedRef.current) setTranscribing(false);
    }
  }

  async function stopApolloTts(bargeIn: boolean) {
    const audio = audioRef.current;
    const sessionId = ttsSessionRef.current;
    const played = audio?.currentTime || 0;
    const total = audio && Number.isFinite(audio.duration) ? audio.duration : 0;
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    audioRef.current = null;
    ttsGenerationRef.current += 1;
    ttsSessionRef.current = null;
    setTtsPlaying(false);
    if (bargeIn && sessionId) {
      await api.bargeInApolloTts(sessionId, played, total).catch(() => {});
    }
  }

  async function playApolloTts(text: string, sessionId?: string, force = false) {
    if ((!force && !autoSpeakEnabled) || !text.trim()) return;
    setTtsPlaying(true);
    setVoiceError(null);
    const generation = ++ttsGenerationRef.current;
    const finish = () => setTtsPlaying(false);
    try {
      const envelope = await api.speakApollo(text, sessionId);
      if (generation !== ttsGenerationRef.current || !mountedRef.current) return;
      if (isRecoverableTts(envelope)) {
        throw new Error('Apollo’s configured ElevenLabs voice is unavailable. Check your voice access on desktop, then retry Speak.');
      }
      const streamUrl = envelope.data?.audioStreamUrl;
      if (!streamUrl) {
        throw new Error('Apollo did not return voice audio. Retry Speak.');
      }
      const tokenUrl = appendMobileToken(streamUrl);
      const audio = new Audio(tokenUrl);
      const resolvedSessionId = envelope.data?.sessionId || sessionId || sessionIdFromUrl(tokenUrl);
      audioRef.current = audio;
      ttsSessionRef.current = resolvedSessionId || null;
      audio.onended = () => {
        if (audioRef.current === audio) audioRef.current = null;
        if (ttsSessionRef.current === resolvedSessionId) ttsSessionRef.current = null;
        finish();
      };
      audio.onerror = () => {
        if (audioRef.current === audio) audioRef.current = null;
        if (ttsSessionRef.current === resolvedSessionId) ttsSessionRef.current = null;
        finish();
        setVoiceError('Apollo audio could not play. Check your connection and retry Speak.');
      };
      await audio.play();
    } catch (error) {
      if (generation === ttsGenerationRef.current && mountedRef.current) {
        setVoiceError(error instanceof Error ? error.message : 'Apollo voice failed. Retry Speak.');
        finish();
      }
    }
  }

  async function startRecording() {
    if (voiceGate !== 'ready' || streaming || transcribing || listening) return;
    setVoiceError(null);
    void stopApolloTts(true);
    const mimeType = getSupportedRecordingMime();
    if (!mimeType) {
      setVoiceGate('unsupported');
      setVoiceStatus("recording isn't supported here");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream, { mimeType });
      mediaStreamRef.current = stream;
      mediaRecorderRef.current = recorder;
      recordChunksRef.current = [];
      recordMimeRef.current = recorder.mimeType || mimeType;
      transcribeOnStopRef.current = true;

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) recordChunksRef.current.push(event.data);
      };
      recorder.onstop = async () => {
        const chunks = recordChunksRef.current;
        const finalMime = recorder.mimeType || recordMimeRef.current;
        recordChunksRef.current = [];
        if (!transcribeOnStopRef.current || !mountedRef.current || chunks.length === 0) return;
        setTranscribing(true);
        setVoiceStatus('Transcribing...');
        try {
          const blob = new Blob(chunks, { type: finalMime });
          const result = await api.transcribeAudio(blob, finalMime);
          if (mountedRef.current) {
            setInput(result.transcript);
            setVoiceStatus('Hold to dictate');
          }
        } catch (error) {
          if (mountedRef.current) {
            const message = error instanceof Error ? error.message : 'Transcription failed';
            setVoiceError(message);
            setVoiceStatus('Hold to dictate');
          }
        } finally {
          if (mountedRef.current) setTranscribing(false);
        }
      };

      recorder.start();
      setListening(true);
      setVoiceStatus('Listening... release to transcribe');
      recordTimerRef.current = window.setTimeout(() => stopRecording(true), MAX_RECORDING_MS);
    } catch {
      releaseMicStream();
      mediaRecorderRef.current = null;
      setListening(false);
      setVoiceError('Microphone permission is needed.');
      setVoiceStatus('Hold to dictate');
    }
  }

  useEffect(() => {
    api.getProjects().then((projectList) => {
      setProjects(projectList);
      setSelected((current) => projectList.some((project) => project.slug === current)
        ? current
        : projectList[0]?.slug || '');
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (selected) localStorage.setItem('apollo-default-project', selected);
  }, [selected]);

  useEffect(() => {
    let cancelled = false;
    void api.getMobileAgentSessions().then((result) => { if (!cancelled) setAgentSessions(result.sessions || []); }).catch(() => { if (!cancelled) setAgentSessions([]); });
    return () => { cancelled = true; };
  }, [showDrawer]);

  useEffect(() => {
    let cancelled = false;

    async function checkVoiceGate() {
      if (!window.isSecureContext) {
        setVoiceGate('insecure');
        setVoiceStatus('voice needs a secure connection');
        return;
      }
      if (typeof navigator.mediaDevices?.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
        setVoiceGate('unsupported');
        setVoiceStatus("recording isn't supported here");
        return;
      }
      if (!getSupportedRecordingMime()) {
        setVoiceGate('unsupported');
        setVoiceStatus("recording isn't supported here");
        return;
      }
      try {
        const available = await api.transcribeAvailable();
        if (cancelled) return;
        setVoiceGate(available ? 'ready' : 'no-key');
        setVoiceStatus(available ? 'Hold to dictate' : 'Add an OpenAI key in Settings.');
      } catch {
        if (cancelled) return;
        setVoiceGate('error');
        setVoiceStatus('Voice is unavailable right now.');
      }
    }

    void checkVoiceGate();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    localStorage.removeItem('apollo-voice-engine');
    localStorage.removeItem('voiceEngine');
  }, []);

  useEffect(() => {
    localStorage.setItem('apollo-auto-speak', String(autoSpeakEnabled));
    if (!autoSpeakEnabled) void stopApolloTts(true);
  }, [autoSpeakEnabled]);

  useEffect(() => {
    localStorage.setItem('apollo-context-depth', contextDepth);
  }, [contextDepth]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopRecording(false);
      void stopApolloTts(true);
    };
  }, []);

  useEffect(() => {
    setLoadingHistory(true);
    api.getChatHistory(selected)
      .then(setConversations)
      .catch(() => setConversations([]))
      .finally(() => setLoadingHistory(false));

    setFoldersLoading(true);
    api.listFolders()
      .then((nextFolders) => {
        setFolders(nextFolders);
        setFoldersUnavailable(false);
      })
      .catch(() => {
        setFolders([]);
        setFoldersUnavailable(true);
      })
      .finally(() => setFoldersLoading(false));
  }, [selected]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [messages, streaming]);

  const refreshHistory = async () => {
    try {
      setConversations(await api.getChatHistory(selected));
    } catch { /* noop */ }
  };

  const patchConversationMeta = async (id: string, meta: { starred?: boolean; folder?: string | null }) => {
    if (!selected) return;
    setDrawerNotice(null);
    const previous = conversations.find((conversation) => conversation.id === id);
    if (!previous) return;
    setConversations((current) => current.map((conversation) => (
      conversation.id === id ? { ...conversation, ...meta } : conversation
    )));
    try {
      const saved = await api.patchConversationMeta(previous.project || selected, id, { ...meta, updated_at: previous.updatedAt });
      setConversations((current) => current.map((conversation) => (
        conversation.id === id
          ? { ...conversation, starred: saved.starred, folder: saved.folder, updated: saved.updated || conversation.updated, updatedAt: saved.updatedAt || conversation.updatedAt }
          : conversation
      )));
    } catch {
      setConversations((current) => current.map((conversation) => (
        conversation.id === id ? previous : conversation
      )));
      setDrawerNotice('Update failed. The conversation was restored.');
    }
  };

  const toggleConversationStar = (id: string) => {
    const conversation = conversations.find((item) => item.id === id);
    if (!conversation) return;
    void patchConversationMeta(id, { starred: !conversation.starred });
  };

  const deleteConversation = async (id: string) => {
    if (!window.confirm('Delete this conversation?')) return;
    setDrawerNotice(null);
    const previous = conversations;
    const previousConversationId = currentConversationId;
    const previousMessages = messages;
    setConversations((current) => current.filter((conversation) => conversation.id !== id));
    if (currentConversationId === id) {
      setCurrentConversationId(null);
      setMessages([]);
    }
    try {
      await api.deleteConversation(previous.find((conversation) => conversation.id === id)?.project || selected, id);
    } catch {
      setConversations(previous);
      setCurrentConversationId(previousConversationId);
      setMessages(previousMessages);
      setDrawerNotice('Delete failed. The conversation was restored.');
    }
  };

  const renameConversation = async (id: string) => {
    const previous = conversations.find((conversation) => conversation.id === id);
    if (!previous) return;
    const title = window.prompt('Rename conversation', previous.title || 'Conversation')?.trim();
    if (!title || title === previous.title) return;
    try {
      const saved = await api.renameConversation(previous.project || selected, id, title, previous.updatedAt);
      setConversations((current) => current.map((conversation) => conversation.id === id
        ? { ...conversation, title: saved.title || title, updated: saved.updated, updatedAt: saved.updatedAt }
        : conversation));
    } catch (error) {
      if (error instanceof ApiHttpError && error.status === 409) {
        try {
          const fresh = await api.getConversation(id);
          setConversations((current) => current.map((conversation) => conversation.id === id ? fresh : conversation));
          setDrawerNotice('This conversation changed on another device. Reloaded the latest copy.');
          return;
        } catch { /* fall through to the ordinary failure notice */ }
      }
      setDrawerNotice('Rename failed. The conversation was unchanged.');
    }
  };

  const createFolder = async (name: string, color: string) => {
    setDrawerNotice(null);
    try {
      const folder = await api.createFolder(name, color);
      setFolders((current) => [...current.filter((item) => item.id !== folder.id), folder]);
      setFoldersUnavailable(false);
    } catch {
      setDrawerNotice('Folder create failed.');
    }
  };

  const patchFolder = async (id: string, patch: { name?: string; color?: string }) => {
    setDrawerNotice(null);
    const previous = folders;
    setFolders((current) => current.map((folder) => (
      folder.id === id ? { ...folder, ...patch } : folder
    )));
    try {
      const saved = await api.patchFolder(id, patch);
      setFolders((current) => current.map((folder) => (
        folder.id === id ? saved : folder
      )));
      setFoldersUnavailable(false);
    } catch {
      setFolders(previous);
      setDrawerNotice('Folder update failed.');
    }
  };

  const deleteFolder = async (id: string) => {
    if (!window.confirm('Delete this folder? Conversations will remain in history.')) return;
    setDrawerNotice(null);
    const previous = folders;
    setFolders((current) => current.filter((folder) => folder.id !== id));
    try {
      await api.deleteFolder(id);
      setFoldersUnavailable(false);
    } catch {
      setFolders(previous);
      setDrawerNotice('Folder delete failed.');
    }
  };

  const loadConversation = async (id: string) => {
    try {
      void stopApolloTts(true);
      const conversation = await api.getConversation(id);
      setMessages(conversation.messages || []);
      setCurrentConversationId(conversation.id);
      if (conversation.project) setSelected(conversation.project);
      setShowDrawer(false);
      setCreditEstimate(null);
      setCreditActual(null);
      setLowBalance(null);
    } catch { setDrawerNotice('Could not open that conversation. Try again.'); }
  };

  const startNewConversation = (name?: string) => {
    void stopApolloTts(true);
    setCurrentConversationId(null);
    setMessages([]);
    setInput('');
    setShowDrawer(false);
    setCreditEstimate(null);
    setCreditActual(null);
    setLowBalance(null);
    setNewApolloName(String(name || '').trim().slice(0, 200));
  };

  const handleAddCredits = () => {
    try {
      window.parent.postMessage({ type: 'orbit:openCredits' }, '*');
    } catch { /* noop */ }
  };

  const showComingSoon = (message: string) => {
    setDrawerNotice(message);
    window.setTimeout(() => {
      setDrawerNotice((current) => (current === message ? null : current));
    }, 2200);
  };

  const handleVoiceToggle = async () => {
    if (ttsPlaying) {
      void stopApolloTts(true);
      return;
    }
    if (!lastAssistantText) return;
    await playApolloTts(lastAssistantText, currentConversationId || undefined, true);
  };

  const handoffConversation = async () => {
    if (!currentConversationId || !selected || handoffBusy || streaming) return;
    setHandoffBusy(true);
    try {
      const next = await api.handoffConversation(selected, currentConversationId);
      setMessages(next.messages);
      setCurrentConversationId(next.id);
      setShowHandoff(false);
      await refreshHistory();
    } catch (error) {
      setVoiceError(error instanceof Error ? error.message : 'Hand off failed. Your original chat is preserved. Retry.');
    } finally { setHandoffBusy(false); }
  };

  const sendMessage = async (retryText?: string) => {
    const text = (retryText ?? input).trim();
    if (!text || streaming || !selected) return;
    void stopApolloTts(true);

    const userMsg: ChatMessage = { role: 'user', content: text };
    const newMessages = [...messages, userMsg];
    setMessages([...newMessages, { role: 'assistant', content: '' }]);
    setInput('');
    setStreaming(true);
    setCreditEstimate(null);
    setCreditActual(null);
    setByok(false);
    setChatError(null);

    let assistantContent = '';
    let resolvedConversationId = currentConversationId;
    const requestMessages = trimMessagesForContext(newMessages, contextDepth);

    try {
      if (!resolvedConversationId) {
        const created = await api.createConversation(selected);
        resolvedConversationId = created.id;
        setCurrentConversationId(created.id);
        setConversations((current) => [created, ...current.filter((conversation) => conversation.id !== created.id)]);
      }
      for await (const chunk of api.streamChat(selected, requestMessages, resolvedConversationId || undefined)) {
        if (chunk.type === 'credit_estimate') {
          if (chunk.byok) {
            setByok(true);
          } else {
            setByok(false);
            setCreditEstimate({ estimate: chunk.estimate, balance: chunk.balance });
          }
          continue;
        }
        if (chunk.type === 'credit_deduction') {
          setCreditEstimate(null);
          if (chunk.cost > 0) {
            setCreditActual({ cost: chunk.cost, balance: chunk.balance });
            if (chunk.balance <= 0) {
              setLowBalance({ balance: chunk.balance, outOfCredits: true });
            } else if (chunk.balance < 50) {
              setLowBalance({ balance: chunk.balance, outOfCredits: false });
            } else {
              setLowBalance(null);
            }
          }
          continue;
        }
        if (chunk.type === 'done') {
          if (chunk.conversationId || chunk.id) resolvedConversationId = String(chunk.conversationId || chunk.id);
          if (typeof chunk.model === 'string' && chunk.model.trim()) {
            setAnswerMetadata({ covered: chunk.covered === true, fallbackFrom: chunk.fallbackFrom });
            const reported = chunk.model.trim();
            setReportedApolloModel(reported);
            try { localStorage.setItem(APOLLO_LAST_MODEL_KEY, reported); } catch { /* label falls back to neutral next load */ }
          }
          continue;
        }
        if (chunk.conversationId || chunk.id) resolvedConversationId = String(chunk.conversationId || chunk.id);
        if (chunk.type && chunk.type !== 'chunk' && chunk.type !== 'text') continue;

        const delta = chunk.content || chunk.delta?.content || chunk.text || '';
        assistantContent += delta;
        setMessages([...newMessages, { role: 'assistant', content: assistantContent }]);
      }
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : 'Apollo could not get a response.';
      setChatError({ message, prompt: text });
      if (!assistantContent) assistantContent = message;
    } finally {
      const finalMessages = [...newMessages, { role: 'assistant' as const, content: assistantContent }];
      setMessages(finalMessages);
      setStreaming(false);
      if (resolvedConversationId) setCurrentConversationId(resolvedConversationId);
      if (resolvedConversationId) {
        try {
          const saved = await api.saveConversation(selected, resolvedConversationId, finalMessages,
            conversations.find((conversation) => conversation.id === resolvedConversationId)?.updatedAt);
          setConversations((current) => current.map((conversation) => conversation.id === resolvedConversationId
            ? { ...conversation, ...saved, messages: [] }
            : conversation));
        } catch (error) {
          if (error instanceof ApiHttpError && error.status === 409) {
            try {
              const fresh = await api.getConversation(resolvedConversationId);
              setMessages(fresh.messages || []);
              setConversations((current) => current.map((conversation) => conversation.id === fresh.id ? fresh : conversation));
              setChatError({ message: 'This conversation changed on another device. Reloaded the latest copy.', prompt: text });
            } catch { setChatError({ message: 'Conversation sync failed. Reload before continuing.', prompt: text }); }
          }
        }
      }
      if (resolvedConversationId && newApolloName) {
        try {
          await api.patchConversationMeta(selected, resolvedConversationId, { title: newApolloName });
        } catch { /* the thread remains available under its generated title */ }
        setNewApolloName('');
      }
      await refreshHistory();
      if (assistantContent.trim()) void playApolloTts(assistantContent, resolvedConversationId || undefined);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void sendMessage();
  };

  const voiceButtonDisabled = voiceGate !== 'ready' || streaming || transcribing;
  const voiceLabel = listening ? 'Listening...' : transcribing ? 'Transcribing...' : voiceStatus;

  return (
    <section style={{ height: '100%', position: 'relative', display: 'flex', flexDirection: 'column', background: AP.bg, fontFamily: AP.sans, color: AP.onSurface }}>
      <ApolloTopBar
        onHandoff={() => setShowHandoff(true)}
        canHandoff={Boolean(currentConversationId) && !streaming && !handoffBusy}
        onMenu={() => setShowDrawer(true)}
        onSpeak={handleVoiceToggle}
        ttsPlaying={ttsPlaying}
        canSpeak={Boolean(lastAssistantText)}
        reportedModel={reportedApolloModel}
        answerMetadata={answerMetadata}
      />

      <div ref={scrollRef} style={{ flex: 1, overflow: 'auto', background: AP.bg, padding: '12px 14px 16px' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 6 }}>
          {messages.length === 0 ? (
            null
          ) : (
            <>
              <DateSep>{formatDate(conversations.find((c) => c.id === currentConversationId)?.created)} . {formatTime(conversations.find((c) => c.id === currentConversationId)?.created)}</DateSep>
              {messages.map((message, index) => {
                const role = normalizeRole(message.role);
                const content = extractText(message);
                if (role === 'user') {
                  return <UserMsg key={`${role}-${index}`}>{content}</UserMsg>;
                }
                if (!content && streaming && index === messages.length - 1) {
                  return <ApolloThinking key={`${role}-${index}`} />;
                }
                return (
                  <ApolloMsg
                    key={`${role}-${index}`}
                    footer={index === messages.length - 1 && !streaming && creditActual && !byok
                      ? <ResolvedChip>{creditActual.cost} credits . {creditActual.balance} remaining</ResolvedChip>
                      : undefined}
                  >
                    {content}
                  </ApolloMsg>
                );
              })}
            </>
          )}
        </div>
      </div>

      {!byok && lowBalance && (
        <div style={{ padding: '8px 14px', background: lowBalance.outOfCredits ? AP.errorContainer : '#fff4df', borderTop: `1px solid ${lowBalance.outOfCredits ? 'rgba(186,26,26,0.22)' : AP.outlineVariant}`, color: lowBalance.outOfCredits ? AP.error : AP.primary, fontSize: 12.5, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <span>{lowBalance.outOfCredits ? 'Out of credits.' : `${lowBalance.balance} credits remaining.`}</span>
          <button type="button" onClick={handleAddCredits} style={{ border: 0, background: 'transparent', color: AP.primary, fontWeight: 700 }}>Add Credits</button>
        </div>
      )}

      {chatError && !streaming && (
        <div role="alert" style={{ margin: '0 14px 10px', padding: '10px 12px', borderRadius: 12, background: AP.errorContainer, color: AP.error, fontSize: 12.5, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <span>{chatError.message}</span>
          <button type="button" onClick={() => void sendMessage(chatError.prompt)} style={{ border: 0, borderRadius: 999, background: AP.error, color: '#fff', fontWeight: 700, padding: '6px 11px', flexShrink: 0 }}>Retry</button>
        </div>
      )}

      <form onSubmit={handleSubmit} style={{ flexShrink: 0, padding: '12px 14px 14px', borderTop: `1px solid ${AP.outlineFaint}`, background: AP.bg }}>
        <div style={{ background: '#fff', border: `1px solid ${AP.outlineVariant}`, borderRadius: 32, padding: '10px 8px 8px 16px', boxShadow: '0 1px 0 rgba(255,255,255,0.6) inset, 0 6px 18px -12px rgba(141,75,0,0.25)', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <textarea
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                void sendMessage();
              }
            }}
            placeholder="Ask Apollo..."
            rows={1}
            disabled={streaming}
            style={{
              width: '100%',
              minHeight: 24,
              maxHeight: 96,
              resize: 'none',
              border: 'none',
              outline: 'none',
              background: 'transparent',
              color: AP.onSurface,
              fontFamily: AP.sans,
              fontSize: 13.5,
              lineHeight: 1.45,
              padding: 0,
            }}
          />
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontSize: 10.5, fontVariant: 'small-caps', letterSpacing: '0.12em', fontWeight: 600, color: AP.onSurfaceMuted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {creditEstimate && !byok ? `~${creditEstimate.estimate} credits` : voiceLabel}
              </span>
              {listening ? <VoiceWaveform /> : voiceError ? (
                <span style={{ fontSize: 11, color: AP.error, lineHeight: 1.2, overflowWrap: 'anywhere' }}>{voiceError}</span>
              ) : null}
            </div>
            <button
              type="button"
              aria-label={voiceGate === 'ready' ? 'Hold to dictate' : voiceStatus}
              disabled={voiceButtonDisabled}
              onPointerDown={(event) => {
                event.preventDefault();
                if (event.pointerType === 'mouse' && event.button !== 0) return;
                try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* noop */ }
                void startRecording();
              }}
              onPointerUp={(event) => {
                event.preventDefault();
                try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* noop */ }
                stopRecording(true);
              }}
              onPointerCancel={(event) => {
                event.preventDefault();
                stopRecording(false);
              }}
              onContextMenu={(event) => event.preventDefault()}
              style={{
                width: 34,
                height: 34,
                borderRadius: 999,
                background: listening ? AP.error : AP.surfaceContainer,
                border: `1px solid ${listening ? AP.error : AP.outlineVariant}`,
                color: listening ? '#fff' : AP.onSurfaceVariant,
                display: 'grid',
                placeItems: 'center',
                cursor: voiceButtonDisabled ? 'not-allowed' : 'pointer',
                opacity: voiceButtonDisabled ? 0.45 : 1,
                touchAction: 'none',
                userSelect: 'none',
                WebkitUserSelect: 'none',
              }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 3a3 3 0 00-3 3v6a3 3 0 006 0V6a3 3 0 00-3-3z" />
                <path d="M5 11a7 7 0 0014 0" />
                <path d="M12 18v3" />
                <path d="M8 21h8" />
              </svg>
            </button>
            <button
              type="submit"
              aria-label="Send message"
              disabled={streaming || !input.trim() || !selected}
              style={{
                width: 34,
                height: 34,
                borderRadius: 999,
                background: AP.primary,
                border: 'none',
                color: '#fff',
                display: 'grid',
                placeItems: 'center',
                cursor: streaming || !input.trim() || !selected ? 'not-allowed' : 'pointer',
                boxShadow: input.trim() ? '0 6px 14px -6px rgba(141,75,0,0.55)' : 'none',
                opacity: streaming || !input.trim() || !selected ? 0.45 : 1,
              }}
            >
              <Icon name="arrow_upward" size={17} />
            </button>
          </div>
        </div>
      </form>

      <ApolloSheet title="Hand off conversation" open={showHandoff} onClose={() => { if (!handoffBusy) setShowHandoff(false); }}>
        <div style={{ padding: 16 }}>
          <p>Continue in a new saved chat with the last 20 messages. Your original conversation stays in history.</p>
          <button type="button" disabled={handoffBusy} onClick={() => void handoffConversation()} style={drawerEditorButtonStyle}>{handoffBusy ? 'Saving handoff…' : 'Hand off and continue'}</button>
          <button type="button" disabled={handoffBusy} onClick={() => setShowHandoff(false)} style={drawerEditorButtonStyle}>Cancel</button>
          {voiceError && <p role="alert">{voiceError}</p>}
        </div>
      </ApolloSheet>
      <ConversationDrawer
        open={showDrawer}
        conversations={conversations}
        folders={folders}
        activeId={currentConversationId}
        loading={loadingHistory}
        foldersLoading={foldersLoading}
        foldersUnavailable={foldersUnavailable}
        notice={drawerNotice}
        onClose={() => setShowDrawer(false)}
        onOpen={loadConversation}
        onToggleStar={toggleConversationStar}
        onDelete={deleteConversation}
        onRename={renameConversation}
        onMoveSoon={() => showComingSoon('Move to folder is coming soon.')}
        onOpenSettings={() => { setShowDrawer(false); setShowApolloSettings(true); }}
        onCreateFolder={createFolder}
        onPatchFolder={patchFolder}
        onDeleteFolder={deleteFolder}
        agentSessions={agentSessions}
        onOpenSession={(sessionId) => { setShowDrawer(false); onOpenSession?.(sessionId); }}
        onNewAgentSession={() => { setShowDrawer(false); setShowAgentSessionSheet(true); }}
        onNewApolloThread={(name) => { setShowDrawer(false); startNewConversation(name); }}
      />
      {showAgentSessionSheet && <MobileAgentSessionSheet projects={projects} onClose={() => setShowAgentSessionSheet(false)} onStartApollo={() => { setShowAgentSessionSheet(false); startNewConversation(); }} onStarted={(sessionId) => { setShowAgentSessionSheet(false); onOpenSession?.(sessionId); }} />}
      <ApolloSettingsSheet
        open={showApolloSettings}
        autoSpeak={autoSpeakEnabled}
        projects={projects}
        selectedProject={selected}
        contextDepth={contextDepth}
        onClose={() => setShowApolloSettings(false)}
        onAutoSpeakChange={setAutoSpeakEnabled}
        onDefaultProjectChange={(nextProject) => {
          if (nextProject === selected) return;
          void stopApolloTts(true);
          setSelected(nextProject);
          setCurrentConversationId(null);
          setMessages([]);
          setCreditEstimate(null);
          setCreditActual(null);
          setLowBalance(null);
        }}
        onContextDepthChange={setContextDepth}
      />
    </section>
  );
}

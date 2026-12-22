import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { frameTab } from './services/accountSession';
import { useAuth } from './hooks/useAuth';
import { useEventStream } from './hooks/useEventStream';
import ErrorBoundary from './components/ErrorBoundary';
import ConnectScreen from './components/ConnectScreen';
import { IconBtn, TabBar, TopBar, type TabId, orbitTokens } from './components/mobile';
import Pipeline from './components/Pipeline';
import Projects from './components/Projects';
import Captures from './components/Captures';
import Chat from './components/Chat';
import Settings from './components/Settings';
import NodeSwitcher, { type MachinePickerProps } from './components/NodeSwitcher';
import CLI from './components/CLI';
import AgentSessions from './components/AgentSessions';
import { watchTheme } from './services/theme';
import { unlockPhoneApprovalsOnLaunch } from './services/phoneApproval';

const validTabs = new Set<TabId>(['pipeline', 'projects', 'captures', 'cli', 'apollo']);
const pinnableDefaultTabs = new Set<TabId>(['pipeline', 'apollo', 'projects']);
const pipelineTerminalStatuses = new Set(['completed', 'done', 'merged', 'shipped', 'success', 'succeeded', 'failed', 'partial', 'cancelled', 'canceled', 'timeout', 'error']);

type PipelineFeedItem = { status: string };
type PipelineSsePayload = Record<string, unknown> & { status?: unknown };

function normalizeActiveTab(value: string | null): TabId {
  if (value === 'chat') {
    return 'apollo';
  }
  if (value && validTabs.has(value as TabId)) {
    return value as TabId;
  }
  return 'pipeline';
}

function getInitialActiveTab(): TabId {
  if (frameTab()) return normalizeActiveTab(frameTab());
  const pinnedTab = localStorage.getItem('orbit-pinned-default-tab');
  if (pinnedTab && pinnableDefaultTabs.has(pinnedTab as TabId)) {
    return pinnedTab as TabId;
  }

  const nextTab = normalizeActiveTab(localStorage.getItem('orbit-active-tab'));
  localStorage.setItem('orbit-active-tab', nextTab);
  return nextTab;
}

function isIosInstallCandidate(): boolean {
  const userAgent = window.navigator.userAgent.toLowerCase();
  return /iphone|ipad|ipod/.test(userAgent) && window.navigator.standalone === false;
}

function isStandaloneMode(): boolean {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

function hasStatusPayload(value: unknown): value is PipelineSsePayload {
  return Boolean(value)
    && typeof value === 'object'
    && Object.prototype.hasOwnProperty.call(value, 'status');
}

function pipelineEventKey(payload: PipelineSsePayload): string | null {
  const queueId = payload.queueRowId ?? payload.queueId ?? payload.id;
  if (queueId != null && String(queueId).trim()) {
    return `queue:${String(queueId)}`;
  }

  const project = payload.project ?? payload.slug;
  const number = payload.promptNumber ?? payload.promptNum ?? payload.number;
  if (project != null && number != null && String(project).trim() && String(number).trim()) {
    return `prompt:${String(project)}:${String(number)}`;
  }

  return null;
}

function isPipelineRemovalEvent(payload: PipelineSsePayload, status: string): boolean {
  const type = String(payload.type ?? '').toLowerCase();
  return pipelineTerminalStatuses.has(status)
    || type.includes('delete')
    || type.includes('deleted')
    || type.includes('remove')
    || type === 'queue:completed'
    || type === 'prompt-completed'
    || type === 'prompt-failed';
}

const NARROW_SCREEN_MAX_PX = 600;
const LAYOUT_VIEWPORT_TOLERANCE_PX = 32;
const LAYOUT_VIEWPORT_TOLERANCE_RATIO = 0.1;

// A cover<->inner display transition on a Samsung foldable is not reliably
// reported through any single browser event - 'resize' can be skipped
// entirely, and when events do fire, window.screen/visualViewport can still
// report the pre-transition geometry for a frame or two. Re-measure on this
// short, bounded schedule after every trigger and stop as soon as two
// consecutive reads agree (or the schedule runs out), instead of trusting
// the first read the way a single requestAnimationFrame callback did.
const FOLD_SETTLE_DELAYS_MS = [0, 60, 150, 300, 550, 900, 1400];

function useCoverScreenCompensation() {
  useLayoutEffect(() => {
    const root = document.getElementById('root');
    if (!root) return;

    const viewport = window.visualViewport;
    const orientation = window.screen.orientation;
    let settleTimer = 0;
    let rafHandle = 0;
    let settleToken = 0;

    const clearCompensation = () => {
      delete root.dataset.orbitCoverCompensated;
      delete root.dataset.orbitNarrowLayout;
      root.style.removeProperty('width');
      root.style.removeProperty('height');
      root.style.removeProperty('max-width');
      root.style.removeProperty('transform');
      root.style.removeProperty('transform-origin');
      root.style.removeProperty('--orbit-viewport-width');
      root.style.removeProperty('--orbit-viewport-height');
      root.style.removeProperty('--orbit-cover-scale');
    };

    // Applies (or clears) compensation from a single fresh measurement and
    // returns a signature of the raw values used, so a caller can tell
    // whether consecutive reads have converged on stable post-transition
    // geometry.
    const updateCompensation = () => {
      const layoutWidth = window.innerWidth;
      const screenWidth = window.screen.width;
      const screenHeight = window.screen.height;
      const viewportScale = viewport?.scale ?? 1;
      const visualWidth = viewport && viewportScale > 0 ? viewport.width * viewportScale : screenWidth;
      const visualHeight = viewport && viewportScale > 0 ? viewport.height * viewportScale : screenHeight;
      const signature = `${layoutWidth}|${screenWidth}|${screenHeight}|${visualWidth}|${visualHeight}`;

      if (![layoutWidth, screenWidth, screenHeight, visualWidth, visualHeight].every((value) => Number.isFinite(value) && value > 0)) {
        clearCompensation();
        return signature;
      }

      const logicalWidth = Math.min(screenWidth, visualWidth);
      const logicalHeight = Math.min(screenHeight, visualHeight);
      const tolerance = Math.max(LAYOUT_VIEWPORT_TOLERANCE_PX, logicalWidth * LAYOUT_VIEWPORT_TOLERANCE_RATIO);
      const needsCompensation = screenWidth <= NARROW_SCREEN_MAX_PX && layoutWidth - logicalWidth > tolerance;

      if (!needsCompensation) {
        clearCompensation();
        return signature;
      }

      const scale = layoutWidth / logicalWidth;
      root.dataset.orbitCoverCompensated = 'true';
      root.dataset.orbitNarrowLayout = 'true';
      root.style.setProperty('--orbit-viewport-width', `${logicalWidth}px`);
      root.style.setProperty('--orbit-viewport-height', `${logicalHeight}px`);
      root.style.setProperty('--orbit-cover-scale', String(scale));
      root.style.width = `${logicalWidth}px`;
      root.style.height = `${logicalHeight}px`;
      root.style.maxWidth = 'none';
      root.style.transformOrigin = 'top left';
      root.style.transform = `scale(${scale})`;
      return signature;
    };

    const runSettleBurst = () => {
      settleToken += 1;
      const token = settleToken;
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = 0;
      }
      if (rafHandle) {
        cancelAnimationFrame(rafHandle);
        rafHandle = 0;
      }

      let previousSignature: string | null = null;
      const step = (index: number) => {
        if (token !== settleToken) return;
        rafHandle = requestAnimationFrame(() => {
          if (token !== settleToken) return;
          rafHandle = 0;
          const signature = updateCompensation();
          const converged = previousSignature !== null && signature === previousSignature;
          previousSignature = signature;
          const nextIndex = index + 1;
          if (converged || nextIndex >= FOLD_SETTLE_DELAYS_MS.length) return;
          settleTimer = window.setTimeout(() => step(nextIndex), FOLD_SETTLE_DELAYS_MS[nextIndex] - FOLD_SETTLE_DELAYS_MS[index]);
        });
      };
      step(0);
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') runSettleBurst();
    };

    // useLayoutEffect applies the fresh-launch correction before the first paint,
    // then runSettleBurst re-checks shortly after in case the initial read was stale.
    updateCompensation();
    runSettleBurst();

    window.addEventListener('resize', runSettleBurst);
    window.addEventListener('orientationchange', runSettleBurst);
    window.addEventListener('pageshow', runSettleBurst);
    window.addEventListener('focus', runSettleBurst);
    document.addEventListener('visibilitychange', handleVisibility);
    viewport?.addEventListener('resize', runSettleBurst);
    orientation?.addEventListener('change', runSettleBurst);

    // matchMedia fires on width-crossing transitions even in the cases where
    // Chrome fails to dispatch 'resize'/'orientationchange' at all on fold.
    const narrowQuery = window.matchMedia(`(max-width: ${NARROW_SCREEN_MAX_PX}px)`);
    narrowQuery.addEventListener('change', runSettleBurst);

    // ResizeObserver reports actual layout-box changes independent of any
    // window event, which is the most reliable fold-transition signal on
    // Samsung/Chrome; it does not poll, it only fires on real box changes.
    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(runSettleBurst) : null;
    resizeObserver?.observe(document.documentElement);

    return () => {
      settleToken += 1;
      if (settleTimer) clearTimeout(settleTimer);
      if (rafHandle) cancelAnimationFrame(rafHandle);
      window.removeEventListener('resize', runSettleBurst);
      window.removeEventListener('orientationchange', runSettleBurst);
      window.removeEventListener('pageshow', runSettleBurst);
      window.removeEventListener('focus', runSettleBurst);
      document.removeEventListener('visibilitychange', handleVisibility);
      viewport?.removeEventListener('resize', runSettleBurst);
      orientation?.removeEventListener('change', runSettleBurst);
      narrowQuery.removeEventListener('change', runSettleBurst);
      resizeObserver?.disconnect();
      clearCompensation();
    };
  }, []);
}

interface InstallBannerProps {
  deferredPrompt: BeforeInstallPromptEvent | null;
  isIos: boolean;
  onDismiss: () => void;
  onInstall: () => void;
}

function InstallBanner({ deferredPrompt, isIos, onDismiss, onInstall }: InstallBannerProps) {
  if (!deferredPrompt && !isIos) {
    return null;
  }

  return (
    <div
      style={{
        position: 'absolute',
        left: 12,
        right: 12,
        bottom: 12,
        background: orbitTokens.surface,
        borderRadius: 16,
        border: `1px solid ${orbitTokens.amberLine}`,
        padding: '14px 14px 14px',
        boxShadow: orbitTokens.shadowCard,
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        zIndex: 20,
        fontFamily: orbitTokens.sans,
      }}
    >
      <div
        style={{
          width: 46,
          height: 46,
          borderRadius: 11,
          overflow: 'hidden',
          flexShrink: 0,
          background: orbitTokens.bgRaised,
          border: `1px solid ${orbitTokens.border}`,
          display: 'grid',
          placeItems: 'center',
        }}
      >
        <img src="orbit-icon-512.png" alt="" style={{ width: 44, height: 44 }} />
      </div>
      <div style={{ flex: 1, minWidth: 0, paddingRight: 8 }}>
        <div style={{ fontSize: 14.5, fontWeight: 700, color: orbitTokens.textHi, letterSpacing: -0.2 }}>
          Install Orbit
        </div>
        <div style={{ fontSize: 12, color: orbitTokens.text, lineHeight: 1.4, marginTop: 2, textWrap: 'pretty' }}>
          One tap to add it to your home screen - opens fullscreen, like a native app.
        </div>
      </div>
      <button
        type="button"
        onClick={onInstall}
        style={{
          background: orbitTokens.amber,
          color: '#fff',
          border: 'none',
          padding: '10px 14px',
          borderRadius: 10,
          fontSize: 13,
          fontWeight: 700,
          fontFamily: orbitTokens.sans,
          cursor: 'pointer',
          flexShrink: 0,
          letterSpacing: -0.1,
          boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.18), 0 6px 14px -6px rgba(123,79,30,0.5)',
        }}
      >
        Install
      </button>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss install banner"
        style={{
          position: 'absolute',
          top: 6,
          right: 6,
          width: 26,
          height: 26,
          borderRadius: 999,
          background: 'transparent',
          border: 'none',
          color: orbitTokens.textMuted,
          display: 'grid',
          placeItems: 'center',
          cursor: 'pointer',
          fontSize: 18,
          lineHeight: 1,
        }}
      >
        x
      </button>
    </div>
  );
}

export default function App({ onSelect, initialTab }: Partial<MachinePickerProps> & { initialTab?: string }) {
  useLayoutEffect(watchTheme, []);
  useCoverScreenCompensation();
  const { token, setToken, clearToken, validating, authError, retryAuth } = useAuth();
  const [activeTab, setActiveTab] = useState<TabId>(() => initialTab ? normalizeActiveTab(initialTab) : getInitialActiveTab());
  const [showSettings, setShowSettings] = useState(false);
  const [tabResetKey, setTabResetKey] = useState(0);
  const [apolloSessionId, setApolloSessionId] = useState<string | null>(null);
  const [openAgentSessionSheet, setOpenAgentSessionSheet] = useState(false);
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installDismissed, setInstallDismissed] = useState(() => localStorage.getItem('orbit-install-dismissed') === 'true');
  const [installHidden, setInstallHidden] = useState(false);
  const [installToast, setInstallToast] = useState<string | null>(null);
  const [pipelineFeed, setPipelineFeed] = useState<Map<string, PipelineFeedItem>>(() => new Map());
  const installToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Real-time pipeline updates over SSE (/events/stream). The hook re-broadcasts
  // typed queue/prompt events as window 'orbit:sse' CustomEvents that Pipeline
  // listens for.
  useEventStream(validating ? null : token);

  // #8055: one fingerprint when the app opens unlocks approvals for six hours.
  useEffect(() => {
    if (!validating && token) void unlockPhoneApprovalsOnLaunch();
  }, [validating, token]);

  useEffect(() => {
    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setDeferredPrompt(event as BeforeInstallPromptEvent);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    return () => window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
  }, []);

  useEffect(() => {
    const onSse = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (!hasStatusPayload(detail)) return;

      const status = String(detail.status ?? '').trim().toLowerCase();
      if (!status) return;
      const key = pipelineEventKey(detail);
      if (!key) return;

      setPipelineFeed((current) => {
        const next = new Map(current);
        if (isPipelineRemovalEvent(detail, status)) {
          next.delete(key);
        } else {
          next.set(key, { status });
        }
        return next;
      });
    };

    window.addEventListener('orbit:sse', onSse);
    return () => window.removeEventListener('orbit:sse', onSse);
  }, []);

  const handleTabChange = (tab: TabId) => {
    if (tab === activeTab) {
      setTabResetKey((k) => k + 1);
    }
    setActiveTab(tab);
    window.dispatchEvent(new CustomEvent('orbit:mobile-tab', { detail: tab }));
    if (tab !== 'apollo') {
      setApolloSessionId(null);
      setOpenAgentSessionSheet(false);
    }
    localStorage.setItem('orbit-active-tab', tab);
  };

  const showInstallToast = (message: string) => {
    if (installToastTimerRef.current) {
      clearTimeout(installToastTimerRef.current);
    }
    setInstallToast(message);
    installToastTimerRef.current = setTimeout(() => setInstallToast(null), 3000);
  };

  const handleInstallDismiss = () => {
    localStorage.setItem('orbit-install-dismissed', 'true');
    setInstallDismissed(true);
  };

  const handleInstall = async () => {
    if (isStandaloneMode()) {
      setInstallHidden(true);
      return;
    }

    if (deferredPrompt) {
      await deferredPrompt.prompt();
      await deferredPrompt.userChoice.catch(() => null);
      setDeferredPrompt(null);
      setInstallHidden(true);
      return;
    }

    if (isIosInstallCandidate()) {
      showInstallToast('Tap Share -> Add to Home Screen');
    }
  };

  const standalone = isStandaloneMode();
  const iosInstallCandidate = isIosInstallCandidate();
  const installAvailable = !standalone && (Boolean(deferredPrompt) || iosInstallCandidate);
  const showInstallBanner =
    activeTab === 'pipeline' && installAvailable && !installDismissed && !installHidden;
  const pendingCount = Math.min(9, [...pipelineFeed.values()].filter((item) => item.status === 'pending').length);
  const live = activeTab !== 'pipeline' && [...pipelineFeed.values()].some((item) => item.status === 'running');

  if (validating) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6" role="status" aria-live="polite">
        <div className="mb-4 h-9 w-9 animate-spin rounded-full border-4 border-orbit-border border-t-orbit-blue" />
        <p className="text-sm text-orbit-muted">Checking your Orbit connection...</p>
      </div>
    );
  }

  if (!token) {
    return (
      <ConnectScreen
        onConnect={setToken}
        initialError={authError}
        onRetry={authError && authError !== 'invalid_token' ? retryAuth : undefined}
      />
    );
  }

  return (
    <div className="flex flex-col h-full bg-orbit-bg">
      <TopBar
        title="Orbit"
        subtitle="mobile mission control"
        actions={<>{onSelect && <NodeSwitcher onSelect={node => onSelect(node, activeTab)} />}<IconBtn icon="settings" label="Open settings" color={orbitTokens.textMuted} onClick={() => setShowSettings(true)} /></>}
      />

      <main className="flex-1 overflow-hidden">
        <ErrorBoundary key={`${activeTab}-${tabResetKey}`}>
          {activeTab === 'pipeline' && (
            <div style={{ position: 'relative', height: '100%', overflow: 'hidden' }}>
              <Pipeline />
              {showInstallBanner && (
                <InstallBanner
                  deferredPrompt={deferredPrompt}
                  isIos={iosInstallCandidate}
                  onDismiss={handleInstallDismiss}
                  onInstall={handleInstall}
                />
              )}
            </div>
          )}
          {activeTab === 'projects' && <Projects resetKey={tabResetKey} />}
          {activeTab === 'captures' && <Captures />}
          {activeTab === 'cli' && <CLI />}
          {activeTab === 'apollo' && (apolloSessionId
            ? <AgentSessions initialSessionId={apolloSessionId} onBack={() => setApolloSessionId(null)} onNewSession={() => { setApolloSessionId(null); setOpenAgentSessionSheet(true); }} />
            : <Chat onOpenSession={setApolloSessionId} openAgentSessionSheet={openAgentSessionSheet} onAgentSessionSheetOpened={() => setOpenAgentSessionSheet(false)} />)}
        </ErrorBoundary>
      </main>

      <TabBar active={activeTab} onChange={handleTabChange} pendingCount={pendingCount} live={live} />

      {showSettings && (
        <Settings
          installAvailable={installAvailable}
          onClose={() => setShowSettings(false)}
          onInstall={handleInstall}
          onSignOut={() => { clearToken(); setShowSettings(false); }}
        />
      )}

      {installToast && (
        <div className="fixed bottom-24 left-4 right-4 bg-orbit-surface border border-orbit-border rounded-xl px-4 py-3 text-sm text-orbit-muted text-center shadow-lg" style={{ zIndex: 70 }}>
          {installToast}
        </div>
      )}

    </div>
  );
}

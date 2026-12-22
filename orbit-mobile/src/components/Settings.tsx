import { frameHandle } from '../services/accountSession';
import type { CSSProperties, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { withDeadline } from '../services/requestDeadline.js';
import {
  api,
  type ApolloPersonality,
  type PushNotificationCategory,
  type PushPreferences,
  type PushSubscriptionPayload,
} from '../services/api';
import { orbitTokens as OB } from './mobile';
import { Icon, type MobileIconName } from './mobile/Icon';
import { copyWebVersionLink, getWebVersionUrl, shareWebVersionLink } from './mobile/webVersion';
import { PhoneApprovalSettings } from './mobile/PhoneApprovalSettings';
import { applyTheme, THEME_EVENT } from '../services/theme';
import { runningPwaBuild, type PwaBuildIdentity } from '../services/pwaBuild';
import {
  classifyDeploymentState,
  consumePwaUpdateResult,
  createPwaUpdateController,
  DEPLOYMENT_STATE,
  type PwaDeploymentState,
  type PwaSourceFreshness,
} from '../services/pwaUpdate.js';

type SegmentId = 'light' | 'dark' | 'auto';
type PinnedDefaultTab = 'last-used' | 'pipeline' | 'apollo' | 'projects';
type PushAvailability = 'checking' | 'ready' | 'unsupported' | 'insecure' | 'ios-not-installed' | 'service-worker-unavailable';

const APOLLO_PERSONALITY_OPTIONS: Array<{ value: ApolloPersonality; label: string; description: string }> = [
  { value: 'collaborative', label: 'Collaborative', description: 'Teaching mode. Explains the why, thinks out loud, and guides the next step.' },
  { value: 'professional', label: 'Professional', description: 'Concise and precise. Maximum signal, minimum words.' },
  { value: 'casual', label: 'Casual', description: 'Direct and warm. Feels like a senior dev friend.' },
  { value: 'pirate', label: 'Pirate', description: 'Arrr-mode for entertainment. May mask technical nuance if you are not careful.' },
];

const DEFAULT_PUSH_PREFERENCES: PushPreferences = {
  prompt_completed: true,
  diary_update: true,
  queue_update: false,
};
const PUSH_SUBSCRIPTION_ID_KEY = 'orbit-push-subscription-id';

const PUSH_CATEGORY_LABELS: Record<PushNotificationCategory, string> = {
  prompt_completed: 'Prompt completed',
  diary_update: 'Diary update',
  queue_update: 'Queue update',
};

interface Props {
  installAvailable: boolean;
  onClose: () => void;
  onInstall: () => void;
  onSignOut: () => void;
}

interface SegmentValue {
  id: SegmentId;
  label: string;
  on?: boolean;
}

interface SettingsRowProps {
  icon: MobileIconName;
  label: string;
  detail?: string;
  accent?: string;
  disabled?: boolean;
  kind?: 'nav' | 'value' | 'status' | 'toggle' | 'segmented' | 'select' | 'display';
  value?: string | boolean | SegmentValue[];
  isLast?: boolean;
  onClick?: () => void;
  onSegmentChange?: (id: SegmentId) => void;
  onSelectChange?: (value: string) => void;
}

function readStoredValue<T extends string>(key: string, fallback: T, allowed: readonly T[]): T {
  const stored = localStorage.getItem(key);
  return allowed.includes(stored as T) ? (stored as T) : fallback;
}

function readStoredBoolean(key: string, fallback: boolean): boolean {
  const stored = localStorage.getItem(key);
  if (stored === 'true') return true;
  if (stored === 'false') return false;
  return fallback;
}

function isIosDevice(): boolean {
  return /iphone|ipad|ipod/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isInstalledPwa(): boolean {
  const standaloneNavigator = navigator as Navigator & { standalone?: boolean };
  return window.matchMedia('(display-mode: standalone)').matches || standaloneNavigator.standalone === true;
}

function getStaticPushAvailability(): PushAvailability {
  if (!window.isSecureContext || window.location.protocol !== 'https:') return 'insecure';
  if (isIosDevice() && !isInstalledPwa()) return 'ios-not-installed';
  if (!('Notification' in window) || !('PushManager' in window)) return 'unsupported';
  if (!('serviceWorker' in navigator)) return 'service-worker-unavailable';
  return 'ready';
}

function normalizePushPreferences(values?: Partial<PushPreferences> | null): PushPreferences {
  const preferences = values ?? {};
  return {
    prompt_completed: typeof preferences.prompt_completed === 'boolean' ? preferences.prompt_completed : true,
    diary_update: typeof preferences.diary_update === 'boolean' ? preferences.diary_update : true,
    queue_update: typeof preferences.queue_update === 'boolean' ? preferences.queue_update : false,
  };
}

function urlBase64ToArrayBuffer(value: string): ArrayBuffer {
  const padding = '='.repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/g, '+').replace(/_/g, '/');
  const decoded = window.atob(base64);
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index += 1) bytes[index] = decoded.charCodeAt(index);
  return bytes.buffer;
}

function serializePushSubscription(subscription: PushSubscription, preferences: PushPreferences): PushSubscriptionPayload {
  const json = subscription.toJSON();
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!subscription.endpoint || !p256dh || !auth) throw new Error('Browser returned an incomplete push subscription');
  return {
    endpoint: subscription.endpoint,
    keys: { p256dh, auth },
    categories: preferences,
  };
}

function SettingsRow({
  icon,
  label,
  detail,
  accent = OB.amber,
  disabled = false,
  kind = 'nav',
  value,
  isLast,
  onClick,
  onSegmentChange,
  onSelectChange,
}: SettingsRowProps) {
  const interactive = Boolean(onClick) && !disabled;
  const segments = Array.isArray(value) ? value : [];

  const content = (
    <>
      <span
        style={{
          width: 30,
          height: 30,
          borderRadius: 8,
          background: 'rgba(123,79,30,0.10)',
          display: 'grid',
          placeItems: 'center',
          flexShrink: 0,
          opacity: disabled ? 0.48 : 1,
        }}
      >
        <Icon name={icon} size={17} style={{ color: accent, flexShrink: 0 }} />
      </span>
      <div style={{ flex: 1, minWidth: 0, opacity: disabled ? 0.55 : 1 }}>
        <div style={{ fontSize: 14, fontWeight: 600, color: OB.textHi, letterSpacing: -0.15 }}>{label}</div>
        {detail && (
          <div
            style={{
              fontFamily: OB.mono,
              fontSize: 10.5,
              color: OB.textMuted,
              marginTop: 1,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {detail}
          </div>
        )}
      </div>
      {kind === 'nav' && <Icon name="chevron_right" size={17} style={{ color: OB.textDim }} />}
      {kind === 'value' && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, opacity: disabled ? 0.55 : 1 }}>
          <span style={{ fontFamily: OB.mono, fontSize: 12, color: OB.textMuted }}>{String(value || '')}</span>
          <Icon name="chevron_right" size={17} style={{ color: OB.textDim }} />
        </span>
      )}
      {kind === 'status' && (
        <span
          style={{
            fontFamily: OB.mono,
            fontSize: 11.5,
            color: value === 'Enabled' ? OB.green : value === 'Blocked by browser' ? OB.red : OB.textMuted,
          }}
        >
          {String(value || '')}
        </span>
      )}
      {kind === 'toggle' && (
        <span
          style={{
            width: 44,
            height: 26,
            borderRadius: 999,
            background: value ? OB.amber : '#D6C9AE',
            position: 'relative',
            flexShrink: 0,
            boxShadow: 'inset 0 1px 0 rgba(0,0,0,0.06)',
          }}
        >
          <span
            style={{
              position: 'absolute',
              top: 2,
              left: value ? 20 : 2,
              width: 22,
              height: 22,
              borderRadius: 999,
              background: '#fff',
              boxShadow: '0 1px 3px rgba(60,40,15,0.20)',
              transition: 'left 140ms ease',
            }}
          />
        </span>
      )}
      {kind === 'segmented' && (
        <div
          style={{
            display: 'inline-flex',
            background: OB.bg,
            padding: 2,
            borderRadius: 8,
            border: `1px solid ${OB.border}`,
          }}
        >
          {segments.map((segment) => (
            <button
              key={segment.id}
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onSegmentChange?.(segment.id);
              }}
              style={{
                padding: '4px 9px',
                borderRadius: 6,
                background: segment.on ? OB.amber : 'transparent',
                color: segment.on ? '#fff' : OB.textMuted,
                fontSize: 11,
                fontWeight: segment.on ? 700 : 500,
                fontFamily: OB.sans,
                letterSpacing: -0.1,
                border: 'none',
                cursor: 'pointer',
              }}
            >
              {segment.label}
            </button>
          ))}
        </div>
      )}
      {kind === 'select' && (
        <select
          aria-label={label}
          value={String(value || '')}
          onChange={(event) => onSelectChange?.(event.target.value)}
          style={{
            maxWidth: 126,
            padding: '6px 24px 6px 8px',
            borderRadius: 7,
            border: `1px solid ${OB.border}`,
            background: OB.bg,
            color: OB.text,
            fontFamily: OB.sans,
            fontSize: 11.5,
            cursor: 'pointer',
          }}
        >
          <option value="last-used">Last used</option>
          <option value="pipeline">Pipeline</option>
          <option value="apollo">Apollo</option>
          <option value="projects">Projects</option>
        </select>
      )}
    </>
  );

  const style: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: 12,
    width: '100%',
    padding: '12px 14px',
    minHeight: 52,
    borderBottom: isLast ? 'none' : `1px solid ${OB.border}`,
    background: 'transparent',
    borderTop: 'none',
    borderLeft: 'none',
    borderRight: 'none',
    textAlign: 'left',
    fontFamily: OB.sans,
    cursor: interactive ? 'pointer' : 'default',
  };

  if (interactive || kind === 'segmented') {
    return (
      <button type="button" disabled={disabled} onClick={onClick} style={style}>
        {content}
      </button>
    );
  }

  return <div style={style}>{content}</div>;
}

function SheetLabel({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        padding: '16px 16px 6px',
        fontSize: 10.5,
        fontWeight: 700,
        color: OB.textMuted,
        textTransform: 'uppercase',
        letterSpacing: 1.2,
      }}
    >
      {children}
    </div>
  );
}

function SettingsCard({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        margin: '0 12px',
        background: OB.surface,
        borderRadius: 14,
        border: `1px solid ${OB.border}`,
        overflow: 'hidden',
      }}
    >
      {children}
    </div>
  );
}

export default function Settings({ installAvailable, onClose, onInstall, onSignOut }: Props) {
  const [showConfirm, setShowConfirm] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartStatus, setRestartStatus] = useState<'idle' | 'polling' | 'timeout' | 'done' | 'error'>('idle');
  const [restartError, setRestartError] = useState<string | null>(null);
  const [restartPath, setRestartPath] = useState<'graceful' | 'forceful' | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [theme, setTheme] = useState(() => readStoredValue('orbit-theme', 'light', ['light', 'dark', 'auto']));
  const [offlineQueue, setOfflineQueue] = useState(() => readStoredBoolean('orbit-offline-queue', true));
  const [pinnedDefaultTab, setPinnedDefaultTab] = useState<PinnedDefaultTab>(() => readStoredValue('orbit-pinned-default-tab', 'last-used', ['last-used', 'pipeline', 'apollo', 'projects']));
  const [apolloPersonality, setApolloPersonality] = useState<ApolloPersonality | null>(null);
  const [personalityError, setPersonalityError] = useState<string | null>(null);
  const personalityGeneration = useRef(0);
  const [requestingPermission, setRequestingPermission] = useState(false);
  const [apolloPersonalityBusy, setApolloPersonalityBusy] = useState(false);
  const [pushAvailability, setPushAvailability] = useState<PushAvailability>('checking');
  const [pushPermission, setPushPermission] = useState<NotificationPermission>('default');
  const [pushSubscription, setPushSubscription] = useState<PushSubscription | null>(null);
  const [pushSubscriptionId, setPushSubscriptionId] = useState<string | null>(() => localStorage.getItem(PUSH_SUBSCRIPTION_ID_KEY));
  const [pushPreferences, setPushPreferences] = useState<PushPreferences>({ ...DEFAULT_PUSH_PREFERENCES });
  const [pushBusy, setPushBusy] = useState(false);
  const [pendingPushCategory, setPendingPushCategory] = useState<PushNotificationCategory | null>(null);
  const [testingPushCategory, setTestingPushCategory] = useState<PushNotificationCategory | null>(null);
  const [newestBuild, setNewestBuild] = useState<PwaBuildIdentity | null>(null);
  const [sourceFreshness, setSourceFreshness] = useState<PwaSourceFreshness | null>(null);
  const [deploymentState, setDeploymentState] = useState<PwaDeploymentState | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateDetail, setUpdateDetail] = useState('Checking deployed build identity…');
  const [showForceUpdateConfirm, setShowForceUpdateConfirm] = useState(false);
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const knownPushSubscriptionIdRef = useRef<string | null>(localStorage.getItem(PUSH_SUBSCRIPTION_ID_KEY));
  const revocationCleanupRef = useRef<string | null>(null);
  const pwaUpdateRef = useRef(createPwaUpdateController());

  const serverUrl = window.location.origin;
  const webVersionUrl = getWebVersionUrl(window.location.origin);
  const webNavigator = navigator as Navigator & { share?: (data: ShareData) => Promise<void> };
  const webVersionCanShare = typeof webNavigator.share === 'function';
  const buildTimestamp = new Date(runningPwaBuild.buildTime).toLocaleString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  const pushEnabled = pushAvailability === 'ready'
    && pushPermission === 'granted'
    && Boolean(pushSubscription)
    && Boolean(pushSubscriptionId);
  const pushStatus = pushPermission === 'denied'
    ? 'Blocked by browser'
    : pushEnabled ? 'Enabled' : 'Not enabled';

  const pushHelp = (() => {
    if (pushAvailability === 'checking') return 'Checking notification support…';
    if (pushAvailability === 'insecure') return 'Notifications require a secure HTTPS connection';
    if (pushAvailability === 'ios-not-installed') return 'Add Orbit to your Home Screen before enabling notifications';
    if (pushAvailability === 'unsupported') return 'This browser does not support Web Push notifications';
    if (pushAvailability === 'service-worker-unavailable') return 'The Orbit service worker is unavailable';
    if (pushPermission === 'denied') return 'Allow notifications in your browser settings to enable them again';
    if (pushPermission === 'granted' && !pushSubscription) return 'Browser permission is granted. Tap Enable notifications to connect this device.';
    return pushEnabled ? 'This device is subscribed to Orbit notifications.' : 'Choose which Orbit updates can reach this device.';
  })();

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  };

  useEffect(() => {
    const completed = consumePwaUpdateResult(sessionStorage, runningPwaBuild.buildId);
    if (completed) showToast(completed);
    void pwaUpdateRef.current.newestBuild().then((result) => {
      if (result.status === 'ok' && result.build) {
        setNewestBuild(result.build as PwaBuildIdentity);
        setSourceFreshness(result.freshness ?? null);
        const classification = classifyDeploymentState({
          runningBuildId: runningPwaBuild.buildId,
          build: result.build,
          freshness: result.freshness ?? null,
        });
        setDeploymentState(classification.state);
        setUpdateDetail(deploymentDetail(classification.state, result.freshness ?? null));
      } else if (result.status === 'offline') {
        setUpdateDetail('Offline — reconnect to check for updates');
      } else if (result.status === 'deployment-behind') {
        setUpdateDetail('The deployed app is behind this release and has no usable build identity');
      } else {
        setUpdateDetail('Could not verify the deployed build');
      }
    });
  }, []);

  const handleOpenWebVersion = () => {
    const opened = window.open(webVersionUrl, '_blank', 'noopener,noreferrer');
    showToast(opened === null ? 'Browser requested. If it did not open, use the address below.' : 'Browser opened. The clean address is available below.');
  };

  const handleCopyWebVersion = async () => {
    const result = await copyWebVersionLink(webVersionUrl, navigator.clipboard);
    showToast(result.message);
  };

  const handleShareWebVersion = async () => {
    const result = await shareWebVersionLink(webVersionUrl, {
      clipboard: navigator.clipboard,
      share: webNavigator.share?.bind(webNavigator),
    });
    showToast(result.message);
  };

  const refreshPushState = async () => {
    const availability = getStaticPushAvailability();
    setPushAvailability(availability);
    if (availability !== 'ready') {
      setPushSubscription(null);
      return;
    }

    const registration = await navigator.serviceWorker.getRegistration('/mobile/').catch(() => undefined);
    if (!registration?.active) {
      setPushAvailability('service-worker-unavailable');
      setPushSubscription(null);
      return;
    }

    const permission = Notification.permission;
    setPushPermission(permission);
    const currentSubscription = await registration.pushManager.getSubscription().catch(() => null);
    setPushSubscription(currentSubscription);
    const storedSubscriptionId = localStorage.getItem(PUSH_SUBSCRIPTION_ID_KEY);
    knownPushSubscriptionIdRef.current = storedSubscriptionId;
    setPushSubscriptionId(storedSubscriptionId);

    if (permission === 'denied') {
      if (storedSubscriptionId && revocationCleanupRef.current !== storedSubscriptionId) {
        revocationCleanupRef.current = storedSubscriptionId;
        void api.removePushSubscription(storedSubscriptionId).catch(() => {}).finally(() => {
          localStorage.removeItem(PUSH_SUBSCRIPTION_ID_KEY);
          knownPushSubscriptionIdRef.current = null;
          setPushSubscriptionId(null);
        });
      }
      return;
    }

    if (!currentSubscription && storedSubscriptionId) {
      void api.removePushSubscription(storedSubscriptionId).catch(() => {}).finally(() => {
        localStorage.removeItem(PUSH_SUBSCRIPTION_ID_KEY);
        knownPushSubscriptionIdRef.current = null;
        setPushSubscriptionId(null);
      });
      return;
    }

    if (permission === 'granted' && currentSubscription && storedSubscriptionId) {
      try {
        const status = await api.getPushStatus(storedSubscriptionId);
        if (status.subscription) {
          setPushPreferences(normalizePushPreferences(status.subscription.preferences));
        } else {
          localStorage.removeItem(PUSH_SUBSCRIPTION_ID_KEY);
          knownPushSubscriptionIdRef.current = null;
          setPushSubscriptionId(null);
        }
      } catch {
        // Keep the last known device ID while the authenticated Orbit server is temporarily unavailable.
      }
    }
  };

  useEffect(() => {
    void refreshPushState();
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') void refreshPushState();
    };
    window.addEventListener('focus', refreshWhenVisible);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      window.removeEventListener('focus', refreshWhenVisible);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, []);

  useEffect(() => {
    let active = true;
    const refresh = () => {
      const generation = ++personalityGeneration.current;
      void api.getSettings()
      .then((settings) => {
        if (!active || generation !== personalityGeneration.current) return;
        const personality = settings.apolloPersonality;
        setApolloPersonality(personality && APOLLO_PERSONALITY_OPTIONS.some((option) => option.value === personality) ? personality : 'casual');
        setPersonalityError(null);
      })
      .catch(() => {
        if (active) setPersonalityError('Conversation style could not be verified. Reconnect or reopen Settings to retry.');
      });
    };
    const onEvent = (event: Event) => { if ((event as CustomEvent).detail?.type === 'config-updated') refresh(); };
    refresh();
    window.addEventListener('orbit:sse', onEvent);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    return () => { active = false; window.removeEventListener('orbit:sse', onEvent); window.removeEventListener('focus', refresh); window.removeEventListener('online', refresh); };
  }, []);

  const handleEnableNotifications = async () => {
    const availability = getStaticPushAvailability();
    setPushAvailability(availability);
    if (availability !== 'ready' || pushBusy) return;

    setPushBusy(true);
    let createdSubscription: PushSubscription | null = null;
    try {
      let permission = Notification.permission;
      if (permission === 'default') {
        // Remove the in-app scrim before the native sheet, preserving this click's activation.
        flushSync(() => setRequestingPermission(true));
        const permissionRequest = Notification.requestPermission();
        try { permission = await withDeadline(() => permissionRequest, 30_000, 'Notification permission was not answered. Retry Enable notifications.'); }
        finally { setRequestingPermission(false); }
      }
      setPushPermission(permission);
      if (permission === 'denied') {
        const revokedSubscriptionId = knownPushSubscriptionIdRef.current;
        if (revokedSubscriptionId) await api.removePushSubscription(revokedSubscriptionId).catch(() => {});
        localStorage.removeItem(PUSH_SUBSCRIPTION_ID_KEY);
        knownPushSubscriptionIdRef.current = null;
        setPushSubscriptionId(null);
        showToast('Notifications are blocked by the browser');
        return;
      }
      if (permission !== 'granted') {
        showToast('Notification permission was not granted');
        return;
      }

      const registration = await navigator.serviceWorker.getRegistration('/mobile/');
      if (!registration?.active) {
        setPushAvailability('service-worker-unavailable');
        showToast('The active Orbit service worker is unavailable');
        return;
      }

      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        const publicKey = await api.getPushPublicKey();
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToArrayBuffer(publicKey),
        });
        createdSubscription = subscription;
      }

      const response = await api.subscribePush(serializePushSubscription(subscription, DEFAULT_PUSH_PREFERENCES));
      const subscriptionId = response.subscription?.id;
      if (!subscriptionId) throw new Error('Orbit did not return a push subscription ID');
      localStorage.setItem(PUSH_SUBSCRIPTION_ID_KEY, subscriptionId);
      knownPushSubscriptionIdRef.current = subscriptionId;
      revocationCleanupRef.current = null;
      setPushSubscription(subscription);
      setPushSubscriptionId(subscriptionId);
      setPushPreferences(normalizePushPreferences(response.subscription?.preferences));
      showToast('Notifications enabled');
    } catch (error) {
      if (createdSubscription) await createdSubscription.unsubscribe().catch(() => false);
      showToast(error instanceof Error ? error.message : 'Could not enable notifications');
    } finally {
      setPushBusy(false);
    }
  };

  const handleDisableNotifications = async () => {
    if (!pushSubscription || !pushSubscriptionId || pushBusy) return;
    setPushBusy(true);
    let serverCleanupFailed = false;
    try {
      await api.removePushSubscription(pushSubscriptionId).catch(() => {
        serverCleanupFailed = true;
      });
      const unsubscribed = await pushSubscription.unsubscribe();
      if (!unsubscribed) throw new Error('Browser could not remove this subscription');
      localStorage.removeItem(PUSH_SUBSCRIPTION_ID_KEY);
      knownPushSubscriptionIdRef.current = null;
      setPushSubscription(null);
      setPushSubscriptionId(null);
      setPushPreferences({ ...DEFAULT_PUSH_PREFERENCES });
      showToast(serverCleanupFailed ? 'Disabled on this device; server cleanup will retry later' : 'Notifications disabled');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not disable notifications');
    } finally {
      setPushBusy(false);
    }
  };

  const togglePushCategory = async (category: PushNotificationCategory) => {
    if (!pushEnabled || !pushSubscriptionId || pendingPushCategory) return;
    const nextPreferences = { ...pushPreferences, [category]: !pushPreferences[category] };
    setPendingPushCategory(category);
    try {
      const response = await api.updatePushPreferences(pushSubscriptionId, nextPreferences);
      if (!response.subscription) throw new Error('Push subscription is no longer registered');
      setPushPreferences(nextPreferences);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not update notification preferences');
    } finally {
      setPendingPushCategory(null);
    }
  };

  const sendPushTest = async (category: PushNotificationCategory) => {
    if (!pushEnabled || !pushSubscriptionId || testingPushCategory) return;
    if (!pushPreferences[category]) {
      showToast(`Turn on ${PUSH_CATEGORY_LABELS[category].toLowerCase()} to test this notification`);
      return;
    }
    setTestingPushCategory(category);
    try {
      await api.sendPushTest(pushSubscriptionId, category);
      showToast(`${PUSH_CATEGORY_LABELS[category]} test sent`);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not send test notification');
    } finally {
      setTestingPushCategory(null);
    }
  };

  const updateTheme = (id: SegmentId) => {
    if (id !== 'light' && id !== 'dark' && id !== 'auto') return;
    setTheme(id);
    localStorage.setItem('orbit-theme', id);
    applyTheme(id);
    window.dispatchEvent(new Event(THEME_EVENT));
  };

  const toggleOfflineQueue = () => {
    setOfflineQueue((current) => {
      const next = !current;
      localStorage.setItem('orbit-offline-queue', String(next));
      return next;
    });
  };

  const updatePinnedDefaultTab = (value: string) => {
    if (value !== 'last-used' && value !== 'pipeline' && value !== 'apollo' && value !== 'projects') return;
    setPinnedDefaultTab(value);
    localStorage.setItem('orbit-pinned-default-tab', value);
  };

  const updateApolloPersonality = async (personality: ApolloPersonality) => {
    if (apolloPersonalityBusy || personality === apolloPersonality) return;
    const previousPersonality = apolloPersonality;
    personalityGeneration.current += 1;
    setApolloPersonality(personality);
    setApolloPersonalityBusy(true);
    try {
      const settings = await api.updateSettings({ apolloPersonality: personality });
      setApolloPersonality(settings.apolloPersonality ?? personality);
      setPersonalityError(null);
    } catch (error) {
      setApolloPersonality(previousPersonality);
      showToast(error instanceof Error ? error.message : 'Could not save conversation style');
    } finally {
      setApolloPersonalityBusy(false);
    }
  };

  // #7173 — one sentence per deployment state. "Already up to date" appears only
  // for UP_TO_DATE, which requires this app, the deployment, and the integrated
  // app source to be the same source. The other states say which of the three
  // disagrees instead of collapsing into "current".
  const deploymentDetail = (state: PwaDeploymentState, freshness: PwaSourceFreshness | null) => {
    switch (state) {
      case DEPLOYMENT_STATE.UP_TO_DATE:
        return 'Already up to date — this app, the deployed bundle, and the integrated app source all match';
      case DEPLOYMENT_STATE.NEWER_DEPLOYED:
        return freshness?.status === 'stale'
          ? 'A newer deployed build is available, but it is still behind the integrated app source'
          : 'A newer deployed build is available';
      case DEPLOYMENT_STATE.BUNDLE_BEHIND_SOURCE:
        return `This app matches the deployed bundle, but that bundle is behind the integrated app source. ${freshness?.detail || 'A rebuild is required.'}`;
      default:
        return 'This app matches the deployed bundle. The integrated app source could not be verified.';
    }
  };

  // Only names already in MobileIconName: a check when the bundle is provably
  // built from the integrated source, a restart glyph when a rebuild is owed,
  // and a neutral link when the server could not tell us.
  const sourceRowIcon: MobileIconName = sourceFreshness?.status === 'stale'
    ? 'restart_alt'
    : sourceFreshness?.status === 'fresh' ? 'task_alt' : 'link';

  const sourceRowDetail = () => {
    if (!sourceFreshness) return 'Integrated app source could not be verified';
    if (sourceFreshness.status === 'fresh') return 'Deployed bundle was built from the integrated app source';
    if (sourceFreshness.status === 'stale') {
      return sourceFreshness.rebuild?.instruction
        || sourceFreshness.recovery?.instruction
        || 'Deployed bundle is behind the integrated app source — a rebuild is required';
    }
    return sourceFreshness.detail || 'Integrated app source could not be verified';
  };

  const runPwaUpdate = async (force = false) => {
    if (updateBusy) return;
    setUpdateBusy(true);
    try {
    setUpdateDetail(force ? 'Fetching a fresh worker and clearing only Orbit app caches…' : 'Checking for an Orbit update…');
    const result = force
      ? await pwaUpdateRef.current.force({ runningBuildId: runningPwaBuild.buildId })
      : await pwaUpdateRef.current.check({ runningBuildId: runningPwaBuild.buildId });
    if ('build' in result && result.build) setNewestBuild(result.build as PwaBuildIdentity);
    if ('freshness' in result && result.freshness !== undefined) setSourceFreshness(result.freshness ?? null);
    if (result.status === 'current') {
      const classification = classifyDeploymentState({
        runningBuildId: runningPwaBuild.buildId,
        build: result.build ?? null,
        freshness: result.freshness ?? null,
      });
      setDeploymentState(classification.state);
      setUpdateDetail(deploymentDetail(classification.state, result.freshness ?? null));
      showToast(classification.state === DEPLOYMENT_STATE.UP_TO_DATE
        ? 'Orbit is already up to date'
        : 'Orbit matches the deployed bundle, but its source could not be confirmed');
    } else if (result.status === 'bundle-behind-source') {
      // Updating this device cannot fix this: the deployment itself needs a
      // rebuild. Say so instead of offering another update round-trip.
      setDeploymentState(DEPLOYMENT_STATE.BUNDLE_BEHIND_SOURCE);
      setUpdateDetail(deploymentDetail(DEPLOYMENT_STATE.BUNDLE_BEHIND_SOURCE, result.freshness ?? null));
      showToast('The deployed bundle is behind the app source. It needs to be rebuilt and redeployed.');
    } else if (result.status === 'reloading') {
      setUpdateDetail('New worker controls this page. Restarting Orbit…');
    } else if (result.status === 'offline') {
      setUpdateDetail('Offline — reconnect and try again. Nothing was reset.');
      showToast('You are offline. Update remains retryable.');
    } else {
      const detail = result.error || 'Update failed. You can retry safely.';
      setUpdateDetail(detail);
      showToast(detail);
    }
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Update failed. Retry safely.';
      setUpdateDetail(detail);
      showToast(detail);
    } finally { setUpdateBusy(false); }
  };

  const stopPolling = () => {
    if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
    if (pollTimeoutRef.current) clearTimeout(pollTimeoutRef.current);
    pollIntervalRef.current = null;
    pollTimeoutRef.current = null;
  };

  const handleRestartConfirm = async () => {
    setShowConfirm(false);
    setRestarting(true);
    setRestartStatus('polling');
    setRestartError(null);
    setRestartPath(null);

    const result = await api.restartServer();

    if (!result.ok) {
      setRestarting(false);
      setRestartStatus('error');
      setRestartError(result.error || 'Restart failed');
      showToast(result.error || 'Restart failed');
      return;
    }

    setRestartPath(result.path || null);

    const deadline = Date.now() + 30_000;

    pollIntervalRef.current = setInterval(async () => {
      const healthy = await api.checkHealth();
      if (healthy) {
        stopPolling();
        setRestarting(false);
        setRestartStatus('done');
        showToast(result.path === 'forceful' ? 'Server recovered after force restart' : 'Server restarted gracefully');
      }
    }, 2000);

    pollTimeoutRef.current = setTimeout(() => {
      stopPolling();
      setRestarting(false);
      setRestartStatus('timeout');
    }, deadline - Date.now());
  };

  return (
    <>
      <div className="fixed inset-0 z-50 bg-black/60" style={{ visibility: requestingPermission ? 'hidden' : undefined }} onClick={onClose}>
        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            background: OB.bg,
            borderTopLeftRadius: 22,
            borderTopRightRadius: 22,
            maxHeight: 'calc(var(--orbit-viewport-height, 100dvh) * 0.92)',
            display: 'flex',
            flexDirection: 'column',
            boxShadow: OB.shadowSheet,
            paddingBottom: 'max(var(--orbit-safe-area-bottom, 0px), 16px)',
          }}
          onClick={(event) => event.stopPropagation()}
        >
          <div style={{ display: 'flex', justifyContent: 'center', padding: '8px 0 2px' }}>
            <span style={{ width: 38, height: 5, borderRadius: 999, background: OB.borderHi }} />
          </div>

          <div
            style={{
              padding: '8px 14px 12px',
              display: 'flex',
              alignItems: 'center',
              borderBottom: `1px solid ${OB.border}`,
            }}
          >
            <div style={{ fontSize: 18, fontWeight: 700, color: OB.textHi, letterSpacing: -0.3 }}>Settings</div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close settings"
              style={{
                marginLeft: 'auto',
                width: 32,
                height: 32,
                borderRadius: 999,
                background: OB.bgRaised,
                border: 'none',
                color: OB.text,
                display: 'grid',
                placeItems: 'center',
                cursor: 'pointer',
              }}
            >
              <Icon name="close" size={18} style={{ color: OB.text }} />
            </button>
          </div>

          <div style={{ flex: 1, overflow: 'auto' }}>
            <SheetLabel>Account</SheetLabel>
            <SettingsCard>
              <SettingsRow icon="link" label="Server URL" detail={serverUrl} kind="display" isLast />
            </SettingsCard>

            <SheetLabel>Web version</SheetLabel>
            <label style={{ display: 'block', padding: '0 14px 10px', color: OB.text }}>Clean web address — select to copy manually
              <input aria-label="Clean web address" readOnly value={webVersionUrl} onFocus={(event) => event.target.select()} style={{ width: '100%', padding: 10, background: OB.surface, color: OB.textHi, border: `1px solid ${OB.border}`, borderRadius: 8 }} />
            </label>
            <SettingsCard>
              <SettingsRow
                icon="tab"
                label="Open in browser"
                detail={webVersionUrl}
                onClick={handleOpenWebVersion}
              />
              <SettingsRow
                icon="link"
                label="Copy link"
                detail="Copy the clean Orbit web address"
                onClick={() => { void handleCopyWebVersion(); }}
              />
              <SettingsRow
                icon="link"
                label="Share link"
                detail={webVersionCanShare ? 'Use your device share sheet' : 'Share unavailable; copies the link instead'}
                isLast
                onClick={() => { void handleShareWebVersion(); }}
              />
            </SettingsCard>

            <SheetLabel>Defaults</SheetLabel>
            <SettingsCard>
              <SettingsRow
                icon="tab"
                label="Always open to"
                detail="Overrides your last-used tab when selected"
                kind="select"
                value={pinnedDefaultTab}
                onSelectChange={updatePinnedDefaultTab}
              />
              <SettingsRow
                icon="dark_mode"
                label="Theme"
                kind="segmented"
                value={[
                  { id: 'light', label: 'Light', on: theme === 'light' },
                  { id: 'dark', label: 'Dark', on: theme === 'dark' },
                  { id: 'auto', label: 'Auto', on: theme === 'auto' },
                ]}
                isLast
                onSegmentChange={updateTheme}
              />
            </SettingsCard>

            <SheetLabel>Conversation style</SheetLabel>
            <SettingsCard>
              {personalityError && <p role="alert" style={{ padding: 12, color: OB.red }}>{personalityError}</p>}
              {!apolloPersonality && !personalityError && <p role="status">Loading shared conversation style…</p>}
              {APOLLO_PERSONALITY_OPTIONS.map((option, index) => {
                const active = apolloPersonality === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => { void updateApolloPersonality(option.value); }}
                    disabled={apolloPersonalityBusy || !apolloPersonality}
                    aria-pressed={active}
                    style={{
                      display: 'flex', width: '100%', padding: '12px 14px', gap: 12, alignItems: 'flex-start',
                      border: 'none', borderBottom: index === APOLLO_PERSONALITY_OPTIONS.length - 1 ? 'none' : `1px solid ${OB.border}`,
                      background: active ? 'rgba(123,79,30,0.10)' : 'transparent', color: OB.text,
                      fontFamily: OB.sans, textAlign: 'left', cursor: apolloPersonalityBusy ? 'wait' : 'pointer',
                      opacity: apolloPersonalityBusy && !active ? 0.6 : 1,
                    }}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        width: 18, height: 18, marginTop: 1, borderRadius: 999,
                        border: `2px solid ${active ? OB.amber : OB.borderHi}`,
                        display: 'grid', placeItems: 'center', flexShrink: 0,
                      }}
                    >
                      {active && <span style={{ width: 8, height: 8, borderRadius: 999, background: OB.amber }} />}
                    </span>
                    <span style={{ minWidth: 0 }}>
                      <span style={{ display: 'block', fontSize: 14, fontWeight: 650, color: OB.textHi }}>{option.label}</span>
                      <span style={{ display: 'block', marginTop: 2, fontSize: 11.5, lineHeight: 1.4, color: OB.textMuted }}>{option.description}</span>
                    </span>
                  </button>
                );
              })}
            </SettingsCard>
            {apolloPersonality === 'pirate' && (
              <div
                style={{
                  margin: '10px 14px 0', padding: '10px 12px', border: `1px solid ${OB.red}`,
                  borderRadius: 12, background: 'rgba(190,50,50,0.08)', color: OB.text, fontSize: 11.5, lineHeight: 1.45,
                }}
              >
                Pirate mode is for entertainment purposes only. It can make technical nuance harder to spot.
              </div>
            )}

            <SheetLabel>Device</SheetLabel>
            <SettingsCard>
              <SettingsRow
                icon="add_to_home_screen"
                label="Install Orbit PWA"
                detail={installAvailable ? 'One-tap add to home screen - opens like a native app' : 'Already installed'}
                disabled={!installAvailable}
                onClick={installAvailable ? onInstall : undefined}
              />
              <SettingsRow
                icon="cloud_sync"
                label="Offline action queue"
                detail="Queue cancel/unqueue when offline"
                kind="toggle"
                value={offlineQueue}
                isLast
                onClick={toggleOfflineQueue}
              />
            </SettingsCard>

            <SheetLabel>Phone approval</SheetLabel>
            <SettingsCard>
              <PhoneApprovalSettings />
            </SettingsCard>

            <SheetLabel>Updates</SheetLabel>
            <SettingsCard>
              <SettingsRow
                icon="refresh"
                label={updateBusy ? 'Checking for updates…' : 'Check for updates'}
                detail={updateDetail}
                disabled={updateBusy}
                onClick={() => { void runPwaUpdate(); }}
              />
              <SettingsRow
                icon="deployed_code"
                label="Running build"
                detail={`${runningPwaBuild.buildId} · built ${buildTimestamp}`}
              />
              <SettingsRow
                icon="cloud_sync"
                label="Newest deployed build"
                detail={newestBuild?.buildId || 'Checking deployment…'}
              />
              {/* #7173 — the third identity. Without this row the two above can
                  agree with each other while both trail the integrated source. */}
              <SettingsRow
                icon={sourceRowIcon}
                label="Integrated app source"
                detail={sourceRowDetail()}
                isLast
              />
            </SettingsCard>
            {deploymentState === DEPLOYMENT_STATE.BUNDLE_BEHIND_SOURCE && (
              <div style={{ padding: '10px 14px 0', color: OB.textMuted, fontSize: 10.5, lineHeight: 1.4 }}>
                {`Updating this device will not help — the deployment itself is behind. ${sourceFreshness?.rebuild?.instruction || sourceFreshness?.recovery?.instruction || 'The app bundle needs to be rebuilt and redeployed.'} Your login, settings, and queued actions are unaffected.`}
              </div>
            )}
            <div style={{ padding: '10px 14px 0' }}>
              <button
                type="button"
                disabled={updateBusy}
                onClick={() => setShowForceUpdateConfirm(true)}
                style={{
                  width: '100%', minHeight: 44, borderRadius: 12, border: `1px solid ${OB.amberLine}`,
                  background: OB.surface, color: OB.amber, fontFamily: OB.sans, fontSize: 12.5,
                  fontWeight: 700, cursor: updateBusy ? 'wait' : 'pointer', opacity: updateBusy ? 0.6 : 1,
                }}
              >
                Force update and reset app cache
              </button>
              <div style={{ marginTop: 7, padding: '0 2px', color: OB.textMuted, fontSize: 10.5, lineHeight: 1.4 }}>
                Keeps your login, settings, notifications, captures, and queued offline actions. Use this only if the normal check cannot install the deployed build.
              </div>
            </div>

            <SheetLabel>Notifications</SheetLabel>
            <SettingsCard>
              <SettingsRow
                icon="notifications"
                label="Status"
                kind="status"
                value={pushStatus}
              />
              {(Object.keys(PUSH_CATEGORY_LABELS) as PushNotificationCategory[]).map((category, index, categories) => (
                <SettingsRow
                  key={category}
                  icon={category === 'prompt_completed' ? 'task_alt' : category === 'diary_update' ? 'menu_book' : 'format_list_bulleted'}
                  label={PUSH_CATEGORY_LABELS[category]}
                  detail={pendingPushCategory === category ? 'Saving…' : pushEnabled ? 'This device only' : 'Enable notifications first'}
                  kind="toggle"
                  value={pushPreferences[category]}
                  disabled={!pushEnabled || pendingPushCategory !== null}
                  isLast={index === categories.length - 1}
                  onClick={() => { void togglePushCategory(category); }}
                />
              ))}
            </SettingsCard>

            <div style={{ margin: '9px 14px 0', fontSize: 11.5, lineHeight: 1.45, color: OB.textMuted }}>
              {pushHelp}
            </div>

            {pushAvailability === 'ready' && pushPermission !== 'denied' && !pushEnabled && (
              <div style={{ padding: '10px 14px 0' }}>
                <button
                  type="button"
                  onClick={() => { void handleEnableNotifications(); }}
                  disabled={pushBusy}
                  style={{
                    width: '100%',
                    height: 44,
                    borderRadius: 12,
                    border: 'none',
                    background: OB.amber,
                    color: '#fff',
                    fontFamily: OB.sans,
                    fontSize: 13,
                    fontWeight: 700,
                    cursor: pushBusy ? 'wait' : 'pointer',
                    opacity: pushBusy ? 0.6 : 1,
                  }}
                >
                  {pushBusy ? 'Enabling…' : 'Enable notifications'}
                </button>
              </div>
            )}

            {pushEnabled && (
              <>
                <div style={{ padding: '10px 14px 0', display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 7 }}>
                  {([
                    ['prompt_completed', 'Send prompt test'],
                    ['diary_update', 'Send diary test'],
                    ['queue_update', 'Send queue test'],
                  ] as const).map(([category, label]) => (
                    <button
                      key={category}
                      type="button"
                      onClick={() => { void sendPushTest(category); }}
                      disabled={testingPushCategory !== null}
                      style={{
                        minHeight: 42,
                        padding: '7px 5px',
                        borderRadius: 10,
                        border: `1px solid ${OB.border}`,
                        background: OB.surface,
                        color: pushPreferences[category] ? OB.text : OB.textDim,
                        fontFamily: OB.sans,
                        fontSize: 10.5,
                        fontWeight: 650,
                        lineHeight: 1.2,
                        cursor: testingPushCategory ? 'wait' : 'pointer',
                        opacity: testingPushCategory && testingPushCategory !== category ? 0.5 : 1,
                      }}
                    >
                      {testingPushCategory === category ? 'Sending…' : label}
                    </button>
                  ))}
                </div>
                <div style={{ padding: '8px 14px 0' }}>
                  <button
                    type="button"
                    onClick={() => { void handleDisableNotifications(); }}
                    disabled={pushBusy}
                    style={{
                      width: '100%',
                      height: 40,
                      borderRadius: 10,
                      border: `1px solid ${OB.border}`,
                      background: OB.surface,
                      color: OB.red,
                      fontFamily: OB.sans,
                      fontSize: 12,
                      fontWeight: 650,
                      cursor: pushBusy ? 'wait' : 'pointer',
                    }}
                  >
                    {pushBusy ? 'Disabling…' : 'Disable notifications on this device'}
                  </button>
                </div>
              </>
            )}

            <div style={{ padding: '20px 14px 0' }}>
              <button
                type="button"
                onClick={() => setShowConfirm(true)}
                style={{
                  width: '100%',
                  height: 48,
                  borderRadius: 12,
                  background: OB.surface,
                  border: `1px solid ${OB.amberLine}`,
                  color: OB.amber,
                  fontSize: 14,
                  fontWeight: 600,
                  fontFamily: OB.sans,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                }}
              >
                <Icon name="restart_alt" size={16} style={{ color: OB.amber }} />
                Restart Server
              </button>
            </div>

            <div style={{ padding: '10px 14px 10px' }}>
              <button
                type="button"
                onClick={() => { if (window.confirm(frameHandle() ? 'Leave this machine and return to your paired machine?' : 'Sign out of this device? You will need your pairing token to reconnect. Server data is preserved.')) onSignOut(); }}
                style={{
                  width: '100%',
                  height: 48,
                  borderRadius: 12,
                  background: OB.surface,
                  border: `1px solid ${OB.border}`,
                  color: OB.red,
                  fontSize: 14,
                  fontWeight: 600,
                  fontFamily: OB.sans,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                }}
              >
                <Icon name="logout" size={16} style={{ color: OB.red }} />
                Sign out
              </button>
            </div>

            <div
              style={{
                textAlign: 'center',
                padding: '8px 14px 20px',
                fontFamily: OB.mono,
                fontSize: 10.5,
                color: OB.textDim,
              }}
            >
              {`orbit pwa · ${__BUILD_REVISION__.slice(0, 12)}`}
            </div>
          </div>
        </div>
      </div>

      {showConfirm && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center px-6" style={{ zIndex: 60 }}>
          <div className="bg-orbit-surface rounded-2xl p-6 w-full max-w-sm space-y-4 shadow-lg">
            <h3 className="text-base font-semibold">Restart Orbit server?</h3>
            <p className="text-sm text-orbit-muted">The server will restart briefly. Active prompts may be interrupted.</p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setShowConfirm(false)}
                className="flex-1 py-2.5 rounded-lg bg-orbit-bg border border-orbit-border text-sm font-medium"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleRestartConfirm}
                className="flex-1 py-2.5 rounded-lg bg-amber-500 text-white text-sm font-semibold"
              >
                Restart
              </button>
            </div>
          </div>
        </div>
      )}

      {showForceUpdateConfirm && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center px-6" style={{ zIndex: 60 }}>
          <div className="bg-orbit-surface rounded-2xl p-6 w-full max-w-sm space-y-4">
            <h3 className="text-base font-semibold">Force update Orbit?</h3>
            <p className="text-sm text-orbit-muted">
              Orbit will fetch a fresh service worker and build identity, remove only Orbit app-shell caches, then restart after the new worker controls this page. Your account, settings, notifications, captures, and offline actions stay intact.
            </p>
            <div className="flex gap-3">
              <button type="button" onClick={() => setShowForceUpdateConfirm(false)} className="flex-1 py-2.5 rounded-lg bg-orbit-bg border border-orbit-border text-sm font-medium">
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowForceUpdateConfirm(false);
                  void runPwaUpdate(true);
                }}
                className="flex-1 py-2.5 rounded-lg bg-amber-500 text-white text-sm font-semibold"
              >
                Force update
              </button>
            </div>
          </div>
        </div>
      )}

      {restarting && (
        <div className="fixed inset-0 bg-black/60 flex flex-col items-center justify-center gap-4" style={{ zIndex: 70 }}>
          <svg className="animate-spin w-10 h-10 text-amber-500" viewBox="0 0 24 24" fill="none">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
          </svg>
          <p className="text-white text-base font-medium">
            {restartPath === 'forceful' ? 'Recovering unresponsive server...' : 'Restarting...'}
          </p>
        </div>
      )}

      {restartStatus === 'timeout' && (
        <div className="fixed bottom-8 left-4 right-4 bg-orbit-surface border border-orbit-border rounded-xl px-4 py-3 text-sm text-orbit-muted text-center shadow-lg" style={{ zIndex: 70 }}>
          Taking longer than expected - try refreshing
        </div>
      )}

      {restartStatus === 'error' && restartError && (
        <div className="fixed bottom-8 left-4 right-4 bg-red-50 border border-red-200 rounded-xl px-4 py-3 text-sm text-red-700 text-center shadow-lg" style={{ zIndex: 70 }}>
          {restartError}
        </div>
      )}

      {toast && (
        <div className="fixed bottom-8 left-4 right-4 bg-orbit-surface border border-orbit-border rounded-xl px-4 py-3 text-sm text-orbit-muted text-center shadow-lg" style={{ zIndex: 70 }}>
          {toast}
        </div>
      )}
    </>
  );
}

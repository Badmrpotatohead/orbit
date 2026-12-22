import { useCallback, useEffect, useState } from 'react';
import { api, type PhoneApprovalKey } from '../../services/api';
import {
  activePhoneSession,
  enrollThisPhone,
  lockPhoneApprovals,
  PHONE_UNLOCK_LENGTHS,
  phoneApprovalErrorMessage,
  phoneUnlockLength,
  setPhoneUnlockLength,
  phoneApprovalSupport,
  phoneApprovalSupportMessage,
  setThisPhoneEnrollmentId,
  thisPhoneEnrollmentId,
  unlockPhoneApprovals,
  type PhoneEnrollment,
  type PhoneUnlockLength,
} from '../../services/phoneApproval';
import { orbitTokens as OB } from './tokens';

function deviceLabel(): string {
  const agent = navigator.userAgent;
  const model = agent.match(/Android [\d.]+; ([^;)]+)/)?.[1]?.trim();
  if (model && model !== 'K') return model.slice(0, 40);
  if (/iPhone/.test(agent)) return 'iPhone';
  if (/iPad/.test(agent)) return 'iPad';
  return /Android/.test(agent) ? 'Android phone' : 'Phone';
}

const button = (tone: 'primary' | 'quiet') => ({
  minHeight: 44,
  borderRadius: 10,
  border: tone === 'primary' ? 'none' : `1px solid ${OB.border}`,
  background: tone === 'primary' ? OB.green : 'transparent',
  color: tone === 'primary' ? 'white' : OB.textHi,
  fontWeight: 600,
  fontSize: 14,
  padding: '0 14px',
});

// #8055 — Pair this phone's passkey once (confirmed in Orbit desktop), then a
// fingerprint when the app opens keeps approvals unlocked for six hours.
export function PhoneApprovalSettings() {
  const support = phoneApprovalSupport();
  const [keys, setKeys] = useState<PhoneApprovalKey[] | null>(null);
  const [thisPhone, setThisPhone] = useState<string | null>(() => thisPhoneEnrollmentId());
  const [enrollment, setEnrollment] = useState<PhoneEnrollment | null>(null);
  const [unlockedUntil, setUnlockedUntil] = useState<string | null>(null);
  const [untilLocked, setUntilLocked] = useState(false);
  const [length, setLength] = useState<PhoneUnlockLength>(() => phoneUnlockLength());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const session = await activePhoneSession();
    setUnlockedUntil(session?.expiresAt ?? null);
    setUntilLocked(session?.untilLocked === true);
    setLength(phoneUnlockLength());
    try {
      const result = await api.phoneApprovalKeys();
      setKeys(result.keys);
      return result.keys;
    } catch (loadError) {
      setError(phoneApprovalErrorMessage(loadError));
      return null;
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  // While the desktop confirmation is pending, watch for it to land.
  useEffect(() => {
    if (!enrollment) return undefined;
    const timer = window.setInterval(async () => {
      const latest = await refresh();
      const mine = latest?.find((key) => key.enrollmentId === enrollment.enrollmentId);
      if (mine?.status === 'active' || !mine || Date.parse(enrollment.expiresAt) < Date.now()) setEnrollment(null);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [enrollment, refresh]);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await action(); } catch (actionError) { setError(phoneApprovalErrorMessage(actionError)); }
    finally { setBusy(false); await refresh(); }
  };

  const setUp = () => run(async () => {
    const result = await enrollThisPhone(deviceLabel());
    setThisPhone(result.enrollmentId);
    setEnrollment(result);
  });

  // One fingerprint applies the new length; cancelling keeps the old one.
  const changeLength = (next: PhoneUnlockLength) => {
    if (next === length) return;
    void run(() => setPhoneUnlockLength(next));
  };

  const remove = (key: PhoneApprovalKey) => {
    if (!window.confirm(`Remove ${key.label}? It will no longer be able to approve prompts.`)) return;
    void run(async () => {
      await api.removePhoneApprovalKey(key.enrollmentId);
      if (key.enrollmentId === thisPhone) {
        await lockPhoneApprovals();
        setThisPhoneEnrollmentId(null);
        setThisPhone(null);
      }
    });
  };

  const mine = keys?.find((key) => key.enrollmentId === thisPhone) ?? null;
  const text = { fontSize: 12.5, lineHeight: 1.5, color: OB.textMuted } as const;
  const until = unlockedUntil
    ? new Date(unlockedUntil).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : null;
  const fingerprintOn = length !== 'until-locked';
  const rowStyle = { display: 'flex', alignItems: 'center', gap: 10 } as const;

  return (
    <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
      {support !== 'ready' ? (
        <div style={text}>{phoneApprovalSupportMessage(support)}</div>
      ) : mine?.status === 'active' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={rowStyle}>
            <div style={{ ...text, flex: 1, color: until ? OB.green : OB.textMuted }}>
              {!until ? 'Approvals are locked. Your fingerprint unlocks them.'
                : untilLocked ? 'Approvals unlocked until you lock them. Tap Approve to approve.'
                  : `Approvals unlocked until ${until}. Tap Approve to approve.`}
            </div>
            {until
              ? <button type="button" style={button('quiet')} disabled={busy} onClick={() => void run(lockPhoneApprovals)}>Lock</button>
              : <button type="button" style={button('primary')} disabled={busy} onClick={() => void run(() => unlockPhoneApprovals())}>Unlock</button>}
          </div>
          <label style={rowStyle}>
            <span style={{ flex: 1, fontSize: 13.5, fontWeight: 600, color: OB.textHi }}>Ask for fingerprint</span>
            <input
              type="checkbox"
              role="switch"
              checked={fingerprintOn}
              disabled={busy}
              onChange={(event) => changeLength(event.target.checked ? '6h' : 'until-locked')}
              style={{ width: 22, height: 22 }}
            />
          </label>
          {fingerprintOn ? (
            <label style={rowStyle}>
              <span style={{ flex: 1, fontSize: 13.5, fontWeight: 600, color: OB.textHi }}>Stay unlocked for</span>
              <select
                value={length}
                disabled={busy}
                onChange={(event) => changeLength(event.target.value as PhoneUnlockLength)}
                style={{ minHeight: 40, borderRadius: 8, border: `1px solid ${OB.border}`, background: 'transparent', color: OB.textHi, padding: '0 8px' }}
              >
                {PHONE_UNLOCK_LENGTHS.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
              </select>
            </label>
          ) : (
            <div style={text}>Fingerprint is off: this phone approves with one tap until you tap Lock or remove it.</div>
          )}
          <div style={text}>Changing these asks for your fingerprint once.</div>
        </div>
      ) : enrollment ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={text}>On your computer, open Orbit → Settings → Mobile Setup → Phone approval and tap Confirm phone. Confirm only if it shows:</div>
          <div style={{ fontFamily: OB.mono, fontSize: 28, fontWeight: 700, letterSpacing: 3, color: OB.textHi, textAlign: 'center' }}>{enrollment.pairingCode}</div>
          {!enrollment.serverAgrees && (
            <div style={{ ...text, color: OB.red }}>Warning: Orbit reported a different code. Do not confirm on the desktop; remove this key and start again.</div>
          )}
          <div style={text}>Waiting for desktop confirmation…</div>
        </div>
      ) : (
        <>
          <div style={text}>Approve prompts from this phone. Set it up once and confirm it in Orbit desktop. After that, your fingerprint when the app opens unlocks approvals for 6 hours.</div>
          <button type="button" style={button('primary')} disabled={busy} onClick={() => void setUp()}>
            {busy ? 'Creating key…' : 'Set up phone approval'}
          </button>
        </>
      )}
      {error && <div role="alert" style={{ ...text, color: OB.red }}>{error}</div>}
      {keys && keys.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
          {keys.map((key) => (
            <div key={key.enrollmentId} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 600, color: OB.textHi }}>
                  {key.label}{key.enrollmentId === thisPhone ? ' (this phone)' : ''}
                </div>
                <div style={{ fontFamily: OB.mono, fontSize: 10.5, color: OB.textMuted }}>
                  {key.status === 'active' ? 'can approve' : 'waiting for desktop'} · key {key.fingerprint}
                </div>
              </div>
              <button type="button" style={button('quiet')} onClick={() => remove(key)}>Remove</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

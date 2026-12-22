// #8055 — Phone approval. The passkey (fingerprint, face or PIN) is used once
// when the app opens: it unlocks a fresh session key that never leaves this
// phone (non-extractable WebCrypto key) for six hours. After that, tapping
// Approve signs a single-use server challenge for the exact prompts with no
// extra screen. Nothing can approve offline: every challenge is issued live.
import {
  api,
  ApiHttpError,
  type PhoneApprovalResult,
  type PhoneApprovalTarget,
} from './api';

export type PhoneApprovalSupport = 'ready' | 'insecure' | 'unsupported';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const THIS_PHONE_KEY = 'orbit-phone-approval-enrollment';
const LENGTH_KEY = 'orbit-phone-approval-length';
const DB_NAME = 'orbit-phone-approval';
const STORE = 'session';

// How long one fingerprint keeps approvals unlocked. 'until-locked' turns the
// fingerprint off after one last unlock, until Lock or key removal.
export type PhoneUnlockLength = '6h' | '24h' | '7d' | 'until-locked';
export const PHONE_UNLOCK_LENGTHS: { id: PhoneUnlockLength; label: string }[] = [
  { id: '6h', label: '6 hours' },
  { id: '24h', label: '24 hours' },
  { id: '7d', label: '7 days' },
];

export function phoneUnlockLength(): PhoneUnlockLength {
  try {
    const value = localStorage.getItem(LENGTH_KEY);
    if (value === '24h' || value === '7d' || value === 'until-locked') return value;
  } catch { /* default below */ }
  return '6h';
}

interface StoredSession {
  sessionId: string;
  privateKey: CryptoKey;
  expiresAt: string;
  untilLocked?: boolean;
}

export function phoneApprovalSupport(): PhoneApprovalSupport {
  if (!window.isSecureContext || window.location.protocol !== 'https:') return 'insecure';
  if (typeof window.PublicKeyCredential !== 'function' || !navigator.credentials?.get || !navigator.credentials?.create
    || !window.indexedDB || !crypto?.subtle) return 'unsupported';
  return 'ready';
}

export function phoneApprovalSupportMessage(support: PhoneApprovalSupport): string {
  if (support === 'insecure') return 'Phone approval needs Orbit\'s secure relay address (https://…orbit.sivants.com). It works there on home Wi-Fi too.';
  if (support === 'unsupported') return 'This browser cannot use passkeys. Update Chrome or Samsung Internet and try again.';
  return '';
}

export function thisPhoneEnrollmentId(): string | null {
  try { return localStorage.getItem(THIS_PHONE_KEY); } catch { return null; }
}

export function setThisPhoneEnrollmentId(enrollmentId: string | null) {
  try {
    if (enrollmentId) localStorage.setItem(THIS_PHONE_KEY, enrollmentId);
    else localStorage.removeItem(THIS_PHONE_KEY);
  } catch { /* the marker only decides whether to offer unlock on launch */ }
}

function toBuffer(value: string): ArrayBuffer {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

function toBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function openStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore(STORE); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openStore();
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = run(db.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally { db.close(); }
}

export async function activePhoneSession(): Promise<StoredSession | null> {
  try {
    const session = await withStore<StoredSession | undefined>('readonly', (store) => store.get('current'));
    if (!session || Date.parse(session.expiresAt) <= Date.now() + 30_000) return null;
    return session;
  } catch { return null; }
}

async function forgetPhoneSession() {
  try { await withStore('readwrite', (store) => store.delete('current')); } catch { /* already gone */ }
}

// Computed on the phone from its own new key, so the code shown here does not
// depend on what the server or relay says. The desktop dialog shows the same code.
export async function phonePairingCode(challenge: string, publicKey: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`orbit-phone-pairing-v1\0${challenge}\0${publicKey}`)));
  let bits = 0;
  for (let index = 0; index < 5; index += 1) bits = bits * 256 + digest[index];
  let code = '';
  for (let shift = 35; shift >= 0; shift -= 5) code += CROCKFORD[Math.floor(bits / 2 ** shift) % 32];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function phoneApprovalErrorMessage(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError') return 'Cancelled, or the phone did not verify you. Nothing was approved.';
    if (error.name === 'InvalidStateError') return 'This phone already has an Orbit approval key.';
    if (error.name === 'SecurityError') return phoneApprovalSupportMessage('insecure');
  }
  if (error instanceof ApiHttpError) return error.message;
  return error instanceof Error ? error.message : 'Phone approval failed. Nothing was approved.';
}

export interface PhoneEnrollment {
  enrollmentId: string;
  pairingCode: string;
  serverAgrees: boolean;
  expiresAt: string;
}

export async function enrollThisPhone(label: string): Promise<PhoneEnrollment> {
  const begin = await api.beginPhoneEnrollment(label);
  const options = begin.publicKey;
  const credential = await navigator.credentials.create({
    publicKey: {
      ...options,
      challenge: toBuffer(options.challenge),
      user: { ...options.user, id: toBuffer(options.user.id) },
      excludeCredentials: options.excludeCredentials.map((item) => ({ type: 'public-key' as const, id: toBuffer(item.id) })),
    },
  }) as PublicKeyCredential | null;
  if (!credential) throw new Error('No approval key was created.');
  const response = credential.response as AuthenticatorAttestationResponse;
  if (typeof response.getPublicKey !== 'function' || typeof response.getAuthenticatorData !== 'function') {
    throw new Error(phoneApprovalSupportMessage('unsupported'));
  }
  const publicKey = response.getPublicKey();
  if (!publicKey) throw new Error('This phone created a key Orbit cannot use. Try again in Chrome.');
  const payload = {
    credentialId: toBase64Url(credential.rawId),
    publicKey: toBase64Url(publicKey),
    publicKeyAlgorithm: response.getPublicKeyAlgorithm(),
    authenticatorData: toBase64Url(response.getAuthenticatorData()),
    clientDataJSON: toBase64Url(response.clientDataJSON),
  };
  const pairingCode = await phonePairingCode(options.challenge, payload.publicKey);
  const finish = await api.finishPhoneEnrollment(begin.enrollmentId, payload);
  setThisPhoneEnrollmentId(finish.enrollmentId);
  return { enrollmentId: finish.enrollmentId, pairingCode, serverAgrees: finish.pairingCode === pairingCode, expiresAt: finish.expiresAt };
}

let unlocking: Promise<StoredSession> | null = null;

// The one fingerprint/face/PIN prompt. Concurrent callers share it.
export function unlockPhoneApprovals(length: PhoneUnlockLength = phoneUnlockLength()): Promise<StoredSession> {
  unlocking ||= (async () => {
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const sessionPublicKey = toBase64Url(await crypto.subtle.exportKey('spki', keys.publicKey));
    const begin = await api.beginPhoneSession(sessionPublicKey, length);
    const options = begin.publicKey;
    const credential = await navigator.credentials.get({
      publicKey: {
        challenge: toBuffer(options.challenge),
        rpId: options.rpId,
        userVerification: 'required',
        timeout: options.timeout,
        allowCredentials: options.allowCredentials.map((item) => ({ type: 'public-key' as const, id: toBuffer(item.id) })),
      },
    }) as PublicKeyCredential | null;
    if (!credential) throw new Error('Cancelled. Approvals stay locked.');
    const response = credential.response as AuthenticatorAssertionResponse;
    const opened = await api.openPhoneSession(begin.challengeId, {
      credentialId: toBase64Url(credential.rawId),
      authenticatorData: toBase64Url(response.authenticatorData),
      clientDataJSON: toBase64Url(response.clientDataJSON),
      signature: toBase64Url(response.signature),
    });
    const session: StoredSession = { sessionId: opened.sessionId, privateKey: keys.privateKey, expiresAt: opened.expiresAt,
      untilLocked: opened.untilLocked === true };
    await withStore('readwrite', (store) => store.put(session, 'current'));
    return session;
  })().finally(() => { unlocking = null; });
  return unlocking;
}

// On app launch: prompt only if this phone is paired and approvals are locked.
export async function unlockPhoneApprovalsOnLaunch(): Promise<void> {
  if (phoneApprovalSupport() !== 'ready' || !thisPhoneEnrollmentId()) return;
  if (await activePhoneSession()) return;
  try { await unlockPhoneApprovals(); } catch { /* the first Approve tap asks again */ }
}

// Changing the length takes one fingerprint: the server only accepts a length
// that arrives inside a verified unlock. The previous session ends on success.
export async function setPhoneUnlockLength(length: PhoneUnlockLength): Promise<StoredSession> {
  const previous = await activePhoneSession();
  const session = await unlockPhoneApprovals(length);
  try { localStorage.setItem(LENGTH_KEY, length); } catch { /* the active session already carries the length */ }
  if (previous && previous.sessionId !== session.sessionId) {
    try { await api.endPhoneSession(previous.sessionId); } catch { /* the old key is already replaced locally */ }
  }
  return session;
}

export async function lockPhoneApprovals(): Promise<void> {
  const session = await activePhoneSession();
  await forgetPhoneSession();
  if (session) { try { await api.endPhoneSession(session.sessionId); } catch { /* local key is gone either way */ } }
}

function isLocked(error: unknown): boolean {
  return error instanceof ApiHttpError && ['phone_session_locked', 'phone_credential_inactive'].includes(String(error.body?.code));
}

async function approveWithSession(session: StoredSession, targets: PhoneApprovalTarget[]): Promise<PhoneApprovalResult> {
  const challenge = await api.requestPhoneApprovalChallenge(targets);
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, session.privateKey,
    new TextEncoder().encode(`orbit-phone-session-approval-v1\0${challenge.challenge}`));
  return api.approvePhoneChallenge(challenge.challengeId, { sessionId: session.sessionId, signature: toBase64Url(signature) });
}

export interface PhoneApprovalSummary {
  approved: number;
  started: number;
  waiting: number;
  messages: string[];
}

// One tap: approve exactly these prompts, unlocking first only if needed, then
// start them through the existing dispatch-approved route.
export async function approveOnPhone(targets: PhoneApprovalTarget[]): Promise<PhoneApprovalSummary> {
  const support = phoneApprovalSupport();
  if (support !== 'ready') throw new Error(phoneApprovalSupportMessage(support));
  if (!navigator.onLine) throw new Error('Approval needs a connection to Orbit. Nothing was approved.');
  let session = await activePhoneSession() ?? await unlockPhoneApprovals();
  let result: PhoneApprovalResult;
  try {
    result = await approveWithSession(session, targets);
  } catch (error) {
    if (!isLocked(error)) throw error;
    await forgetPhoneSession();
    session = await unlockPhoneApprovals();
    result = await approveWithSession(session, targets);
  }
  const summary: PhoneApprovalSummary = { approved: 0, started: 0, waiting: 0, messages: [] };
  for (const batch of result.approved) {
    for (const rowId of batch.rowIds) {
      summary.approved += 1;
      try {
        const dispatch = await api.dispatchApprovedEntry(batch.project, rowId);
        if (dispatch.launched) summary.started += 1;
        else {
          summary.waiting += 1;
          if (dispatch.launchMessage) summary.messages.push(dispatch.launchMessage);
        }
      } catch (error) {
        // Approval is already committed; this is only a launch-status question.
        summary.waiting += 1;
        summary.messages.push(`Launch status unknown: ${phoneApprovalErrorMessage(error)}`);
      }
    }
  }
  return summary;
}

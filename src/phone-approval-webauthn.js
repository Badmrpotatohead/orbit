// #8055 — Phone approval keys. A phone unlocks approval with a WebAuthn passkey
// that requires user verification, and that passkey becomes usable only after
// a native desktop confirmation compares its pairing code. The unlock binds a
// non-extractable phone session key for six hours; each Approve tap is that
// key's signature over a single-use challenge for the exact rows. This module holds
// the pure ceremony checks and the enrollment/challenge ledger. It never mints
// approval authority; native-approval-authority.js owns that after verifying.
import { createHash, createPublicKey, randomBytes, randomUUID, verify as verifySignature } from 'node:crypto';

// One WebAuthn prompt (60s browser timeout) plus a slow relay round trip.
// A challenge older than this is refused so a captured assertion cannot be
// replayed later, and nothing can be signed offline and submitted afterwards.
export const PHONE_CHALLENGE_TTL_MS = 120_000;
// Time to walk from the phone to the desktop and confirm the pairing code.
export const PHONE_ENROLLMENT_TTL_MS = 10 * 60_000;
export const PHONE_WEBAUTHN_TIMEOUT_MS = 60_000;
// Operator decision 2026-10-06: one fingerprint unlocks approvals for a
// phone-chosen length (default six hours); each tap is then a single silent
// signature. 'until-locked' turns the fingerprint off after this unlock: the
// session lasts until Lock or key removal. The length is bound into the
// fingerprint-signed unlock challenge, so only a verified unlock can choose it.
export const PHONE_SESSION_DURATIONS = Object.freeze({
  '6h': 6 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
  'until-locked': null,
});
export const PHONE_SESSION_TTL_MS = PHONE_SESSION_DURATIONS['6h'];
const UNTIL_LOCKED_MS = 100 * 365 * 24 * 60 * 60_000;
const ES256 = -7;
const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_DATA = 0x40;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export class PhoneApprovalError extends Error {
  constructor(message, code = 'phone_approval_refused', status = 403) {
    super(message);
    this.name = 'PhoneApprovalError';
    this.code = code;
    this.status = status;
  }
}

const sha256 = value => createHash('sha256').update(value).digest();
const b64url = value => Buffer.from(value).toString('base64url');

function decodeField(payload, key, { max = 4096 } = {}) {
  const value = payload?.[key];
  if (typeof value !== 'string' || !value || value.length > max || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new PhoneApprovalError(`Phone approval field '${key}' is missing or malformed.`, 'phone_approval_malformed', 400);
  }
  return Buffer.from(value, 'base64url');
}

export function ensurePhoneApprovalSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS phone_approval_credentials (
    enrollment_id TEXT PRIMARY KEY,
    credential_id TEXT UNIQUE,
    label TEXT NOT NULL,
    rp_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    user_handle TEXT NOT NULL,
    challenge TEXT NOT NULL,
    public_key TEXT,
    sign_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('awaiting-key', 'awaiting-desktop', 'active', 'revoked')),
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    activated_at_ms INTEGER,
    activation_operation_id TEXT,
    revoked_at_ms INTEGER
  );
  CREATE TABLE IF NOT EXISTS phone_approval_challenges (
    id TEXT PRIMARY KEY,
    challenge TEXT NOT NULL UNIQUE,
    rp_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    subject_hash TEXT NOT NULL,
    subject_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    consumed_at_ms INTEGER,
    operation_id TEXT
  );
  CREATE TABLE IF NOT EXISTS phone_approval_sessions (
    id TEXT PRIMARY KEY,
    enrollment_id TEXT NOT NULL,
    public_key TEXT NOT NULL,
    rp_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    challenge_id TEXT NOT NULL UNIQUE,
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    revoked_at_ms INTEGER
  )`);
}

// The relay origin is the only secure context the installed PWA has. A plain
// HTTP LAN origin has neither WebAuthn nor WebCrypto, so it is never accepted.
export function phoneApprovalOrigins(config) {
  const candidates = [config?.tunnel?.url, config?.publicUrl,
    config?.tunnel?.subdomain ? `https://${config.tunnel.subdomain}.orbit.sivants.com` : null];
  const origins = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    try {
      const url = new URL(candidate.trim());
      if (url.protocol === 'https:' && !url.username && !url.password && !origins.includes(url.origin)) origins.push(url.origin);
    } catch { /* not a usable origin */ }
  }
  return origins;
}

export function resolvePhoneApprovalOrigin(requestOrigin, config) {
  const allowed = phoneApprovalOrigins(config);
  if (!allowed.length) {
    throw new PhoneApprovalError('Phone approval needs your secure Orbit relay address. Set up the relay in Mobile Setup first.', 'phone_approval_no_secure_origin', 409);
  }
  if (typeof requestOrigin !== 'string' || !allowed.includes(requestOrigin)) {
    throw new PhoneApprovalError(`Phone approval works only from ${allowed[0]}. Open Orbit there, even on home Wi-Fi.`, 'phone_approval_insecure_origin', 409);
  }
  return { origin: requestOrigin, rpId: new URL(requestOrigin).hostname };
}

export function pairingCode(challenge, publicKey) {
  const digest = sha256(`orbit-phone-pairing-v1\0${challenge}\0${publicKey}`);
  // 40 bits: a fresh 10-minute enrollment cannot be ground to a chosen code.
  let bits = 0n;
  for (const byte of digest.subarray(0, 5)) bits = (bits << 8n) | BigInt(byte);
  let code = '';
  for (let shift = 35n; shift >= 0n; shift -= 5n) code += CROCKFORD[Number((bits >> shift) & 31n)];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function credentialFingerprint(publicKey) {
  return sha256(Buffer.from(String(publicKey || ''), 'base64url')).toString('hex').slice(0, 16);
}

function parseClientData(buffer, { type, challenge, origin }) {
  let clientData;
  try { clientData = JSON.parse(buffer.toString('utf8')); }
  catch { throw new PhoneApprovalError('Phone approval client data is not JSON.', 'phone_approval_malformed', 400); }
  if (clientData?.type !== type) throw new PhoneApprovalError('Phone approval ceremony type mismatch.');
  if (clientData.challenge !== challenge) throw new PhoneApprovalError('Phone approval challenge mismatch.');
  if (clientData.origin !== origin || clientData.crossOrigin === true) throw new PhoneApprovalError('Phone approval origin mismatch.');
  return clientData;
}

function parseAuthenticatorData(buffer, rpId) {
  if (buffer.length < 37) throw new PhoneApprovalError('Phone authenticator data is truncated.', 'phone_approval_malformed', 400);
  if (!buffer.subarray(0, 32).equals(sha256(rpId))) throw new PhoneApprovalError('Phone approval key belongs to another site.');
  const flags = buffer[32];
  if (!(flags & FLAG_USER_PRESENT) || !(flags & FLAG_USER_VERIFIED)) {
    throw new PhoneApprovalError('The phone did not verify you (fingerprint, face or PIN). Approval refused.', 'phone_approval_user_not_verified');
  }
  return { flags, signCount: buffer.readUInt32BE(33) };
}

function importEs256(publicKey) {
  let key;
  try { key = createPublicKey({ key: Buffer.from(publicKey, 'base64url'), format: 'der', type: 'spki' }); }
  catch { throw new PhoneApprovalError('Phone approval public key is not a valid key.', 'phone_approval_malformed', 400); }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new PhoneApprovalError('Phone approval keys must be P-256 (ES256).', 'phone_approval_unsupported_key', 400);
  }
  return key;
}

export function beginPhoneEnrollment(db, { origin, rpId, label, now = Date.now() }) {
  ensurePhoneApprovalSchema(db);
  const cleanLabel = String(label || 'Phone').replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, '').trim().slice(0, 60) || 'Phone';
  const enrollment = {
    enrollment_id: randomUUID(), label: cleanLabel, rp_id: rpId, origin,
    user_handle: b64url(randomBytes(16)), challenge: b64url(randomBytes(32)),
    created_at_ms: now, expires_at_ms: now + PHONE_ENROLLMENT_TTL_MS,
  };
  db.prepare(`INSERT INTO phone_approval_credentials
    (enrollment_id, label, rp_id, origin, user_handle, challenge, status, created_at_ms, expires_at_ms)
    VALUES (@enrollment_id, @label, @rp_id, @origin, @user_handle, @challenge, 'awaiting-key', @created_at_ms, @expires_at_ms)`).run(enrollment);
  const excludeCredentials = db.prepare(`SELECT credential_id FROM phone_approval_credentials
    WHERE status = 'active' AND rp_id = ?`).all(rpId).map(row => ({ type: 'public-key', id: row.credential_id }));
  return {
    enrollmentId: enrollment.enrollment_id,
    expiresAt: new Date(enrollment.expires_at_ms).toISOString(),
    publicKey: {
      rp: { id: rpId, name: 'Orbit' },
      user: { id: enrollment.user_handle, name: `orbit-approval-${enrollment.user_handle.slice(0, 8)}`, displayName: `Orbit approval · ${cleanLabel}` },
      challenge: enrollment.challenge,
      pubKeyCredParams: [{ type: 'public-key', alg: ES256 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
      attestation: 'none',
      timeout: PHONE_WEBAUTHN_TIMEOUT_MS,
      excludeCredentials,
    },
  };
}

export function finishPhoneEnrollment(db, { enrollmentId, payload, origin, now = Date.now() }) {
  ensurePhoneApprovalSchema(db);
  return db.transaction(() => {
    const enrollment = db.prepare('SELECT * FROM phone_approval_credentials WHERE enrollment_id = ?').get(String(enrollmentId || ''));
    if (!enrollment || enrollment.status !== 'awaiting-key') throw new PhoneApprovalError('This phone enrollment is not waiting for a key. Start again.', 'phone_enrollment_not_pending', 409);
    if (now > enrollment.expires_at_ms) throw new PhoneApprovalError('This phone enrollment expired. Start again.', 'phone_enrollment_expired', 409);
    if (origin !== enrollment.origin) throw new PhoneApprovalError('Phone enrollment origin changed.');
    if (payload?.publicKeyAlgorithm !== ES256) throw new PhoneApprovalError('Phone approval keys must be ES256.', 'phone_approval_unsupported_key', 400);
    const credentialId = decodeField(payload, 'credentialId', { max: 1400 });
    const authenticatorData = decodeField(payload, 'authenticatorData');
    const clientDataJSON = decodeField(payload, 'clientDataJSON');
    const publicKey = b64url(decodeField(payload, 'publicKey'));
    parseClientData(clientDataJSON, { type: 'webauthn.create', challenge: enrollment.challenge, origin: enrollment.origin });
    const { flags, signCount } = parseAuthenticatorData(authenticatorData, enrollment.rp_id);
    if (!(flags & FLAG_ATTESTED_DATA) || authenticatorData.length < 55) throw new PhoneApprovalError('Phone key creation returned no credential.', 'phone_approval_malformed', 400);
    const idLength = authenticatorData.readUInt16BE(53);
    if (!authenticatorData.subarray(55, 55 + idLength).equals(credentialId)) throw new PhoneApprovalError('Phone credential identity mismatch.');
    importEs256(publicKey);
    const id = b64url(credentialId);
    if (db.prepare('SELECT 1 FROM phone_approval_credentials WHERE credential_id = ?').get(id)) {
      throw new PhoneApprovalError('This phone key is already registered.', 'phone_credential_exists', 409);
    }
    db.prepare(`UPDATE phone_approval_credentials SET credential_id = ?, public_key = ?, sign_count = ?, status = 'awaiting-desktop'
      WHERE enrollment_id = ? AND status = 'awaiting-key'`).run(id, publicKey, signCount, enrollment.enrollment_id);
    return { enrollmentId: enrollment.enrollment_id, pairingCode: pairingCode(enrollment.challenge, publicKey),
      expiresAt: new Date(enrollment.expires_at_ms).toISOString() };
  }).immediate();
}

// The subject displayed by the desktop dialog. Main derives it from the ledger,
// never from renderer input beyond the enrollment identity.
export function snapshotPhoneEnrollment(db, enrollmentId, now = Date.now()) {
  ensurePhoneApprovalSchema(db);
  const row = db.prepare('SELECT * FROM phone_approval_credentials WHERE enrollment_id = ?').get(String(enrollmentId || ''));
  if (!row || row.status !== 'awaiting-desktop' || !row.public_key) throw new Error('This phone is not waiting for desktop confirmation.');
  if (now > row.expires_at_ms) throw new Error('This phone enrollment expired. Start again on the phone.');
  return { action: 'enroll-phone', project: '*', enrollmentId: row.enrollment_id, credentialId: row.credential_id,
    label: row.label, origin: row.origin, rpId: row.rp_id, publicKey: row.public_key,
    fingerprint: credentialFingerprint(row.public_key), pairingCode: pairingCode(row.challenge, row.public_key) };
}

export function listPhoneApprovalKeys(db, now = Date.now()) {
  ensurePhoneApprovalSchema(db);
  return db.prepare(`SELECT enrollment_id, label, origin, status, created_at_ms, expires_at_ms, activated_at_ms, public_key
    FROM phone_approval_credentials WHERE status IN ('awaiting-desktop', 'active') ORDER BY created_at_ms DESC`).all()
    .filter(row => row.status === 'active' || now <= row.expires_at_ms)
    .map(row => ({ enrollmentId: row.enrollment_id, label: row.label, origin: row.origin, status: row.status,
      fingerprint: credentialFingerprint(row.public_key),
      createdAt: new Date(row.created_at_ms).toISOString(), expiresAt: row.status === 'active' ? null : new Date(row.expires_at_ms).toISOString(),
      activatedAt: row.activated_at_ms ? new Date(row.activated_at_ms).toISOString() : null }));
}

// Removing a key only reduces authority, so any authenticated caller may do it.
export function revokePhoneApprovalKey(db, enrollmentId, now = Date.now()) {
  ensurePhoneApprovalSchema(db);
  const result = db.prepare(`UPDATE phone_approval_credentials SET status = 'revoked', revoked_at_ms = ?
    WHERE enrollment_id = ? AND status IN ('awaiting-key', 'awaiting-desktop', 'active')`).run(now, String(enrollmentId || ''));
  return { ok: result.changes === 1 };
}

export function activeCredentialIds(db, rpId) {
  ensurePhoneApprovalSchema(db);
  return db.prepare(`SELECT credential_id FROM phone_approval_credentials WHERE status = 'active' AND rp_id = ? ORDER BY activated_at_ms`)
    .all(rpId).map(row => row.credential_id);
}

export function storePhoneChallenge(db, { origin, rpId, subject, subjectHash, now = Date.now() }) {
  ensurePhoneApprovalSchema(db);
  const id = randomUUID();
  // The signed challenge commits to the exact subject, so the stored assertion
  // proves which content the phone approved, not only that a nonce was signed.
  const challenge = b64url(sha256(Buffer.concat([Buffer.from('orbit-phone-approval-v1\0'), randomBytes(32), Buffer.from(subjectHash, 'hex')])));
  db.prepare(`INSERT INTO phone_approval_challenges
    (id, challenge, rp_id, origin, subject_hash, subject_json, created_at_ms, expires_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, challenge, rpId, origin, subjectHash, JSON.stringify(subject), now, now + PHONE_CHALLENGE_TTL_MS);
  return { id, challenge, expiresAt: new Date(now + PHONE_CHALLENGE_TTL_MS).toISOString() };
}

function openChallenge(db, { challengeId, origin, now, action }) {
  const challenge = db.prepare('SELECT * FROM phone_approval_challenges WHERE id = ?').get(String(challengeId || ''));
  if (!challenge) throw new PhoneApprovalError('Unknown phone approval request. Tap again.', 'phone_challenge_unknown', 409);
  if (challenge.consumed_at_ms) throw new PhoneApprovalError('This phone approval was already used.', 'phone_challenge_replayed', 409);
  if (now > challenge.expires_at_ms) throw new PhoneApprovalError('This phone approval expired. Tap again.', 'phone_challenge_expired', 409);
  if (origin !== challenge.origin) throw new PhoneApprovalError('Phone approval origin changed.');
  const subject = JSON.parse(challenge.subject_json);
  // An unlock challenge cannot approve rows and an approval challenge cannot unlock.
  if (subject.action !== action) throw new PhoneApprovalError('Phone approval request kind mismatch.');
  return { challenge, subject };
}

function consumeChallenge(db, challenge, now) {
  const consumed = db.prepare(`UPDATE phone_approval_challenges SET consumed_at_ms = ? WHERE id = ? AND consumed_at_ms IS NULL`).run(now, challenge.id);
  if (consumed.changes !== 1) throw new PhoneApprovalError('This phone approval was already used.', 'phone_challenge_replayed', 409);
}

function activeCredential(db, column, value, rpId) {
  const sql = column === 'enrollment_id'
    ? 'SELECT * FROM phone_approval_credentials WHERE enrollment_id = ?'
    : 'SELECT * FROM phone_approval_credentials WHERE credential_id = ?';
  const credential = db.prepare(sql).get(value);
  if (!credential || credential.status !== 'active' || credential.rp_id !== rpId) {
    throw new PhoneApprovalError('This phone key is not confirmed for approval. Pair it in Orbit desktop Mobile Setup.', 'phone_credential_inactive');
  }
  return credential;
}

// Verify a passkey assertion inside the caller's immediate transaction. Consumes
// the challenge and advances the signature counter; a failure leaves both unchanged.
function verifyPasskeyAssertion(db, { challengeId, payload, origin, now, action }) {
  if (!db.inTransaction) throw new Error('Phone assertion verification requires a transaction.');
  const { challenge, subject } = openChallenge(db, { challengeId, origin, now, action });
  const credentialId = b64url(decodeField(payload, 'credentialId', { max: 1400 }));
  const credential = activeCredential(db, 'credential_id', credentialId, challenge.rp_id);
  const authenticatorData = decodeField(payload, 'authenticatorData');
  const clientDataJSON = decodeField(payload, 'clientDataJSON');
  const signature = decodeField(payload, 'signature', { max: 400 });
  parseClientData(clientDataJSON, { type: 'webauthn.get', challenge: challenge.challenge, origin: challenge.origin });
  const { signCount } = parseAuthenticatorData(authenticatorData, challenge.rp_id);
  const signed = Buffer.concat([authenticatorData, sha256(clientDataJSON)]);
  if (!verifySignature('sha256', signed, { key: importEs256(credential.public_key), dsaEncoding: 'der' }, signature)) {
    throw new PhoneApprovalError('Phone approval signature is invalid.');
  }
  if ((signCount > 0 || credential.sign_count > 0) && signCount <= credential.sign_count) {
    throw new PhoneApprovalError('Phone key counter went backwards; the key may be cloned. Remove and re-pair it.', 'phone_credential_counter');
  }
  consumeChallenge(db, challenge, now);
  db.prepare('UPDATE phone_approval_credentials SET sign_count = ? WHERE credential_id = ?').run(signCount, credentialId);
  return { challenge, subject, credential };
}

// Unlock: the phone makes a fresh non-extractable P-256 key, and one passkey
// (fingerprint/face/PIN) assertion binds that key's public half for six hours.
export function issuePhoneSessionChallenge(db, { origin, rpId, sessionPublicKey, duration = '6h', now = Date.now() }) {
  if (!Object.hasOwn(PHONE_SESSION_DURATIONS, duration)) {
    throw new PhoneApprovalError('Unknown approval unlock length.', 'phone_approval_malformed', 400);
  }
  ensurePhoneApprovalSchema(db);
  const credentials = activeCredentialIds(db, rpId);
  if (!credentials.length) {
    throw new PhoneApprovalError('This phone has no confirmed approval key. Set one up in Settings → Phone approval, then confirm it in Orbit desktop.', 'phone_credential_missing', 409);
  }
  const publicKey = b64url(decodeField({ sessionPublicKey }, 'sessionPublicKey'));
  importEs256(publicKey);
  const subject = { action: 'phone-session', origin, rpId, sessionPublicKey: publicKey, duration };
  const stored = storePhoneChallenge(db, { origin, rpId, subject, subjectHash: sha256(JSON.stringify(subject)).toString('hex'), now });
  return { challengeId: stored.id, expiresAt: stored.expiresAt,
    publicKey: { challenge: stored.challenge, rpId, userVerification: 'required', timeout: PHONE_WEBAUTHN_TIMEOUT_MS,
      allowCredentials: credentials.map(id => ({ type: 'public-key', id })) } };
}

export function openPhoneSession(db, { challengeId, payload, origin, now = Date.now() }) {
  ensurePhoneApprovalSchema(db);
  return db.transaction(() => {
    const { challenge, subject, credential } = verifyPasskeyAssertion(db, { challengeId, payload, origin, now, action: 'phone-session' });
    const session = { id: randomUUID(), enrollment_id: credential.enrollment_id, public_key: subject.sessionPublicKey,
      rp_id: challenge.rp_id, origin: challenge.origin, challenge_id: challenge.id,
      created_at_ms: now, expires_at_ms: now + (subject.duration === 'until-locked' ? UNTIL_LOCKED_MS
        : PHONE_SESSION_DURATIONS[subject.duration] ?? PHONE_SESSION_TTL_MS) };
    db.prepare(`INSERT INTO phone_approval_sessions (id, enrollment_id, public_key, rp_id, origin, challenge_id, created_at_ms, expires_at_ms)
      VALUES (@id, @enrollment_id, @public_key, @rp_id, @origin, @challenge_id, @created_at_ms, @expires_at_ms)`).run(session);
    return { sessionId: session.id, expiresAt: new Date(session.expires_at_ms).toISOString(),
      duration: subject.duration, untilLocked: subject.duration === 'until-locked' };
  }).immediate();
}

// Locking only reduces authority, so any authenticated caller may do it.
export function endPhoneSession(db, sessionId, now = Date.now()) {
  ensurePhoneApprovalSchema(db);
  const result = db.prepare('UPDATE phone_approval_sessions SET revoked_at_ms = ? WHERE id = ? AND revoked_at_ms IS NULL').run(now, String(sessionId || ''));
  return { ok: result.changes === 1 };
}

export const phoneSessionSigningInput = challenge => Buffer.from(`orbit-phone-session-approval-v1\0${challenge}`);

// Approve: the unlocked session key signs the single-use row challenge. Runs
// inside the approval transaction; consumes the challenge only on success.
export function verifyPhoneSessionSignature(db, { challengeId, sessionId, signature, origin, now = Date.now() }) {
  if (!db.inTransaction) throw new Error('Phone session verification requires the approval transaction.');
  ensurePhoneApprovalSchema(db);
  const { challenge, subject } = openChallenge(db, { challengeId, origin, now, action: 'phone-approve' });
  const session = db.prepare('SELECT * FROM phone_approval_sessions WHERE id = ?').get(String(sessionId || ''));
  if (!session || session.revoked_at_ms || now > session.expires_at_ms
    || session.origin !== challenge.origin || session.rp_id !== challenge.rp_id) {
    throw new PhoneApprovalError('Approvals are locked on this phone. Unlock with your fingerprint.', 'phone_session_locked');
  }
  const credential = activeCredential(db, 'enrollment_id', session.enrollment_id, challenge.rp_id);
  const raw = decodeField({ signature }, 'signature', { max: 200 });
  if (!verifySignature('sha256', phoneSessionSigningInput(challenge.challenge),
    { key: importEs256(session.public_key), dsaEncoding: 'ieee-p1363' }, raw)) {
    throw new PhoneApprovalError('Phone approval signature is invalid.');
  }
  consumeChallenge(db, challenge, now);
  return { challenge, subject,
    credential: { enrollmentId: credential.enrollment_id, label: credential.label, sessionId: session.id },
    evidence: { sessionId: session.id, sessionUnlockChallengeId: session.challenge_id, signature: b64url(raw) } };
}

export function bindPhoneChallengeOperation(db, challengeId, operationId) {
  db.prepare('UPDATE phone_approval_challenges SET operation_id = ? WHERE id = ?').run(operationId, challengeId);
}

import {
  generateKeyPairSync,
  diffieHellman,
  hkdfSync,
  randomBytes,
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  createHmac,
} from 'node:crypto';

const PROTOCOL = 'orbit-vault-transfer-v1';
const HKDF_INFO = Buffer.from(PROTOCOL);
const KEY_LEN = 32;

// Domain-separated, per-comparison DH secret. Neither peer transmits the key.
export function deriveComparisonKey(myKeypair, peerPublicKey, transcript) {
  const shared = diffieHellman({ privateKey: myKeypair.privateKey, publicKey: peerPublicKey });
  try {
    return Buffer.from(hkdfSync('sha256', shared, Buffer.from(canonicalTranscript(transcript)),
      Buffer.from('orbit-vault-compare-fingerprint-v1'), KEY_LEN));
  } finally { shared.fill(0); }
}

export function vaultFingerprint(key, value) {
  return createHmac('sha256', key).update(String(value)).digest('hex').slice(0, 32);
}

// --- keys ---
export function generateEphemeralKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return { publicKey, privateKey, publicKeySpkiB64: exportPublicSpkiB64(publicKey) };
}

export function exportPublicSpkiB64(publicKey) {
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
}

export function importPublicSpkiB64(b64) {
  try {
    return createPublicKey({
      key: Buffer.from(String(b64 || ''), 'base64'),
      type: 'spki',
      format: 'der',
    });
  } catch {
    throw new Error('invalid public key');
  }
}

// --- canonical transcript (fixed field order; sorted slugs) ---
// Used identically for BOTH the SAS hash and the GCM AAD. Both machines build
// this from the same agreed transfer session, so the bytes match exactly.
export function canonicalTranscript(t) {
  if (!t || typeof t !== 'object') throw new Error('invalid transcript');
  const slugs = [...(t.serviceSlugs || [])].map(String).sort();
  const canonical = {
    protocol: t.protocol || PROTOCOL,
    accountId: String(t.accountId || ''),
    correlationId: String(t.correlationId || ''),
    sourceNode: String(t.sourceNode || ''),
    targetNode: String(t.targetNode || ''),
    requesterPubKey: String(t.requesterPubKey || ''),
    sourcePubKey: String(t.sourcePubKey || ''),
    serviceSlugs: slugs,
  };
  // Additive extension: legacy import transcripts remain byte-for-byte compatible.
  if (t.mergeSelection) canonical.mergeSelection = t.mergeSelection;
  return JSON.stringify(canonical);
}

// --- key derivation ---
function deriveSharedKey(myPrivateKey, theirPublicKey, accountId) {
  const shared = diffieHellman({ privateKey: myPrivateKey, publicKey: theirPublicKey });
  const salt = createHash('sha256').update(String(accountId || '')).digest();
  const key = Buffer.from(hkdfSync('sha256', shared, salt, HKDF_INFO, KEY_LEN));
  shared.fill(0);
  return key;
}

// --- seal / open (transcript authenticated as AAD) ---
export function seal(payload, myEphKeypair, theirPublicKey, transcript) {
  const aad = Buffer.from(canonicalTranscript(transcript), 'utf8');
  const key = deriveSharedKey(myEphKeypair.privateKey, theirPublicKey, transcript.accountId);
  const iv = randomBytes(12);
  const pt = Buffer.from(JSON.stringify(payload), 'utf8');
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);
    const data = Buffer.concat([cipher.update(pt), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      srcEphPubKey: myEphKeypair.publicKeySpkiB64,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: data.toString('base64'),
    };
  } finally {
    key.fill(0);
    pt.fill(0);
  }
}

export function open(sealed, myEphKeypair, transcript) {
  if (!sealed || typeof sealed !== 'object') throw new Error('invalid sealed envelope');
  if (!sealed.srcEphPubKey) throw new Error('invalid sealed envelope: missing srcEphPubKey');
  // Defensive: the transcript's sourcePubKey must match the sealed sender key.
  if (transcript.sourcePubKey && transcript.sourcePubKey !== sealed.srcEphPubKey) {
    throw new Error('transcript sourcePubKey does not match sealed srcEphPubKey');
  }
  const iv = decodeExact(sealed.iv, 12, 'iv');
  const tag = decodeExact(sealed.tag, 16, 'tag');
  const dataBuf = Buffer.from(String(sealed.data || ''), 'base64');
  if (dataBuf.length === 0) throw new Error('invalid sealed envelope: empty data');

  const aad = Buffer.from(canonicalTranscript(transcript), 'utf8');
  const theirPub = importPublicSpkiB64(sealed.srcEphPubKey);
  const key = deriveSharedKey(myEphKeypair.privateKey, theirPub, transcript.accountId);
  let pt = null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    pt = Buffer.concat([decipher.update(dataBuf), decipher.final()]);
    return JSON.parse(pt.toString('utf8'));
  } finally {
    key.fill(0);
    if (pt) pt.fill(0);
  }
}

function decodeExact(b64, len, label) {
  const b = Buffer.from(String(b64 || ''), 'base64');
  if (b.length !== len) throw new Error(`invalid ${label}: expected ${len} bytes`);
  return b;
}

// --- verification code (SAS) over the same canonical transcript ---
export function verificationCode(transcript) {
  const h = createHash('sha256').update(canonicalTranscript(transcript)).digest();
  const n = ((h[0] << 16) | (h[1] << 8) | h[2]) % 1000000;
  const s = String(n).padStart(6, '0');
  return `${s.slice(0, 3)}-${s.slice(3)}`;
}

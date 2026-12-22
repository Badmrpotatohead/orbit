import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalTranscript,
  generateEphemeralKeypair,
  importPublicSpkiB64,
  open,
  seal,
  verificationCode,
} from '../src/vault-transfer-crypto.js';

function makeSession(overrides = {}) {
  const requester = generateEphemeralKeypair();
  const source = generateEphemeralKeypair();
  const transcript = {
    protocol: 'orbit-vault-transfer-v1',
    accountId: 'acct_orbit_alpha',
    correlationId: 'corr-4741',
    sourceNode: 'desktop-source',
    targetNode: 'laptop-target',
    requesterPubKey: requester.publicKeySpkiB64,
    sourcePubKey: source.publicKeySpkiB64,
    serviceSlugs: ['openai', 'anthropic', 'vercel'],
    ...overrides,
  };
  return { requester, source, transcript };
}

function flipBase64Byte(b64) {
  const b = Buffer.from(b64, 'base64');
  b[0] ^= 0xff;
  return b.toString('base64');
}

test('round-trip seals from source to requester using the same transcript', () => {
  const { requester, source, transcript } = makeSession();
  const payload = {
    exportedAt: '2026-07-07T12:00:00.000Z',
    secrets: [
      { service: 'openai', key: 'sk-test', project_id: null },
      { service: 'vercel', key: 'vc-test', project_id: 'orbit' },
    ],
  };

  const sealed = seal(payload, source, requester.publicKey, transcript);
  const opened = open(sealed, requester, transcript);

  assert.deepEqual(opened, payload);
});

test('tampering with sealed data fails authentication', () => {
  const { requester, source, transcript } = makeSession();
  const sealed = seal({ secret: 'value' }, source, requester.publicKey, transcript);

  assert.throws(
    () => open({ ...sealed, data: flipBase64Byte(sealed.data) }, requester, transcript),
    /Unsupported state|authenticate/i,
  );
});

test('wrong recipient keypair fails to open', () => {
  const { requester, source, transcript } = makeSession();
  const wrongRecipient = generateEphemeralKeypair();
  const sealed = seal({ secret: 'value' }, source, requester.publicKey, transcript);

  assert.throws(() => open(sealed, wrongRecipient, transcript), /Unsupported state|authenticate/i);
});

test('AAD transcript mismatch fails open', () => {
  const { requester, source, transcript } = makeSession();
  const sealed = seal({ secret: 'value' }, source, requester.publicKey, transcript);
  const changedTranscript = { ...transcript, correlationId: 'corr-tampered' };

  assert.throws(() => open(sealed, requester, changedTranscript), /Unsupported state|authenticate/i);
});

test('verification code is formatted and deterministic', () => {
  const { transcript } = makeSession();

  const code = verificationCode(transcript);

  assert.match(code, /^\d{3}-\d{3}$/);
  assert.equal(verificationCode(transcript), code);
});

test('verification code binds the full transcript surface', () => {
  const { transcript } = makeSession();
  const baseline = verificationCode(transcript);
  const swappedRequester = generateEphemeralKeypair();
  const swappedSource = generateEphemeralKeypair();

  const differingCases = [
    { ...transcript, protocol: 'orbit-vault-transfer-v0' },
    { ...transcript, requesterPubKey: swappedRequester.publicKeySpkiB64 },
    { ...transcript, sourcePubKey: swappedSource.publicKeySpkiB64 },
    { ...transcript, accountId: 'acct_other' },
    { ...transcript, correlationId: 'corr-other' },
    { ...transcript, sourceNode: 'desktop-other' },
    { ...transcript, targetNode: 'laptop-other' },
    { ...transcript, serviceSlugs: ['openai', 'anthropic'] },
  ];

  for (const changed of differingCases) {
    assert.notEqual(verificationCode(changed), baseline);
  }
});

test('verification code is service-order invariant', () => {
  const { transcript } = makeSession({
    serviceSlugs: ['vercel', 'openai', 'anthropic'],
  });
  const reordered = { ...transcript, serviceSlugs: ['anthropic', 'vercel', 'openai'] };

  assert.equal(verificationCode(reordered), verificationCode(transcript));
  assert.equal(canonicalTranscript(reordered), canonicalTranscript(transcript));
});

test('requester and source compute the same code from the agreed transcript', () => {
  const { transcript } = makeSession();
  const requesterSideTranscript = { ...transcript };
  const sourceSideTranscript = {
    protocol: transcript.protocol,
    accountId: transcript.accountId,
    correlationId: transcript.correlationId,
    sourceNode: transcript.sourceNode,
    targetNode: transcript.targetNode,
    requesterPubKey: transcript.requesterPubKey,
    sourcePubKey: transcript.sourcePubKey,
    serviceSlugs: [...transcript.serviceSlugs].reverse(),
  };

  assert.equal(verificationCode(requesterSideTranscript), verificationCode(sourceSideTranscript));
});

test('validation errors are clear for malformed envelopes and public keys', () => {
  const { requester, source, transcript } = makeSession();
  const sealed = seal({ secret: 'value' }, source, requester.publicKey, transcript);

  assert.throws(() => open({ ...sealed, iv: Buffer.alloc(11).toString('base64') }, requester, transcript), /invalid iv: expected 12 bytes/);
  assert.throws(() => open({ ...sealed, tag: Buffer.alloc(15).toString('base64') }, requester, transcript), /invalid tag: expected 16 bytes/);
  assert.throws(() => open({ ...sealed, srcEphPubKey: '' }, requester, transcript), /missing srcEphPubKey/);
  assert.throws(() => importPublicSpkiB64('not-a-valid-public-key'), /invalid public key/);
});

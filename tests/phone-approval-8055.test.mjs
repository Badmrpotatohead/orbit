// #8055 — Phone approval. A simulated platform authenticator (P-256, user
// verification flag) unlocks a six-hour phone session key; one-tap approvals
// are that key's signatures. Real routes, receipt SQLite, native enrollment
// service and dispatch-approved route.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'orbit-phone-approval-'));
const configDir = join(root, 'config');
mkdirSync(configDir);
process.env.ORBIT_CONFIG_DIR = configDir;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
const ORIGIN = 'https://fixture.orbit.sivants.com';
const RP_ID = 'fixture.orbit.sivants.com';
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projectsRoot: root, settings: {}, tunnel: { url: ORIGIN },
  projects: { fixture: { path: root, settings: { dispatchWithoutHumanApproval: false } } } }));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows SQLite handles close on exit. */ } });

const queue = await import('../src/queue.js');
const authority = await import('../src/dispatch-approval-authority.js');
const config = await import('../src/config.js');
const native = await import('../src/native-approval-authority.js');
const webauthn = await import('../src/phone-approval-webauthn.js');
const { mountQueueRoutes } = await import('../src/routes/queue.js');
const { mountPhoneApprovalRoutes } = await import('../src/routes/phone-approval.js');
const { nativeApprovalDialogOptions } = await import('../electron/native-approval-confirmation.js');
await queue.initQueue();
const db = queue.getDb();

const routes = new Map();
const app = Object.fromEntries(['get', 'post', 'patch', 'put', 'delete'].map(method => [method,
  (path, ...handlers) => routes.set(`${method} ${path}`, handlers.at(-1))]));
mountQueueRoutes({ app, config: config.loadConfig(), requireLocalhost() {}, requireLocalhostOrToken() {},
  requireLocalhostOrTokenOrSivantsJwt() {}, activeCodeProcesses: new Map(), _pipelineDismissedIds: new Set(),
  broadcastDeployEvent() {}, spawnClaudeCode() {}, markDashboardReady() {},
  isPromptShipped() { return false; }, hasCompletionLogEntry() { return false; },
  parsePromptNumber(content) { return String(content).match(/#(\d+)/)?.[1] || null; },
  shouldEscalateLowPromptReview() { return false; },
  getExecutionSlotStatus() { return { available: true, constraint: null,
    project: { available: true, occupied: 0, limit: 3 }, global: { available: true, occupied: 0, limit: 4 } }; },
});
mountPhoneApprovalRoutes({ app, requireLocalhostOrToken() {} });

async function call(method, path, { params = {}, body = {}, origin = ORIGIN } = {}) {
  let status = 200, payload;
  await routes.get(`${method} ${path}`)({ params, body, headers: { origin } },
    { status(code) { status = code; return this; }, json(value) { payload = value; return this; } });
  return { status, body: payload };
}

const sha256 = value => createHash('sha256').update(value).digest();
const b64 = value => Buffer.from(value).toString('base64url');
const u16 = value => { const buffer = Buffer.alloc(2); buffer.writeUInt16BE(value); return buffer; };
const u32 = value => { const buffer = Buffer.alloc(4); buffer.writeUInt32BE(value); return buffer; };

// A platform authenticator: keeps its private key, reports UP/UV flags.
class FakePhone {
  constructor({ rpId = RP_ID } = {}) {
    this.rpId = rpId;
    this.keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.credentialId = randomBytes(32);
    this.counter = 0;
  }
  create(options, { origin = ORIGIN } = {}) {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin, crossOrigin: false }));
    const authenticatorData = Buffer.concat([sha256(this.rpId), Buffer.from([0x45]), u32(0),
      Buffer.alloc(16), u16(this.credentialId.length), this.credentialId, Buffer.from([0xa0])]);
    return { credentialId: b64(this.credentialId), publicKey: b64(this.keys.publicKey.export({ format: 'der', type: 'spki' })),
      publicKeyAlgorithm: -7, authenticatorData: b64(authenticatorData), clientDataJSON: b64(clientDataJSON) };
  }
  get(options, { origin = ORIGIN, flags = 0x05, counter = ++this.counter, signer = this.keys.privateKey, type = 'webauthn.get' } = {}) {
    const clientDataJSON = Buffer.from(JSON.stringify({ type, challenge: options.challenge, origin, crossOrigin: false }));
    const authenticatorData = Buffer.concat([sha256(this.rpId), Buffer.from([flags]), u32(counter)]);
    const signature = sign('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), { key: signer, dsaEncoding: 'der' });
    return { credentialId: b64(this.credentialId), authenticatorData: b64(authenticatorData),
      clientDataJSON: b64(clientDataJSON), signature: b64(signature) };
  }
}

function nativeService(confirmNative) {
  return native.createNativeApprovalService({ db, configAuthority: config.nativeConfigAuthority, confirmNative });
}

async function enrollPhone(phone = new FakePhone(), { confirm = true } = {}) {
  const begin = await call('post', '/api/phone-approval/enrollments', { body: { label: 'Fold 6' } });
  assert.equal(begin.status, 200, JSON.stringify(begin.body));
  assert.equal(begin.body.publicKey.rp.id, RP_ID);
  assert.equal(begin.body.publicKey.authenticatorSelection.userVerification, 'required');
  const credential = phone.create(begin.body.publicKey);
  const finish = await call('post', '/api/phone-approval/enrollments/:id/credential',
    { params: { id: begin.body.enrollmentId }, body: credential });
  assert.equal(finish.status, 200, JSON.stringify(finish.body));
  const phoneCode = webauthn.pairingCode(begin.body.publicKey.challenge, credential.publicKey);
  assert.equal(finish.body.pairingCode, phoneCode);
  let shown = null;
  const service = nativeService(async subject => { shown = nativeApprovalDialogOptions(subject); return confirm; });
  const result = await service.execute(service.prepare({ action: 'enroll-phone', enrollmentId: begin.body.enrollmentId }));
  assert.match(shown.message, new RegExp(phoneCode));
  assert.equal(shown.defaultId, 0);
  assert.equal(shown.cancelId, 0);
  return { phone, enrollmentId: begin.body.enrollmentId, result };
}

const add = title => queue.enqueue('fixture', `[Fixture] Prompt #NEXT — ${title}\ncomplexity: low\n\nBody.`, null, 'pending_approval');
const row = id => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
const receipts = id => db.prepare('SELECT * FROM queue_approval_receipts WHERE queue_row_id = ? ORDER BY rowid').all(id);
const challengeFor = ids => call('post', '/api/phone-approval/challenges', { body: { targets: ids.map(rowId => ({ project: 'fixture', rowId })) } });

test('plain-HTTP LAN and unconfigured origins are refused before any ceremony', async () => {
  const lan = await call('post', '/api/phone-approval/enrollments', { origin: 'http://192.168.1.20:4853' });
  assert.equal(lan.status, 409);
  assert.equal(lan.body.code, 'phone_approval_insecure_origin');
  assert.match(lan.body.error, /fixture\.orbit\.sivants\.com/);
  assert.throws(() => webauthn.resolvePhoneApprovalOrigin(ORIGIN, { tunnel: { url: 'http://insecure.example' } }), /secure Orbit relay/);
  assert.deepEqual(webauthn.phoneApprovalOrigins({ tunnel: { subdomain: 'chris' } }), ['https://chris.orbit.sivants.com']);
});

// Unlock: a fresh session key (kept on the phone) bound by one passkey assertion.
async function unlock(phone, options = {}, duration = undefined) {
  const session = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const begin = await call('post', '/api/phone-approval/sessions',
    { body: { sessionPublicKey: b64(session.publicKey.export({ format: 'der', type: 'spki' })), duration } });
  if (begin.status !== 200) return { begin };
  const opened = await call('post', '/api/phone-approval/sessions/:id',
    { params: { id: begin.body.challengeId }, body: phone.get(begin.body.publicKey, options) });
  return { begin, opened, sessionId: opened.body?.sessionId, key: session.privateKey };
}
const sessionSign = (key, challenge) => b64(sign('sha256', webauthn.phoneSessionSigningInput(challenge), { key, dsaEncoding: 'ieee-p1363' }));
const approve = (challenge, session, { key = session.key, sessionId = session.sessionId } = {}) => call('post',
  '/api/phone-approval/challenges/:id/approve', { params: { id: challenge.challengeId }, body: { sessionId, signature: sessionSign(key, challenge.challenge) } });

test('a phone key cannot unlock or approve until a native desktop confirmation; cancel leaves it inert', async () => {
  const id = add('unconfirmed');
  const before = row(id);
  const phone = new FakePhone();
  const { enrollmentId } = await enrollPhone(phone, { confirm: false });
  const keys = await call('get', '/api/phone-approval/keys');
  assert.equal(keys.body.keys.find(key => key.enrollmentId === enrollmentId).status, 'awaiting-desktop');
  const { begin } = await unlock(phone);
  assert.equal(begin.status, 409);
  assert.equal(begin.body.code, 'phone_credential_missing');
  // A forged session identity cannot approve either.
  const challenge = (await challengeFor([id])).body;
  const forged = await approve(challenge, { sessionId: 'not-a-session', key: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey });
  assert.equal(forged.body.code, 'phone_session_locked');
  assert.deepEqual(row(id), before);
  assert.equal(receipts(id).length, 0);
  // A network caller cannot activate the key through any phone route.
  assert.equal([...routes.keys()].filter(key => key.includes('phone-approval') && /activate|confirm/.test(key)).length, 0);
  await call('delete', '/api/phone-approval/keys/:id', { params: { id: enrollmentId } });
});

test('one fingerprint unlocks; a single tap then approves the exact prompt; replay is refused', async () => {
  const { phone } = await enrollPhone();
  const session = await unlock(phone);
  assert.equal(session.opened.status, 200, JSON.stringify(session.opened.body));
  const expires = Date.parse(session.opened.body.expiresAt) - Date.now();
  assert.ok(expires > 5.9 * 3_600_000 && expires <= 6 * 3_600_000, `session lasts six hours (${expires})`);
  const id = add('phone approve');
  const challenge = (await challengeFor([id])).body;
  assert.equal(challenge.batches[0].rows[0].id, id);
  const approved = await approve(challenge, session);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.deepEqual(approved.body.approved, [{ project: 'fixture', rowIds: [id] }]);
  const [receipt] = receipts(id);
  assert.equal(receipt.surface, 'mobile');
  assert.equal(receipt.event_type, 'approved');
  assert.equal(JSON.parse(receipt.approval_context).kind, 'phone_approval');
  assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'human_approved');
  const audit = db.prepare(`SELECT detail FROM queue_dispatch_approval_audit WHERE queue_row_id = ? AND reason = 'receipt-evidence'`).get(id);
  assert.equal(JSON.parse(audit.detail).verifiedSurface, 'phone_passkey');

  const replay = await approve(challenge, session);
  assert.equal(replay.status, 409);
  assert.equal(replay.body.code, 'phone_challenge_replayed');
  assert.equal(receipts(id).length, 1);

  // dispatch-approved consumes the committed phone authority; an unapproved
  // sibling row is refused by the same route.
  const dispatched = await call('post', '/queue/:project/:id/dispatch-approved', { params: { project: 'fixture', id: String(id) } });
  assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body));
  assert.equal(dispatched.body.entry.dispatchApprovalAuthority, 'human_approved');
  const unapproved = add('not approved on phone');
  const refused = await call('post', '/queue/:project/:id/dispatch-approved', { params: { project: 'fixture', id: String(unapproved) } });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'automated_approval_not_permitted');
});

test('unlock refuses missing user verification, wrong key, wrong origin, wrong ceremony and counter regression', async () => {
  const { phone } = await enrollPhone();
  const attacker = new FakePhone();
  for (const [options, code] of [
    [{ flags: 0x01 }, 'phone_approval_user_not_verified'],
    [{ signer: attacker.keys.privateKey }, 'phone_approval_refused'],
    [{ origin: 'https://evil.example' }, 'phone_approval_refused'],
    [{ type: 'webauthn.create' }, 'phone_approval_refused'],
  ]) {
    const { opened } = await unlock(phone, options);
    assert.notEqual(opened.status, 200);
    assert.equal(opened.body.code, code, JSON.stringify(opened.body));
  }
  const stranger = await unlock(attacker);
  assert.equal(stranger.opened.body.code, 'phone_credential_inactive');
  assert.equal((await unlock(phone)).opened.status, 200);
  const cloned = await unlock(phone, { counter: 1 });
  assert.equal(cloned.opened.body.code, 'phone_credential_counter');
});

test('session signatures from another key and cross-kind challenges are refused', async () => {
  const { phone } = await enrollPhone();
  const session = await unlock(phone);
  const id = add('cross kind');
  const challenge = (await challengeFor([id])).body;
  const otherKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  assert.equal((await approve(challenge, session, { key: otherKey })).body.code, 'phone_approval_refused');
  // An approval challenge cannot be spent as an unlock, and vice versa.
  const asUnlock = await call('post', '/api/phone-approval/sessions/:id', { params: { id: challenge.challengeId },
    body: phone.get({ challenge: challenge.challenge }) });
  assert.equal(asUnlock.status, 403);
  const unlockBegin = (await call('post', '/api/phone-approval/sessions',
    { body: { sessionPublicKey: b64(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'der', type: 'spki' })) } })).body;
  const asApproval = await call('post', '/api/phone-approval/challenges/:id/approve', { params: { id: unlockBegin.challengeId },
    body: { sessionId: session.sessionId, signature: sessionSign(session.key, unlockBegin.publicKey.challenge) } });
  assert.equal(asApproval.status, 403);
  assert.equal(receipts(id).length, 0);
  assert.equal((await approve(challenge, session)).status, 200);
});

test('a prompt edited after the challenge was issued is not approved', async () => {
  const { phone } = await enrollPhone();
  const session = await unlock(phone);
  const id = add('edited');
  const challenge = (await challengeFor([id])).body;
  db.prepare('UPDATE prompts SET content = ? WHERE id = ?').run(`${row(id).content}\nInjected extra step.`, id);
  const result = await approve(challenge, session);
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'phone_subject_changed');
  assert.equal(receipts(id).length, 0);
  assert.equal(db.prepare('SELECT consumed_at_ms FROM phone_approval_challenges WHERE id = ?').get(challenge.challengeId).consumed_at_ms, null);
});

test('expired challenges and sessions older than six hours cannot approve; nothing approves offline', async () => {
  const { phone } = await enrollPhone();
  const session = await unlock(phone);
  const id = add('expired');
  const challenge = (await challengeFor([id])).body;
  const signature = sessionSign(session.key, challenge.challenge);
  assert.throws(() => native.executePhoneApproval(db, { challengeId: challenge.challengeId, sessionId: session.sessionId,
    signature, origin: ORIGIN, now: Date.parse(challenge.expiresAt) + 1 }), /expired/);
  const later = Date.parse(session.opened.body.expiresAt) + 1;
  const fresh = db.prepare('UPDATE phone_approval_challenges SET expires_at_ms = ? WHERE id = ?').run(later + 60_000, challenge.challengeId);
  assert.equal(fresh.changes, 1);
  assert.throws(() => native.executePhoneApproval(db, { challengeId: challenge.challengeId, sessionId: session.sessionId,
    signature, origin: ORIGIN, now: later }), /locked/);
  assert.equal(receipts(id).length, 0);
});

test('approve all signs one exact ordered batch', async () => {
  const { phone } = await enrollPhone();
  const session = await unlock(phone);
  const ids = [add('batch one'), add('batch two'), add('batch three')];
  const challenge = (await challengeFor(ids)).body;
  assert.deepEqual(challenge.batches[0].rows.map(item => item.id), ids);
  assert.equal((await approve(challenge, session)).status, 200);
  ids.forEach(id => assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'human_approved'));
});

test('locking the phone or removing its key stops further approvals', async () => {
  const { phone, enrollmentId } = await enrollPhone();
  const locked = await unlock(phone);
  assert.equal((await call('delete', '/api/phone-approval/sessions/:id', { params: { id: locked.sessionId } })).body.ok, true);
  const first = add('locked');
  assert.equal((await approve((await challengeFor([first])).body, locked)).body.code, 'phone_session_locked');
  const session = await unlock(phone);
  assert.equal((await call('delete', '/api/phone-approval/keys/:id', { params: { id: enrollmentId } })).status, 200);
  const second = add('removed');
  assert.equal((await approve((await challengeFor([second])).body, session)).body.code, 'phone_credential_inactive');
  assert.equal(receipts(first).length + receipts(second).length, 0);
});

test('a phone receipt whose ledger no longer matches is not human authority', async () => {
  const { phone } = await enrollPhone();
  const session = await unlock(phone);
  const id = add('ledger');
  const challenge = (await challengeFor([id])).body;
  assert.equal((await approve(challenge, session)).status, 200);
  assert.equal(authority.resolveDispatchApproval(row(id), { db }).authority, 'human_approved');
  db.prepare('UPDATE phone_approval_challenges SET operation_id = ? WHERE id = ?').run('forged-operation', challenge.challengeId);
  assert.notEqual(authority.resolveDispatchApproval(row(id), { db }).authority, 'human_approved');
});

test('an opted-in project still records phone approval as a human receipt, not policy', async () => {
  const cfg = config.loadConfig();
  const { phone } = await enrollPhone();
  const session = await unlock(phone);
  const id = add('policy project');
  cfg.projects.fixture.settings.dispatchWithoutHumanApproval = true;
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(cfg));
  config.invalidateConfigCache?.();
  try {
    const challenge = (await challengeFor([id])).body;
    assert.equal((await approve(challenge, session)).status, 200);
    assert.equal(receipts(id).at(-1).event_type, 'approved');
    assert.equal(JSON.parse(receipts(id).at(-1).approval_context).kind, 'phone_approval');
  } finally {
    cfg.projects.fixture.settings.dispatchWithoutHumanApproval = false;
    writeFileSync(join(configDir, 'config.json'), JSON.stringify(cfg));
    config.invalidateConfigCache?.();
  }
});

test('the phone chooses how long one fingerprint lasts; fingerprint off lasts until Lock', async () => {
  const { phone } = await enrollPhone();
  const bad = await unlock(phone, {}, 'forever-and-ever');
  assert.equal(bad.begin.status, 400);
  const id = add('length');
  const at = async (session, offsetMs) => {
    const challenge = (await challengeFor([id])).body;
    const now = Date.now() + offsetMs;
    db.prepare('UPDATE phone_approval_challenges SET expires_at_ms = ? WHERE id = ?').run(now + 60_000, challenge.challengeId);
    try {
      native.executePhoneApproval(db, { challengeId: challenge.challengeId, sessionId: session.sessionId,
        signature: sessionSign(session.key, challenge.challenge), origin: ORIGIN, now });
      return 'approved';
    } catch (error) { return error.code; }
  };
  const day = await unlock(phone, {}, '24h');
  assert.equal(day.opened.body.duration, '24h');
  assert.equal(await at(day, 25 * 3_600_000), 'phone_session_locked');
  const forever = await unlock(phone, {}, 'until-locked');
  assert.equal(forever.opened.body.untilLocked, true);
  assert.equal(await at(forever, 30 * 24 * 3_600_000), 'approved');
  // Even fingerprint-off sessions end on Lock.
  const other = add('after lock');
  await call('delete', '/api/phone-approval/sessions/:id', { params: { id: forever.sessionId } });
  assert.equal((await approve((await challengeFor([other])).body, forever)).body.code, 'phone_session_locked');
});

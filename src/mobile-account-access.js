import { createHmac, randomBytes } from 'node:crypto';
import { accountCookie } from './utils/orbit-cookie-token.js';
import { isTokenEntryActive } from './auth-token-store.js';
import { mobileNodeUrl, readAccountDirectory } from './mobile-node-list.js';

const root = '/api/mobile/account';
const ticketLifetime = 30_000;
const sessionLifetime = 8 * 60 * 60_000;
const random = () => randomBytes(32).toString('base64url');
const secret = value => typeof value === 'string' && /^[\w-]{43}$/.test(value);
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const denied = () => fail(403, 'Machine access denied.');
const unavailable = () => fail(503, 'Machine access unavailable.');
const mobile = entry => isTokenEntryActive(entry) && entry.label === 'Mobile' && (entry.scope || 'full') === 'full';

// Restrict delegated credentials to the mobile application's API surface. In
// particular a delegation cannot open desktop setup, mint tokens or read Vault.
const mobilePaths = [
  /^\/(?:projects|health|terminal|agent\/terminal|events\/stream|config\/settings|api\/auth\/validate-token|api\/node\/info|api\/models\/retry-picker|wake(?:\/restart)?)\/?$/,
  /^\/(?:queue|status|completions|context|prompt|boards|apollo\/folders|qa\/history)(?:\/|$)/,
  /^\/agent\/sessions\/[^/]+\/[^/]+\/mobile-watch$/,
  /^\/files\/[^/]+\/content$/,
  /^\/git\/[^/]+\/(?:status|log)$/,
  /^\/deploy\/health\/[^/]+$/,
  /^\/release\/(?:builds?|remote-build|mobile-build|mobile-capability|mobile-macs)\//,
  /^\/api\/(?:phone-approval|completions|prompts|queue|apollo)\//,
  /^\/api\/projects\/[^/]+\/mobile-builds?(?:\/|$)/,
  /^\/api\/mobile\/(?:agent-sessions|push|transcribe|video-generate|image-generate|icons-generate|library|nodes)(?:\/|$)/,
  /^\/api\/captures(?:\/(?!token(?:\/|$))[^/]+(?:\/(?:thumb|file))?)?\/?$/,
];

export function createMobileAccountAccess({ readState, readApiKey, readTokens, fetchImpl = fetch, now = Date.now }) {
  // A version probe mints its own nonce. The caller cannot ask the receiver to
  // sign a chosen nonce, and only the two servers see the resulting proof.
  const receiverKey = randomBytes(32);
  const receiverProof = nonce => createHmac('sha256', receiverKey).update(nonce).digest('base64url');
  const tickets = new Map();
  const leases = new Map();
  const sessions = new Map();
  let directoryPending;
  function put(map, value, lifetime) {
    for (const [key, record] of map) if (record.expires <= now()) map.delete(key);
    if (map.size >= 4096) unavailable();
    const key = random();
    map.set(key, { ...value, expires: now() + lifetime });
    return key;
  }
  function get(map, key) {
    const record = map.get(key);
    if (!record || record.expires <= now()) denied();
    return record;
  }
  async function directory() {
    const key = readApiKey();
    if (!key) unavailable();
    if (directoryPending?.key === key) return directoryPending.promise;
    const promise = (async () => {
      const rows = await readAccountDirectory(key, fetchImpl);
      return new Map(rows.map(row => [
        String(row.nodeId || row.node_id || row.id || ''), mobileNodeUrl(row),
      ]));
    })();
    directoryPending = { key, promise };
    try { return await promise; }
    finally { if (directoryPending?.promise === promise) directoryPending = null; }
  }
  async function pair(peerId) {
    const { localNodeId, relay } = readState();
    if (!localNodeId || !peerId || peerId === localNodeId) denied();
    const records = await directory();
    const local = records.get(localNodeId);
    const remote = records.get(peerId);
    if (!local || !remote || local === remote) denied();
    if (!relay?.connected || !relay.nodes?.some(n => (n.nodeId || n.node_id || n.id) === peerId && n.online !== false)) unavailable();
    return { localNodeId, localOrigin: new URL(local).origin, remoteOrigin: new URL(remote).origin };
  }
  async function call(origin, action, body) {
    const response = await fetchImpl(origin + root + '/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      if (action === 'version' && [401, 403, 404, 405].includes(response.status)) fail(409, 'Update Orbit on this machine.');
      if (response.status === 403) denied();
      unavailable();
    }
    return response.json();
  }
  function localMobile(id, hash) {
    const entry = readTokens().find(e => mobile(e) && (hash === undefined || (e.id === id && e.hash === hash)));
    if (!entry) denied();
    return entry;
  }
  async function checkRecord(record) {
    const peer = await pair(record.peerId);
    if (peer.localNodeId !== record.localNodeId || peer.remoteOrigin !== record.remoteOrigin || peer.localOrigin !== record.localOrigin) denied();
    return localMobile(record.id, record.hash);
  }
  async function validate(handle, req) {
    try {
      const path = (req?.originalUrl || req?.url || '').split('?')[0].toLowerCase();
      const diaryRead = req.method === 'GET' && /^\/projects\/[^/]+\/(diary|diary-files)(?:\/|$)/.test(path);
      if (!diaryRead && !mobilePaths.some(pattern => pattern.test(path))) denied();
      const session = get(sessions, handle.slice(4));
      if (accountCookie(req)?.proof !== session.proof) denied();
      const entry = await checkRecord(session);
      const result = await call(session.remoteOrigin, 'check', { lease: session.lease, destination: session.localNodeId });
      if (result.active !== true) denied();
      return { ok: true, entry: { id: entry.id, label: entry.label, scope: entry.scope, delegatedMobile: true } };
    } catch { return { ok: false, reason: 'invalid', message: 'Machine session unavailable' }; }
  }
  return {
    validate,
    version() {
      const nonce = random();
      return { version: 1, nodeId: readState().localNodeId, nonce, proof: receiverProof(nonce) };
    },
    async switchMachine({ destination }, req) {
      if (!req.headers.authorization?.startsWith('Bearer tok_')) denied();
      const peer = await pair(destination);
      if (req.headers.origin !== peer.localOrigin) denied();
      const info = await call(peer.remoteOrigin, 'version', {});
      if (info.nodeId !== destination || info.version !== 1 || !secret(info.nonce) || !secret(info.proof)) fail(409, 'Update Orbit on this machine.');
      const { id, hash } = localMobile(req.tokenEntry.id, req.tokenEntry.hash);
      const ticket = put(tickets, { ...peer, peerId: destination, id, hash, proof: info.proof }, ticketLifetime);
      return { ticket, nonce: info.nonce, source: peer.localNodeId, origin: peer.remoteOrigin };
    },
    async consume({ ticket, destination, parentOrigin, proof }) {
      const record = get(tickets, ticket);
      if (record.proof !== proof || record.peerId !== destination || record.localOrigin !== parentOrigin) denied();
      tickets.delete(ticket);
      await checkRecord(record);
      return { lease: put(leases, record, sessionLifetime), destination, source: record.localNodeId };
    },
    async check({ lease, destination }) {
      const record = get(leases, lease);
      if (record.peerId !== destination) denied();
      await checkRecord(record);
      return { active: true };
    },
    async redeem({ source, ticket, nonce, parentOrigin }, req, res) {
      if (!secret(ticket) || !secret(nonce)) denied();
      const peer = await pair(source);
      if (peer.remoteOrigin !== parentOrigin || req.headers.origin !== peer.localOrigin) denied();
      const { id, hash } = localMobile();
      const result = await call(peer.remoteOrigin, 'consume', { ticket, destination: peer.localNodeId, parentOrigin, proof: receiverProof(nonce) });
      if (!secret(result.lease) || result.destination !== peer.localNodeId || result.source !== source) denied();
      const previous = accountCookie(req);
      const proof = previous && sessions.get(previous.key)?.proof === previous.proof ? previous.proof : random();
      const key = put(sessions, { ...peer, peerId: source, lease: result.lease, proof, id, hash }, sessionLifetime);
      res.set('Set-Cookie', '__Host-orbit-account=' + key + '.' + proof + '; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + sessionLifetime / 1000);
      return { handle: 'mob_' + key };
    },
  };
}

export function isMobileAccountProtocolPath(path) {
  return /^\/api\/mobile\/account\/(version|consume|check|redeem)$/.test(path);
}

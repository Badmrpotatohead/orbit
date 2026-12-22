import { randomUUID } from 'node:crypto';
import { generateEphemeralKeypair, importPublicSpkiB64, deriveComparisonKey,
  vaultFingerprint, seal, open } from './vault-transfer-crypto.js';
import { isMachineSpecificVaultService } from './vault-transfer-policy.js';

export const vaultEntryId = (service, scope) => JSON.stringify([service, scope || null]);
// Matches the existing five-minute approval window. Secrets stay in memory only.
const SESSION_MS = 5 * 60 * 1000;

export function comparisonEntries(list, read, key) {
  return list.filter(entry => !entry.system && !isMachineSpecificVaultService(entry.service)).map(entry => {
    const scope = entry.project_id || null;
    const record = read(entry.service, scope);
    if (!record || record.project_id !== scope || typeof record.key !== 'string') throw new Error('READ_FAILED');
    return { service: entry.service, scope, label: entry.label, createdAt: entry.createdAt || null,
      updatedAt: entry.updatedAt || entry.createdAt || null, disabled: entry.disabled === true,
      fingerprint: vaultFingerprint(key, record.key), last4: record.key.length > 4 ? record.key.slice(-4) : '' };
  });
}

export function sameComparisonEntry(a, b) {
  return (!a && !b) || (!!a && !!b && a.fingerprint === b.fingerprint
    && a.disabled === b.disabled && a.updatedAt === b.updatedAt && a.label === b.label);
}

export function createVaultComparer(deps) {
  const pending = new Map();
  const incoming = new Map();
  function prune() {
    for (const [id, session] of incoming) if (session.expires < Date.now()) {
      session.key.fill(0); incoming.delete(id);
    }
  }
  const identity = () => deps.identity();
  const peerId = msg => msg.sourceNodeId || msg.from || msg.sourceNode;
  function transcript(id, requester, source, requesterPubKey, sourcePubKey) {
    return { protocol: 'orbit-vault-compare-v1', accountId: deps.accountId(), correlationId: id,
      sourceNode: source, targetNode: requester, requesterPubKey, sourcePubKey, serviceSlugs: [] };
  }
  const snapshot = key => comparisonEntries(deps.list(), deps.read, key);
  function assertUnchanged(id, peer, service, scope) {
    prune();
    const session = incoming.get(id);
    if (!session || session.peer !== peer) throw new Error('COMPARE_EXPIRED');
    const entryId = vaultEntryId(service, scope);
    const before = session.entries.find(e => vaultEntryId(e.service, e.scope) === entryId);
    const now = snapshot(session.key).find(e => vaultEntryId(e.service, e.scope) === entryId);
    if (!sameComparisonEntry(before, now)) throw new Error('COMPARE_STALE');
  }
  function request(target, timeoutMs = 30_000) {
    prune();
    const keypair = generateEphemeralKeypair();
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('COMPARE_TIMEOUT')); }, timeoutMs);
      timer.unref?.();
      pending.set(id, { target, keypair, timer, resolve, reject, requester: identity().sourceNodeId });
      try { deps.send({ type: 'vault:compare', target, ...identity(), correlationId: id,
        ephPubKey: keypair.publicKeySpkiB64 }); }
      catch { clearTimeout(timer); pending.delete(id); reject(new Error('RELAY_OFFLINE')); }
    });
  }
  function handle(msg) {
    prune();
    const id = msg.correlationId;
    const peer = peerId(msg);
    if (msg.type === 'vault:compare' || msg.type === 'vault:compare:incoming') {
      if (!peer || !id || incoming.has(id)) return;
      let key;
      try {
        const pair = generateEphemeralKeypair();
        const pub = importPublicSpkiB64(msg.ephPubKey);
        const t = transcript(id, peer, identity().sourceNodeId, msg.ephPubKey, pair.publicKeySpkiB64);
        key = deriveComparisonKey(pair, pub, t);
        const entries = snapshot(key);
        const sealed = seal(entries, pair, pub, t);
        incoming.set(id, { peer, entries, key, expires: Date.now() + SESSION_MS });
        deps.send({ type: 'vault:compare:result', target: peer, ...identity(), correlationId: id, sealed });
        deps.toast?.(`${msg.sourceNode || peer} compared its vault with this computer`);
        deps.log?.(`[vault] compared ${entries.length} entries`);
      } catch {
        key?.fill(0); incoming.delete(id);
        deps.send({ type: 'vault:compare:result', target: peer, ...identity(), correlationId: id, error: 'COMPARE_FAILED' });
      }
      return;
    }
    if (msg.type !== 'vault:compare:result') return;
    const p = pending.get(id);
    if (!p || peer !== p.target) return;
    clearTimeout(p.timer); pending.delete(id);
    let key;
    try {
      if (msg.error) throw new Error('COMPARE_FAILED');
      const t = transcript(id, p.requester, peer, p.keypair.publicKeySpkiB64, msg.sealed.srcEphPubKey);
      const remote = open(msg.sealed, p.keypair, t);
      if (!Array.isArray(remote) || remote.some(e => !e || typeof e.service !== 'string'
        || isMachineSpecificVaultService(e.service) || !/^[a-f0-9]{32}$/.test(e.fingerprint)
        || typeof e.disabled !== 'boolean' || typeof e.last4 !== 'string' || e.last4.length > 4
        || !(e.scope === null || typeof e.scope === 'string'))) throw new Error('COMPARE_FAILED');
      key = deriveComparisonKey(p.keypair, importPublicSpkiB64(msg.sealed.srcEphPubKey), t);
      const local = snapshot(key);
      p.resolve({ compareId: id, nodeId: peer, local, remote,
        acceptLocal(service, scope) {
          const entryId = vaultEntryId(service, scope);
          const current = snapshot(key).find(e => vaultEntryId(e.service, e.scope) === entryId);
          const index = local.findIndex(e => vaultEntryId(e.service, e.scope) === entryId);
          if (index >= 0) local.splice(index, 1);
          if (current) local.push(current);
        },
        assertLocal(service, scope, expected = undefined) {
          const entryId = vaultEntryId(service, scope);
          const before = expected === undefined ? local.find(e => vaultEntryId(e.service, e.scope) === entryId) : expected;
          const now = snapshot(key).find(e => vaultEntryId(e.service, e.scope) === entryId);
          if (!sameComparisonEntry(before, now)) throw new Error('COMPARE_STALE');
        }, dispose() { key.fill(0); } });
    } catch { key?.fill(0); p.reject(new Error('COMPARE_FAILED')); }
  }
  return { request, handle, assertUnchanged };
}

export function classifyVaultPair(here, there) {
  if (!here && !there) return 'absent';
  if (here?.disabled !== there?.disabled && (here?.disabled || there?.disabled)) return 'disabled on one side';
  if (!there) return 'only here';
  if (!here) return 'only there';
  return here.fingerprint === there.fingerprint ? 'identical' : 'different';
}

export function buildVaultMergeRows(comparisons) {
  const rows = new Map();
  for (const comparison of comparisons) {
    for (const entry of [...comparison.local, ...comparison.remote]) {
      const id = vaultEntryId(entry.service, entry.scope);
      if (!rows.has(id)) rows.set(id, { id, service: entry.service, scope: entry.scope, versions: [], pairs: [] });
    }
  }
  for (const row of rows.values()) {
    const version = (entry, nodeId, nodeLabel) => entry ? { nodeId, nodeLabel,
      label: entry.label, updatedAt: entry.updatedAt, createdAt: entry.createdAt,
      disabled: entry.disabled, last4: entry.last4 } : null;
    for (const c of comparisons) {
      const here = c.local.find(e => vaultEntryId(e.service, e.scope) === row.id);
      const there = c.remote.find(e => vaultEntryId(e.service, e.scope) === row.id);
      if (here && !row.versions.some(v => v.nodeId === 'local')) row.versions.push(version(here, 'local', 'This computer'));
      if (there) row.versions.push(version(there, c.nodeId, c.nodeLabel || c.nodeId));
      row.pairs.push({ nodeId: c.nodeId, classification: classifyVaultPair(here, there) });
    }
    const classes = row.pairs.map(p => p.classification);
    // Pairwise DH salts cannot establish equality between two remote-only versions.
    // Conservatively ask for a choice instead of silently choosing a remote winner.
    const remoteOnlyConflict = !row.versions.some(v => v.nodeId === 'local') && row.versions.length > 1;
    row.classification = classes.includes('disabled on one side') ? 'disabled on one side'
      : classes.includes('different') || remoteOnlyConflict ? 'different'
        : !row.versions.some(v => v.nodeId === 'local') ? 'only there'
          : classes.includes('only here') ? 'only here' : 'identical';
    row.defaultAction = row.classification === 'only here' ? 'use:local'
      : row.classification === 'only there' ? `use:${row.versions[0].nodeId}` : null;
  }
  return [...rows.values()].filter(r => r.classification !== 'identical');
}

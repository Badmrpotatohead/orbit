// ============================================================
// Orbit — Durable Dev Server PID Registry
// ============================================================
// Signed records let a new Orbit process distinguish its own surviving dev
// servers from unrelated processes. Never signal a PID based on an unverified
// record; callers must also validate the record against current configuration.

import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { devServersStateDir, lockSecretPath, orbitDir } from './paths.js';
import { isPidAlive } from './pid-utils.js';

let _registrySecret = null;

function getRegistrySecret() {
  if (_registrySecret) return _registrySecret;
  mkdirSync(orbitDir, { recursive: true });

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = readFileSync(lockSecretPath, 'utf8').trim();
      if (raw) {
        _registrySecret = Buffer.from(raw, 'utf8');
        return _registrySecret;
      }
      try { unlinkSync(lockSecretPath); } catch { /* ignore */ }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }

    const secret = randomBytes(32).toString('hex');
    try {
      const fd = openSync(lockSecretPath, 'wx', 0o600);
      try { writeSync(fd, secret, null, 'utf8'); } finally { closeSync(fd); }
      _registrySecret = Buffer.from(secret, 'utf8');
      return _registrySecret;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }

  throw new Error(`dev-server-registry: could not initialize signing secret at ${lockSecretPath}`);
}

function recordPath(slug, name) {
  return join(devServersStateDir, `${encodeURIComponent(String(slug))}%00${encodeURIComponent(String(name))}.json`);
}

function signable(record) {
  const legacy = [
    record.pid,
    record.slug,
    record.name,
    record.command,
    record.cwd,
    record.port == null ? '' : record.port,
    record.startedAt,
    record.logPath,
  ];
  if (record.registryVersion !== 2 && record.registryVersion !== 3) return legacy.join('\n');
  const versioned = [
    record.registryVersion,
    ...legacy,
    record.executionId || '',
    record.processIdentity?.startMarker || '',
    record.processTreeIdentity || '',
    record.commandSpecDigest || '',
    record.commandMode || '',
  ];
  if (record.registryVersion === 3) {
    versioned.push(
      record.serverId || '',
      record.processStartIdentity || '',
      record.authorityNodeId || '',
      record.networkNamespaceId || '',
      record.protocol || '',
      record.authorityPort == null ? '' : record.authorityPort,
      record.bindClass || '',
      record.readiness || '',
      record.endpointGeneration || '',
      record.listenerIdentity || '',
      record.reservationClass || '',
    );
  }
  return versioned.join('\n');
}

function signRecord(record) {
  return createHmac('sha256', getRegistrySecret()).update(signable(record)).digest('hex');
}

function verifyRecord(record) {
  if (typeof record?.sig !== 'string' || !record.sig) return false;
  const expected = Buffer.from(signRecord(record), 'utf8');
  const actual = Buffer.from(record.sig, 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function parseRecord(raw, expectedSlug, expectedName) {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
    if (parsed.slug !== expectedSlug || parsed.name !== expectedName) return null;
    if (typeof parsed.command !== 'string' || typeof parsed.cwd !== 'string') return null;
    if (parsed.port != null && !Number.isFinite(Number(parsed.port))) return null;
    if (typeof parsed.startedAt !== 'string' || typeof parsed.logPath !== 'string') return null;
    if (parsed.registryVersion === 2 || parsed.registryVersion === 3) {
      if (typeof parsed.executionId !== 'string' || !parsed.executionId) return null;
      if (!parsed.processIdentity || parsed.processIdentity.pid !== parsed.pid) return null;
      if (typeof parsed.processTreeIdentity !== 'string' || !parsed.processTreeIdentity) return null;
      if (typeof parsed.commandSpecDigest !== 'string' || !parsed.commandSpecDigest) return null;
    }
    if (parsed.registryVersion === 3) {
      if (typeof parsed.serverId !== 'string' || !parsed.serverId) return null;
      if (typeof parsed.processStartIdentity !== 'string' || !parsed.processStartIdentity) return null;
      if (typeof parsed.authorityNodeId !== 'string' || !parsed.authorityNodeId) return null;
      if (typeof parsed.networkNamespaceId !== 'string' || !parsed.networkNamespaceId) return null;
      if (!['http', 'https'].includes(parsed.protocol)) return null;
      if (!Number.isInteger(parsed.authorityPort) || parsed.authorityPort < 1 || parsed.authorityPort > 65535) return null;
      if (!['loopback', 'node_lan'].includes(parsed.bindClass)) return null;
      if (!Number.isSafeInteger(parsed.endpointGeneration) || parsed.endpointGeneration < 1) return null;
      if (parsed.reservationClass !== 'managed_server') return null;
    }
    return { ...parsed, port: parsed.port == null ? null : Number(parsed.port) };
  } catch {
    return null;
  }
}

function registryPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === 'EPERM') return true;
    if (err.code === 'ESRCH') return false;
    return isPidAlive(pid);
  }
}

function processIdentityMatches(record) {
  if (record.registryVersion !== 2 && record.registryVersion !== 3) return false;
  if (process.platform !== 'linux') return true;
  if (!record.processIdentity?.startMarker) return false;
  try {
    const raw = readFileSync(`/proc/${record.pid}/stat`, 'utf8');
    const end = raw.lastIndexOf(')');
    const fields = end >= 0 ? raw.slice(end + 1).trim().split(/\s+/) : [];
    return fields[19] === record.processIdentity.startMarker;
  } catch {
    return false;
  }
}

function currentProcessIdentity(pid) {
  if (process.platform !== 'linux') return { pid, startMarker: `registry:${pid}` };
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = raw.lastIndexOf(')');
    const fields = end >= 0 ? raw.slice(end + 1).trim().split(/\s+/) : [];
    return { pid, startMarker: fields[19] || null };
  } catch {
    return { pid, startMarker: null };
  }
}

export function writeDevServerRecord(slug, name, details) {
  mkdirSync(devServersStateDir, { recursive: true });
  const record = {
    registryVersion: details.endpoint ? 3 : 2,
    pid: Number(details.pid),
    slug: String(slug),
    name: String(name),
    command: String(details.command),
    cwd: String(details.cwd),
    port: details.port == null ? null : Number(details.port),
    startedAt: String(details.startedAt),
    logPath: String(details.logPath),
    executionId: String(details.executionId || randomBytes(16).toString('hex')),
    processIdentity: details.processIdentity || currentProcessIdentity(Number(details.pid)),
    processTreeIdentity: String(details.processTreeIdentity || (process.platform === 'win32' ? `pid:${details.pid}` : `pgid:${details.pid}`)),
    commandSpecDigest: String(details.commandSpecDigest || createHmac('sha256', getRegistrySecret()).update(String(details.command)).digest('hex')),
    commandMode: String(details.commandMode || 'legacy'),
  };
  if (details.endpoint) {
    Object.assign(record, {
      serverId: String(details.endpoint.serverId),
      processStartIdentity: String(details.endpoint.processStartIdentity),
      authorityNodeId: String(details.endpoint.authorityNodeId),
      networkNamespaceId: String(details.endpoint.networkNamespaceId),
      protocol: String(details.endpoint.protocol),
      authorityPort: Number(details.endpoint.authorityPort),
      bindClass: String(details.endpoint.bindClass),
      readiness: String(details.endpoint.readiness),
      endpointGeneration: Number(details.endpoint.endpointGeneration),
      listenerIdentity: String(details.listenerIdentity || ''),
      reservationClass: 'managed_server',
    });
  }
  if (!Number.isInteger(record.pid) || record.pid <= 0) throw new TypeError('dev-server-registry: pid must be a positive integer');
  record.sig = signRecord(record);

  const target = recordPath(slug, name);
  const temp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try { writeSync(fd, JSON.stringify(record, null, 2), null, 'utf8'); } finally { closeSync(fd); }
  try {
    // Windows rename cannot replace an existing destination. The temp file is
    // already complete and signed before the prior generation is removed.
    try { unlinkSync(target); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    renameSync(temp, target);
  } catch (err) {
    try { unlinkSync(temp); } catch { /* ignore */ }
    throw err;
  }
  return record;
}

export function inspectDevServerRecord(slug, name) {
  let raw;
  try {
    raw = readFileSync(recordPath(slug, name), 'utf8');
  } catch (err) {
    return { state: err.code === 'ENOENT' ? 'missing' : 'indeterminate', record: null, reason: err.code || 'read-failed', verified: false };
  }

  const record = parseRecord(raw, String(slug), String(name));
  if (!record) return { state: 'stale', record: null, reason: 'invalid-record', verified: false };
  if (!verifyRecord(record)) return { state: 'stale', record, reason: 'invalid-signature', verified: false };
  if (!registryPidAlive(record.pid)) return { state: 'stale', record, reason: 'pid-dead', verified: true };
  if (!processIdentityMatches(record)) return { state: 'stale', record, reason: 'process-identity-mismatch', verified: true };
  return { state: 'live', record, reason: 'live', verified: true };
}

export function listDevServerRecords(slug = null) {
  let files;
  try {
    files = readdirSync(devServersStateDir).filter(file => file.endsWith('.json'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    return [];
  }

  const results = [];
  for (const file of files) {
    const stem = file.slice(0, -'.json'.length);
    const divider = stem.indexOf('%00');
    if (divider < 0) continue;
    let recordSlug, recordName;
    try {
      recordSlug = decodeURIComponent(stem.slice(0, divider));
      recordName = decodeURIComponent(stem.slice(divider + 3));
    } catch {
      continue;
    }
    if (slug != null && recordSlug !== String(slug)) continue;
    results.push({ slug: recordSlug, name: recordName, ...inspectDevServerRecord(recordSlug, recordName) });
  }
  return results;
}

export function deleteDevServerRecord(slug, name, expectedPid = null) {
  const expected = expectedPid && typeof expectedPid === 'object'
    ? expectedPid
    : { pid: expectedPid };
  if (expected.pid != null
      || expected.executionId != null
      || expected.processStartIdentity != null
      || expected.endpointGeneration != null) {
    const inspected = inspectDevServerRecord(slug, name);
    if (!inspected.verified) return false;
    if (expected.pid != null && inspected.record?.pid !== expected.pid) return false;
    if (expected.executionId != null && inspected.record?.executionId !== expected.executionId) return false;
    if (expected.processStartIdentity != null
        && inspected.record?.processStartIdentity !== expected.processStartIdentity) return false;
    if (expected.endpointGeneration != null
        && inspected.record?.endpointGeneration !== expected.endpointGeneration) return false;
  }
  try {
    unlinkSync(recordPath(slug, name));
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return true;
    return false;
  }
}

export function reapDeadDevServerRecord(slug, name, inspected = inspectDevServerRecord(slug, name)) {
  if (inspected.state !== 'stale' || !inspected.verified || inspected.reason !== 'pid-dead') return false;
  return deleteDevServerRecord(slug, name);
}

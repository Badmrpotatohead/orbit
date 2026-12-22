// Windows has no group/other mode bits, so a POSIX `mode: 0o600` is ignored.
// This helper enforces the equivalent property with the object's DACL: only
// the current user, SYSTEM, and the local Administrators group may hold allow
// entries, and inheritance from a broader parent is removed. Any uncertainty
// fails closed. src/security/windows-private-acl.js and
// packages/cli/src/windows-private-acl.js share the same DACL algorithm. Only
// their child-process imports differ: desktop uses its managed launcher and
// the separately shipped CLI uses Node with explicit hidden/no-shell options.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from '../managed-child-process.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const WINDOWS_SYSTEM_SID = 'S-1-5-18';
export const WINDOWS_ADMINISTRATORS_SID = 'S-1-5-32-544';

// SDDL abbreviations that icacls may emit instead of a numeric SID.
const SDDL_SID_ALIASES = Object.freeze({
  AC: 'S-1-15-2-1', AN: 'S-1-5-7', AO: 'S-1-5-32-548', AU: 'S-1-5-11', BA: WINDOWS_ADMINISTRATORS_SID,
  BG: 'S-1-5-32-546', BO: 'S-1-5-32-551', BU: 'S-1-5-32-545', CG: 'S-1-3-1', CO: 'S-1-3-0',
  CY: 'S-1-5-32-569', ED: 'S-1-5-9', ER: 'S-1-5-32-573', IU: 'S-1-5-4', LS: 'S-1-5-19',
  LU: 'S-1-5-32-559', MU: 'S-1-5-32-558', NO: 'S-1-5-32-556', NS: 'S-1-5-20', NU: 'S-1-5-2',
  OW: 'S-1-3-4', PO: 'S-1-5-32-550', PS: 'S-1-5-10', PU: 'S-1-5-32-547', RC: 'S-1-5-12',
  RD: 'S-1-5-32-555', RE: 'S-1-5-32-552', RU: 'S-1-5-32-554', SO: 'S-1-5-32-549', SU: 'S-1-5-6',
  SY: WINDOWS_SYSTEM_SID, WD: 'S-1-1-0', WR: 'S-1-5-33',
});

function aclError(label, detail) {
  return Object.assign(new Error(`${label} permissions could not be made private to the current Windows user${detail ? ` (${detail})` : ''}.`), { code: 'WINDOWS_ACL_NOT_PRIVATE' });
}

function systemExecutable(name) {
  return join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', name);
}

function runSystemTool(name, args, label) {
  const result = spawnSync(systemExecutable(name), args, { encoding: 'utf8', shell: false, windowsHide: true, timeout: 15_000 });
  if (result.error || result.status !== 0) throw aclError(label, `${name} exited ${result.error ? 'with a launch error' : result.status}`);
  return result.stdout;
}

let cachedUserSid = null;
export function currentWindowsUserSid(label = 'Windows access control') {
  if (cachedUserSid) return cachedUserSid;
  const match = runSystemTool('whoami.exe', ['/user', '/fo', 'csv', '/nh'], label).match(/"?(S-1-[0-9]+(?:-[0-9]+)+)"?\s*$/m);
  if (!match) throw aclError(label, 'current user SID unavailable');
  cachedUserSid = match[1];
  return cachedUserSid;
}

export function parseWindowsDacl(sddl) {
  const match = String(sddl || '').match(/D:([A-Z_]*)((?:\([^)]*\))*)/);
  if (!match) return null;
  const flags = match[1];
  const aces = [...match[2].matchAll(/\(([^)]*)\)/g)].map(([, body]) => {
    const [type = '', aceFlags = '', rights = '', , , trustee = ''] = body.split(';');
    return { type, flags: aceFlags, rights, sid: SDDL_SID_ALIASES[trustee] || trustee };
  });
  return { protected: flags.includes('P'), nullDacl: flags.includes('NO_ACCESS_CONTROL'), aces };
}

export function readWindowsDacl(path, label = 'Windows access control') {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-acl-'));
  try {
    const saved = join(directory, 'acl.txt');
    runSystemTool('icacls.exe', [path, '/save', saved, '/Q'], label);
    const text = readFileSync(saved).toString('utf16le').replace(/^\uFEFF/, '');
    const dacl = parseWindowsDacl(text);
    if (!dacl) throw aclError(label, 'DACL unreadable');
    return dacl;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function isDenyAce(ace) {
  return /^(?:D|OD|XD)$/.test(ace.type);
}

export function broadWindowsAces(dacl, userSid) {
  const allowed = new Set([userSid, WINDOWS_SYSTEM_SID, WINDOWS_ADMINISTRATORS_SID]);
  return dacl.aces.filter(ace => !isDenyAce(ace) && !allowed.has(ace.sid));
}

function isPrivate(dacl, userSid) {
  return !dacl.nullDacl && dacl.protected && broadWindowsAces(dacl, userSid).length === 0
    && dacl.aces.some(ace => !isDenyAce(ace) && ace.sid === userSid);
}

/**
 * Ensure `path` is private to the current user. Repairs an owned object's
 * DACL when it is broader than intended, then re-reads it; throws when the
 * repaired DACL still cannot be established.
 */
export function ensureWindowsPrivateAcl(path, { directory = false, label = 'Orbit file' } = {}) {
  const userSid = currentWindowsUserSid(label);
  if (isPrivate(readWindowsDacl(path, label), userSid)) return { repaired: false };
  const grant = directory ? '(OI)(CI)(F)' : '(F)';
  runSystemTool('icacls.exe', [path, '/inheritance:r', '/grant:r', `*${userSid}:${grant}`, `*${WINDOWS_SYSTEM_SID}:${grant}`, `*${WINDOWS_ADMINISTRATORS_SID}:${grant}`, '/Q'], label);
  for (const ace of broadWindowsAces(readWindowsDacl(path, label), userSid)) {
    if (!/^S-1-[0-9-]+$/.test(ace.sid)) throw aclError(label, 'unrecognized access entry');
    runSystemTool('icacls.exe', [path, '/remove:g', `*${ace.sid}`, '/Q'], label);
  }
  if (!isPrivate(readWindowsDacl(path, label), userSid)) throw aclError(label, 'access entries remain');
  return { repaired: true };
}

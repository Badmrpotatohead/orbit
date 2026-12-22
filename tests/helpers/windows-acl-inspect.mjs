// Independent Windows DACL inspection for tests. Uses PowerShell Get-Acl rather
// than the product's icacls helper so a parser defect cannot certify itself.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const system32 = join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32');
const ALIASES = { SY: 'S-1-5-18', BA: 'S-1-5-32-544', WD: 'S-1-1-0', AU: 'S-1-5-11', BU: 'S-1-5-32-545', OW: 'S-1-3-4', CO: 'S-1-3-0', IU: 'S-1-5-4', AN: 'S-1-5-7' };
export const WINDOWS_EVERYONE_SID = 'S-1-1-0';
export const WINDOWS_USERS_SID = 'S-1-5-32-545';
export const WINDOWS_OWNER_RIGHTS_SID = 'S-1-3-4';

function run(executable, args, env = process.env) {
  const result = spawnSync(executable, args, { encoding: 'utf8', windowsHide: true, shell: false, env });
  assert.equal(result.status, 0, `${executable} ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

export function windowsUserSid() {
  const match = run(join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh']).match(/(S-1-[0-9]+(?:-[0-9]+)+)/);
  assert.ok(match, 'current Windows user SID is available');
  return match[1];
}

export function windowsDacl(path) {
  // A PowerShell 7 parent exports a PSModulePath that Windows PowerShell 5.1
  // cannot load Microsoft.PowerShell.Security from; let 5.1 use its default.
  const { PSModulePath: _inheritedModulePath, ...env } = process.env;
  const sddl = run(join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', '(Get-Acl -LiteralPath $env:ORBIT_TEST_ACL_PATH).Sddl'],
    { ...env, ORBIT_TEST_ACL_PATH: path }).trim();
  const match = sddl.match(/D:([A-Z_]*)((?:\([^)]*\))*)/);
  assert.ok(match, `DACL present for ${path}: ${sddl}`);
  const aces = [...match[2].matchAll(/\(([^)]*)\)/g)].map(([, body]) => {
    const parts = body.split(';');
    return { type: parts[0], flags: parts[1], rights: parts[2], sid: ALIASES[parts[5]] || parts[5] };
  });
  return { sddl, protected: match[1].includes('P'), aces };
}

export function assertPrivateWindowsAcl(path, { requireProtected = false } = {}) {
  const user = windowsUserSid();
  const allowed = new Set([user, 'S-1-5-18', 'S-1-5-32-544']);
  const dacl = windowsDacl(path);
  const broad = dacl.aces.filter(ace => !/^(?:D|OD|XD)$/.test(ace.type) && !allowed.has(ace.sid));
  assert.deepEqual(broad.map(ace => ace.sid), [], `${path} grants access beyond the current user: ${dacl.sddl}`);
  assert.ok(dacl.aces.some(ace => ace.type === 'A' && ace.sid === user), `${path} grants the current user access: ${dacl.sddl}`);
  if (requireProtected) assert.equal(dacl.protected, true, `${path} blocks inheritance from broader parents: ${dacl.sddl}`);
  return dacl;
}

export function icacls(path, ...args) {
  return run(join(system32, 'icacls.exe'), [path, ...args]);
}

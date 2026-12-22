import { execFileSync } from './instrumented-child-process.js';
import { existsSync, statSync, unlinkSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

const RESTART_MANAGER_HOLDERS_SCRIPT = [
  'Add-Type @"',
  'using System; using System.Runtime.InteropServices;',
  'public static class OrbitGitLockRestartManager {',
  ' [StructLayout(LayoutKind.Sequential)] public struct Proc { public int pid; public System.Runtime.InteropServices.ComTypes.FILETIME started; }',
  ' [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct Info { public Proc Process; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string App; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string Service; public uint Type; public uint Status; public uint Session; [MarshalAs(UnmanagedType.Bool)] public bool Restartable; }',
  ' [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] public static extern int RmStartSession(out uint handle, int flags, System.Text.StringBuilder key);',
  ' [DllImport("rstrtmgr.dll")] public static extern int RmEndSession(uint handle);',
  ' [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] public static extern int RmRegisterResources(uint handle, uint files, string[] names, uint apps, IntPtr processes, uint services, string[] serviceNames);',
  ' [DllImport("rstrtmgr.dll")] public static extern int RmGetList(uint handle, out uint needed, ref uint count, [In, Out] Info[] list, ref uint reasons);',
  ' public static Info[] Holders(string path) { uint h; var key=new System.Text.StringBuilder(64); if (RmStartSession(out h,0,key)!=0) throw new Exception("RmStartSession failed"); try { if(RmRegisterResources(h,1,new[]{path},0,IntPtr.Zero,0,null)!=0) throw new Exception("RmRegisterResources failed"); uint n=0,c=0,r=0; int x=RmGetList(h,out n,ref c,null,ref r); if(x!=234 && x!=0) throw new Exception("RmGetList sizing failed: "+x); c=n; var a=new Info[c]; x=RmGetList(h,out n,ref c,a,ref r); if(x!=0) throw new Exception("RmGetList failed: "+x); return a; } finally { RmEndSession(h); } }',
  '}',
  '"@; [OrbitGitLockRestartManager]::Holders($orbitGitLockPath) | ForEach-Object { [PSCustomObject]@{ pid=$_.Process.pid; name=$_.App } } | ConvertTo-Json -Compress',
].join('\n');

function powershellSingleQuote(value) {
  return `'${String(value || '').replace(/'/g, "''")}'`;
}

function normalizedHolders(value) {
  const rows = Array.isArray(value) ? value : value ? [value] : [];
  return rows.map(row => ({
    pid: Number(row?.pid ?? row?.ProcessId),
    name: String(row?.name ?? row?.Name ?? '').trim() || null,
  })).filter(row => Number.isInteger(row.pid) && row.pid > 0);
}

/** Returns null when ownership cannot be proven. An empty array is authoritative. */
export function findGitIndexLockHolders(lockPath, {
  platform = process.platform,
  exec = execFileSync,
} = {}) {
  try {
    if (platform === 'win32') {
      const command = `$orbitGitLockPath=${powershellSingleQuote(lockPath)};${RESTART_MANAGER_HOLDERS_SCRIPT}`;
      const stdout = exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        encoding: 'utf8', windowsHide: true, timeout: 10_000,
      });
      return normalizedHolders(JSON.parse(String(stdout || '[]').trim() || '[]'));
    }
    const stdout = exec('lsof', ['-Fpc', '--', lockPath], {
      encoding: 'utf8', windowsHide: true, timeout: 10_000,
    });
    const holders = [];
    let current = null;
    for (const line of String(stdout || '').split(/\r?\n/)) {
      if (line.startsWith('p')) {
        if (current) holders.push(current);
        current = { pid: Number(line.slice(1)), name: null };
      } else if (current && line.startsWith('c')) current.name = line.slice(1) || null;
    }
    if (current) holders.push(current);
    return normalizedHolders(holders);
  } catch (error) {
    // lsof exits 1 when no process holds the file; that is an authoritative
    // empty result. Spawn/parse failures remain unknown and must fail closed.
    if (platform !== 'win32' && Number(error?.status) === 1 && !String(error?.stderr || '').trim()) return [];
    return null;
  }
}

export function resolveGitIndexLockPath(projectRoot, gitPathOutput) {
  const value = String(gitPathOutput || '').trim();
  if (!value) return null;
  return resolve(isAbsolute(value) ? value : resolve(projectRoot, value));
}

function lockIdentity(stat) {
  return [Number(stat?.dev), Number(stat?.ino), Number(stat?.size), Number(stat?.mtimeMs)].join(':');
}

export function formatGitLockAge(ageMs) {
  const bounded = Math.max(0, Number(ageMs) || 0);
  if (bounded < 60_000) return `${Math.floor(bounded / 1000)}s`;
  if (bounded < 3_600_000) return `${Math.floor(bounded / 60_000)}m`;
  return `${Math.floor(bounded / 3_600_000)}h`;
}

export function inspectGitIndexLock({
  lockPath,
  nowMs = Date.now(),
  exists = existsSync,
  stat = statSync,
  findHolders = findGitIndexLockHolders,
} = {}) {
  const path = lockPath ? resolve(lockPath) : null;
  if (!path || !exists(path)) return { exists: false, path, stale: false, clearable: false, holders: [] };
  let info;
  try { info = stat(path); } catch (error) {
    return { exists: true, path, stale: false, clearable: false, holders: [], ownership: 'unknown', error: error?.message || String(error) };
  }
  const recordedMtimeMs = Number(info.mtimeMs);
  const ageMs = Math.max(0, Number(nowMs) - (Number.isFinite(recordedMtimeMs) ? recordedMtimeMs : Number(nowMs)));
  const holders = findHolders(path);
  const ownership = holders === null ? 'unknown' : holders.length ? 'live' : 'none';
  const stale = ownership === 'none';
  return {
    exists: true,
    path,
    ageMs,
    age: formatGitLockAge(ageMs),
    size: Number(info.size) || 0,
    identity: lockIdentity(info),
    ownership,
    holders: holders || [],
    stale,
    clearable: stale,
    message: stale
      ? `Stale Git index lock ${path} has no live owner (age ${formatGitLockAge(ageMs)}).`
      : ownership === 'live'
        ? `Git index lock ${path} is held by ${holders.map(holder => `${holder.name || 'process'} PID ${holder.pid}`).join(', ')} (age ${formatGitLockAge(ageMs)}).`
        : `Git index lock ${path} exists, but Orbit could not verify its owner (age ${formatGitLockAge(ageMs)}).`,
  };
}

export function clearStaleGitIndexLock({
  lockPath,
  nowMs = Date.now(),
  exists = existsSync,
  stat = statSync,
  unlink = unlinkSync,
  findHolders = findGitIndexLockHolders,
} = {}) {
  const before = inspectGitIndexLock({ lockPath, nowMs, exists, stat, findHolders });
  if (!before.exists) return { ok: true, cleared: false, reason: 'already-absent', lock: before };
  if (before.ownership === 'live') return { ok: false, cleared: false, reason: 'live-owner', lock: before };
  if (before.ownership !== 'none') return { ok: false, cleared: false, reason: 'owner-unverified', lock: before };
  let current;
  try { current = stat(before.path); } catch (error) {
    return exists(before.path)
      ? { ok: false, cleared: false, reason: 'lock-recheck-failed', error: error?.message || String(error), lock: before }
      : { ok: true, cleared: false, reason: 'already-absent', lock: before };
  }
  if (lockIdentity(current) !== before.identity) {
    return { ok: false, cleared: false, reason: 'lock-changed-before-clear', lock: before };
  }
  const holders = findHolders(before.path);
  if (holders === null) return { ok: false, cleared: false, reason: 'owner-unverified-on-recheck', lock: before };
  if (holders.length) return { ok: false, cleared: false, reason: 'live-owner-on-recheck', lock: { ...before, ownership: 'live', holders } };
  unlink(before.path);
  return exists(before.path)
    ? { ok: false, cleared: false, reason: 'lock-remained-after-clear', lock: before }
    : { ok: true, cleared: true, reason: 'stale-lock-cleared', lock: before };
}

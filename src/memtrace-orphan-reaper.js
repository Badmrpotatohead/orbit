// #8596 — end Memtrace processes Orbit left behind from earlier sessions.
//
// Observed 2026-11-27: ~20 memtrace.exe processes, some started 11/26. Only a
// process is reaped when ALL hold: it is a Memtrace-family image living under
// Orbit's own Memtrace install, its parent has exited (nobody live owns it),
// and it is not the daemon Orbit is tracking, a descendant of it, or the port
// owner. A process whose parent is alive belongs to a live session and is kept.

const MEMTRACE_IMAGES = new Set(['memtrace.exe', 'memcore-server.exe', 'memcortex-daemon.exe']);

const norm = (value) => String(value || '').replace(/[\\]/g, '/').toLowerCase();

export function selectOrphanedMemtraceProcesses(processes, {
  installDir,
  protectedPids = [],
  selfPid = process.pid,
} = {}) {
  const rows = (Array.isArray(processes) ? processes : []).filter((row) => Number(row?.pid) > 0);
  const alive = new Set(rows.map((row) => Number(row.pid)));
  const root = norm(installDir);
  if (!root) return [];
  const protectedSet = new Set(protectedPids.map(Number).filter((pid) => pid > 0));
  protectedSet.add(Number(selfPid));
  // Anything below a protected pid is protected too.
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of rows) {
      if (protectedSet.has(Number(row.pid))) continue;
      if (protectedSet.has(Number(row.parentPid))) { protectedSet.add(Number(row.pid)); grew = true; }
    }
  }
  return rows.filter((row) => {
    const image = String(row.image || '').toLowerCase();
    if (!MEMTRACE_IMAGES.has(image)) return false;
    if (protectedSet.has(Number(row.pid))) return false;
    if (!norm(row.executablePath).startsWith(root)) return false;
    const parent = Number(row.parentPid);
    return !(parent > 0 && alive.has(parent));
  });
}

export async function reapOrphanedMemtraceProcesses({ list, kill, log = () => {}, ...selectOptions }) {
  const listing = await list();
  const processes = Array.isArray(listing) ? listing : (listing?.processes || []);
  const orphans = selectOrphanedMemtraceProcesses(processes, selectOptions);
  const reaped = [];
  for (const row of orphans) {
    try {
      await kill(Number(row.pid));
      reaped.push(Number(row.pid));
      log(`[memtrace] reaped orphaned ${row.image} pid=${row.pid} parent=${row.parentPid || 'none'} started=${row.startTime || 'unknown'}`);
    } catch (err) {
      log(`[memtrace] could not reap orphaned ${row.image} pid=${row.pid}: ${err?.message || err}`);
    }
  }
  return { found: orphans.map((row) => Number(row.pid)), reaped };
}

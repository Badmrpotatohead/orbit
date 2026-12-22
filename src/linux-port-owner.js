// ============================================================
// Orbit — which local process listens on a TCP port (Linux)
// ============================================================
// The Windows build answers this with Get-NetTCPConnection plus the process
// inspector. Linux exposes the same facts in procfs without spawning anything:
// /proc/net/tcp{,6} maps a LISTEN socket to its inode, /proc/<pid>/fd links
// name the sockets each process holds, and /proc/<pid>/{cmdline,status,exe}
// describe the owner. Processes owned by other users are unreadable and are
// skipped, which is the right answer: Orbit only reclaims its own children.

import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';

const TCP_LISTEN = '0A';

/** Socket inodes listening on `port`, from /proc/net/tcp-format text. */
export function listeningInodes(text, port) {
  const wanted = Number(port);
  const inodes = new Set();
  for (const line of String(text || '').split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10 || cols[3] !== TCP_LISTEN) continue;
    const localPort = Number.parseInt(String(cols[1]).split(':').pop(), 16);
    if (localPort === wanted && cols[9] && cols[9] !== '0') inodes.add(cols[9]);
  }
  return inodes;
}

function readProcNet(file, readFile) {
  try { return readFile(file, 'utf8'); } catch { return ''; }
}

export function linuxPortOwnerPid(port, { procRoot = '/proc', readFile = readFileSync, readDir = readdirSync, readLink = readlinkSync } = {}) {
  const inodes = new Set([
    ...listeningInodes(readProcNet(`${procRoot}/net/tcp`, readFile), port),
    ...listeningInodes(readProcNet(`${procRoot}/net/tcp6`, readFile), port),
  ]);
  if (!inodes.size) return null;
  let pids = [];
  try { pids = readDir(procRoot).filter(name => /^\d+$/.test(name)); } catch { return null; }
  for (const pid of pids) {
    let fds;
    try { fds = readDir(`${procRoot}/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      let target;
      try { target = readLink(`${procRoot}/${pid}/fd/${fd}`); } catch { continue; }
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match && inodes.has(match[1])) return Number(pid);
    }
  }
  return null;
}

/**
 * Process metadata in the same shape the Windows inspector returns
 * (ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine).
 */
export function linuxProcessMetadata(pid, { procRoot = '/proc', readFile = readFileSync, readLink = readlinkSync } = {}) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  let status;
  try { status = readFile(`${procRoot}/${n}/status`, 'utf8'); } catch { return null; }
  const field = (name) => (new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(status) || [])[1] || null;
  let commandLine = '';
  try { commandLine = readFile(`${procRoot}/${n}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' '); } catch { /* exited */ }
  let executablePath = null;
  try { executablePath = readLink(`${procRoot}/${n}/exe`); } catch { /* other user / kernel thread */ }
  return {
    ProcessId: n,
    ParentProcessId: Number(field('PPid')) || 0,
    Name: executablePath ? basename(executablePath) : field('Name'),
    ExecutablePath: executablePath,
    CommandLine: commandLine,
  };
}

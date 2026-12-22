// src/worktree-process-suspects.js
// Detection-only reporting of unowned worktree processes — Prompt #7144 §5
//
// ─────────────────────────────────────────────────────────────────────────────
// THIS MODULE NEVER TERMINATES ANYTHING.
//
// It exports no kill, no signal, no taskkill. A process found running under an
// inactive slot's worktree path is a SUSPECT, not a proven Orbit descendant.
// Path plus an idle slot does not establish ownership: an operator may have
// opened a terminal in that worktree and started something on purpose, and
// killing it would violate exactly the doctrine `agent-reaper` already enforces
// when it refuses a PID with no durable ownership record.
//
// Operator-authorised termination lives in #7139, which lists holders and
// terminates behind a typed confirmation. A human asserting authority is
// legitimate; path inference is not. The kill stays there.
//
// What this module is for: making the 2026-09-03 incident VISIBLE. Vite and
// esbuild sat on pool slot 1 for thirty hours and nothing in Orbit reported
// them. From #7144 forward, new agent trees are owned by a job object and this
// scanner exists for what predates that, or escapes it.
//
// ─────────────────────────────────────────────────────────────────────────────
// SELECTION RULE — read this before changing the matcher
//
// A process is a suspect ONLY when a path it demonstrably runs from or
// references resolves inside an inactive slot's worktree directory.
//
// Explicitly NOT selection criteria, both named as failure conditions:
//   * image name — `node`, `vite`, `esbuild` and friends are ordinary programs
//   * port number — a port says nothing about who owns a process
//
// Every suspect carries the evidence field that matched, so a report can be
// argued with rather than trusted.

import { commandLineForLog } from './process-command-sanitizer.js';

export const SUSPECT_EVIDENCE = Object.freeze({
  EXECUTABLE_PATH: 'executable-path-under-worktree',
  WORKING_DIRECTORY: 'working-directory-under-worktree',
  COMMAND_LINE_PATH: 'command-line-references-worktree-path',
});

/** Slot states in which a worktree is NOT expected to host a running process. */
export const INACTIVE_SLOT_STATES = Object.freeze([
  'available',
  'unavailable',
  'cleanup-pending',
  'rebuilding',
]);

function normalizePath(value) {
  if (!value) return '';
  const normalized = String(value).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * True when `candidate` is the directory `root` or lives inside it. Compares on
 * a path-segment boundary, so `.../slot-1` never matches `.../slot-10`.
 */
export function isPathInside(root, candidate) {
  const normalizedRoot = normalizePath(root);
  const normalizedCandidate = normalizePath(candidate);
  if (!normalizedRoot || !normalizedCandidate) return false;
  if (normalizedCandidate === normalizedRoot) return true;
  return normalizedCandidate.startsWith(`${normalizedRoot}/`);
}

/**
 * True when a command line references the worktree root as a path. Requires a
 * segment boundary or end-of-token after the root for the same reason above.
 */
export function commandLineReferencesPath(commandLine, root) {
  const normalizedRoot = normalizePath(root);
  if (!normalizedRoot) return false;
  const haystack = normalizePath(commandLine);
  if (!haystack) return false;
  const at = haystack.indexOf(normalizedRoot);
  if (at < 0) return false;
  const next = haystack[at + normalizedRoot.length];
  return next === undefined || next === '/' || next === '"' || next === "'" || next === ' ';
}

export function isInactiveSlot(slot) {
  if (!slot) return false;
  if (slot.active === true) return false;
  if (slot.owner_queue_row_id || slot.ownerQueueRowId) return false;
  const state = String(slot.state || '').trim();
  if (!state) return slot.active === false;
  return INACTIVE_SLOT_STATES.includes(state);
}

/**
 * Pure selector. Given a process list and a slot list, return the suspects.
 *
 * @param {object} input
 * @param {Array}  input.processes  [{ pid, image, executablePath, commandLine, workingDirectory, startTime, parentPid }]
 * @param {Array}  input.slots      [{ slug, slotId, worktreePath, state, active, owner_queue_row_id }]
 * @param {Set}    [input.ownedPids] PIDs Orbit already owns; never reported as suspects
 */
export function selectWorktreeProcessSuspects({ processes = [], slots = [], ownedPids = new Set() } = {}) {
  const inactive = slots.filter(isInactiveSlot);
  const suspects = [];
  if (inactive.length === 0) return suspects;

  for (const proc of processes) {
    const pid = Number(proc?.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    if (ownedPids.has(pid)) continue;

    for (const slot of inactive) {
      const root = slot.worktreePath || slot.worktree_path;
      if (!root) continue;

      let evidence = null;
      if (isPathInside(root, proc.executablePath)) evidence = SUSPECT_EVIDENCE.EXECUTABLE_PATH;
      else if (isPathInside(root, proc.workingDirectory)) evidence = SUSPECT_EVIDENCE.WORKING_DIRECTORY;
      else if (commandLineReferencesPath(proc.commandLine, root)) evidence = SUSPECT_EVIDENCE.COMMAND_LINE_PATH;
      if (!evidence) continue;

      const sanitized = commandLineForLog(proc.commandLine);
      suspects.push(Object.freeze({
        pid,
        parentPid: Number(proc.parentPid) || null,
        image: proc.image || proc.name || 'unknown',
        // Never the raw line. `commandLineForLog` either redacts or withholds.
        sanitizedCommandLine: sanitized,
        slug: slot.slug || null,
        slotId: slot.slotId ?? slot.slot_id ?? null,
        slotState: slot.state || null,
        worktreePath: root,
        startTime: proc.startTime || null,
        evidence,
        // Said out loud in the record itself so no downstream consumer can read
        // this as an authorisation.
        terminationAuthority: 'none — detection only; operator-authorised kill lives in #7139',
      }));
      break;
    }
  }
  return suspects;
}

const PROCESS_QUERY_PS = [
  'Get-CimInstance Win32_Process',
  '| Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,CreationDate',
  '| ConvertTo-Json -Compress -Depth 3',
].join(' ');

/**
 * Enumerate processes on Windows. Returns `{ supported:false }` elsewhere; this
 * module makes no cross-platform claim it cannot keep.
 */
export async function listWindowsProcesses({ execFileImpl, platform = process.platform, timeoutMs = 30_000 } = {}) {
  if (platform !== 'win32') return { supported: false, platform, processes: [] };
  if (typeof execFileImpl !== 'function') throw new Error('execFileImpl is required');
  let raw;
  try {
    raw = await execFileImpl('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command', PROCESS_QUERY_PS,
    ], { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  } catch (error) {
    return { supported: true, platform, processes: [], error: String(error?.message || error) };
  }
  const stdout = typeof raw === 'string' ? raw : (raw?.stdout ?? '');
  let parsed = null;
  try { parsed = JSON.parse(String(stdout || '').trim() || 'null'); } catch { parsed = null; }
  if (!parsed) return { supported: true, platform, processes: [], error: 'process-enumeration-unparsable' };
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return {
    supported: true,
    platform,
    processes: rows.map(row => ({
      pid: Number(row.ProcessId) || null,
      parentPid: Number(row.ParentProcessId) || null,
      image: row.Name || null,
      executablePath: row.ExecutablePath || null,
      commandLine: row.CommandLine || null,
      workingDirectory: null, // Win32_Process does not expose cwd
      startTime: normalizeWmiDate(row.CreationDate),
    })),
  };
}

/**
 * `ConvertTo-Json` renders a CIM datetime as `/Date(1788581611631)/`. Report an
 * ISO string so a suspect's age is readable without decoding WMI trivia.
 */
export function normalizeWmiDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const match = /^\/Date\((-?\d+)\)\/$/.exec(String(value).trim());
  if (match) {
    const parsed = new Date(Number(match[1]));
    return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
  }
  return String(value);
}

/**
 * Run one detection pass and produce a report. Reports only — the returned
 * object has no action on it.
 */
export async function scanWorktreeProcessSuspects({
  slots = [],
  ownedPids = new Set(),
  listProcesses = listWindowsProcesses,
  execFileImpl = null,
  platform = process.platform,
  log = () => {},
} = {}) {
  const listing = await listProcesses({ execFileImpl, platform });
  if (!listing.supported) {
    return Object.freeze({
      supported: false, platform, scanned: 0, suspects: [],
      note: 'Suspect detection is implemented for Windows only; other platforms are unchanged.',
    });
  }
  if (listing.error) {
    log(`[worktree-suspects] process enumeration failed: ${listing.error}`);
    return Object.freeze({ supported: true, platform, scanned: 0, suspects: [], error: listing.error });
  }
  const suspects = selectWorktreeProcessSuspects({ processes: listing.processes, slots, ownedPids });
  for (const suspect of suspects) {
    log(`[worktree-suspects] SUSPECT pid=${suspect.pid} ppid=${suspect.parentPid ?? 'unknown'} image=${suspect.image} slug=${suspect.slug ?? 'n/a'} slot=${suspect.slotId ?? 'n/a'} state=${suspect.slotState ?? 'n/a'} started=${suspect.startTime ?? 'unknown'} evidence=${suspect.evidence} cmd=${suspect.sanitizedCommandLine} — REPORTED ONLY, NOT TERMINATED`);
  }
  log(`[worktree-suspects] detection pass complete: scanned=${listing.processes.length} inactiveSlots=${slots.filter(isInactiveSlot).length} suspects=${suspects.length}`);
  return Object.freeze({
    supported: true,
    platform,
    scanned: listing.processes.length,
    inactiveSlots: slots.filter(isInactiveSlot).length,
    suspects,
    terminated: 0,
    terminationPolicy: 'detection-only',
  });
}

/**
 * §5, second half. A slot pushed to `unavailable` by a file-in-use provisioning
 * failure currently stays there forever: `schedulePoolRebuildAsync` accepts an
 * `unavailable` slot, but only the slot-RETURN paths ever call it, and a slot
 * that never got returned is never offered for rebuild. That is how HereForIt
 * slot 1 stayed dead for thirty hours after `npm ci` exit 4294963248.
 *
 * This plans (does not perform) re-service for every `unavailable` slot that no
 * longer has a live suspect under its worktree path. It is deliberately a pure
 * function: the caller owns the rebuild, so this file keeps its no-side-effects
 * property and stays out of #7139's slot-recovery UI.
 */
export function planUnavailableSlotRecovery({ slots = [], suspects = [] } = {}) {
  const blockedKeys = new Set(suspects.map(s => `${s.slug}#${s.slotId}`));
  const eligible = [];
  const blocked = [];
  for (const slot of slots) {
    if (String(slot.state || '') !== 'unavailable') continue;
    const key = `${slot.slug || null}#${slot.slotId ?? slot.slot_id ?? null}`;
    if (blockedKeys.has(key)) {
      blocked.push({ slug: slot.slug, slotId: slot.slotId ?? slot.slot_id, reason: 'live-suspect-under-worktree' });
      continue;
    }
    eligible.push({
      slug: slot.slug,
      slotId: slot.slotId ?? slot.slot_id,
      worktreePath: slot.worktreePath || slot.worktree_path || null,
      reason: 'unavailable-slot-cause-cleared',
    });
  }
  return Object.freeze({ eligible, blocked });
}

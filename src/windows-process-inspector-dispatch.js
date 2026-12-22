let windowsModulePromise = null;

export const WINDOWS_PROCESS_INVENTORY_STATUS = Object.freeze({
  OK: 'ok',
  FAILED: 'failed',
  UNSUPPORTED: 'unsupported',
});

export async function loadWindowsProcessInspector({
  platform = process.platform,
  loader = () => import('./windows-process-inspector-client.js'),
} = {}) {
  if (platform !== 'win32') return null;
  windowsModulePromise ||= loader();
  return windowsModulePromise;
}

export async function inspectWindowsProcess(pid, options) {
  const inspector = await loadWindowsProcessInspector();
  if (!inspector) return null;
  return inspector.getWindowsProcessIdentity(pid, options);
}

/**
 * Inspect a bounded PID set without collapsing a transport failure into an
 * empty process list. Callers that make ownership decisions must branch on
 * `status`, not infer absence from an empty `processes` map.
 */
export async function inspectWindowsProcessInventory(pids, {
  platform = process.platform,
  inspect = inspectWindowsProcess,
  timeoutMs,
} = {}) {
  const cleanPids = [...new Set((Array.isArray(pids) ? pids : [])
    .map(pid => Number(pid))
    .filter(pid => Number.isSafeInteger(pid) && pid > 0))];
  if (platform !== 'win32') {
    return { status: WINDOWS_PROCESS_INVENTORY_STATUS.UNSUPPORTED, processes: new Map(), error: null };
  }
  if (!cleanPids.length) {
    return { status: WINDOWS_PROCESS_INVENTORY_STATUS.OK, processes: new Map(), error: null };
  }
  try {
    const rows = (await Promise.all(cleanPids.map(pid => inspect(pid, { timeoutMs }))))
      .filter(Boolean)
      .map(row => ({
        ProcessId: row.pid, Name: row.name, CommandLine: row.commandLine,
        SessionId: row.sessionId, StartTime: row.startedAt, Path: row.executablePath,
        ExecutablePath: row.executablePath, CreationDate: row.startedAt,
      }));
    return {
      status: WINDOWS_PROCESS_INVENTORY_STATUS.OK,
      processes: new Map(rows
        .filter(row => Number.isSafeInteger(Number(row?.ProcessId)))
        .map(row => [Number(row.ProcessId), row])),
      error: null,
    };
  } catch (error) {
    return {
      status: WINDOWS_PROCESS_INVENTORY_STATUS.FAILED,
      processes: new Map(),
      error,
    };
  }
}

export async function startWindowsProcessInspector() {
  const inspector = await loadWindowsProcessInspector();
  if (!inspector) return { started: false, status: WINDOWS_PROCESS_INVENTORY_STATUS.UNSUPPORTED };
  await inspector.startWindowsProcessInspector();
  return { started: true, status: WINDOWS_PROCESS_INVENTORY_STATUS.OK };
}

export async function findWindowsProcessesByName(name, options) {
  const inspector = await loadWindowsProcessInspector();
  if (!inspector) return [];
  return inspector.findWindowsProcessesByName(name, options);
}

export async function getWindowsDescendants(rootPid, optionalName, options) {
  const inspector = await loadWindowsProcessInspector();
  if (!inspector) return [];
  return inspector.getWindowsProcessDescendants(rootPid, { ...options, name: optionalName || null });
}

export function invalidateWindowsProcess(pid, reason) {
  void reason;
  if (windowsModulePromise) void windowsModulePromise.then((module) => module.invalidateWindowsProcessInspection(pid));
}

export function invalidateAllWindowsProcesses(reason) {
  void reason;
  if (windowsModulePromise) void windowsModulePromise.then((module) => module.invalidateAllWindowsProcessInspection());
}

export async function shutdownWindowsProcessInspector(options) {
  if (!windowsModulePromise) return { stopped: true, wasLoaded: false };
  const module = await windowsModulePromise;
  return module.shutdownWindowsProcessInspector(options);
}

export function emergencyStopWindowsProcessInspector() {
  if (windowsModulePromise) void windowsModulePromise.then((module) => module.emergencyShutdownWindowsProcessInspector());
}

export async function windowsProcessInspectorMetrics() {
  if (!windowsModulePromise) return { loaded: false };
  const module = await windowsModulePromise;
  return { loaded: true, ...module.getWindowsProcessInspectorMetrics() };
}

export function _resetWindowsProcessInspectorDispatchForTests() {
  windowsModulePromise = null;
}

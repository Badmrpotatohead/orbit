// Orbit's Memtrace CPU governor must be enforceable even when the installed
// Memtrace build ignores its advisory environment flag. macOS taskpolicy sets
// background CPU, I/O, and QoS policies before the child starts; every process
// Memtrace creates inherits them.

export const MEMTRACE_MACOS_TASKPOLICY = '/usr/sbin/taskpolicy';

export function isMemtraceResourcePolicyEnabled(env = process.env) {
  return env?.MEMTRACE_CPU_GOVERNOR === 'on';
}

export function buildMemtraceResourceManagedLaunch(
  command,
  args = [],
  {
    env = process.env,
    platform = process.platform,
    taskpolicyPath = MEMTRACE_MACOS_TASKPOLICY,
  } = {},
) {
  const original = {
    command,
    args: Array.isArray(args) ? [...args] : [],
    resourceManaged: false,
  };
  if (platform !== 'darwin' || !isMemtraceResourcePolicyEnabled(env)) return original;
  return {
    command: taskpolicyPath,
    args: ['-b', '-c', 'background', '-d', 'throttle', command, ...original.args],
    resourceManaged: true,
  };
}

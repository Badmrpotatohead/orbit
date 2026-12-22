import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

export const SECURITY_NPM_AUDIT_ARGS = Object.freeze([
  'audit', '--json', '--package-lock-only', '--ignore-scripts', '--omit=dev',
]);

function windowsPathDirectories(env) {
  const value = env?.Path ?? env?.PATH ?? env?.path ?? '';
  return String(value)
    .split(';')
    .map((entry) => entry.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
}

function executableResult(executable, args, env) {
  return {
    command: executable,
    args: [...args],
    ...(env ? { env: { ...env } } : {}),
  };
}

/**
 * Resolve the fixed npm audit invocation without crossing a shell boundary.
 *
 * Windows installs normally expose npm as a .cmd shim. Node's shell:false
 * process APIs cannot reliably launch that shim across supported runtimes, so
 * prefer the npm JavaScript CLI through a known Node/Electron executable. A
 * bare npm.exe is an acceptable final direct-executable fallback; .cmd/.bat
 * are deliberately rejected so callers can report a coverage gap rather than
 * silently introducing cmd.exe parsing into a security scan.
 */
export function resolveSecurityNpmCommand(
  args = SECURITY_NPM_AUDIT_ARGS,
  {
    platform = process.platform,
    execPath = process.execPath,
    env = process.env,
    isElectronRuntime = Boolean(process.versions.electron),
    fileExists = existsSync,
  } = {},
) {
  const normalizedArgs = Array.isArray(args) ? args.map(String) : [];
  if (platform !== 'win32') return executableResult('npm', normalizedArgs);

  // Resolve with the target platform's path rules, not the host's, so drive
  // letters, spaces, and backslashes are handled identically on every runner.
  const bundledCli = win32.join(win32.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fileExists(bundledCli)) {
    return executableResult(execPath, [bundledCli, ...normalizedArgs], isElectronRuntime
      ? { ELECTRON_RUN_AS_NODE: '1' }
      : undefined);
  }

  for (const directory of windowsPathDirectories(env)) {
    const nodeExecutable = win32.join(directory, 'node.exe');
    const npmCli = win32.join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fileExists(nodeExecutable) && fileExists(npmCli)) {
      return executableResult(nodeExecutable, [npmCli, ...normalizedArgs]);
    }
  }

  for (const directory of windowsPathDirectories(env)) {
    const npmExecutable = win32.join(directory, 'npm.exe');
    if (fileExists(npmExecutable)) return executableResult(npmExecutable, normalizedArgs);
  }

  const error = new Error('npm audit is unavailable without a direct Node/npm-cli.js or npm.exe executable');
  error.code = 'SECURITY_NPM_UNAVAILABLE';
  throw error;
}

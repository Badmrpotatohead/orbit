import { spawnAgent } from './spawn-helpers.js';

function quoteCommandArg(value) {
  const text = String(value);
  return /^[A-Za-z0-9_@%+=:,./~-]+$/.test(text)
    ? text
    : `"${text.replace(/(["\\])/g, '\\$1')}"`;
}

export function buildMemtraceExactInstallInvocation(version, prefix, platform = process.platform) {
  const npmCommand = platform === 'win32' ? 'npm.cmd' : 'npm';
  const args = [
    'install',
    `memtrace@${version}`,
    '--prefix',
    prefix,
    '--no-save',
    '--package-lock=false',
  ];
  return {
    cmd: npmCommand,
    args,
    command: [npmCommand, ...args].map(quoteCommandArg).join(' '),
  };
}

export async function runMemtraceExactVersionInstall({
  version,
  target,
  runNpm = spawnAgent,
  resolveInstalled,
  readInstalledVersion,
  platform = process.platform,
  env = {},
  timeoutMs = 180_000,
  maxOutputBytes = 64 * 1024,
} = {}) {
  const invocation = buildMemtraceExactInstallInvocation(version, target?.prefix, platform);
  const install = await runNpm({
    label: 'memtrace-install',
    cmd: invocation.cmd,
    args: invocation.args,
    cwd: target?.prefix,
    projectRoot: target?.prefix,
    timeoutMs,
    maxOutputBytes,
    env,
  });

  if (install.code !== 0) {
    const detail = String(install.stderr || install.stdout || '').split(/\r?\n/).find(Boolean) || 'memtrace install failed';
    throw new Error(`${detail.slice(0, 240)} (command: ${invocation.command})`);
  }

  const installed = resolveInstalled();
  const installedVersion = readInstalledVersion(installed.packageRoot);
  if (!installedVersion) {
    throw new Error(`Memtrace install completed but the installed package could not be verified (command: ${invocation.command}).`);
  }
  if (installedVersion !== version) {
    throw new Error(`Memtrace install resolved v${installedVersion}, but requested v${version}. Command: ${invocation.command}`);
  }
  return { ...installed, version: installedVersion };
}

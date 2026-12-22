'use strict';
const { statSync } = require('node:fs');
const { delimiter, dirname, join, resolve } = require('node:path');
const { homedir } = require('node:os');
const { AsyncLocalStorage } = require('node:async_hooks');
const executionContext = new AsyncLocalStorage();
const withGitExecutionContract = (execution, operation) => executionContext.run(execution, operation);

let installedPath = '';
let readEnvironment;
const setGitEnvironmentReader = reader => { readEnvironment = reader; };

// Re-read the Windows installation environment on an explicit capability check.
// Every executor receives the resulting PATH, including workers started before
// Git was installed. Executable resolution itself is never negatively cached.
function refreshGitEnvironment() {
  if (!readEnvironment) return;
  if (process.platform === 'darwin') {
    // Apple's /usr/bin/git is an installer-triggering shim without developer
    // tools. Read the selected tools location without invoking that shim.
    try {
      const developerDirectory = String(readEnvironment('/usr/bin/xcode-select', ['-p'],
        { encoding: 'utf8', windowsHide: true })).trim();
      installedPath = developerDirectory ? join(developerDirectory, 'usr', 'bin') : '';
    } catch { installedPath = ''; }
    return;
  }
  if (process.platform !== 'win32') return;
  const paths = [];
  for (const key of ['HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'HKCU\\Environment']) {
    try {
      const output = readEnvironment('reg.exe', ['query', key, '/v', 'Path'], { encoding: 'utf8', windowsHide: true });
      const value = /\bPath\s+REG_\w+\s+(.+)/i.exec(output)?.[1];
      if (value) paths.push(value.replace(/%([^%]+)%/g, (match, name) => process.env[name] || match));
    } catch { /* Standard install paths remain available if the registry is inaccessible. */ }
  }
  installedPath = paths.join(delimiter);
}

function resolveGitExecution(overrides, refreshed = false) {
  // An explicit environment is authoritative: initialization intentionally
  // removes inherited index/worktree/config variables. Never restore them.
  const env = { ...(overrides || process.env) };
  const carried = executionContext.getStore();
  if (carried?.env) {
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
    env.PATH = carried.env.PATH;
    if (carried.env.NODE_TEST_CONTEXT) env.ORBIT_TEST_GIT_PATH = carried.env.ORBIT_TEST_GIT_PATH;
  }
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
  const standard = process.platform === 'win32'
    ? [join(env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd'),
      join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'cmd'),
      join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'Git', 'cmd')]
    : process.platform === 'darwin'
      ? ['/usr/local/bin', '/opt/homebrew/bin', '/Library/Developer/CommandLineTools/usr/bin', '/Applications/Xcode.app/Contents/Developer/usr/bin']
      : ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'];
  const directories = [...new Set([env[pathKey] || '', installedPath, ...standard].flatMap(value => value.split(delimiter)).filter(Boolean))];
  if (env.NODE_TEST_CONTEXT && env.ORBIT_TEST_GIT_PATH != null) {
    directories.splice(0, directories.length, ...env.ORBIT_TEST_GIT_PATH.split(delimiter).filter(Boolean));
  }
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
  env.PATH = directories.join(delimiter);
  const executable = directories.map(directory => resolve(directory.replace(/^"|"$/g, ''), process.platform === 'win32' ? 'git.exe' : 'git'))
    .find(path => {
      if (process.platform === 'darwin' && ['/usr/bin/git', '/bin/git'].includes(path)) return false;
      try { return statSync(path).isFile(); } catch { return false; }
    });
  if (!executable && !refreshed && ['win32', 'darwin'].includes(process.platform) && !env.ORBIT_TEST_GIT_PATH) {
    refreshGitEnvironment();
    return resolveGitExecution(overrides, true);
  }
  if (executable) env.PATH = [...new Set([dirname(executable), ...directories])].join(delimiter);
  return { executable: executable || null, env };
}

module.exports = { resolveGitExecution, refreshGitEnvironment, withGitExecutionContract, setGitEnvironmentReader };

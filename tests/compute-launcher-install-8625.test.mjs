// #8625: the Windows launcher install path must work from Windows PowerShell 5.1 (what
// scripts/compute-launcher.mjs starts) and from pwsh 7, and the elevated helper must keep the
// child's error output. Found by hand on ChrisPC:
//   - uninstall.ps1: `schtasks /delete ... 2>$null` on a missing task is a terminating error under
//     5.1 with $ErrorActionPreference = 'Stop', so the launcher --uninstall never ran;
//   - install.ps1: 5.1 strips the quotes from a JSON argument ("Invalid JSON primitive: C.");
//   - the elevated helper reported only "Command failed".
// Nothing here elevates; the whole file skips when the runner itself is elevated, so the real
// install.ps1 cannot install anything.
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from '../src/managed-child-process.js';
import { elevatedChildScript, encodePowerShell } from '../scripts/compute-launcher.mjs';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const launcherDir = join(repo, 'src', 'compute', 'launcher');
const systemRoot = process.env.SystemRoot || 'C:\\Windows';
const csc = join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const windowsPowerShell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const pwsh = join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe');

function elevatedRunner() {
  if (process.platform !== 'win32') return false;
  const groups = execFileSync(join(systemRoot, 'System32', 'whoami.exe'), ['/groups'], { encoding: 'utf8' });
  return groups.includes('S-1-16-12288') || groups.includes('S-1-16-16384');
}

const skip = process.platform !== 'win32' ? 'Windows only'
  : elevatedRunner() ? 'the runner is elevated; refusing to run the real install script'
    : !existsSync(windowsPowerShell) ? 'Windows PowerShell 5.1 not found' : false;
const shells = [['Windows PowerShell 5.1', windowsPowerShell], ...(existsSync(pwsh) ? [['pwsh 7', pwsh]] : [])];

function scratch(prefix) {
  mkdirSync(join(repo, '.orbit', 'tmp'), { recursive: true });
  return mkdtempSync(join(repo, '.orbit', 'tmp', prefix));
}

function runPs(shell, script) {
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(script)],
    { encoding: 'utf8', timeout: 120_000, windowsHide: true });
  return { status: result.status, out: `${result.stdout || ''}${result.stderr || ''}` };
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** The Invoke-Native helper exactly as shipped in a launcher script. */
function invokeNativeFrom(scriptName) {
  const text = readFileSync(join(launcherDir, scriptName), 'utf8').replace(/\r\n/g, '\n');
  const match = text.match(/^function Invoke-Native \{\n[\s\S]*?\n\}\n/m);
  assert.ok(match, `${scriptName} defines Invoke-Native`);
  return match[0];
}

test('uninstall.ps1: a missing scheduled task no longer stops the uninstall under either PowerShell', { skip }, () => {
  const task = `OrbitComputeMissing${Date.now()}`;
  const before = runPs(windowsPowerShell, `$ErrorActionPreference = 'Stop'\n& schtasks.exe /delete /tn ${task} /f 2>$null | Out-Null\n'reached'`);
  assert.ok(!before.out.includes('reached'), `the old line stops Windows PowerShell 5.1 (control): ${before.out}`);
  for (const [name, shell] of shells) {
    const run = runPs(shell, `$ErrorActionPreference = 'Stop'\n${invokeNativeFrom('uninstall.ps1')}`
      + `$r = Invoke-Native schtasks.exe @('/delete', '/tn', '${task}', '/f')\n"reached exit=$($r.ExitCode) stderr=$($r.Stderr)"`);
    assert.match(run.out, /reached exit=1 stderr=\S/, `${name}: ${run.out}`);
  }
});

test('install.ps1: the install arguments reach the launcher intact under either PowerShell', { skip, timeout: 180_000 }, () => {
  const dir = scratch('compute-install-8625-');
  const exe = join(dir, 'OrbitComputeLauncher.exe');
  execFileSync(csc, ['-nologo', '-target:exe', '-platform:x64', `-out:${exe}`,
    '-r:System.Web.Extensions.dll', '-r:System.ServiceProcess.dll', '-r:System.Security.dll', '-r:Microsoft.CSharp.dll',
    '-r:System.Core.dll', join(launcherDir, 'OrbitComputeLauncher.cs')], { encoding: 'utf8', timeout: 120_000 });
  // A Blender path that does not exist: the launcher parses the arguments, then stops at its
  // first check, before it touches any account, file or firewall rule.
  const prelude = `$ErrorActionPreference = 'Stop'\n${invokeNativeFrom('install.ps1')}`
    + `$installArgs = @{ ownerSid = 'S-1-5-21-1-2-3-1001'; ownerProfile = 'C:\\Users\\o''brien x'; blenderExe = 'C:\\No Such Dir\\blender.exe'; layer = 'appcontainer'; memoryLimitMb = 16384 } | ConvertTo-Json -Compress\n`;
  const old = runPs(windowsPowerShell, `${prelude}$r = Invoke-Native ${psQuote(exe)} @('--install', $installArgs)\n"exit=$($r.ExitCode) $($r.Stderr)"`);
  assert.match(old.out, /Invalid JSON primitive/, `raw JSON is mangled by Windows PowerShell 5.1 (control): ${old.out}`);
  for (const [name, shell] of shells) {
    const run = runPs(shell, `${prelude}$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($installArgs))\n`
      + `$r = Invoke-Native ${psQuote(exe)} @('--install-b64', $b64)\n"exit=$($r.ExitCode) $($r.Stderr)"`);
    assert.match(run.out, /exit=3 install_failed: Blender executable not found/, `${name}: ${run.out}`);
  }
  const installScript = readFileSync(join(launcherDir, 'install.ps1'), 'utf8');
  assert.match(installScript, /Invoke-Native \$exe @\('--install-b64', \$installB64\)/);
  assert.doesNotMatch(installScript, /--install \$installArgs/);
});

test('the elevated helper keeps the child script\'s output and its terminating error', { skip, timeout: 120_000 }, () => {
  const dir = scratch('compute-elevated-8625-');
  const fixture = join(dir, 'fixture script.ps1');
  writeFileSync(fixture, [
    'param([string]$Name, [string]$Path)',
    "$ErrorActionPreference = 'Stop'",
    'Write-Output "name=$Name path=$Path"',
    "throw 'fixture stopped here'",
  ].join('\r\n'));
  const logPath = join(dir, 'out.log');
  const script = elevatedChildScript(fixture, ['-Name', "it's", '-Path', 'C:\\Program Files\\Blender Foundation\\Blender 5.1\\blender.exe'], logPath);
  const run = runPs(windowsPowerShell, script);
  assert.equal(run.status, 1, run.out);
  const log = readFileSync(logPath, 'utf8');
  assert.match(log, /name=it's path=C:\\Program Files\\Blender Foundation\\Blender 5\.1\\blender\.exe/);
  assert.match(log, /fixture stopped here/);

  // The real scripts, not elevated: each stops at its administrator check, and that reason is
  // what the helper reports.
  for (const [scriptName, args] of [
    ['install.ps1', ['-OwnerSid', 'S-1-5-21-1-2-3-1001', '-OwnerProfile', 'C:\\Users\\x y', '-BlenderExe', 'C:\\Program Files\\Blender Foundation\\Blender 5.1\\blender.exe', '-Layer', 'appcontainer']],
    ['uninstall.ps1', []],
  ]) {
    const realLog = join(dir, `${scriptName}.log`);
    const real = runPs(windowsPowerShell, elevatedChildScript(join(launcherDir, scriptName), args, realLog));
    assert.equal(real.status, 1, real.out);
    assert.match(readFileSync(realLog, 'utf8'), /administrator rights/, scriptName);
  }
});

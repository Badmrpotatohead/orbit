#!/usr/bin/env node
/**
 * Minimal opt-in flow for the compute launcher (prompt #8621; macOS and Linux
 * since #8624).
 *
 *   node scripts/compute-launcher.mjs install [--blender <path>] [--layer appcontainer|account] [--memory-mb 16384]
 *   node scripts/compute-launcher.mjs discover
 *   node scripts/compute-launcher.mjs install --with-unreal [--unreal <UnrealEditor-Cmd.exe>] [--blender <blender.exe>]
 *   node scripts/compute-launcher.mjs uninstall
 *   node scripts/compute-launcher.mjs status
 *   node scripts/compute-launcher.mjs selftest
 *   node scripts/compute-launcher.mjs probe [--gpu 0]
 *
 * install and uninstall ask for administrator consent once, through UAC
 * (Windows) or sudo (macOS, Linux); every later launch goes through the
 * already-installed service without admin. On macOS and Linux other people's
 * jobs are accepted only after tests/compute-isolation/hostile-suite.test.mjs
 * passed every case on this computer (src/compute/isolation-suite-proof.js).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from '../src/managed-child-process.js';
import { windowsRenderTools } from '../src/compute/render-tools.js';
import { createLauncherClient } from '../src/compute/launcher/client.js';
import { runCapabilityProbe } from '../src/compute/capability-probe.js';
import { LAUNCHER_PLATFORMS, probeDeviceTypes } from '../src/compute/launcher/platform.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const launcherDir = join(repoRoot.replace(/\.asar$/i, '.asar.unpacked'), 'src', 'compute', 'launcher');
const args = process.argv.slice(2);
const command = args[0];
const option = name => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};

export function findBlender(platform = process.platform) {
  if (platform === 'darwin') {
    const app = '/Applications/Blender.app/Contents/MacOS/Blender';
    return existsSync(app) ? app : null;
  }
  if (platform === 'linux') {
    for (const candidate of ['/opt/blender/blender', '/usr/local/blender/blender', '/usr/bin/blender', '/snap/bin/blender']) {
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }
  return windowsRenderTools().blender[0] ?? null;
}

function ownerSid() {
  const out = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
  const sid = out.trim().split(',').pop().replace(/"/g, '');
  if (!/^S-1-5-21-[\d-]+$/.test(sid)) throw new Error(`could not read the signed-in user's SID (${out.trim()})`);
  return sid;
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * #8625: the elevated child's own PowerShell script. Start-Process -Verb RunAs cannot redirect
 * the child's output, so it vanished with its window and a failure read only "Command failed".
 * The child now collects everything its script writes, including the error that stopped it, into
 * logPath, and exits 1 on a terminating error. Parameter names (-Name) stay bare; every value is
 * single-quoted.
 */
export function elevatedChildScript(scriptPath, scriptArgs, logPath) {
  const invocation = ['&', psQuote(scriptPath), ...scriptArgs.map(arg => (/^-[A-Za-z]\w*$/.test(arg) ? arg : psQuote(arg)))].join(' ');
  return [
    "$ErrorActionPreference = 'Continue'",
    '$lines = New-Object System.Collections.Generic.List[string]',
    `try { ${invocation} *>&1 | ForEach-Object { $lines.Add("$_") }; $code = 0 }`,
    'catch { $lines.Add("$_"); $code = 1 }',
    `[System.IO.File]::WriteAllLines(${psQuote(logPath)}, $lines)`,
    'exit $code',
  ].join('\n');
}

/** UTF-16LE base64 for -EncodedCommand. */
export function encodePowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * Runs a launcher script elevated through UAC. The child script travels as -EncodedCommand, so
 * Start-Process's unquoted argument joining cannot split a path with spaces, and Windows
 * PowerShell 5.1 cannot strip quotes from it. Its log is printed here, and a failure carries it.
 */
function elevated(script, scriptArgs) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-compute-elevated-'));
  const logPath = join(dir, 'output.log');
  const encoded = encodePowerShell(elevatedChildScript(join(launcherDir, script), scriptArgs, logPath));
  const command = `$p = Start-Process -FilePath powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}'; exit $p.ExitCode`;
  let failure = null;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    failure = error;
  }
  let output = '';
  try { output = readFileSync(logPath, 'utf8').trim(); } catch { /* the child never ran (UAC declined) or could not write */ }
  rmSync(dir, { recursive: true, force: true });
  if (output) console.log(output);
  if (failure) {
    const detail = output || String(failure.stderr || '').trim() || failure.message;
    throw new Error(`${script} failed (exit ${failure.status ?? 'unknown'}): ${detail}`);
  }
}

/** macOS and Linux: the one admin step goes through sudo. */
function sudo(script, scriptArgs) {
  execFileSync('sudo', ['sh', join(launcherDir, 'posix', script), ...scriptArgs], { stdio: 'inherit' });
}

async function installPosix(client) {
  const blender = option('blender') || findBlender();
  if (!blender) throw new Error('Blender was not found; pass --blender <path to the blender executable>.');
  const user = userInfo();
  sudo('install.sh', ['--owner-uid', String(user.uid), '--owner-gid', String(user.gid), '--owner-home', homedir(),
    '--blender', blender, '--node', process.execPath, ...(option('memory-mb') ? ['--memory-mb', option('memory-mb')] : [])]);
  console.log(JSON.stringify(await client.status(), null, 2));
  console.log('Next: run the hostile-scene suite (tests/compute-isolation/README.md). Other people\'s jobs are accepted here only after it passes every case.');
}

export async function installNodeWorker() {
  if (process.platform === 'darwin') {
    const { installMacProjectWorker } = await import('./setup-mac-compute-worker.mjs');
    return installMacProjectWorker({ blender: findBlender() });
  }
  const runtime = /\.asar(?:\.unpacked)?$/i.test(repoRoot) ? join(dirname(repoRoot), 'compute-runtime', 'node.exe')
    : (/node\.exe$/i.test(process.execPath) ? process.execPath : join(process.env.ProgramFiles, 'nodejs', 'node.exe'));
  if (!existsSync(runtime)) throw new Error('A standalone Node runtime was not found. Install Node.js or update Orbit.');
  const blender = findBlender();
  return installWindowsWorker(['-NodeExe', runtime, ...(blender ? ['-BlenderExe', blender] : [])]);
}

export function installRenderWorker({ blender, unreal }) {
  if (process.platform !== 'win32' || !(blender || unreal)) throw new Error('No Windows render engine selected.');
  return installWindowsWorker([...(blender ? ['-BlenderExe', blender] : []), ...(unreal ? ['-UnrealExe', unreal] : [])]);
}

async function installWindowsWorker(workerArgs) {
  // The elevated script reports its own errors and blocks while UAC is open.
  // Keep the relay and the UI responsive by running setup in a separate process.
  const { execFile } = await import('../src/managed-child-process.js');
  const dir = mkdtempSync(join(tmpdir(), 'orbit-node-setup-'));
  const logPath = join(dir, 'output.log');
  const encoded = encodePowerShell(elevatedChildScript(join(launcherDir, 'install.ps1'),
    ['-OwnerSid', ownerSid(), '-OwnerProfile', homedir(), ...workerArgs],
    logPath));
  const command = `$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}'; exit $p.ExitCode`;
  try {
    await new Promise((ok, fail) => execFile('powershell.exe', ['-NoProfile', '-Command', command], { windowsHide: true }, error => error ? fail(error) : ok()));
  } catch (error) {
    throw new Error(existsSync(logPath) ? readFileSync(logPath, 'utf8').trim() : 'Windows did not complete setup. Approve the administrator prompt on this computer and try again.');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
async function main() {
  if (!LAUNCHER_PLATFORMS.includes(process.platform)) throw new Error(`The compute launcher does not support ${process.platform}.`);
  const client = createLauncherClient();
  const windows = process.platform === 'win32';
  switch (command) {
    case 'discover': {
      console.log(JSON.stringify(windows ? windowsRenderTools() : { blender: findBlender() }, null, 2));
      return;
    }
    case 'install': {
      if (process.platform === 'darwin' && args.includes('--node-jobs')) { await installNodeWorker(); return; }
      if (!windows) { await installPosix(client); return; }
      const blender = option('blender') || findBlender();
      const unreal = option('unreal') || (args.includes('--with-unreal') ? windowsRenderTools().unreal[0] : null);
      if ((args.includes('--unreal') || args.includes('--with-unreal')) && !unreal) throw new Error('Specify --unreal with an UnrealEditor-Cmd.exe path.');
      const nodeJobs = args.includes('--node-jobs');
      if (!nodeJobs && !blender && !unreal) throw new Error('Blender was not found under Program Files; pass --blender <path to blender.exe>.');
      elevated('install.ps1', ['-OwnerSid', ownerSid(), '-OwnerProfile', homedir(), ...(blender ? ['-BlenderExe', blender] : []), ...(unreal ? ['-UnrealExe', unreal] : []), ...(nodeJobs ? ['-NodeExe', process.execPath] : []), '-Layer', option('layer') || 'appcontainer']);
      console.log(JSON.stringify(await client.status(), null, 2));
      return;
    }
    case 'uninstall':
      if (windows) elevated('uninstall.ps1', []); else sudo('uninstall.sh', []);
      return;
    case 'status':
      console.log(JSON.stringify(await client.status(), null, 2));
      return;
    case 'selftest':
      console.log(JSON.stringify(await client.selftest({ mode: 'native' }), null, 2));
      return;
    case 'probe': {
      const gpu = option('gpu');
      console.log(JSON.stringify(await runCapabilityProbe({ launcher: client, gpuIndices: gpu === undefined ? [0] : [Number(gpu)],
        deviceTypes: probeDeviceTypes(process.platform) }), null, 2));
      return;
    }
    default:
      console.error('usage: node scripts/compute-launcher.mjs discover|install|uninstall|status|selftest|probe');
      process.exitCode = 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(error => {
    console.error(`${error.code ? `${error.code}: ` : ''}${error.message}`);
    process.exitCode = 1;
  });
}

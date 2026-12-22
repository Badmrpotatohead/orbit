// Linux desktop port: platform seams that have no Windows/macOS equivalent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import {
  linuxAutostartDesktopEntry,
  linuxAutostartPath,
  linuxLaunchCommand,
  setOpenAtLogin,
  getOpenAtLogin,
  wasOpenedAtLogin,
} from '../electron/login-item.js';
import {
  linuxUserBinDirs,
  loginShellPathArgs,
  mergePathLists,
  parseLoginShellPathOutput,
  resolveLoginShell,
} from '../electron/login-shell-path.js';
import { installVerifiedLinuxRollback, selectLinuxInstallerAsset } from '../src/rollback-linux.js';
import { channelFileNameForPlatform, selectInstallerAsset } from '../src/rollback.js';
import { listeningInodes, linuxPortOwnerPid, linuxProcessMetadata } from '../src/linux-port-owner.js';
import { linuxSandboxChildArgs, createServerChildLaunchSpec } from '../src/server-manager.js';
import { freshRelaunchExecPath } from '../src/fresh-relaunch.js';
import { linuxLauncherExecPath } from '../src/linux-launcher-path.js';
import { isIpv6LoopbackUnavailableError } from '../src/server.js';
import { getSystemdUserUnit, systemdUserUnitPath } from '../src/platform/systemd-user-installer.js';

const require = createRequire(import.meta.url);
const { launcherScript, installLinuxLauncher } = require('../scripts/linux-sandbox-launcher.cjs');
const { foreignArchPaths } = require('../scripts/prune-foreign-arch.cjs');

function scratch() {
  return mkdtempSync(join(tmpdir(), 'orbit-linux-port-'));
}

// ── open at login (XDG autostart) ───────────────────────────────────────────

test('autostart entry lives in $XDG_CONFIG_HOME/autostart, falling back to ~/.config', () => {
  assert.equal(linuxAutostartPath({ XDG_CONFIG_HOME: '/x/cfg' }, '/home/u'), '/x/cfg/autostart/orbit-by-sivants.desktop');
  assert.equal(linuxAutostartPath({}, '/home/u'), '/home/u/.config/autostart/orbit-by-sivants.desktop');
  assert.equal(linuxAutostartPath({ XDG_CONFIG_HOME: 'relative' }, '/home/u'), '/home/u/.config/autostart/orbit-by-sivants.desktop');
});

test('an AppImage autostarts through $APPIMAGE, never the temporary mount', () => {
  const cmd = linuxLaunchCommand({ env: { APPIMAGE: '/home/u/Apps/Orbit by Sivants.AppImage' }, execPath: '/tmp/.mount_x/orbit-by-sivants-bin', isPackaged: true });
  assert.equal(cmd, '"/home/u/Apps/Orbit by Sivants.AppImage" --autostart');
  const deb = linuxLaunchCommand({ env: {}, execPath: '/opt/Orbit by Sivants/orbit-by-sivants', isPackaged: true });
  assert.equal(deb, '"/opt/Orbit by Sivants/orbit-by-sivants" --autostart');
  assert.match(linuxAutostartDesktopEntry(deb), /^Exec="\/opt\/Orbit by Sivants\/orbit-by-sivants" --autostart$/m);
});

test('a packaged .deb autostarts through the sandbox launcher, not the -bin it wraps', () => {
  // process.execPath in a packaged Linux build is the renamed Electron binary.
  const exists = (p) => p === '/opt/Orbit by Sivants/orbit-by-sivants';
  const cmd = linuxLaunchCommand({ env: {}, execPath: '/opt/Orbit by Sivants/orbit-by-sivants-bin', isPackaged: true, exists });
  assert.equal(cmd, '"/opt/Orbit by Sivants/orbit-by-sivants" --autostart');
  // No launcher next to it (unusual layout): keep the binary rather than invent a path.
  const bare = linuxLaunchCommand({ env: {}, execPath: '/opt/x/orbit-by-sivants-bin', isPackaged: true, exists: () => false });
  assert.equal(bare, '"/opt/x/orbit-by-sivants-bin" --autostart');
});

test('setOpenAtLogin writes and removes the Linux autostart file', () => {
  const home = scratch();
  try {
    const env = { APPIMAGE: '/apps/Orbit.AppImage' };
    const on = setOpenAtLogin(true, { platform: 'linux', env, home });
    assert.equal(on.ok, true);
    assert.equal(getOpenAtLogin({ platform: 'linux', env, home }), true);
    assert.match(readFileSync(on.path, 'utf8'), /Exec="\/apps\/Orbit.AppImage" --autostart/);
    const off = setOpenAtLogin(false, { platform: 'linux', env, home });
    assert.equal(off.ok, true);
    assert.equal(existsSync(on.path), false);
    assert.equal(getOpenAtLogin({ platform: 'linux', env, home }), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a Linux login launch is recognised from the autostart argument', () => {
  assert.equal(wasOpenedAtLogin({ platform: 'linux', argv: ['orbit', '--autostart'] }), true);
  assert.equal(wasOpenedAtLogin({ platform: 'linux', argv: ['orbit'] }), false);
});

// ── GUI launch PATH ─────────────────────────────────────────────────────────

test('login shell falls back to the passwd entry, then bash on Linux', () => {
  assert.equal(resolveLoginShell({ env: { SHELL: '/usr/bin/fish' }, platform: 'linux' }), '/usr/bin/fish');
  assert.equal(resolveLoginShell({ env: {}, platform: 'linux', userInfoImpl: () => ({ shell: '/bin/zsh' }) }), '/bin/zsh');
  assert.equal(resolveLoginShell({ env: {}, platform: 'linux', userInfoImpl: () => { throw new Error('none'); } }), '/bin/bash');
  assert.equal(resolveLoginShell({ env: {}, platform: 'darwin', userInfoImpl: () => ({}) }), '/bin/zsh');
});

test('profile noise around the PATH markers is ignored', () => {
  const [flag, script] = loginShellPathArgs();
  assert.equal(flag, '-ilc');
  assert.match(script, /printf/);
  const out = 'Welcome to Ubuntu!\nnvm: using v22\n__ORBIT_LOGIN_PATH__/home/u/.local/bin:/usr/bin__ORBIT_LOGIN_PATH__\x1b]0;title\x07';
  assert.equal(parseLoginShellPathOutput(out), '/home/u/.local/bin:/usr/bin');
  assert.equal(parseLoginShellPathOutput('no markers'), '');
});

test('per-user CLI directories include the newest nvm Node and only existing dirs', () => {
  const present = new Set(['/home/u/.local/bin', '/home/u/.npm-global/bin', '/home/u/.nvm/versions/node/v22.10.0/bin', '/usr/local/bin']);
  const dirs = linuxUserBinDirs({
    env: {},
    home: '/home/u',
    exists: (p) => present.has(p),
    readdir: () => ['v18.20.0', 'v22.10.0', 'v20.1.0'],
  });
  assert.deepEqual(dirs, ['/home/u/.local/bin', '/home/u/.nvm/versions/node/v22.10.0/bin', '/home/u/.npm-global/bin', '/usr/local/bin']);
  assert.equal(mergePathLists('/a:/b', '/b:/c', ['/c', '/d']), '/a:/b:/c:/d');
});

// ── rollback ────────────────────────────────────────────────────────────────

test('Linux rollback reads latest-linux.yml and picks the package that matches the install', () => {
  assert.equal(channelFileNameForPlatform('linux'), 'latest-linux.yml');
  assert.equal(channelFileNameForPlatform('darwin'), 'latest-mac.yml');
  assert.equal(channelFileNameForPlatform('win32'), 'latest.yml');
  const files = [
    { url: 'Orbit-by-Sivants-2.1.0-amd64.deb', sha512: 'd' },
    { url: 'Orbit-by-Sivants-2.1.0-x86_64.AppImage', sha512: 'a' },
  ];
  assert.equal(selectLinuxInstallerAsset(files, { env: { APPIMAGE: '/x.AppImage' } }).kind, 'appimage');
  assert.equal(selectLinuxInstallerAsset(files, { env: {} }).kind, 'deb');
  assert.equal(selectLinuxInstallerAsset([files[1]], { env: {} }).kind, 'appimage');
  assert.equal(selectInstallerAsset({ files }, { platform: 'linux' }).kind, process.env.APPIMAGE ? 'appimage' : 'deb');
});

test('an AppImage rollback replaces $APPIMAGE in place and asks for a relaunch', () => {
  const dir = scratch();
  try {
    const current = join(dir, 'Orbit.AppImage');
    const verified = join(dir, 'download', 'Orbit-by-Sivants-2.0.0-x86_64.AppImage');
    mkdirSync(join(dir, 'download'));
    writeFileSync(current, 'new');
    writeFileSync(verified, 'old-verified');
    const spawned = [];
    const result = installVerifiedLinuxRollback({ installerPath: verified, env: { APPIMAGE: current }, spawnImpl: (...a) => { spawned.push(a); return { unref() {} }; } });
    assert.equal(result.ok, true);
    assert.equal(result.relaunch, current);
    assert.equal(readFileSync(current, 'utf8'), 'old-verified');
    if (process.platform !== 'win32') assert.equal((statSync(current).mode & 0o111) !== 0, true);
    assert.equal(spawned.length, 0, 'the caller relaunches; nothing is opened');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a .deb rollback is handed to the desktop package installer', () => {
  const spawned = [];
  const result = installVerifiedLinuxRollback({ installerPath: '/tmp/Orbit.deb', env: {}, spawnImpl: (...a) => { spawned.push(a); return { unref() {} }; } });
  assert.equal(result.manual, true);
  assert.deepEqual(spawned[0].slice(0, 2), ['xdg-open', ['/tmp/Orbit.deb']]);
});

// ── port ownership via procfs ───────────────────────────────────────────────

test('procfs LISTEN rows map a port to socket inodes', () => {
  const text = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:12F5 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4242 1',
    '   1: 0100007F:12F5 0100007F:9000 01 00000000:00000000 00:00000000 00000000  1000        0 4343 1',
  ].join('\n');
  assert.deepEqual([...listeningInodes(text, 4853)], ['4242']);
  assert.equal(listeningInodes(text, 4854).size, 0);
});

test('a real listener is attributed to this process', { skip: process.platform !== 'linux' }, async () => {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    assert.equal(linuxPortOwnerPid(port), process.pid);
    const meta = linuxProcessMetadata(process.pid);
    assert.equal(meta.ProcessId, process.pid);
    assert.ok(meta.ParentProcessId > 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

// ── sandbox launcher and server child ───────────────────────────────────────

test('the launcher keeps the sandbox unless the system cannot provide one', () => {
  const script = launcherScript('orbit-by-sivants-bin');
  assert.match(script, /^#!\/bin\/bash/);
  assert.match(script, /apparmor_restrict_unprivileged_userns/);
  assert.match(script, /chrome-sandbox/);
  // The .deb grants user namespaces through an AppArmor profile; only the
  // installed copy may rely on it.
  assert.match(script, /\/etc\/apparmor\.d\/orbit-by-sivants/);
  assert.match(script, /"\/opt\/Orbit by Sivants"/);
  assert.match(script, /exec "\$\{REAL\}" "\$\{EXTRA\[@\]\}" "\$@"/);
});

test('installing the launcher is idempotent', () => {
  const dir = scratch();
  try {
    writeFileSync(join(dir, 'orbit-by-sivants'), '\x7fELF');
    chmodSync(join(dir, 'orbit-by-sivants'), 0o755);
    installLinuxLauncher(dir, 'orbit-by-sivants');
    installLinuxLauncher(dir, 'orbit-by-sivants');
    assert.equal(readFileSync(join(dir, 'orbit-by-sivants-bin'), 'utf8'), '\x7fELF');
    assert.match(readFileSync(join(dir, 'orbit-by-sivants'), 'utf8'), /^#!\/bin\/bash/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a packaged Linux server child inherits --no-sandbox from the launcher decision', () => {
  assert.deepEqual(linuxSandboxChildArgs({ isPackaged: true, platform: 'linux', parentArgv: ['x', '--no-sandbox'] }), ['--no-sandbox']);
  assert.deepEqual(linuxSandboxChildArgs({ isPackaged: true, platform: 'linux', parentArgv: ['x'] }), []);
  assert.deepEqual(linuxSandboxChildArgs({ isPackaged: false, platform: 'linux', parentArgv: ['x', '--no-sandbox'] }), []);
  assert.deepEqual(linuxSandboxChildArgs({ isPackaged: true, platform: 'win32', parentArgv: ['x', '--no-sandbox'] }), []);
  const spec = createServerChildLaunchSpec({ isPackaged: true, platform: 'linux', parentArgv: ['x', '--no-sandbox'], safeCwd: '/' });
  assert.ok(spec.args.includes('--no-sandbox'));
  const win = createServerChildLaunchSpec({ isPackaged: true, platform: 'win32', parentArgv: ['x', '--no-sandbox'], safeCwd: '/' });
  assert.equal(win.args.includes('--no-sandbox'), false);
});

test('an AppImage relaunch goes through $APPIMAGE', () => {
  assert.equal(freshRelaunchExecPath({ platform: 'linux', env: { APPIMAGE: '/a/O.AppImage' }, execPath: '/tmp/.mount/x' }), '/a/O.AppImage');
  assert.equal(freshRelaunchExecPath({ platform: 'linux', env: {}, execPath: '/opt/o' }), '/opt/o');
  assert.equal(freshRelaunchExecPath({ platform: 'win32', env: { APPIMAGE: '/a' }, execPath: 'C:\\o.exe' }), 'C:\\o.exe');
});

test('a packaged .deb relaunch goes through the sandbox launcher', () => {
  const exists = (p) => p === '/opt/Orbit by Sivants/orbit-by-sivants';
  assert.equal(
    freshRelaunchExecPath({ platform: 'linux', env: {}, execPath: '/opt/Orbit by Sivants/orbit-by-sivants-bin', exists }),
    '/opt/Orbit by Sivants/orbit-by-sivants',
  );
  assert.equal(
    linuxLauncherExecPath({ platform: 'win32', env: {}, execPath: 'C:\\o-bin', exists: () => true }),
    'C:\\o-bin',
  );
});

test('electron main relaunches through linuxLauncherExecPath', () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const fn = main.slice(main.indexOf('function orbitRelaunchOptions('), main.indexOf('function relaunchPreservingServer('));
  assert.match(fn, /linuxLauncherExecPath\(\)/);
});

test('a restart after a login launch drops --autostart so Orbit comes back with a window', () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const src = main.slice(main.indexOf('function orbitRelaunchArgs('), main.indexOf('// An AppImage runs from a temporary squashfs mount'));
  const relaunchArgs = new Function('process', 'LINUX_AUTOSTART_ARG', `${src}; return orbitRelaunchArgs;`)(
    { argv: ['/opt/Orbit/orbit', '--autostart', '--orbit-launch-cause=login', '--sandbox'] }, '--autostart');
  assert.deepEqual(relaunchArgs(), ['--sandbox', '--orbit-launch-cause=auto-restart']);
  assert.deepEqual(relaunchArgs(['--sandbox']), ['--orbit-launch-cause=auto-restart']);
});

test('only a missing IPv6 loopback lets the server run on IPv4 alone', () => {
  assert.equal(isIpv6LoopbackUnavailableError({ code: 'EADDRNOTAVAIL' }), true);
  assert.equal(isIpv6LoopbackUnavailableError({ code: 'EAFNOSUPPORT' }), true);
  assert.equal(isIpv6LoopbackUnavailableError({ code: 'EADDRINUSE' }), false);
});

// ── packaging ───────────────────────────────────────────────────────────────

test('a Linux package drops Windows, macOS and musl native payloads only', () => {
  const dir = scratch();
  try {
    const nm = join(dir, 'resources', 'app.asar.unpacked', 'node_modules');
    for (const rel of [
      'node-pty/prebuilds/win32-x64', 'node-pty/prebuilds/linux-x64', 'node-pty/third_party/conpty/1.0/win10-x64',
      'clipboardy/fallbacks/windows', '@img/sharp-linux-x64', '@img/sharp-linuxmusl-x64', '@img/sharp-libvips-linuxmusl-x64',
      '@anthropic-ai/claude-agent-sdk/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64',
      '@anthropic-ai/claude-agent-sdk/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl',
    ]) {
      mkdirSync(join(nm, rel), { recursive: true });
      writeFileSync(join(nm, rel, 'f'), 'x');
    }
    const rel = (p) => p.slice(nm.length + 1).replace(/\\/g, '/');
    const doomed = foreignArchPaths(dir, 'x64', 'linux').map(rel).sort();
    assert.deepEqual(doomed, [
      '@anthropic-ai/claude-agent-sdk/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl',
      '@img/sharp-libvips-linuxmusl-x64',
      '@img/sharp-linuxmusl-x64',
      'clipboardy/fallbacks/windows',
      'node-pty/prebuilds/win32-x64',
      'node-pty/third_party/conpty',
    ]);
    const windows = foreignArchPaths(dir, 'x64', 'win32').map(rel);
    assert.ok(windows.includes('node-pty/prebuilds/linux-x64'));
    assert.equal(windows.some(p => p.includes('sharp') || p.includes('agent-sdk')), false, 'Windows pruning is unchanged');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('deb maintainer scripts only use macros electron-builder defines', () => {
  // FpmTarget expands every ${letters} token and throws on unknown ones.
  for (const name of ['after-install.sh', 'after-remove.sh']) {
    const text = readFileSync(new URL(`../build/linux/${name}`, import.meta.url), 'utf8');
    const macros = [...text.matchAll(/\$\{([a-zA-Z]+)\}/g)].map(m => m[1]);
    for (const macro of macros) assert.ok(['executable', 'sanitizedProductName', 'productFilename'].includes(macro), `${name}: \${${macro}}`);
  }
  const install = readFileSync(new URL('../build/linux/after-install.sh', import.meta.url), 'utf8');
  assert.match(install, /apparmor_restrict_unprivileged_userns/);
  assert.match(install, /userns,/);
  assert.match(install, /chmod 4755/);
});

test('package.json builds an AppImage and a .deb with a stable executable name', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const targets = pkg.build.linux.target.map(t => t.target).sort();
  assert.deepEqual(targets, ['AppImage', 'deb']);
  assert.equal(pkg.build.linux.executableName, 'orbit-by-sivants');
  assert.equal(pkg.build.deb.packageName, 'orbit-by-sivants');
  assert.equal(pkg.build.deb.afterInstall, 'build/linux/after-install.sh');
  assert.ok(pkg.build.asarUnpack.includes('node_modules/@img/**'), 'sharp needs libvips on disk to dlopen it');
  assert.ok(pkg.scripts['dist:linux']);
  for (const entry of pkg.build.linux.extraResources) assert.ok(existsSync(new URL(`../${entry.from}`, import.meta.url)), entry.from);
});

test('the wake receiver installs as a systemd user unit on Linux', () => {
  const unit = getSystemdUserUnit('/opt/orbit', { node: { command: '/opt/Orbit by Sivants/orbit-by-sivants-bin', electron: true }, wakeScript: '/opt/w.js', logPath: '/l/wake.log' });
  assert.match(unit, /^ExecStart="\/opt\/Orbit by Sivants\/orbit-by-sivants-bin" \/opt\/w\.js$/m);
  assert.match(unit, /^Environment=ELECTRON_RUN_AS_NODE=1$/m);
  assert.equal(systemdUserUnitPath({}, '/home/u'), '/home/u/.config/systemd/user/orbit-wake-receiver.service');
});

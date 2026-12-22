import { execFile } from 'node:child_process';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const launcherDir = join(repoRoot.replace(/\.asar$/i, '.asar.unpacked'), 'src', 'compute', 'launcher');

export async function installMacProjectWorker({ blender = null } = {}) {
  const packaged = /\.asar(?:\.unpacked)?$/i.test(repoRoot);
  const runtimeDir = packaged ? join(dirname(repoRoot), 'compute-runtime') : join(repoRoot, 'dist', 'compute-runtime');
  if (!packaged) {
    const { stageMacComputeRuntime } = await import('./stage-mac-compute-runtime.mjs');
    await stageMacComputeRuntime(runtimeDir, process.arch);
  }
  const owner = userInfo();
  const args = [join(launcherDir, 'posix', 'install.sh'), '--owner-uid', String(owner.uid),
    '--owner-gid', String(owner.gid), '--owner-home', homedir(), '--node-jobs', '--node', join(runtimeDir, 'node'),
    ...(blender ? ['--blender', blender] : [])];
  // AppleScript quotes each argument as data before macOS requests administrator approval.
  const script = `on run argv\nset cmd to "/bin/sh"\nrepeat with arg in argv\nset cmd to cmd & " " & quoted form of (contents of arg)\nend repeat\ndo shell script cmd with administrator privileges\nend run`;
  await new Promise((resolve, reject) => execFile('/usr/bin/osascript', ['-e', script, ...args],
    { encoding: 'utf8' }, (error, stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolve()));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.platform !== 'darwin') throw new Error('This installer requires macOS.');
  await installMacProjectWorker();
}

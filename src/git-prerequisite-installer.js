import { hostname } from 'node:os';
import { spawn } from './managed-child-process.js';
import { getGitCapability, sanitizeGitFailure } from './git-capability.js';

let pending;
export function installGitPrerequisite({ confirmed, machineName } = {}, { platform = process.platform, runInstaller = runGitInstaller, probe = getGitCapability } = {}) {
  if (confirmed !== true || machineName !== hostname()) throw new Error('Confirm Install Git on the machine running this Orbit.');
  if (pending) return pending;
  const command = platform === 'win32' ? ['winget', ['install', '--id', 'Git.Git', '-e', '--source', 'winget']]
    : platform === 'darwin' ? ['xcode-select', ['--install']] : null;
  if (!command) throw new Error('Download and install Git, then check again.');
  pending = (async () => {
    const result = await Promise.resolve().then(() => runInstaller(...command))
      .catch(error => ({ status: -1, error }));
    const capability = await probe();
    const diagnostic = sanitizeGitFailure(result.stderr || result.stdout || result.error?.message);
    const unsigned = Number(result.status) >>> 0;
    const outcome = capability.ready ? 'ready'
      : capability.cause === 'identity_missing' ? 'identity_missing'
      : result.error?.code === 'ENOENT' ? 'installer_missing'
      : [1223, 0x800704c7, 0x80070005].includes(unsigned) || result.signal || /cancel|declin|access.*denied/i.test(diagnostic) ? 'cancelled'
      : result.status === 0 || platform === 'darwin' ? 'manual_completion'
      : /download|network|internet|connection/i.test(diagnostic) ? 'download_failed' : 'install_failed';
    const messages = {
      ready: 'Git is ready.',
      identity_missing: 'Git is installed. Save your name and email to continue.',
      installer_missing: 'Windows Package Manager (winget) is unavailable. Use Download Git, finish installation, then check again.',
      cancelled: 'Git installation was cancelled or elevation was declined. Install Git when you are ready, then check again.',
      download_failed: 'Git could not be downloaded. Check your connection or use Download Git, then check again.',
      manual_completion: 'Finish the Git installer on this computer, then click I installed it — check again.',
      install_failed: `Git installation did not finish. ${diagnostic} Use Download Git or try again.`,
    };
    return { outcome, message: messages[outcome], capability };
  })().finally(() => { pending = null; });
  return pending;
}

function runGitInstaller(command, args) {
  return new Promise(resolve => {
    const child = spawn(command, args, { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '', stdout = '';
    child.stdout?.on('data', bytes => { stdout = (stdout + bytes.toString()).slice(-2000); });
    child.stderr?.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-2000); });
    child.once('error', error => resolve({ status: -1, error, stderr, stdout }));
    child.once('close', (status, signal) => resolve({ status, signal, stderr, stdout }));
  });
}

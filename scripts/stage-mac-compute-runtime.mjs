import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

// Use the standalone Node distribution. A Homebrew executable may link user-writable libraries.
const digests = {
  arm64: '89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7',
  x64: 'd132557e7ee2b85af08b0c8c34338e65c6430f2238d01f727728ef42dc83b035',
};
export async function stageMacComputeRuntime(destination, arch) {
  if (process.platform !== 'darwin' || !Object.hasOwn(digests, arch)) throw new Error('Unsupported Mac build host or architecture.');
  const base = 'node-v24.22.1-darwin-' + arch;
  const dir = mkdtempSync(join(tmpdir(), 'orbit-mac-node-'));
  try {
    const response = await fetch('https://nodejs.org/dist/v24.22.1/' + base + '.tar.gz');
    if (!response.ok) throw new Error('Could not download the Mac compute runtime.');
    const archive = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(archive).digest('hex') !== digests[arch]) throw new Error('Invalid Mac compute runtime digest.');
    writeFileSync(join(dir, 'node.tar.gz'), archive);
    execFileSync('/usr/bin/tar', ['-xzf', 'node.tar.gz', base + '/bin/node', base + '/LICENSE'], { cwd: dir });
    mkdirSync(destination, { recursive: true });
    copyFileSync(join(dir, base, 'bin/node'), join(destination, 'node'));
    chmodSync(join(destination, 'node'), 0o755);
    copyFileSync(join(dir, base, 'LICENSE'), join(destination, 'LICENSE'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

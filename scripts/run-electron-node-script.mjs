import { spawnSync } from '../src/managed-child-process.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { removeLegacyScopedCredentialsForConfigDir } from '../src/orbit-credential-maintenance.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const scriptArgs = process.argv.slice(2);

if (scriptArgs.length === 0) {
  console.error('Usage: node scripts/run-electron-node-script.mjs <script> [args]');
  process.exit(1);
}

function resolveElectronBinary() {
  const fallback = process.platform === 'win32'
    ? join(repoRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
    : join(repoRoot, 'node_modules', '.bin', 'electron');
  const pathsTried = [];

  try {
    const electronPackagePath = require.resolve('electron');
    try {
      const electronBinary = require(electronPackagePath);
      if (typeof electronBinary === 'string') pathsTried.push(electronBinary);
    } catch {
      // Keep the repo-root fallback available when Electron's package export
      // cannot be loaded, so the failure below names both paths tried.
    }
  } catch {
    // The repo-root fallback is still useful when package resolution fails.
  }

  pathsTried.push(fallback);
  const uniquePaths = [...new Set(pathsTried)];
  const electronBinary = uniquePaths.find((candidate) => existsSync(candidate));
  if (electronBinary) return electronBinary;

  throw new Error(
    `Electron binary not found. Paths tried:\n${uniquePaths.map((candidate) => `- ${candidate}`).join('\n')}`,
  );
}

let electronBin;
try {
  electronBin = resolveElectronBinary();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const isolatedConfigDir = process.env.ORBIT_CONFIG_DIR || (scriptArgs[0]?.includes('startup-create-app-smoke')
  ? mkdtempSync(join(tmpdir(), 'orbit-electron-smoke-'))
  : null);
const result = spawnSync(electronBin, scriptArgs, {
  cwd: repoRoot,
  env: { ...process.env, ...(isolatedConfigDir ? { ORBIT_CONFIG_DIR: isolatedConfigDir, ORBIT_SANDBOX: '1' } : {}), ELECTRON_RUN_AS_NODE: '1' },
  stdio: 'inherit',
  windowsHide: process.platform === 'win32',
});
if (isolatedConfigDir && !process.env.ORBIT_CONFIG_DIR) {
  // New scoped vaults keep no OS credential. This retires a matching entry from
  // older versions before the directory disappears, including crash-safe leftovers.
  try { await removeLegacyScopedCredentialsForConfigDir({ keytar: require('keytar'), configDir: isolatedConfigDir }); } catch { /* keytar is optional for test cleanup */ }
  rmSync(isolatedConfigDir, { recursive: true, force: true });
}
if (result.error) console.error(result.error.message);
process.exit(result.error ? 1 : (result.status ?? 1));

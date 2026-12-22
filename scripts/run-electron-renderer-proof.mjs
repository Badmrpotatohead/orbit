// Launcher for the Agent Sessions terminal-renderer proof.
//
// Unlike every other script in this subsystem, the proof needs a real BrowserWindow,
// so it must run as an ELECTRON APP — not under ELECTRON_RUN_AS_NODE, which is what
// scripts/run-electron-node-script.mjs sets and which has no BrowserWindow at all.
// It also needs its own user-data directory, so that opening the dashboard here can
// never touch the profile of the Orbit the user is running.
import { spawnSync } from '../src/managed-child-process.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const electronBin = process.platform === 'win32'
  ? join(repoRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
  : join(repoRoot, 'node_modules', '.bin', 'electron');

const userDataDir = mkdtempSync(join(tmpdir(), 'orbit-renderer-proof-profile-'));
const result = spawnSync(electronBin, [
  join(repoRoot, 'scripts', 'agent-sessions-renderer-proof.mjs'),
  `--user-data-dir=${userDataDir}`,
  ...process.argv.slice(2),
], {
  cwd: repoRoot,
  env: { ...process.env },
  stdio: 'inherit',
  windowsHide: process.platform === 'win32',
});

try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* best effort */ }
if (result.error) console.error(result.error.message);
process.exit(result.error ? 1 : (result.status ?? 1));

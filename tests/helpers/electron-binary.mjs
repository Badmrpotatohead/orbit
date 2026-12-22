// Resolve the Electron binary the way the package actually records it.
//
// 58 test files hardcoded `node_modules/electron/dist/electron.exe`, which exists
// on exactly one platform. Off Windows the path does not resolve, and the tests did
// not fail fast — they hung until a timeout killed them, so on a Mac or a Linux dev
// box three files in a single 40-file sample burned 45s each doing nothing. CI hid
// this by symlinking `electron.exe` next to the real binary before running the suite,
// which fixes the symptom on the runner and leaves every developer machine wedged.
//
// The package writes the correct relative path into node_modules/electron/path.txt,
// which is what scripts/run-electron-node-test.mjs has always read. Use the same
// source of truth here rather than guessing at a filename.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const electronDir = join(repoRoot, 'node_modules', 'electron');

export const electronBinary = join(
  electronDir,
  'dist',
  readFileSync(join(electronDir, 'path.txt'), 'utf8').trim(),
);

// Most callers run Electron as a plain Node process; keep that spelling in one place.
export const electronNodeEnv = { ELECTRON_RUN_AS_NODE: '1' };

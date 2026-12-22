// #8425 — project containment checks outside the MCP read roots must also treat
// C:\Sivants Projects\<app> and the physical project directory as one folder (see #8424: Node's JS
// realpathSync leaves that volume-GUID junction unresolved).

import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { validateCwd } from '../src/spawn-helpers.js';

const JUNCTION_ROOT = 'C:\Sivants Projects';
const junctionPresent = process.platform === 'win32'
  && existsSync(JUNCTION_ROOT)
  && realpathSync(JUNCTION_ROOT) !== realpathSync.native(JUNCTION_ROOT);

test('agent cwd given by drive path is inside a project root given by the junction path', { skip: !junctionPresent }, () => {
  const nativeRoot = realpathSync.native(JUNCTION_ROOT);
  const dir = mkdtempSync(join(nativeRoot, 'junction-cwd-8425-'));
  try {
    mkdirSync(join(dir, 'app', 'src'), { recursive: true });
    const rel = dir.slice(nativeRoot.length).replace(/^[\/]+/, '');
    const rootViaJunction = join(JUNCTION_ROOT, rel, 'app');
    const cwdViaDrive = join(dir, 'app', 'src');
    assert.doesNotThrow(() => validateCwd(cwdViaDrive, rootViaJunction));
    assert.throws(() => validateCwd(dir, rootViaJunction), /outside projectRoot/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

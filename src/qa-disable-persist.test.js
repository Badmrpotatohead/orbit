// ============================================================
// Orbit — QA per-script disable persistence test (M2 — #3083)
// ============================================================
// Verifies that a script disabled via setQaScriptDisabled() stays disabled
// across a simulated process restart (re-init of registry state from the DB).
//
// Run: node --test src/qa-disable-persist.test.js
// NOTE: loads better-sqlite3. If run under plain Node with an Electron-built
// binary you may hit a NODE_MODULE_VERSION mismatch — run with the same Node
// ABI the module was built for, or via the project's electron test harness.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolate the DB: paths.js resolves orbitDir from ORBIT_CONFIG_DIR at import
// time, so this MUST be set before qa.js (and its transitive paths.js) load.
const tmpDir = mkdtempSync(join(tmpdir(), 'orbit-qa-disable-'));
process.env.ORBIT_CONFIG_DIR = tmpDir;

const qa = await import('./qa.js');
const { default: Database } = await import('better-sqlite3');

const DB_FILE = join(tmpDir, 'qa-results.db');
const SCRIPT = 'qa-restart-fixture';

test('disabled flag persists across a simulated restart', () => {
  qa.initQaDb();

  // 1. Disable the script (writes DB + would be applied to in-memory registry).
  qa.setQaScriptDisabled(SCRIPT, true);

  // 2. In-process read reflects the disable.
  assert.ok(qa.getDisabledQaScripts().has(SCRIPT), 'getDisabledQaScripts() should include the disabled script');

  // 3. Simulate a restart: open a FRESH connection to the on-disk DB file
  //    (a brand-new process would do exactly this) and confirm the row survived.
  const fresh = new Database(DB_FILE, { readonly: true });
  const row = fresh.prepare('SELECT disabled FROM qa_script_state WHERE script_name = ?').get(SCRIPT);
  fresh.close();
  assert.ok(row, 'qa_script_state row should exist on disk after restart');
  assert.equal(row.disabled, 1, 'disabled flag should still be 1 on disk after restart');

  // 4. Model the server's _qaInitRegistry restart path: build a fresh registry
  //    (all enabled) then apply persisted disabled flags.
  const registry = new Map([[SCRIPT, { name: SCRIPT, enabled: true }]]);
  for (const name of qa.getDisabledQaScripts()) {
    const entry = registry.get(name);
    if (entry) entry.enabled = false;
  }
  assert.equal(registry.get(SCRIPT).enabled, false, 'registry entry should be disabled after re-init from DB');
});

test('re-enabling clears the disabled flag', () => {
  qa.setQaScriptDisabled(SCRIPT, false);
  assert.ok(!qa.getDisabledQaScripts().has(SCRIPT), 'script should no longer be reported as disabled');

  const fresh = new Database(DB_FILE, { readonly: true });
  const row = fresh.prepare('SELECT disabled FROM qa_script_state WHERE script_name = ?').get(SCRIPT);
  fresh.close();
  assert.equal(row.disabled, 0, 'disabled flag should be 0 on disk after re-enable');
});

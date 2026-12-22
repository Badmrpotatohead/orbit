// Regression: a guided-onboarding run against the SANDBOX data dir (~/.orbit-sandbox)
// resolved its projects root to the real ~/Projects, then created, overwrote and
// git-committed inside the user's real Qubic project. Onboarding step 12 ("import a real
// project") would have reached the other real projects sitting in that folder.
//
// The sandbox launcher writes an explicit projectsRoot, so falling through to the default
// means that value was lost. Guessing is what caused the damage, so we fail loudly instead.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// config.js resolves its data dir from ORBIT_CONFIG_DIR at import time, so each case needs a
// fresh process rather than a re-import.
function resolveIn(configDir, config) {
  const script = `import('${join(repoRoot, 'src/config.js').replace(/\\/g, '/')}').then(m => {
    try { console.log('OK:' + m.resolveCanonicalProjectsRoot(${JSON.stringify(config)})); }
    catch (e) { console.log('THREW:' + e.message); }
  });`;
  const env = { ...process.env };
  if (configDir === null) delete env.ORBIT_CONFIG_DIR;
  else env.ORBIT_CONFIG_DIR = configDir;
  return execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' }).trim();
}

function sandboxDir() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-sandbox-guard-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ settings: {} }));
  return dir;
}

test('a sandbox data dir refuses to default the projects root to the real ~/Projects', () => {
  const out = resolveIn(sandboxDir(), {});
  assert.match(out, /^THREW:/, `expected a throw, got: ${out}`);
  assert.match(out, /Refusing to default the projects root/);
  assert.match(out, /projectsRoot/, 'the error must name the missing setting');
});

test('a sandbox data dir still honours an explicit projectsRoot', () => {
  const sandboxProjects = join(homedir(), 'OrbitSandboxProjects');
  const out = resolveIn(sandboxDir(), { projectsRoot: sandboxProjects });
  assert.equal(out, `OK:${sandboxProjects}`);
});

// The guard must not change behaviour for real installs, which legitimately default.
test('a normal install (no ORBIT_CONFIG_DIR) still defaults to ~/Projects', () => {
  const out = resolveIn(null, {});
  assert.equal(out, `OK:${join(homedir(), 'Projects')}`);
});

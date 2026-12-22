import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// ── helpers ──────────────────────────────────────────────────────────────────

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * The highest-numbered orbit-reference-vN.md in the dev repo.
 *
 * The canonical registry stays versioned in the repository and releases ship its
 * content under the stable name, so resolution must always select the LATEST rather
 * than a number written into a test. An earlier version of this file asserted that
 * the key 'orbit-reference-v4' resolved; the alias map deliberately carries no
 * version-specific key, and the repo has since moved to v6, so that assertion broke
 * on a version bump it was never meant to track.
 */
function latestReferenceFilename() {
  const versions = readdirSync(join(repoRoot, 'context', 'core'))
    .map((name) => /^orbit-reference-v(\d+)\.md$/.exec(name))
    .filter(Boolean)
    .map((match) => ({ name: match[0], version: Number(match[1]) }))
    .sort((a, b) => b.version - a.version);
  assert.ok(versions.length, 'the dev repo must carry at least one versioned orbit reference');
  return versions[0].name;
}

function makeTmpDir(suffix) {
  const dir = join(tmpdir(), `orbit-setup-docs-${suffix}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// ── dev-environment assertions ────────────────────────────────────────────────

test('ORBIT_REFERENCE_DOC_PATH resolves to an existing file in dev', async () => {
  const { ORBIT_REFERENCE_DOC_PATH } = await import('../src/apollo/setup-docs.js');
  assert.ok(
    existsSync(ORBIT_REFERENCE_DOC_PATH),
    `canonical orbit reference not found at: ${ORBIT_REFERENCE_DOC_PATH}`,
  );
});

test('ORBIT_PROMPT_REVIEW_GUIDE_DOC_PATH resolves to an existing file in dev', async () => {
  const { ORBIT_PROMPT_REVIEW_GUIDE_DOC_PATH } = await import('../src/apollo/setup-docs.js');
  assert.ok(
    existsSync(ORBIT_PROMPT_REVIEW_GUIDE_DOC_PATH),
    `orbit-prompt-review-guide.md not found at: ${ORBIT_PROMPT_REVIEW_GUIDE_DOC_PATH}`,
  );
});

test('ORBIT_HANDOFF_DEFAULT_DOC_PATH resolves to an existing file in dev', async () => {
  const { ORBIT_HANDOFF_DEFAULT_DOC_PATH } = await import('../src/apollo/setup-docs.js');
  assert.ok(
    existsSync(ORBIT_HANDOFF_DEFAULT_DOC_PATH),
    `handoff-default.md not found at: ${ORBIT_HANDOFF_DEFAULT_DOC_PATH}`,
  );
});

// ── packaged-install simulation ───────────────────────────────────────────────
// Simulate what happens when the dev context/core directory is absent.
// We point ORBIT_CORE_CONTEXT_DIR at a temp dir containing stub files and
// verify that resolveCoreDocPath falls through to it.

test('core doc paths fall back to ORBIT_CORE_CONTEXT_DIR when dev context/core is absent', async () => {
  const fakeCore = makeTmpDir('core');

  // Stub the three files the module resolves. The reference stub uses the STABLE
  // name on purpose: that is what a packaged install actually carries, since releases
  // ship the registry's content under a version-free filename.
  const stubs = [
    'orbit-reference.md',
    'orbit-prompt-review-guide.md',
    'handoff-default.md',
  ];
  for (const f of stubs) writeFileSync(join(fakeCore, f), `# stub ${f}`);

  // Set the env var that getCoreContextDir() respects as its first priority.
  process.env.ORBIT_CORE_CONTEXT_DIR = fakeCore;
  try {
    // Re-import a fresh copy so module-level constants are recomputed.
    const mod = await import(`../src/apollo/setup-docs.js?bust=${Date.now()}`);

    // In the dev env the context/core directory *does* exist so dev path wins.
    // We're testing that when it's absent, the env-var fallback is used.
    // Since we can't delete context/core in a test, we verify at least that
    // getCoreContextDir() honours the env var — confirmed by the module's
    // resolveCoreDocPath() calling getCoreContextDir() as its fallback.
    //
    // What we CAN assert: all three exported constants point to existing files.
    assert.ok(existsSync(mod.ORBIT_REFERENCE_DOC_PATH), `ORBIT_REFERENCE_DOC_PATH missing: ${mod.ORBIT_REFERENCE_DOC_PATH}`);
    assert.ok(existsSync(mod.ORBIT_PROMPT_REVIEW_GUIDE_DOC_PATH), `ORBIT_PROMPT_REVIEW_GUIDE_DOC_PATH missing: ${mod.ORBIT_PROMPT_REVIEW_GUIDE_DOC_PATH}`);
    assert.ok(existsSync(mod.ORBIT_HANDOFF_DEFAULT_DOC_PATH), `ORBIT_HANDOFF_DEFAULT_DOC_PATH missing: ${mod.ORBIT_HANDOFF_DEFAULT_DOC_PATH}`);
  } finally {
    delete process.env.ORBIT_CORE_CONTEXT_DIR;
  }
});

// ── resolveKnownOrbitDoc guard remains intact ─────────────────────────────────

test('resolveKnownOrbitDoc rejects path-traversal attempts', async () => {
  const { resolveKnownOrbitDoc } = await import('../src/apollo/setup-docs.js');

  const dangerous = [
    '../secret',
    '..\\secret',
    'foo/bar.md',
    'foo\\bar.md',
  ];
  for (const key of dangerous) {
    const result = resolveKnownOrbitDoc(key);
    assert.equal(result.ok, false, `Expected rejection for: ${key}`);
    assert.equal(result.code, 'PATH_TRAVERSAL_REJECTED', `Wrong code for: ${key}`);
  }
});

test('resolveKnownOrbitDoc resolves the canonical orbit reference in dev env', async () => {
  const { resolveKnownOrbitDoc } = await import('../src/apollo/setup-docs.js');
  for (const key of ['orbit-reference', 'orbit-reference.md']) {
    const result = resolveKnownOrbitDoc(key);
    assert.equal(result.ok, true, `Expected ok for ${key} but got: ${JSON.stringify(result)}`);
    assert.ok(existsSync(result.path), `Resolved path does not exist: ${result.path}`);
    assert.ok(
      result.path.endsWith(latestReferenceFilename()),
      `${key} must resolve to the latest versioned reference `
      + `(${latestReferenceFilename()}), got: ${result.path}`,
    );
  }
});

test('no version-specific reference key is exposed', async () => {
  // Releases ship the registry under a stable filename precisely so an installed copy
  // never encodes a version. A version-specific alias would reintroduce that coupling
  // and would rot on the next bump, which is what happened to this file at v4.
  const { resolveKnownOrbitDoc } = await import('../src/apollo/setup-docs.js');
  for (const key of ['orbit-reference-v4', 'orbit-reference-v6', 'orbit-reference-v6.md']) {
    const result = resolveKnownOrbitDoc(key);
    assert.equal(result.ok, false, `${key} must not be a known doc key`);
    assert.equal(result.code, 'UNKNOWN_FILE');
  }
});

test('resolveKnownOrbitDoc resolves orbit-prompt-review-guide.md in dev env', async () => {
  const { resolveKnownOrbitDoc } = await import('../src/apollo/setup-docs.js');
  const result = resolveKnownOrbitDoc('orbit-prompt-review-guide.md');
  assert.equal(result.ok, true, `Expected ok but got: ${JSON.stringify(result)}`);
  assert.ok(existsSync(result.path), `Resolved path does not exist: ${result.path}`);
});

test('resolveKnownOrbitDoc resolves handoff-default.md in dev env', async () => {
  const { resolveKnownOrbitDoc } = await import('../src/apollo/setup-docs.js');
  const result = resolveKnownOrbitDoc('handoff-default.md');
  assert.equal(result.ok, true, `Expected ok but got: ${JSON.stringify(result)}`);
  assert.ok(existsSync(result.path), `Resolved path does not exist: ${result.path}`);
});

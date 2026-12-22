// Run: node src/agent-pretrust.test.js
// Tests all three adapters for agent-pretrust.js

import { ensureAgentTrust, normCodex } from './agent-pretrust.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import TOML from '@iarna/toml';

let passed = 0;
let failed = 0;

function assert(condition, msg) {
  if (condition) {
    console.log(`  ✓ ${msg}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${msg}`);
    failed++;
  }
}

function makeTempHome() {
  const d = path.join(os.tmpdir(), `orbit-pretrust-home-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function makeTempDir() {
  const d = path.join(os.tmpdir(), `orbit-pretrust-proj-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function cleanup(...dirs) {
  for (const d of dirs) try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
}

function hasBak(filePath) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  try { return fs.readdirSync(dir).some(f => f.startsWith(base + '.bak.')); }
  catch (_) { return false; }
}

// ─── Claude ───────────────────────────────────────────────────────────────────
async function testClaude() {
  console.log('\n=== Claude adapter ===');
  const homeDir = makeTempHome();
  const proj = makeTempDir();
  const claudeJson = path.join(homeDir, '.claude.json');

  try {
    // Pre-seed an existing file so the first write triggers a backup.
    fs.writeFileSync(claudeJson, JSON.stringify({ projects: {} }, null, 2), 'utf8');

    const r1 = await ensureAgentTrust('claude', proj, { homeDir });
    assert(r1.status === 'trusted', 'First run: status=trusted');
    assert(r1.key === proj.replace(/\\/g, '/'), 'Key uses forward slashes');

    const data = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
    assert(data.projects?.[r1.key]?.hasTrustDialogAccepted === true, 'hasTrustDialogAccepted written');
    assert(hasBak(claudeJson), '.bak created when overwriting existing file');

    const r2 = await ensureAgentTrust('claude', proj, { homeDir });
    assert(r2.status === 'already_trusted', 'Second run: idempotent');

    const data2 = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
    assert(data2.projects?.[r1.key]?.hasTrustDialogAccepted === true, 'File unchanged on second run');

    // Malformed JSON
    const home2 = makeTempHome();
    const bad = path.join(home2, '.claude.json');
    fs.writeFileSync(bad, '{ not valid json !!!', 'utf8');
    const orig = fs.readFileSync(bad, 'utf8');
    let threw = false;
    try { await ensureAgentTrust('claude', proj, { homeDir: home2 }); }
    catch (err) { threw = true; assert(err.message.includes('Failed to parse JSON'), 'Malformed JSON: descriptive error'); }
    assert(threw, 'Malformed JSON causes abort');
    assert(fs.readFileSync(bad, 'utf8') === orig, 'Malformed file left untouched');
    cleanup(home2);

  } finally {
    cleanup(homeDir, proj);
  }
}

// ─── Codex ────────────────────────────────────────────────────────────────────
async function testCodex() {
  console.log('\n=== Codex adapter ===');
  const homeDir = makeTempHome();
  const proj = makeTempDir();
  const configToml = path.join(homeDir, '.codex', 'config.toml');

  try {
    // Pre-seed existing file so first write triggers a backup.
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    fs.writeFileSync(configToml, '# codex config\n', 'utf8');

    const r1 = await ensureAgentTrust('codex', proj, { homeDir });
    assert(r1.status === 'trusted', 'First run: status=trusted');
    const expectedKey = process.platform === 'win32' ? proj.toLowerCase() : proj;
    assert(r1.key === expectedKey, 'Key matches Codex platform normalization');
    assert(normCodex(proj, 'darwin') === proj, 'macOS key preserves case');
    assert(normCodex(proj, 'linux') === proj, 'Linux key preserves case');
    assert(normCodex(proj, 'win32') === proj.toLowerCase(), 'Windows key remains lowercased');

    assert(fs.existsSync(configToml), 'config.toml exists');
    const raw = fs.readFileSync(configToml, 'utf8');
    assert(raw.includes('trust_level = "trusted"'), 'trust_level written');
    assert(hasBak(configToml), '.bak created when overwriting existing file');

    const r2 = await ensureAgentTrust('codex', proj, { homeDir });
    assert(r2.status === 'already_trusted', 'Second run: idempotent');

    const legacyKey = proj.toLowerCase();
    if (legacyKey !== expectedKey) {
      const home3 = makeTempHome();
      const migrationConfig = path.join(home3, '.codex', 'config.toml');
      try {
        fs.mkdirSync(path.dirname(migrationConfig), { recursive: true });
        fs.writeFileSync(migrationConfig, `[projects."${legacyKey}"]\ntrust_level = "trusted"\n`, 'utf8');

        const migrated = await ensureAgentTrust('codex', proj, { homeDir: home3 });
        assert(migrated.status === 'already_trusted', 'Legacy lowercase entry preserves trusted status');
        assert(migrated.key === expectedKey, 'Migrated entry uses the canonical key');

        const migratedToml = TOML.parse(fs.readFileSync(migrationConfig, 'utf8'));
        assert(migratedToml.projects?.[expectedKey]?.trust_level === 'trusted', 'Legacy entry migrated to canonical key');
        assert(!Object.prototype.hasOwnProperty.call(migratedToml.projects ?? {}, legacyKey), 'Legacy lowercase duplicate removed');
      } finally {
        cleanup(home3);
      }
    } else {
      assert(true, 'Windows legacy key is already the canonical case-insensitive key');
    }

    // Malformed TOML
    const home2 = makeTempHome();
    fs.mkdirSync(path.join(home2, '.codex'), { recursive: true });
    const badToml = path.join(home2, '.codex', 'config.toml');
    fs.writeFileSync(badToml, '[broken\nnot = valid === toml\n', 'utf8');
    const orig = fs.readFileSync(badToml, 'utf8');
    let threw = false;
    try { await ensureAgentTrust('codex', proj, { homeDir: home2 }); }
    catch (err) { threw = true; assert(err.message.includes('Failed to parse TOML'), 'Malformed TOML: descriptive error'); }
    assert(threw, 'Malformed TOML causes abort');
    assert(fs.readFileSync(badToml, 'utf8') === orig, 'Malformed TOML file left untouched');
    cleanup(home2);

  } finally {
    cleanup(homeDir, proj);
  }
}

// ─── Antigravity ──────────────────────────────────────────────────────────────
async function testAntigravity() {
  console.log('\n=== Antigravity adapter ===');
  const homeDir = makeTempHome();
  const proj = makeTempDir();
  const agyHome = path.join(homeDir, '.gemini', 'antigravity-cli');
  const settingsPath = path.join(agyHome, 'settings.json');
  const onboardingPath = path.join(agyHome, 'cache', 'onboarding.json');

  try {
    // Pre-seed both files so first write triggers backups.
    fs.mkdirSync(path.join(agyHome, 'cache'), { recursive: true });
    fs.writeFileSync(onboardingPath, JSON.stringify({}), 'utf8');
    fs.writeFileSync(settingsPath, JSON.stringify({ trustedWorkspaces: [] }, null, 2), 'utf8');

    const r1 = await ensureAgentTrust('antigravity', proj, { homeDir });
    assert(r1.status === 'trusted', 'First run: status=trusted');
    assert(r1.key === path.normalize(proj), 'Key is case-preserved normalized path');

    const onboarding = JSON.parse(fs.readFileSync(onboardingPath, 'utf8'));
    assert(onboarding.onboardingComplete === true, 'onboardingComplete set');
    assert(onboarding.consumerOnboardingComplete === true, 'consumerOnboardingComplete set');
    assert(hasBak(onboardingPath), 'onboarding .bak created when overwriting existing file');

    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert(Array.isArray(settings.trustedWorkspaces), 'trustedWorkspaces is array');
    assert(settings.trustedWorkspaces.includes(r1.key), 'dir added to trustedWorkspaces');
    assert(hasBak(settingsPath), 'settings .bak created when overwriting existing file');

    const r2 = await ensureAgentTrust('antigravity', proj, { homeDir });
    assert(r2.status === 'already_trusted', 'Second run: idempotent');

    const settings2 = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    const count = settings2.trustedWorkspaces.filter(k => k === r1.key).length;
    assert(count === 1, 'No duplicate entries after second run');

    // Malformed settings.json
    const home2 = makeTempHome();
    const agyHome2 = path.join(home2, '.gemini', 'antigravity-cli');
    fs.mkdirSync(agyHome2, { recursive: true });
    const badSettings = path.join(agyHome2, 'settings.json');
    fs.writeFileSync(badSettings, '{ broken', 'utf8');
    const orig = fs.readFileSync(badSettings, 'utf8');
    let threw = false;
    try { await ensureAgentTrust('antigravity', proj, { homeDir: home2 }); }
    catch (err) { threw = true; assert(err.message.includes('Failed to parse JSON'), 'Malformed settings.json: descriptive error'); }
    assert(threw, 'Malformed settings.json causes abort');
    assert(fs.readFileSync(badSettings, 'utf8') === orig, 'Malformed settings file left untouched');
    cleanup(home2);

    // Non-directory at agyConfigHome
    const home3 = makeTempHome();
    const agyParent3 = path.join(home3, '.gemini');
    fs.mkdirSync(agyParent3, { recursive: true });
    fs.writeFileSync(path.join(agyParent3, 'antigravity-cli'), 'I am a file', 'utf8');
    let threwNonDir = false;
    try { await ensureAgentTrust('antigravity', proj, { homeDir: home3 }); }
    catch (err) { threwNonDir = true; assert(err.message.includes('not a directory'), 'File-as-agyHome throws descriptive error'); }
    assert(threwNonDir, 'File-as-agyHome causes abort');
    cleanup(home3);

  } finally {
    cleanup(homeDir, proj);
  }
}

// ─── Path validation ──────────────────────────────────────────────────────────
async function testPathValidation() {
  console.log('\n=== Path validation ===');
  const homeDir = makeTempHome();

  try {
    let threw;

    threw = false;
    try { await ensureAgentTrust('claude', 'relative/path', { homeDir }); }
    catch (err) { threw = true; assert(err.message.includes('absolute'), 'Relative path rejected'); }
    assert(threw, 'Relative path throws');

    threw = false;
    try { await ensureAgentTrust('claude', path.join(os.tmpdir(), 'definitely-does-not-exist-' + Date.now()), { homeDir }); }
    catch (err) { threw = true; assert(err.message.toLowerCase().includes('exist') || err.message.includes('access'), 'Non-existent dir rejected'); }
    assert(threw, 'Non-existent dir throws');

    threw = false;
    try { await ensureAgentTrust('gemini', os.tmpdir(), { homeDir }); }
    catch (err) { threw = true; assert(err.message.includes('Unknown agent'), 'Invalid agent rejected'); }
    assert(threw, 'Invalid agent throws');

  } finally {
    cleanup(homeDir);
  }
}

// ─── Concurrency ──────────────────────────────────────────────────────────────
async function testConcurrency() {
  console.log('\n=== Concurrency test ===');
  const homeDir = makeTempHome();
  const proj = makeTempDir();

  try {
    const [r1, r2] = await Promise.all([
      ensureAgentTrust('claude', proj, { homeDir }),
      ensureAgentTrust('claude', proj, { homeDir }),
    ]);
    const ok = [r1.status, r2.status].every(s => s === 'trusted' || s === 'already_trusted');
    assert(ok, `Both concurrent calls succeed (${r1.status}, ${r2.status})`);

    const data = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
    const key = proj.replace(/\\/g, '/');
    assert(data.projects?.[key]?.hasTrustDialogAccepted === true, 'State uncorrupted after concurrent writes');

  } finally {
    cleanup(homeDir, proj);
  }
}

// ─── Run ──────────────────────────────────────────────────────────────────────
async function main() {
  console.log('agent-pretrust test suite');

  await testClaude();
  await testCodex();
  await testAntigravity();
  await testPathValidation();
  await testConcurrency();

  console.log(`\n─────────────────────────────────────`);
  console.log(`Results: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch(err => {
  console.error('Test suite crashed:', err);
  process.exit(1);
});

// Three defects in the first-launch "Protect AI agent sessions from destructive
// commands" step, all of which made the step end in the yellow "Protection was not
// set up" banner on a Mac with Claude Code, Codex, Antigravity and Grok installed.
//
// 1. Codex was never configured on POSIX. dcg 0.6.5's `install --help` offers only
//    --grok and --agy; there is NO --codex. The only thing that writes
//    ~/.codex/hooks.json is install.sh's configure_codex pass -- and that pass is
//    unreachable once the pinned version is already on disk, because install.sh
//    short-circuits ("dcg vX is already installed / Use --force to reinstall",
//    exit 0) about 2500 lines ABOVE the agent-configuration block. Verified by
//    running the exact pipeline Orbit runs against a sandbox HOME: first run wrote
//    ~/.codex/hooks.json; the second, with the binary already present, wrote
//    nothing and left ~/.codex empty. So _dcgExistingInstall kept reporting
//    missingHooks: ['codex'] forever. Passing --force when the binary is already
//    installed is what makes the configure pass run at all.
// 2. `"$dcg_bin" install --agy` was the LAST command in the POSIX script, so its
//    exit code became the script's exit code and one optional agent's configure
//    failure reported the whole step as failed -- even with the binary installed
//    and Claude Code hooked.
// 3. Detection knew four agents while Orbit had runners for more, and the
//    allowlist was written out by hand in three places, which is how the drift
//    happened. It is now derived from one catalog.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN = join(ROOT, 'electron', 'main.js');
const DETECTION = join(ROOT, 'src', 'agent-detection.js');
const DASHBOARD = join(ROOT, 'src', 'dashboard.html');

const mainSrc = readFileSync(MAIN, 'utf8');
const detectionSrc = readFileSync(DETECTION, 'utf8');
const dashboardSrc = readFileSync(DASHBOARD, 'utf8');

// A naive substring search matches the explanatory comments that describe the very
// bug being fixed, which reads as a pass against unfixed code. Strip them first.
const stripComments = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

function region(src, startNeedle, endNeedle, what) {
  const start = src.indexOf(startNeedle);
  assert.notEqual(start, -1, `${what}: start not found`);
  const end = src.indexOf(endNeedle, start + startNeedle.length);
  assert.notEqual(end, -1, `${what}: end not found`);
  return stripComments(src.slice(start, end));
}

const posixInstall = region(
  mainSrc,
  "if (process.platform !== 'darwin' && process.platform !== 'linux')",
  'async function _detectAndPersistCodingAgents(',
  'POSIX dcg install script',
);

// ── Defect 1: Codex is actually reachable on POSIX ──────────────────────────
test('the POSIX script can reach the installer pass that configures Codex', () => {
  // dcg 0.6.5 has no --codex flag, so Orbit must NOT claim one...
  assert.doesNotMatch(posixInstall, /install --codex|--codex/,
    'dcg 0.6.5 rejects --codex; inventing the flag would silently no-op');
  // ...and must not disable the installer's own configure pass, which is the only
  // route Codex has on POSIX.
  assert.doesNotMatch(posixInstall, /--no-configure/,
    '--no-configure would remove Codex/Gemini support rather than fix it');
  // The whole defect: without --force the installer exits before configuring
  // anything when the pinned binary is already present.
  assert.match(posixInstall, /--force/,
    'a rerun with dcg already installed must force the configure pass to run');
});

test('--force is applied exactly when the binary is already installed', () => {
  assert.match(posixInstall, /forceReconfigure = before\.installed/,
    'the force decision must key off an already-present binary');
  assert.match(posixInstall, /forceReconfigure \? ' --force' : ''/,
    'a fresh machine must not pay for a forced reinstall');
});

test('Codex is declared installer-configured, not CLI-configured, on POSIX', () => {
  const codex = stripComments(
    detectionSrc.slice(detectionSrc.indexOf("id: 'codex'"), detectionSrc.indexOf("id: 'gemini'")),
  );
  assert.match(codex, /posix: Object\.freeze\(\{ via: 'installer' \}\)/,
    'POSIX Codex has no dcg CLI route; the catalog must say so');
  assert.match(codex, /\['\.codex', 'hooks\.json'\]/,
    'the verified hook location must stay inspectable');
});

// ── Defect 2: one agent's failure is one agent's failure ────────────────────
test("an optional agent's configure no longer decides the script's exit code", () => {
  const lines = posixInstall.split('\n').map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  // Previously the last line of the script body was `"$dcg_bin" install --agy`.
  assert.doesNotMatch(posixInstall, /^\s*'"\$dcg_bin" install --agy',\s*$/m,
    'a bare trailing configure call makes its exit code the whole step\'s verdict');
  assert.match(posixInstall, /'exit 0',/,
    'the script must settle at 0 once the binary is installed');
  assert.ok(last.length > 0);
});

test('each CLI configure is captured into its own marker instead of aborting', () => {
  assert.match(posixInstall, /ORBIT-DCG-AGENT|DCG_AGENT_MARKER/,
    'per-agent markers must be emitted');
  assert.match(posixInstall, /if "\$dcg_bin" \$\{args\}; then echo .* else echo .* fi/,
    'a failing configure must be recorded, not propagated');
});

test('a partial install is reported as partial, never as failed', () => {
  const fold = region(mainSrc, 'function _dcgOutcomeFromAgents(', 'function _runDcgOnboardingInstall(', 'outcome fold');
  assert.match(fold, /return 'partial'/);
  assert.match(fold, /if \(configured\.length === protectable\.length\) return 'success'/);
  assert.match(fold, /if \(configured\.length === 0\) return 'failed'/,
    'only a total configure failure is a failure');
});

test('unsupported and unverified are distinct from failed', () => {
  const resolve = region(mainSrc, 'function _dcgResolveAgentOutcomes(', 'function _dcgOutcomeFromAgents(', 'per-agent resolve');
  for (const state of ["'unsupported'", "'unverified'", "'configured'", "'failed'"]) {
    assert.match(resolve, new RegExp(`status: ${state}`), `${state} must be a real outcome`);
  }
  // A configure step that claims success while no hook exists must not be believed.
  assert.match(resolve, /reported success but no dcg hook is registered/,
    'a claimed success contradicted by the filesystem is a failure, not a success');
});

test('the banner renders one line per agent and stops on partial', () => {
  assert.match(dashboardSrc, /_renderDcgAgentResults/, 'per-agent rendering must exist');
  assert.match(dashboardSrc, /flo-dcg-outcome-agents/, 'the banner needs a list element');
  assert.match(stripComments(dashboardSrc), /\['skipped', 'failed', 'partial'\]\.includes\(dcgResult\?\.status\)/,
    'partial must show the banner rather than being carried past as a success');
});

test('continue stays the primary button and Settings the secondary one', () => {
  // A deliberate earlier fix; per-agent rendering must not have reordered it.
  const actions = dashboardSrc.slice(
    dashboardSrc.indexOf('flo-dcg-outcome-actions'),
    dashboardSrc.indexOf('</section>', dashboardSrc.indexOf('flo-dcg-outcome-actions')),
  );
  const continueAt = actions.indexOf('flo-dcg-continue-btn');
  const settingsAt = actions.indexOf('flo-dcg-settings-btn');
  assert.ok(continueAt !== -1 && settingsAt !== -1, 'both buttons must be present');
  assert.ok(continueAt < settingsAt, 'continue must come first');
});

// ── Defect 3: detection breadth and one allowlist ───────────────────────────
test('detection covers the runners Orbit can actually launch', async () => {
  const mod = await import('../src/agent-detection.js');
  for (const id of ['claude', 'codex', 'gemini', 'antigravity', 'grok', 'opencode']) {
    assert.ok(mod.DCG_ONBOARDING_AGENT_IDS.includes(id), `${id} must be in the catalog`);
  }
  assert.equal(typeof mod.resolveGrokCli, 'function', 'grok needs a real resolver');
  assert.equal(typeof mod.resolveOpenCodeCli, 'function', 'opencode needs a real resolver');
});

test('speculative agents are deliberately absent', async () => {
  const mod = await import('../src/agent-detection.js');
  for (const id of ['fastlane', 'deepseek-tui', 'codewhale']) {
    assert.ok(!mod.DCG_ONBOARDING_AGENT_IDS.includes(id),
      `${id} has no verified detection signal AND no dcg hook; do not guess`);
  }
});

test('the allowlist has exactly one definition', () => {
  // The literal that used to be restated in _dcgExistingInstall, in
  // _runDcgOnboardingInstall and in the detection module.
  const literal = /\['claude',\s*'codex',\s*'gemini',\s*'antigravity'\]/g;
  for (const [name, src] of [['electron/main.js', mainSrc], ['src/agent-detection.js', detectionSrc]]) {
    const hits = stripComments(src).match(literal) || [];
    assert.equal(hits.length, 0, `${name} still restates the allowlist inline (${hits.length}x)`);
  }
  const derived = stripComments(detectionSrc).match(/export const DCG_ONBOARDING_AGENT_IDS/g) || [];
  assert.equal(derived.length, 1, 'exactly one exported definition');
  assert.match(stripComments(detectionSrc),
    /DCG_ONBOARDING_AGENT_IDS = Object\.freeze\(ONBOARDING_AGENT_CATALOG\.map/,
    'the list must be derived from the catalog, not typed out again');
  // Both main.js call sites must consume the shared constant.
  const uses = (stripComments(mainSrc).match(/DCG_ONBOARDING_AGENT_IDS\.includes/g) || []).length;
  assert.ok(uses >= 2, `both dcg allowlist checks must use the shared list (found ${uses})`);
});

test('detectability and dcg-support are separate facts in the data', async () => {
  const mod = await import('../src/agent-detection.js');
  // OpenCode is detectable but dcg 0.6.5 rejects `install --opencode`.
  assert.equal(mod.dcgSupportsAgent('opencode', 'darwin'), false,
    'the pinned dcg cannot hook OpenCode; saying otherwise would be a fabricated claim');
  assert.equal(mod.dcgSupportsAgent('codex', 'darwin'), true);
  assert.equal(mod.dcgSupportsAgent('grok', 'darwin'), true);
  // An unsupported agent is still LISTED, so it cannot be silently dropped.
  assert.ok(mod.ONBOARDING_AGENT_CATALOG.some((a) => a.id === 'opencode'),
    'an agent dcg cannot hook must still be found and named');
  const detected = mod.detectInstalledCodingAgents();
  for (const agent of detected.agents) {
    assert.equal(typeof agent.dcgSupported, 'boolean',
      'every detected agent carries its own dcg-support flag');
  }
});

test('an unsupported agent reports null hooks, not a missing hook', () => {
  const existing = region(mainSrc, 'function _dcgExistingInstall(', 'const DCG_AGENT_MARKER', '_dcgExistingInstall');
  assert.match(existing, /if \(!dcgConfigureRouteFor\(id\)\) \{[\s\S]*?hooks\[id\] = null;/,
    'no dcg route means unknown, never "hook missing"');
  assert.match(existing, /missingHooks = requestedAgents\.filter\(\(id\) => hooks\[id\] === false\)/,
    'only an explicit false is a missing hook');
  assert.match(existing, /unsupportedAgents/, 'unsupported agents must be surfaced in the data');
});

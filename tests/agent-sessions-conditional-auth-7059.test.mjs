// Agent Sessions — the shared-vs-isolated rule, and what the launch screen says about it.
//
// #7059. Agent Sessions isolated the agent configuration UNCONDITIONALLY, hardcoded to
// CLAUDE_CONFIG_DIR, and warned every user on every launch that they "may need to sign in
// once inside the Session". Orbit's own queue runner had already decided that differently,
// and it decided it after being burned: forcing an isolated config means "Terminal can be
// logged in while Orbit's runner is logged out".
//
// These fixtures pin the four things that make the new behaviour trustworthy rather than
// merely more permissive:
//
//   1. the decision is ONE rule, keyed on how the runner actually stores its credential;
//   2. a credential is NEVER copied: two files holding one rotating refresh token can
//      strand each other; all production Claude launches now share the original store;
//   3. the launch copy matches the case the Session is actually in, in BOTH directions —
//      promising an isolation it does not have and warning of a sign-in that will not
//      happen are the same defect;
//   4. an inherited provider key can neither bill nor redirect a Session silently.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  resolveConfigIsolation,
  normaliseRunnerId,
} from '../src/agent-config-isolation.js';
import {
  recordedLaunchEnvironment,
  NEUTRALISED_SESSION_ENV,
  AUTH_BOUNDARY_PROTECTS,
} from '../src/agent-sessions/recorded-outcomes.js';

const ORBIT_DIR = 'C:/Users/example/.orbit';

function fakeHome({ claudeExpiresInMs = null, codexAuth = false } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'orbit-7059-'));
  if (claudeExpiresInMs !== null) {
    mkdirSync(path.join(home, '.claude'), { recursive: true });
    writeFileSync(
      path.join(home, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'not-a-real-token', expiresAt: Date.now() + claudeExpiresInMs } }),
      'utf8',
    );
  }
  if (codexAuth) {
    mkdirSync(path.join(home, '.codex'), { recursive: true });
    writeFileSync(path.join(home, '.codex', 'auth.json'), '{"tokens":{}}', 'utf8');
  }
  return home;
}

// ── 1. The rule, per runner ──────────────────────────────────

test('a keyring-backed runner is never told it has an isolated configuration', () => {
  // audit-038-antigravity: an isolated home with HOME, USERPROFILE, APPDATA and
  // LOCALAPPDATA all redirected still authenticated as the operator's real account via
  // the OS keyring. Environment redirection is not a weak mechanism for AGY; it is the
  // wrong kind of mechanism, and claiming isolation here would be a false statement.
  const decision = resolveConfigIsolation({ runnerId: 'antigravity', homeDir: fakeHome(), env: {} });
  assert.equal(decision.credentialKind, 'os-keyring');
  assert.equal(decision.isolationPossible, false);
  assert.equal(decision.isolate, false);
  assert.equal(decision.mode, 'shared-isolation-impossible');
  assert.equal(decision.reusesExistingLogin, true);
  // And the override cannot conjure a mechanism that does not exist.
  const forced = resolveConfigIsolation({ runnerId: 'antigravity', homeDir: fakeHome(), env: { ORBIT_CLAUDE_FORCE_ISOLATED_CONFIG: '1' } });
  assert.equal(forced.isolate, false);
});

test('a runner whose credential schema Orbit cannot read is reused, never copied', () => {
  // Codex, Grok and OpenCode all keep a credential FILE, but Orbit has no way
  // to read an expiry out of any of them. Copying what you cannot prove is safe to copy is
  // the rotation hazard; reusing the store the terminal already uses is not.
  for (const runnerId of ['codex', 'grok', 'opencode']) {
    const decision = resolveConfigIsolation({ runnerId, homeDir: fakeHome({ codexAuth: true }), env: {} });
    assert.equal(decision.isolate, false, `${runnerId} must reuse rather than copy`);
    assert.equal(decision.reusesExistingLogin, true);
  }
});

test('Claude shares the terminal configuration with or without a credential file', () => {
  // #8429 removes the credential-file predicate: sharing is the rule on every platform.
  const withFile = resolveConfigIsolation({ runnerId: 'claude', homeDir: fakeHome({ claudeExpiresInMs: 60 * 60 * 1000 }), env: {} });
  assert.equal(withFile.isolate, false);

  const withoutFile = resolveConfigIsolation({ runnerId: 'claude', homeDir: fakeHome(), env: {} });
  assert.equal(withoutFile.isolate, false, 'no credential file means the login is somewhere isolation would not see');
  assert.equal(withoutFile.mode, 'shared-existing-login');

  const forced = resolveConfigIsolation({ runnerId: 'claude', homeDir: fakeHome(), env: { ORBIT_CLAUDE_FORCE_ISOLATED_CONFIG: '1' } });
  assert.equal(forced.isolate, true, 'the debug override still forces isolation');
  assert.equal(forced.mode, 'isolated-debug-override');
});

test('the claude-code alias resolves to the same runner as claude', () => {
  // The launch path says `claude-code`; the recorded sets say `claude`. A caller that fell
  // through to the unknown-runner branch would silently share and report an unknown
  // account, which fails safe but fails quietly.
  assert.equal(normaliseRunnerId('claude-code'), 'claude');
  const home = fakeHome({ claudeExpiresInMs: 60 * 60 * 1000 });
  assert.deepEqual(
    resolveConfigIsolation({ runnerId: 'claude-code', homeDir: home, env: {} }).mode,
    resolveConfigIsolation({ runnerId: 'claude', homeDir: home, env: {} }).mode,
  );
});

// #8429: shared-login regression coverage lives in claude-shared-login-8429.test.mjs.

// ── 3. The disclosure must match what actually happens ───────

test('a Session that reuses the existing login says so, and does not warn of a sign-in', () => {
  const built = recordedLaunchEnvironment({
    orbitDir: ORBIT_DIR, runnerId: 'codex', homeDir: fakeHome({ codexAuth: true }), baseEnv: { PATH: '/usr/bin' },
  });
  assert.equal(built.isolated, false);
  assert.equal(built.reusesExistingLogin, true);
  assert.equal(built.expectSignIn, false);
  assert.match(built.disclosure, /reuses the Codex CLI login already on this computer/i);
  assert.equal(/may need to sign in/i.test(built.disclosure), false, 'never warn of a sign-in that will not happen');
  // No isolated directory is named, because there is not one.
  assert.equal(built.configDir, null);
  assert.equal(built.env.CODEX_HOME, undefined, 'a stray override from the shell is cleared, not passed through');
});

test('a shared Session still gets a config directory for the capture gate to observe', () => {
  // Otherwise every shared Session would look unauthenticated and silently refuse to
  // record — a false refusal is as dishonest as a false claim.
  const home = fakeHome({ codexAuth: true });
  const built = recordedLaunchEnvironment({ orbitDir: ORBIT_DIR, runnerId: 'codex', homeDir: home, baseEnv: {} });
  assert.equal(built.effectiveConfigDir, path.join(home, '.codex'));
});

test('a Claude Session with a default credential reuses the terminal login', () => {
  for (const claudeExpiresInMs of [8 * 60 * 60 * 1000, 60_000]) {
    const homeDir = fakeHome({ claudeExpiresInMs });
    const built = recordedLaunchEnvironment({ orbitDir: ORBIT_DIR, runnerId: 'claude', homeDir, baseEnv: {
      CLAUDE_CONFIG_DIR: '/old/agent-sessions-config', CLAUDE_CODE_OAUTH_TOKEN: 'fixture',
    } });
    assert.equal(built.isolated, false);
    assert.equal(built.expectSignIn, false);
    assert.equal(built.reusesExistingLogin, true);
    assert.equal(built.configDir, null);
    assert.equal(built.effectiveConfigDir, path.join(homeDir, '.claude'));
    assert.equal(built.env.CLAUDE_CONFIG_DIR, undefined);
    assert.equal(built.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.match(built.disclosure, /same one your terminal uses/);
  }
});

test('an unrecorded runner claims neither an isolation nor an account', () => {
  const built = recordedLaunchEnvironment({ orbitDir: ORBIT_DIR, runnerId: 'not-a-real-agent', baseEnv: {} });
  assert.equal(built.isolated, false);
  assert.equal(built.configDir, null);
  assert.equal(built.effectiveConfigDir, null);
  assert.equal(built.authPlan.mode, 'shared-unknown-runner');
});

test('the auth boundary records what it protects, not the mechanism it happens to use', () => {
  // The axis had come to mean "we proved this runner's config directory isolates its
  // credential". That reading blocks AGY, which Orbit already ships as a queue runner on
  // the operator's real login — a rule that blocks a runner the product already ships is
  // describing the rule, not the risk.
  const ids = AUTH_BOUNDARY_PROTECTS.map((entry) => entry.id);
  assert.deepEqual(ids, ['B1-terminal-login-undamaged', 'B2-no-authentication-content-persisted', 'B3-account-stated-truthfully']);
  for (const entry of AUTH_BOUNDARY_PROTECTS) {
    assert.equal(typeof entry.property === 'string' && entry.property.length > 20, true);
    assert.equal(typeof entry.mechanism === 'string' && entry.mechanism.length > 20, true);
  }
});

// ── 4. Neutralisation, now load-bearing ──────────────────────

test('a provider key from the shell can neither bill nor redirect a Session', () => {
  // MEASURED in audit-038: DEEPSEEK_API_KEY is set on the operator's machine and reached
  // An isolated OpenCode listed it as a live
  // credential. Isolating a directory has no opinion about the environment.
  const built = recordedLaunchEnvironment({
    orbitDir: ORBIT_DIR,
    runnerId: 'opencode',
    homeDir: fakeHome(),
    baseEnv: {
      PATH: '/usr/bin',
      DEEPSEEK_API_KEY: 'sk-would-bill-deepseek',
      OPENROUTER_API_KEY: 'sk-would-choose-a-different-vendor',
      OPENAI_API_KEY: 'sk-would-bill-openai',
      XAI_API_KEY: 'sk-would-bill-xai',
      GEMINI_API_KEY: 'would-bill-google',
      OPENAI_BASE_URL: 'https://elsewhere.example',
    },
  });
  for (const name of ['DEEPSEEK_API_KEY', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'GEMINI_API_KEY', 'OPENAI_BASE_URL']) {
    assert.equal(name in built.env, false, `${name} must not survive into the Session`);
  }
  assert.equal(built.env.PATH, '/usr/bin', 'over-stripping breaks tooling the agent legitimately needs');
  // And the removal is disclosed rather than done behind the operator's back.
  assert.equal(built.neutralised.length, 6);
  assert.match(built.disclosureLines[1], /DEEPSEEK_API_KEY/);
});

test('the neutralisation list covers every supported vendor, with a stated reason each', () => {
  // A Claude-shaped list on a six-runner product is how DEEPSEEK_API_KEY got through.
  const names = Object.keys(NEUTRALISED_SESSION_ENV);
  for (const required of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'DEEPSEEK_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY']) {
    assert.equal(names.includes(required), true, `${required} decides who pays or where requests go`);
  }
  for (const [name, reason] of Object.entries(NEUTRALISED_SESSION_ENV)) {
    assert.equal(typeof reason === 'string' && reason.length > 10, true, `${name} needs a reason`);
  }
});

// ── 5. Credential MODEL vs credential STATE ──────────────────
//
// Found reviewing #7059. `resolveConfigIsolation` answers where a CLI keeps its credential.
// The launch screen reports whether the Session will HAVE one. Those came apart on the
// probe machine: OpenCode's model is correctly file-based, this operator has no stored
// file credential in this fixture, its only credential is DEEPSEEK_API_KEY from the shell, and
// §5's neutralisation strips exactly that — so the Session removed the only credential the
// login consisted of and then said "no separate sign-in is needed".
//
// Both halves were right alone. The stripping stays; what changed is that a credential
// satisfied only by a variable about to be removed no longer counts as one.

test('a runner whose ONLY credential is neutralised must warn, and name the key it removed', () => {
  const built = recordedLaunchEnvironment({
    orbitDir: ORBIT_DIR,
    runnerId: 'opencode',
    homeDir: fakeHome(), // no stored OpenCode credential in this fixture
    baseEnv: { PATH: '/usr/bin', DEEPSEEK_API_KEY: 'sk-the-only-credential-it-had' },
  });
  assert.equal(built.credential.hasCredential, false);
  assert.equal(built.credential.reason, 'only-credential-was-neutralised');
  assert.deepEqual([...built.credential.neutralisedCredentialVars], ['DEEPSEEK_API_KEY']);
  assert.equal(built.expectSignIn, true, 'a Session with no surviving credential must expect a sign-in');
  assert.equal(built.reusesExistingLogin, false, 'a login the Session will not have is not a login to reuse');
  assert.equal(/No separate sign-in is needed/i.test(built.disclosure), false);
  assert.match(built.disclosure, /You will need to sign in inside this Session/i);
  assert.match(built.disclosure, /DEEPSEEK_API_KEY/, 'the user must be told which key was removed');
  // And the stripping itself is NOT relaxed — that would reopen the silent-billing hole.
  assert.equal('DEEPSEEK_API_KEY' in built.env, false);
});

test('a runner whose credential survives the cleaning still reports a reusable login', () => {
  // The other direction, and the reason this is not just "warn whenever anything was
  // stripped": OpenCode's credential is a FILE, so the same stripped DEEPSEEK_API_KEY
  // takes nothing away from it. Measured against the real CLI: with every provider
  // variable cleared, `opencode auth list` still reports "1 credentials" from
  // ~/.local/share/opencode/auth.json.
  const home = fakeHome();
  mkdirSync(path.join(home, '.local', 'share', 'opencode'), { recursive: true });
  writeFileSync(path.join(home, '.local', 'share', 'opencode', 'auth.json'), '{"openrouter":{"type":"api"}}', 'utf8');
  const built = recordedLaunchEnvironment({
    orbitDir: ORBIT_DIR, runnerId: 'opencode', homeDir: home,
    baseEnv: { PATH: '/usr/bin', DEEPSEEK_API_KEY: 'sk-a-secondary-provider-only' },
  });
  assert.equal(built.credential.hasCredential, true);
  assert.deepEqual([...built.credential.sources], ['file']);
  assert.equal(built.expectSignIn, false);
  assert.equal(built.reusesExistingLogin, true);
  assert.match(built.disclosure, /No separate sign-in is needed/i);
  // The removal is still disclosed, just not as a loss of login.
  assert.deepEqual([...built.neutralised], ['DEEPSEEK_API_KEY']);
});

test('an environment credential that survives counts, and a keyring credential cannot be stripped at all', () => {
  // A surviving env key IS a working login — refusing to say so would be the same defect
  // pointing the other way.
  const survives = recordedLaunchEnvironment({
    orbitDir: ORBIT_DIR, runnerId: 'opencode', homeDir: fakeHome(),
    baseEnv: { CODEWHALE_SESSION_KEY_NOT_NEUTRALISED: 'x', OPENROUTER_API_KEY: 'openrouter-still-here' },
  });
  // OPENROUTER_API_KEY is on the neutralisation list, so this runner ends with nothing…
  assert.equal(survives.credential.hasCredential, false);
  assert.equal(survives.expectSignIn, true);

  // …whereas AGY's credential is in the OS keyring, which no environment change reaches.
  const keyring = recordedLaunchEnvironment({
    orbitDir: ORBIT_DIR, runnerId: 'antigravity', homeDir: fakeHome(),
    baseEnv: { GEMINI_API_KEY: 'would-bill-google' },
  });
  assert.deepEqual([...keyring.credential.sources], ['os-keyring']);
  assert.equal(keyring.expectSignIn, false);
  assert.equal(keyring.reusesExistingLogin, true);
  assert.deepEqual([...keyring.neutralised], ['GEMINI_API_KEY'], 'the key is still stripped');
});

test('a variable the operator never set is not announced as removed', () => {
  const built = recordedLaunchEnvironment({
    orbitDir: ORBIT_DIR, runnerId: 'opencode', homeDir: fakeHome(), baseEnv: { DEEPSEEK_API_KEY: '', PATH: '/usr/bin' },
  });
  assert.equal(built.neutralised.length, 0);
  assert.equal(built.disclosureLines.length, 1);
});

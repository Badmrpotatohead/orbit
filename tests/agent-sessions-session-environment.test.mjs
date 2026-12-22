// Agent Sessions — what a Session is allowed to inherit from the operator's shell.
//
// Amendment 001 isolates the configuration DIRECTORY. It says nothing about the
// ENVIRONMENT, and until 2026-09-01 `recordedLaunchEnvironment` passed the operator's
// entire environment through with only `CLAUDE_CONFIG_DIR` added.
//
// That is not a tidy-up. Every Agent Session surface carries "Runs on your own Claude
// subscription and counts against your plan limits." An inherited `ANTHROPIC_API_KEY`,
// `ANTHROPIC_BASE_URL` or Bedrock switch makes that sentence false, silently — and the
// machine this was found on had `ANTHROPIC_BASE_URL` set.
//
// These fixtures pin both halves of the answer: the environment is cleaned, and the
// cleaning is disclosed rather than done behind the operator's back.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NEUTRALISED_SESSION_ENV,
  recordedLaunchEnvironment,
} from '../src/agent-sessions/recorded-outcomes.js';

const ORBIT_DIR = 'C:/Users/example/.orbit';

test('a credential or endpoint from the shell never reaches the Session', () => {
  const result = recordedLaunchEnvironment({
    orbitDir: ORBIT_DIR,
    baseEnv: {
      PATH: 'C:/bin',
      ANTHROPIC_API_KEY: 'sk-would-bill-a-key',
      ANTHROPIC_AUTH_TOKEN: 'tok',
      ANTHROPIC_BASE_URL: 'https://elsewhere.example',
      CLAUDE_CODE_USE_BEDROCK: '1',
      // #7059: isolation is conditional, so the fixture names the branch it is testing.
      ORBIT_CLAUDE_FORCE_ISOLATED_CONFIG: '1',
    },
  });

  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK']) {
    assert.equal(name in result.env, false, `${name} must not survive into the Session`);
  }
  // And nothing else is touched. Over-stripping would break ordinary tooling the agent
  // legitimately needs, which is its own kind of silent failure.
  assert.equal(result.env.PATH, 'C:/bin');
  assert.equal(result.env.CLAUDE_CONFIG_DIR.endsWith('agent-sessions-config'), true);
});

test('every neutralised variable carries a stated reason', () => {
  // A list of names with no reasons is a list nobody can review. Each entry has to say
  // what it would have done to the Session.
  for (const [name, reason] of Object.entries(NEUTRALISED_SESSION_ENV)) {
    assert.equal(typeof reason === 'string' && reason.length > 10, true, `${name} needs a reason`);
  }
});

test('the removal is disclosed, and names exactly what was removed', () => {
  const result = recordedLaunchEnvironment({
    orbitDir: ORBIT_DIR,
    baseEnv: { ANTHROPIC_API_KEY: 'sk-x' },
  });
  assert.deepEqual([...result.neutralised], ['ANTHROPIC_API_KEY']);
  assert.equal(result.disclosureLines.length, 2);
  assert.equal(result.disclosureLines[1].includes('ANTHROPIC_API_KEY'), true);
});

test('a clean environment produces no removal notice at all', () => {
  // A disclosure naming variables the operator never set is noise, and a disclosure
  // nobody believes is worse than none.
  const result = recordedLaunchEnvironment({ orbitDir: ORBIT_DIR, baseEnv: { PATH: 'C:/bin' } });
  assert.equal(result.neutralised.length, 0);
  assert.equal(result.disclosureLines.length, 1);
});

test('an empty value is treated as unset, not as something to announce', () => {
  const result = recordedLaunchEnvironment({
    orbitDir: ORBIT_DIR,
    baseEnv: { ANTHROPIC_API_KEY: '', PATH: 'C:/bin' },
  });
  assert.equal(result.neutralised.length, 0);
});

test('the single-string disclosure is preserved for existing callers', () => {
  // `disclosure` was a string before this change and several callers render it directly.
  // Widening it in place would have been a silent breakage.
  const result = recordedLaunchEnvironment({
    orbitDir: ORBIT_DIR,
    baseEnv: { ORBIT_CLAUDE_FORCE_ISOLATED_CONFIG: '1' },
  });
  assert.equal(typeof result.disclosure, 'string');
  assert.equal(result.disclosure.includes('its own agent configuration'), true);
});

test('the returned environment cannot be mutated by a caller after the fact', () => {
  const result = recordedLaunchEnvironment({ orbitDir: ORBIT_DIR, baseEnv: {} });
  assert.throws(() => { result.env.ANTHROPIC_API_KEY = 'sk-sneaked-back-in'; }, TypeError);
});

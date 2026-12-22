import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  CODEWHALE_REASONING_EFFORTS,
  buildCodewhaleSpawnEnv,
  mapCodewhaleReasoningEffort,
  resolveCodewhaleHome,
  writeCodewhaleReasoningEffort,
} from '../src/codewhale-runner.js';
import { parseContentTagFull } from '../src/server.js';

function withTempHome(prefix, fn) {
  const home = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// Prompt #7578, verification item 1. CodeWhale 0.9.7 accepts no --effort flag
// and no CODEWHALE_* effort env var; the control it does expose is the
// `reasoning_effort` key of the config file in the home CODEWHALE_HOME selects.
// The chain proven here is the real one the launch path walks:
//   tier config + row content -> parseContentTagFull().effort   (= _tagEffort)
//   -> effectiveEffort -> writeCodewhaleReasoningEffort({ home, effort })
test('a medium-tier row at effort "high" applies high through the run\'s own CodeWhale home', () => {
  withTempHome('orbit-codewhale-effort-', (home) => {
    const tiers = { medium: { model: 'deepseek-v4-pro', effort: 'high' } };
    const tag = parseContentTagFull('complexity: medium\n\n## Task\nDo the thing.\n', tiers);
    assert.equal(tag.complexityLevel, 'medium');
    assert.equal(tag.effort, 'high', 'the medium tier must resolve to its configured effort');

    const applied = writeCodewhaleReasoningEffort({ home, effort: tag.effort });
    assert.equal(applied.applied, 'high');
    assert.equal(applied.requested, 'high');
    assert.equal(applied.configPath, join(home, 'config.toml'));
    assert.match(readFileSync(applied.configPath, 'utf8'), /^reasoning_effort = "high"$/m);
  });
});

test('the home the effort is written into is the CODEWHALE_HOME the child is launched with', () => {
  // The launch path resolves one home per row, writes the effort into it, and
  // then hands that same home to the child as CODEWHALE_HOME. If those ever
  // diverge, the effort lands in a config the runner never reads.
  const home = resolveCodewhaleHome({ projectRoot: 'C:\\proj', queueRowId: 7578 });
  assert.equal(home, join('C:\\proj', '.orbit', 'codewhale-home', 'q7578'));

  const env = buildCodewhaleSpawnEnv({ apiKey: 'test-key', home, sourceEnv: {} });
  assert.equal(env.CODEWHALE_HOME, home);

  withTempHome('orbit-codewhale-effort-env-', (tempHome) => {
    const applied = writeCodewhaleReasoningEffort({ home: tempHome, effort: 'low' });
    assert.equal(applied.configPath, join(tempHome, 'config.toml'));
  });
});

test('Orbit effort values map onto CodeWhale\'s vocabulary and never round up to max', () => {
  assert.deepEqual([...CODEWHALE_REASONING_EFFORTS], ['auto', 'off', 'low', 'medium', 'high', 'max']);
  assert.equal(mapCodewhaleReasoningEffort('none'), 'off');
  assert.equal(mapCodewhaleReasoningEffort('off'), 'off');
  assert.equal(mapCodewhaleReasoningEffort('low'), 'low');
  assert.equal(mapCodewhaleReasoningEffort('medium'), 'medium');
  assert.equal(mapCodewhaleReasoningEffort('high'), 'high');
  assert.equal(mapCodewhaleReasoningEffort('max'), 'max', 'max is available when the tier asks for it');
  assert.equal(mapCodewhaleReasoningEffort('xhigh'), 'high', 'CodeWhale has no xhigh; it rounds DOWN, never up to max');
  assert.equal(mapCodewhaleReasoningEffort('default'), 'auto');
  assert.equal(mapCodewhaleReasoningEffort(''), 'auto');
  assert.equal(mapCodewhaleReasoningEffort(null), 'auto');
  assert.equal(mapCodewhaleReasoningEffort(undefined), 'auto');
  assert.equal(mapCodewhaleReasoningEffort('bogus'), 'auto');
  assert.equal(mapCodewhaleReasoningEffort('HIGH'), 'high');
  assert.notEqual(mapCodewhaleReasoningEffort('xhigh'), 'max');
  assert.notEqual(mapCodewhaleReasoningEffort('medium'), 'max');
});

test('the effort key stays in the document region above an existing [table] header', () => {
  withTempHome('orbit-codewhale-effort-toml-', (home) => {
    // CodeWhale's own generated template ends with an [update] table. A bare
    // key appended after that header would belong to the table, not the
    // document, and would never be read as the run's effort.
    writeFileSync(join(home, 'config.toml'), [
      'provider = "deepseek"',
      'harness_profiles = []',
      '',
      '[update]',
      'channel = "stable"',
      '',
    ].join('\n'), 'utf8');

    writeCodewhaleReasoningEffort({ home, effort: 'medium' });
    const written = readFileSync(join(home, 'config.toml'), 'utf8');

    const header = written.indexOf('[update]');
    assert.ok(header > -1, 'the pre-existing table must be preserved');
    assert.ok(written.indexOf('reasoning_effort = "medium"') < header,
      'reasoning_effort must precede the first table header');
    assert.equal(written.slice(header).includes('reasoning_effort'), false,
      'a key after the header would be scoped to that table');
    assert.match(written, /^channel = "stable"$/m);
    assert.match(written, /^harness_profiles = \[\]$/m);
    assert.match(written, /^provider = "deepseek"$/m);
  });
});

test('a reused home is rewritten every launch, so no stale effort survives', () => {
  withTempHome('orbit-codewhale-effort-reuse-', (home) => {
    const first = writeCodewhaleReasoningEffort({ home, effort: 'max' });
    assert.equal(first.applied, 'max');
    assert.match(readFileSync(first.configPath, 'utf8'), /^reasoning_effort = "max"$/m);

    // A run with no tier effort must still overwrite: `auto` is CodeWhale's own
    // default and a leftover "max" would outlive the tier that asked for it.
    const second = writeCodewhaleReasoningEffort({ home, effort: null });
    assert.equal(second.requested, 'default');
    assert.equal(second.applied, 'auto');
    const written = readFileSync(second.configPath, 'utf8');
    assert.match(written, /^reasoning_effort = "auto"$/m);
    assert.doesNotMatch(written, /"max"/);
  });
});

test('writing the run home never touches a separate operator home', () => {
  withTempHome('orbit-operator-codewhale-home-', (operatorHome) => {
    withTempHome('orbit-run-codewhale-home-', (runHome) => {
      const operatorConfig = [
        '# hand-maintained operator preferences',
        'provider = "deepseek"',
        'harness_profiles = []',
        'reasoning_effort = "auto"',
        '',
        "[projects.'\\\\?\\C:\\Users\\orbit-user\\.orbit\\parity-workspace']",
        'trusted = true',
        '',
      ].join('\n');
      writeFileSync(join(operatorHome, 'config.toml'), operatorConfig, 'utf8');

      writeCodewhaleReasoningEffort({ home: runHome, effort: 'high' });

      assert.equal(readFileSync(join(operatorHome, 'config.toml'), 'utf8'), operatorConfig,
        'the operator config is a different file and must stay byte-identical');
      assert.match(readFileSync(join(runHome, 'config.toml'), 'utf8'), /^reasoning_effort = "high"$/m);
    });
  });
});

test('the launch path cannot run without a home, and refuses a missing one', () => {
  assert.throws(() => writeCodewhaleReasoningEffort({ effort: 'high' }), /CODEWHALE_HOME is required/);
  assert.throws(() => writeCodewhaleReasoningEffort(), /CODEWHALE_HOME is required/);
});

test('the CodeWhale launch wires the tier effort into the run home and logs it', () => {
  const spawnSrc = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(spawnSrc, /^\s*writeCodewhaleReasoningEffort,$/m, 'the writer must be imported by the launch path');
  assert.match(spawnSrc, /let effectiveEffort = _tagEffort \|\| null;/,
    'effectiveEffort is the resolved tier/row effort the writer must receive');
  assert.match(spawnSrc, /const _codewhaleHome = resolveCodewhaleHome\(\{ projectRoot: _executionRoot, queueRowId: row\.id \}\);/);
  assert.match(spawnSrc, /const _codewhaleEnv = buildCodewhaleSpawnEnv\(\{\s*apiKey: _codewhaleKey,\s*home: _codewhaleHome,/, 'the child must be launched with the same home the effort was written into');
  assert.match(spawnSrc, /writeCodewhaleReasoningEffort\(\{\s*home: _codewhaleHome,\s*effort: effectiveEffort,\s*\}\)/,
    'the launch must write the tier effort into the run-resolved home');
  assert.match(spawnSrc, /effort=\$\{_codewhaleEffort\.applied\} \(requested \$\{_codewhaleEffort\.requested\}\)/,
    'the launch line must record the applied effort for the post-restart proof');
});

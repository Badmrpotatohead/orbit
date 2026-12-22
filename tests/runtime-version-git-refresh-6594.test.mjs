import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  maxOrbitRuntimeVersion,
  runtimeVersionFromPromptLabels,
} from '../src/orbit-runtime-version.js';

// A packaged build is a real release with a fixed number baked in by the
// installer, so it reports that and labels must not raise it. A SOURCE launch
// has no such number — the checked-in package.json is only bumped inside the
// detached build worktree, so it sits stale for weeks — and there the highest
// integrated prompt from COMPLETION_LOG.md is the honest answer. The caller in
// server.js chooses which case applies via ORBIT_IS_PACKAGED; this function
// only has to prefer whichever value is higher.
test('a packaged release version outranks lower prompt labels', () => {
  assert.equal(runtimeVersionFromPromptLabels({
    currentVersion: '2.65640.0',
    promptLabels: ['6564', '6594'],
  }), '2.65640.0');
});

test('prompt labels supply the version when the package value is stale', () => {
  // The real case: a source checkout stuck at 2.163.29 while #7290 has shipped.
  assert.equal(runtimeVersionFromPromptLabels({
    currentVersion: '2.163.29',
    promptLabels: ['7276', '7290'],
  }), '2.7290');
});

test('suppressed prompt labels cannot advance the runtime version', () => {
  assert.equal(runtimeVersionFromPromptLabels({
    currentVersion: '2.6564.0',
    promptLabels: ['6594'],
    isSuppressed: label => String(label) === '6594',
  }), '2.6564.0');
});

test('available-version projection compares canonical semver values only', () => {
  assert.equal(maxOrbitRuntimeVersion('2.6594.0', '2.6564.0', '6595'), '2.6594.0');
});

test('server refreshes runtime version after the async Git prompt scan completes', () => {
  const source = readFileSync(resolve('src/server.js'), 'utf8');
  const start = source.indexOf("void _primeGitTagNumberCache('orbit').then(() => {");
  assert.notEqual(start, -1);
  const end = source.indexOf('}).catch(() =>', start);
  assert.notEqual(end, -1);
  assert.match(source.slice(start, end), /_refreshStartupVersionFromSourceEvidence\(\);/);
});

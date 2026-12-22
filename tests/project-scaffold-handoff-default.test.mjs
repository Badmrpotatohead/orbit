import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  isGeneratedStubHandoffDefault,
  getMissingScaffoldFiles,
  getScaffoldFileEntries,
  renderHandoffDefaultTemplate,
  repairStubHandoffDefault,
  renderScaffoldPreviewFiles,
  scaffoldHandoffDefault,
  scaffoldProject,
} from '../src/project-scaffold.js';
import { readHandoffDefault, updateCategorizedHandoff } from '../src/handoff.js';

function makeRoot(prefix = 'orbit-scaffold-handoff-') {
  const base = join(process.cwd(), '.tmp-tests');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

function cleanup(root) {
  rmSync(root, { recursive: true, force: true });
  try {
    const base = join(process.cwd(), '.tmp-tests');
    if (existsSync(base)) rmSync(base, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup only.
  }
}

function makeConfig(root, slug = 'sample-app', name = 'Sample App') {
  return {
    projects: {
      [slug]: {
        path: root,
        display_name: name,
        context_dir: 'context',
        completion_log: 'COMPLETION_LOG.md',
        handoffDefaultMode: 'override',
      },
    },
  };
}

function loadGeneratedSurfaces(surfacesPath) {
  const module = { exports: {} };
  const script = new vm.Script(readFileSync(surfacesPath, 'utf8'), { filename: surfacesPath });
  script.runInNewContext({ module, exports: module.exports });
  return module.exports;
}

function assertRefLike(value) {
  assert.equal(typeof value, 'string');
  assert.match(value, /^(vault|env):[A-Za-z0-9_./:@-]+$/);
}

function assertSweep80AuthSchemaAccepted(target) {
  const strategies = new Set(['realLogin', 'previewBypass', 'publicOnly', 'needsAuthDecision']);
  const environments = new Set(['main', 'prod', 'production', 'preview', 'dev', 'development', 'test', 'local']);

  assert.equal(typeof target.auth, 'object');
  assert.equal(strategies.has(target.auth.strategy), true);
  assert.equal(environments.has(target.auth.environment), true);
}

test('new project scaffold writes an auth-aware Sweep surfaces seam', async () => {
  const root = makeRoot();
  try {
    const result = await scaffoldProject(root, 'Sample App', 'sample-app', { mode: 'repair' });
    const surfacesPath = join(root, '.sweep', 'surfaces.js');
    const content = readFileSync(surfacesPath, 'utf8');
    const generated = loadGeneratedSurfaces(surfacesPath);

    assert.ok(result.filesWritten.includes('.sweep/surfaces.js'));
    assert.equal(generated.TARGET.id, 'sample-app');
    assert.equal(generated.TARGET.sweepEnabled, true);
    assert.equal(Array.isArray(generated.SURFACES), true);
    assert.equal(generated.SURFACES.length, 0);
    assert.equal(generated.TARGET.auth.strategy, 'needsAuthDecision');
    assert.equal(generated.TARGET.auth.environment, 'local');
    assertSweep80AuthSchemaAccepted(generated.TARGET);

    assert.match(content, /auth:\s*{/);
    assert.match(content, /strategy: "needsAuthDecision"/);
    assert.match(content, /strategy: "realLogin"/);
    assert.match(content, /strategy: "previewBypass"/);
    assert.match(content, /forbiddenOn: \["main", "prod", "production"\]/);
    assert.match(content, /strategy: "publicOnly"/);
    assert.match(content, /realLogin is required for main\/prod\/production runs/);
    assert.match(content, /previewBypass is allowed only in preview\/dev\/development\/test\/local/);
  } finally {
    cleanup(root);
  }
});

test('generated Sweep auth scaffold keeps bypass and credentials inactive', async () => {
  const root = makeRoot();
  try {
    await scaffoldProject(root, 'Sample App', 'sample-app', { mode: 'repair' });
    const surfacesPath = join(root, '.sweep', 'surfaces.js');
    const content = readFileSync(surfacesPath, 'utf8');
    const generated = loadGeneratedSurfaces(surfacesPath);
    const activeAuth = generated.TARGET.auth;
    const activeText = JSON.stringify(activeAuth);

    assert.equal(activeAuth.strategy, 'needsAuthDecision');
    assert.equal(activeAuth.credentialsRef, undefined);
    assert.equal(activeAuth.fixtures, undefined);
    assert.equal(activeAuth.header, undefined);
    assert.equal(activeAuth.session, undefined);
    assert.equal(activeAuth.sessionInjection, undefined);
    assert.equal(activeAuth.envFlag, undefined);
    assert.equal(activeAuth.ALLOW_TEST_AUTH, undefined);
    assert.equal(activeAuth.uid, undefined);
    assert.equal(activeAuth.uidRef, undefined);
    assert.doesNotMatch(activeText, /previewBypass|x-test-uid|ALLOW_TEST_AUTH|impersonat|bypass/i);

    assert.match(content, /\/\/ header: "x-test-uid"/);
    assert.match(content, /\/\/ - never enable ALLOW_TEST_AUTH, x-test-uid, session injection/);
    assert.doesNotMatch(content, /^\s*(?:header|session|sessionInjection|envFlag|ALLOW_TEST_AUTH|uid|uidRef):/m);
    assert.doesNotMatch(content, /^\s*(?:password|token|secret|apiKey|apikey):/mi);
    assert.doesNotMatch(content, /password:\s*["'][^"']+["']/i);
    assert.doesNotMatch(content, /token:\s*["'][^"']+["']/i);
    assert.doesNotMatch(content, /secret:\s*["'][^"']+["']/i);
    assert.match(content, /\/\/ credentialsRef: "vault:sweep\/sample-app\/free-student"/);
    assert.match(content, /\/\/     uidRef: "vault:sweep\/sample-app\/paid-student-uid"/);
    assertRefLike('vault:sweep/sample-app/free-student');
    assertRefLike('vault:sweep/sample-app/paid-student-uid');
  } finally {
    cleanup(root);
  }
});

test('scaffold preview uses the same auth-aware Sweep surfaces seam', () => {
  const files = renderScaffoldPreviewFiles('Sample App', 'sample-app', 'C:\\Projects\\Sample App');
  const surfaces = files.find((file) => file.path === '.sweep/surfaces.js');

  assert.ok(surfaces);
  assert.match(surfaces.content, /strategy: "needsAuthDecision"/);
  assert.match(surfaces.content, /environment: "local"/);
  assert.match(surfaces.content, /strategy: "realLogin"/);
  assert.match(surfaces.content, /strategy: "previewBypass"/);
  assert.match(surfaces.content, /forbiddenOn: \["main", "prod", "production"\]/);
});

test('new project scaffold preserves an existing Sweep surfaces seam', async () => {
  const root = makeRoot();
  try {
    const sweepDir = join(root, '.sweep');
    mkdirSync(sweepDir, { recursive: true });
    const custom = [
      'module.exports = {',
      '  TARGET: { id: "sample-app", sweepEnabled: true, adapter: "custom" },',
      '  SURFACES: [{ id: "home" }]',
      '};',
      '',
    ].join('\n');
    writeFileSync(join(sweepDir, 'surfaces.js'), custom, 'utf8');

    const result = await scaffoldProject(root, 'Sample App', 'sample-app', { mode: 'repair' });

    assert.equal(result.filesWritten.includes('.sweep/surfaces.js'), false);
    assert.equal(readFileSync(join(sweepDir, 'surfaces.js'), 'utf8'), custom);
  } finally {
    cleanup(root);
  }
});

test('new project scaffold omits a project handoff default and its manifest entry', async () => {
  const root = makeRoot();
  try {
    const result = await scaffoldProject(root, 'Sample App', 'sample-app', { mode: 'repair' });
    const handoffPath = join(root, 'context', 'handoff-default.md');

    assert.equal(result.filesWritten.includes('context/handoff-default.md'), false);
    assert.equal(existsSync(handoffPath), false);
    assert.equal(getScaffoldFileEntries('sample-app').some((entry) => entry.path === 'context/handoff-default.md'), false);
    assert.equal(getMissingScaffoldFiles(root, 'sample-app').includes('context/handoff-default.md'), false);
    assert.equal(renderScaffoldPreviewFiles('Sample App', 'sample-app', root).some((file) => file.path === 'context/handoff-default.md'), false);
  } finally {
    cleanup(root);
  }
});

test('explicit override creation renders the canonical project template', () => {
  const root = makeRoot();
  try {
    const written = scaffoldHandoffDefault(root, 'Sample App', 'sample-app');
    const handoffPath = join(root, 'context', 'handoff-default.md');
    const content = readFileSync(handoffPath, 'utf8');

    assert.deepEqual(written, ['context/handoff-default.md']);
    assert.match(content, /^# Sample App — Handoff Default/m);
    assert.match(content, /## MANDATORY FIRST ACTIONS/);
    assert.match(content, /## HANDOFF WRITE PROTOCOL/);
    assert.match(content, /## PROMPT FORMATTING CONVENTIONS/);
    assert.match(content, /## QUEUE WORKFLOW/);
    assert.match(content, /## SHIP STATUS - SOURCE OF TRUTH/);
    assert.match(content, /## PROJECT-SPECIFIC CONTEXT PLACEHOLDER/);
    assert.match(content, /## END-OF-FILE REMINDER - SCAN BEFORE SENDING/);
    assert.match(content, /project="sample-app"/);
    assert.match(content, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(content, /\{PROJECT_(?:NAME|SLUG|PATH)\}/);
    assert.doesNotMatch(content, /\{\{\s*project(?:Name|Slug|Path)\s*\}\}/);
    assert.equal(isGeneratedStubHandoffDefault(content), true);
  } finally {
    cleanup(root);
  }
});

test('inherit mode resolves the shared default without reading an existing local file', async () => {
  const root = makeRoot();
  try {
    await scaffoldProject(root, 'Sample App', 'sample-app', { mode: 'repair' });
    const contextDir = join(root, 'context');
    const localPath = join(contextDir, 'handoff-default.md');
    assert.equal(existsSync(localPath), false);

    const inheritedWithoutLocal = readHandoffDefault({
      path: root,
      context_dir: 'context',
      handoffDefaultMode: 'inherit',
    });
    const retiredLocal = '# Retired local handoff default\n\nThis must not be read.\n';
    writeFileSync(localPath, retiredLocal, 'utf8');

    const resolved = readHandoffDefault({
      path: root,
      context_dir: 'context',
      handoffDefaultMode: 'inherit',
    });
    const shared = readFileSync(new URL('../defaults/core/handoff-default.md', import.meta.url), 'utf8').trim();

    assert.equal(inheritedWithoutLocal.error, undefined);
    assert.equal(inheritedWithoutLocal.content, shared);
    assert.equal(resolved.error, undefined);
    assert.equal(resolved.source, 'defaults');
    assert.equal(resolved.content, shared);
    assert.notEqual(resolved.content, retiredLocal.trim());
  } finally {
    cleanup(root);
  }
});

test('canonical handoff default template does not leak private project assumptions', () => {
  const rendered = renderHandoffDefaultTemplate('Generic Project', 'generic-project', 'C:\\Projects\\Generic Project');

  assert.match(rendered, /Generic Project/);
  assert.match(rendered, /## PROJECT-SPECIFIC CONTEXT PLACEHOLDER/);
  assert.match(rendered, /## Session Start Protocol/);
  assert.doesNotMatch(rendered, /\b(?:Chris|BLC|HereForIt)\b/i);
  assert.doesNotMatch(rendered, /\bSivants\b/i);
});

test('scaffold and repair preserve customized handoff defaults', () => {
  const root = makeRoot();
  try {
    const contextDir = join(root, 'context');
    mkdirSync(contextDir, { recursive: true });
    const custom = '# Custom Handoff Default\n\nKeep my project-specific rules.\n';
    writeFileSync(join(contextDir, 'handoff-default.md'), custom, 'utf8');

    scaffoldHandoffDefault(root, 'Sample App', 'sample-app');
    const repair = repairStubHandoffDefault(root, 'Sample App', 'sample-app', 'override');

    assert.equal(repair.repaired, false);
    assert.equal(readFileSync(join(contextDir, 'handoff-default.md'), 'utf8'), custom);
  } finally {
    cleanup(root);
  }
});

test('repair helper is a no-op for inherit projects', () => {
  const root = makeRoot();
  try {
    const contextDir = join(root, 'context');
    mkdirSync(contextDir, { recursive: true });
    const stub = '# Stub\n\nKeep this file unread and untouched.\n';
    writeFileSync(join(contextDir, 'handoff-default.md'), stub, 'utf8');

    const repair = repairStubHandoffDefault(root, 'Sample App', 'sample-app', 'inherit');

    assert.equal(repair.repaired, false);
    assert.match(repair.reason, /inherits the shared handoff default/);
    assert.equal(readFileSync(join(contextDir, 'handoff-default.md'), 'utf8'), stub);
  } finally {
    cleanup(root);
  }
});

test('repair helper replaces only generated placeholder handoff defaults for override projects', () => {
  const root = makeRoot();
  try {
    const contextDir = join(root, 'context');
    mkdirSync(contextDir, { recursive: true });
    const stub = [
      '# Sample App — Standing Handoff Context',
      '',
      '> Auto-generated by Orbit scaffold. Replace this section with project-specific',
      '> context: what the project is, key architecture notes, known constraints,',
      '',
      '## Session Start Protocol',
      '',
      '_Update the section above with real project context. Keep it concise._',
      '_The content here is embedded at the top of every handoff file for this project._',
      '',
    ].join('\n');
    writeFileSync(join(contextDir, 'handoff-default.md'), stub, 'utf8');

    assert.equal(isGeneratedStubHandoffDefault(stub), true);
    const repair = repairStubHandoffDefault(root, 'Sample App', 'sample-app', 'override');
    const content = readFileSync(join(contextDir, 'handoff-default.md'), 'utf8');

    assert.equal(repair.repaired, true);
    assert.match(content, /## MANDATORY FIRST ACTIONS/);
    assert.match(content, /## SHIP STATUS - SOURCE OF TRUTH/);
    assert.match(content, /## PROJECT-SPECIFIC CONTEXT PLACEHOLDER/);
    assert.equal(isGeneratedStubHandoffDefault(content), true);
  } finally {
    cleanup(root);
  }
});

test('orbit_handoff embeds current project handoff default at write time', () => {
  const root = makeRoot();
  try {
    const contextDir = join(root, 'context');
    mkdirSync(contextDir, { recursive: true });
    writeFileSync(join(contextDir, 'handoff-default.md'), '# Sample App — Handoff Default\n\nDEFAULT v1\n', 'utf8');

    const config = makeConfig(root);
    const result = updateCategorizedHandoff('sample-app', 'general', 'Current session summary.', config);
    assert.equal(result.error, undefined);

    const handoff = readFileSync(join(contextDir, 'handoffs', 'general.md'), 'utf8');
    assert.match(handoff, /^# Sample App — Handoff Default/m);
    assert.match(handoff, /DEFAULT v1/);
    assert.match(handoff, /Current session summary\./);
  } finally {
    cleanup(root);
  }
});

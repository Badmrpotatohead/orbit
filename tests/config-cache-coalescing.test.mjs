import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const scratchRoot = join(process.cwd(), '.orbit', 'tmp');

async function runElectronConfigProbe(configDir) {
  const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
  const configUrl = new URL('../src/config.js', import.meta.url).href;
  const source = `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { performance } from 'node:perf_hooks';
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const configModule = await import(${JSON.stringify(configUrl)});
    configModule.loadConfig();
    configModule.resetConfigCacheForTests();

    const first = configModule.loadConfig();
    const firstPeek = configModule.peekConfig();
    const baseline = configModule.getConfigCacheDiagnostics();
    const originalParse = JSON.parse;
    let parseCalls = 0;
    JSON.parse = (...args) => {
      parseCalls += 1;
      return originalParse(...args);
    };
    const startedAt = performance.now();
    const hits = [];
    for (let index = 0; index < 100; index += 1) hits.push(configModule.peekConfig());
    const repeatedLoadMs = performance.now() - startedAt;
    const parseCallsOnHits = parseCalls;
    JSON.parse = originalParse;
    const repeated = configModule.getConfigCacheDiagnostics();
    const sharedIdentity = hits.every(value => value === firstPeek);
    const frozenSnapshot = Object.isFrozen(firstPeek)
      && Object.isFrozen(firstPeek.projects)
      && Object.isFrozen(firstPeek.settings);
    let rootMutationRejected = false;
    let nestedMutationRejected = false;
    try { firstPeek.cacheProbe = 'forbidden-root-mutation'; } catch { rootMutationRejected = true; }
    try { firstPeek.settings.queuePaused = 'forbidden-nested-mutation'; } catch { nestedMutationRejected = true; }

    const privateCopy = configModule.loadConfig();
    privateCopy.cacheProbe = 'caller-mutation';
    const afterCallerMutation = configModule.peekConfig();

    const internal = configModule.loadConfig();
    internal.cacheProbe = 'internal-save';
    configModule.saveConfig(internal);
    internal.cacheProbe = 'post-save-caller-mutation';
    const afterSave = configModule.getConfigCacheDiagnostics();
    const immediateInternal = configModule.peekConfig();
    const afterImmediateInternal = configModule.getConfigCacheDiagnostics();

    const path = configModule.getConfigPath();
    const external = JSON.parse(readFileSync(path, 'utf8'));
    external.cacheProbe = 'external-watch';
    writeFileSync(path, JSON.stringify(external, null, 2), 'utf8');
    const externalStartedAt = performance.now();
    let observedExternal = null;
    while (performance.now() - externalStartedAt < 2_000) {
      await new Promise(resolve => setTimeout(resolve, 20));
      observedExternal = configModule.peekConfig();
      if (observedExternal.cacheProbe === 'external-watch') break;
    }
    const externalDetectionMs = performance.now() - externalStartedAt;

    const explicit = JSON.parse(readFileSync(path, 'utf8'));
    explicit.cacheProbe = 'external-explicit';
    writeFileSync(path, JSON.stringify(explicit, null, 2), 'utf8');
    configModule.invalidateConfigCache({ source: 'test-external-writer' });
    const immediateExplicit = configModule.peekConfig();
    const finalDiagnostics = configModule.getConfigCacheDiagnostics();
    configModule.resetConfigCacheForTests();
    process.stdout.write(JSON.stringify({
      firstPort: first.port,
      baseline,
      repeated,
      repeatedLoadMs,
      parseCallsOnHits,
      sharedIdentity,
      frozenSnapshot,
      rootMutationRejected,
      nestedMutationRejected,
      afterCallerMutation: afterCallerMutation.cacheProbe || null,
      afterSave,
      afterImmediateInternal,
      immediateInternal: immediateInternal.cacheProbe || null,
      observedExternal: observedExternal?.cacheProbe || null,
      externalDetectionMs,
      immediateExplicit: immediateExplicit.cacheProbe || null,
      finalDiagnostics,
    }));
  `;
  const execution = await execFileAsync(electronNode, ['--input-type=module', '--eval', source], {
    cwd: process.cwd(),
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 4 * 1024 * 1024,
  });
  const stdout = typeof execution === 'string' || Buffer.isBuffer(execution)
    ? execution
    : execution.stdout;
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

test('config cache coalesces stats while preserving private copies and external freshness', async () => {
  await mkdir(scratchRoot, { recursive: true });
  const configDir = await mkdtemp(join(scratchRoot, 'config-cache-coalescing-'));
  await writeFile(join(configDir, 'config.json'), JSON.stringify({
    port: 4853,
    projectsRoot: join(configDir, 'projects'),
    projects: {},
  }, null, 2), 'utf8');
  try {
    const result = await runElectronConfigProbe(configDir);
    assert.equal(result.firstPort, 4853);
    assert.equal(result.repeated.statChecks - result.baseline.statChecks, 0, 'cache hits must not stat config.json');
    assert.equal(result.repeated.diskReads - result.baseline.diskReads, 0, 'cache hits must not reread config.json');
    assert.ok(result.repeated.cacheHits - result.baseline.cacheHits >= 100);
    assert.equal(result.parseCallsOnHits, 0, 'cache hits must not JSON.parse the config');
    assert.equal(result.sharedIdentity, true, 'cache hits must return the shared parsed object');
    assert.equal(result.frozenSnapshot, true, 'the shared snapshot must be deeply frozen');
    assert.equal(result.rootMutationRejected, true, 'root mutation must throw in module strict mode');
    assert.equal(result.nestedMutationRejected, true, 'nested mutation must throw in module strict mode');
    assert.equal(result.afterCallerMutation, null, 'loadConfig private mutations must not leak into the shared snapshot');
    assert.equal(result.immediateInternal, 'internal-save');
    assert.equal(result.afterImmediateInternal.statChecks, result.afterSave.statChecks, 'an internal save must refresh the cache synchronously');
    assert.equal(result.afterImmediateInternal.diskReads, result.afterSave.diskReads, 'an internal save must not force a reread');
    assert.equal(result.observedExternal, 'external-watch');
    assert.ok(result.externalDetectionMs < 1_000, `external write detection took ${result.externalDetectionMs}ms`);
    assert.equal(result.immediateExplicit, 'external-explicit', 'explicit invalidation must be immediately correct');
    assert.ok(result.finalDiagnostics.watcherInvalidations > 0);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

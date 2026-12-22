// Prompt #7513 — production mobile bundle must boot in a real browser.
//
// The served PWA crashed before React mounted with
// `ReferenceError: require is not defined` while evaluating the bundled
// pipeline-store.js. A green `vite build` is not evidence the browser can run
// the output.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  assertHealthyOrbitMount,
  buildOrbitMobile,
  mobileDist,
  probeProductionPwa,
  readProductionJsAssets,
  repoRoot,
  scanJsForNodeOnlyGlobals,
  serveMobileDist,
} from './helpers/pwa-production-bundle.mjs';

const require = createRequire(import.meta.url);

function shippedRow() {
  return {
    id: 227,
    queueRowId: 227,
    project: 'orbit',
    status: 'failed',
    section: 'history',
    verdict: 'shipped',
    verdict_rank: 45,
    verdictRank: 45,
    verdict_source_canonical: 'git_truth_reconciler',
    verdictEvidence: {
      source: 'git_truth_reconciler',
      evidence: {
        integratedCommitHash: 'b'.repeat(40),
        publish: { state: 'SHIPPED', upstream: { containsCommit: true } },
      },
    },
  };
}

test('#7513 shared pipeline modules do not emit a bare require() for the verdict reader', () => {
  const store = readFileSync(join(repoRoot, 'src/modules/pipeline-store.js'), 'utf8');
  const policy = readFileSync(join(repoRoot, 'src/modules/pipeline-action-policy.cjs'), 'utf8');
  const ordering = readFileSync(join(repoRoot, 'orbit-mobile/src/components/mobile/pipelineOrdering.js'), 'utf8');
  const approval = readFileSync(join(repoRoot, 'orbit-mobile/src/components/mobile/pipelineApprovalState.js'), 'utf8');

  assert.doesNotMatch(store, /(?:^|[^.\w$])require\s*\(\s*['"]/);
  assert.doesNotMatch(policy, /(?:^|[^.\w$])require\s*\(\s*['"]/);
  assert.match(store, /module\.require\('\.\.\/completion-verdict-reader\.cjs'\)/);
  assert.match(policy, /module\.require\('\.\.\/completion-verdict-reader\.cjs'\)/);

  const readerImport = "import '../../../../src/completion-verdict-reader.cjs';";
  assert.ok(ordering.indexOf(readerImport) < ordering.indexOf("import '../../../../src/modules/pipeline-store.js';"));
  assert.ok(approval.indexOf(readerImport) < approval.indexOf("import pipelineActionPolicy from '../../../../src/modules/pipeline-action-policy.cjs';"));
});

test('#7513 Node/CommonJS pipeline-store still loads completion-verdict authority', () => {
  const policy = require(join(repoRoot, 'src/modules/pipeline-action-policy.cjs'));
  const context = vm.createContext({
    console,
    module: { exports: {}, require: (id) => require(join(repoRoot, 'src', id.replace(/^\.\.\//, ''))) },
  });
  context.globalThis = context;
  vm.runInContext(readFileSync(join(repoRoot, 'src/modules/pipeline-item-contract.js'), 'utf8'), context);
  vm.runInContext(readFileSync(join(repoRoot, 'src/modules/pipeline-store.js'), 'utf8'), context);
  const store = context.OrbitPipelineStore;
  const row = shippedRow();
  assert.equal(typeof store.derivePresentation, 'function');
  assert.equal(store.derivePresentation(row).badge.label, 'Shipped');
  assert.equal(policy.completionOutcome(row).verdict, 'shipped');
  assert.equal(policy.evaluatePipelineAction('requeue', row).allowed, false);
});

test('#7513 committed production JS has no unresolved require() path', () => {
  for (const asset of readProductionJsAssets(mobileDist)) {
    const hits = scanJsForNodeOnlyGlobals(asset.source);
    assert.deepEqual(hits, [], `${asset.name} still contains Node-only globals: ${hits.join(', ')}`);
    assert.doesNotMatch(asset.source, /completion-verdict-reader\.cjs/);
  }
});

test('#7513 production build boots in headless Chromium and mounts Orbit UI', { timeout: 180_000 }, async (t) => {
  const outDir = mkdtempSync(join(tmpdir(), 'orbit-mobile-startup-build-'));
  let hosted;
  try {
    await buildOrbitMobile(outDir);
    for (const asset of readProductionJsAssets(outDir)) {
      const hits = scanJsForNodeOnlyGlobals(asset.source);
      assert.deepEqual(hits, [], `built ${asset.name} contains Node-only globals: ${hits.join(', ')}`);
    }
    hosted = await serveMobileDist(outDir);
    let result;
    try {
      result = await probeProductionPwa({ url: hosted.url, timeoutMs: 15000 });
    } catch (error) {
      if (error?.code === 'ORBIT_BROWSER_RETRY_LIMIT') {
        t.skip('managed headless browser attempt budget already used in this run');
        return;
      }
      throw error;
    }
    const { snapshot } = assertHealthyOrbitMount(result, 'production-build-startup');
    assert.equal(snapshot.recovery, null);
    assert.match(snapshot.text, /Orbit/i);
  } finally {
    if (hosted) await hosted.close();
    rmSync(outDir, { recursive: true, force: true });
  }
});

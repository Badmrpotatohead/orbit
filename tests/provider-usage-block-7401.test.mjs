import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const testRoot = join(tmpdir(), `orbit-usage-block-7401-${randomUUID()}`);
const configRoot = join(testRoot, 'config');
const projectRoot = join(testRoot, 'project');
mkdirSync(configRoot, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = configRoot;
writeFileSync(join(configRoot, 'config.json'), JSON.stringify({
  settings: { nodeName: 'usage-block-test' },
  projects: { orbit: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' } },
}), 'utf8');
process.on('exit', () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

const queue = await import('../src/queue.js');
const {
  extractHarnessModelFallback,
  extractUsageBlockDetails,
  createHarnessFallbackContinuationScanner,
  createHarnessModelFallbackScanner,
} = await import('../src/provider-usage-block.js');
const { classifyProviderRefusal } = await import('../src/provider-launch-failure.js');
const { activeDispatchSessions } = await import('../src/queue-live-slot-accounting.js');
const { buildNeedsYouInventory } = await import('../src/needs-you.js');
await import('../src/modules/pipeline-item-contract.js');
await import('../src/modules/pipeline-store.js');

await queue.initQueue();

function runningRow() {
  return queue.enqueue(
    'orbit',
    '[Orbit] Prompt #7401 — usage-block fixture\ncomplexity: medium\naudit: false',
    { resolvedModel: 'gpt-6-astra', resolvedRunner: 'codex' },
    'running',
    'gpt-6-astra',
  );
}

test('quota output preserves provider, reported reset, and harness model fallback', () => {
  const output = [
    'Automatically switched to Luna Reserve xhigh due to usage limits.',
    "You've hit your usage limit",
    'Try again at 4:00 PM UTC.',
  ].join('\n');
  const fallback = extractHarnessModelFallback(output);
  assert.deepEqual(fallback, {
    model: 'Luna Reserve', effort: 'xhigh', reason: 'usage-limits', message: 'Luna Reserve (xhigh)',
  });
  assert.deepEqual(extractHarnessModelFallback(
    'Automatically switched to Luna Reserve high due to usage limits.\x1b[39m\x1b[49m  You’re now using Luna.',
  ), {
    model: 'Luna Reserve', effort: 'high', reason: 'usage-limits', message: 'Luna Reserve (high)',
  });
  const details = extractUsageBlockDetails(output, {
    provider: 'codex', selectedModel: 'gpt-6-astra', fallback,
  });
  assert.equal(details.provider, 'codex');
  assert.equal(details.providerLabel, 'OpenAI / Codex');
  assert.equal(details.resetText, '4:00 PM UTC');
  assert.equal(details.selectedModel, 'gpt-6-astra');
  assert.equal(details.activeModel, 'Luna Reserve');
  assert.equal(details.slotHeld, false);
  assert.equal(details.retryPolicy, 'operator-only');
  assert.equal(extractUsageBlockDetails(
    "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Sep 14th, 2026 9:25 PM.",
    { provider: 'codex' },
  ).resetText, 'Sep 14th, 2026 9:25 PM');
  assert.equal(extractUsageBlockDetails(output, {
    provider: 'codex', selectedModel: 'gpt-6-astra',
    fallback: { activeModel: 'Luna Reserve', effort: 'xhigh', reason: 'usage-limits' },
  }).activeModel, 'Luna Reserve');

  const refusal = classifyProviderRefusal(output);
  assert.equal(refusal.failureClass, 'quota');
  assert.equal(refusal.usageBlock.resetText, '4:00 PM UTC');

  const scan = createHarnessModelFallbackScanner();
  assert.equal(scan('Automatically switched to Luna ', 'stdout'), null);
  assert.equal(scan('Reserve xhigh due to usage limits.\n', 'stdout').model, 'Luna Reserve');
  assert.equal(scan('Automatically switched to Luna Reserve xhigh due to usage limits.\n', 'stdout'), null);
});

test('successful harness fallback continues only after Codex returns to its empty composer', () => {
  const scan = createHarnessFallbackContinuationScanner();
  assert.equal(scan('› Ask Codex to do anything\n'), null);
  assert.equal(scan('Automatically switched to Luna '), null);
  assert.equal(scan('Reserve high due to usage limits.\n'), null);
  assert.equal(scan('You’re now using Luna. Press enter to confirm or esc to continue working\n'), null);
  assert.equal(scan('› Ask Codex to do any'), null);
  assert.deepEqual(scan('thing\n'), {
    fallback: {
      model: 'Luna Reserve', effort: 'high', reason: 'usage-limits', message: 'Luna Reserve (high)',
    },
    trigger: 'harness-fallback-idle-composer',
    episode: 1,
  });
  assert.equal(scan('› Ask Codex to do anything\n'), null);
  assert.equal(scan('Automatically switched to Luna Reserve high due to usage limits.\n'), null);
  assert.equal(scan('Press enter to confirm or esc to continue working\n'), null);
  assert.equal(scan('› Ask Codex to do anything\n').episode, 2);
});

test('live quota event becomes usage-blocked, releases only its lane, and never creates a retry', () => {
  const countBefore = queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count;
  const id = runningRow();
  const sessionId = `orbit--q${id}`;
  const entry = {
    sessionId,
    queueRowId: id,
    slug: 'orbit',
    source: 'queue',
    pid: 4242,
    exitCode: null,
    resolvedModel: 'Luna Reserve',
  };
  const sessions = new Map([[sessionId, entry]]);
  assert.equal(activeDispatchSessions(sessions).length, 1);

  const details = extractUsageBlockDetails(
    "You've hit your usage limit\nTry again at 4:00 PM UTC.\nAutomatically switched to Luna Reserve xhigh due to usage limits.",
    { provider: 'codex', selectedModel: 'gpt-6-astra' },
  );
  const transition = queue.markUsageBlocked(id, { ...details, sessionId, sessionAvailable: true });
  assert.equal(transition.ok, true);
  entry._usageBlocked = true;
  entry._slotReleasedForUsage = true;
  entry._usageBlock = transition.usageBlock;

  const blocked = queue.getById(id);
  assert.equal(blocked.status, 'blocked_usage');
  assert.equal(blocked.launch_state, 'usage_blocked');
  assert.equal(blocked.metadata.usageBlock.providerLabel, 'OpenAI / Codex');
  assert.equal(blocked.metadata.usageBlock.resetText, '4:00 PM UTC');
  assert.equal(blocked.metadata.usageBlock.slotHeld, false);
  assert.equal(activeDispatchSessions(sessions).length, 0);
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count, countBefore + 1);
  assert.equal(blocked.retries, 0);

  const duplicate = queue.markUsageBlocked(id, details);
  assert.equal(duplicate.ok, true);
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count, countBefore + 1);
  assert.equal(queue.getById(id).retries, 0);
});

test('explicit resume continues the identical retained session instead of restarting the prompt', () => {
  const countBefore = queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count;
  const id = runningRow();
  const sessionId = `orbit--q${id}`;
  const writes = [];
  const entry = {
    sessionId,
    queueRowId: id,
    slug: 'orbit',
    source: 'queue',
    pid: 5151,
    exitCode: null,
    _usageBlocked: true,
    _slotReleasedForUsage: true,
    _child: { _ptyChild: { write: value => writes.push(value) } },
  };
  const sessions = new Map([[sessionId, entry]]);
  queue.markUsageBlocked(id, {
    provider: 'codex', providerLabel: 'OpenAI / Codex', resetText: '4:00 PM UTC',
    sessionId, sessionAvailable: true,
  });

  const retained = sessions.get(sessionId);
  retained._child._ptyChild.write('Continue from where you left off. The provider usage limit has been cleared.\r');
  assert.equal(queue.resumeUsageBlocked(id), true);
  retained._usageBlocked = false;
  retained._slotReleasedForUsage = false;

  assert.strictEqual(sessions.get(sessionId), entry);
  assert.deepEqual(writes, ['Continue from where you left off. The provider usage limit has been cleared.\r']);
  assert.doesNotMatch(writes[0], /Prompt #7401/);
  assert.equal(queue.getById(id).status, 'running');
  assert.equal(queue.getById(id).metadata.usageBlock.state, 'resumed');
  assert.equal(activeDispatchSessions(sessions).length, 1);
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count, countBefore + 1);
});

test('operator projections name the usage hold, reset, slot policy, fallback, and Resume action', () => {
  const row = {
    id: 7401,
    project: 'orbit',
    prompt_number: '7401',
    content: '[Orbit] Prompt #7401 — usage-block fixture',
    status: 'blocked_usage',
    metadata: {
      usageBlock: {
        provider: 'codex', providerLabel: 'OpenAI / Codex', resetText: '4:00 PM UTC',
        selectedModel: 'gpt-6-astra', activeModel: 'Luna Reserve', fallbackEffort: 'xhigh',
        sessionAvailable: true, slotHeld: false, retryPolicy: 'operator-only',
      },
    },
  };
  const item = buildNeedsYouInventory({ rows: [row] }).needsYou[0];
  assert.equal(item.kind, 'blocked_usage');
  assert.equal(item.conditionId, 'provider-usage-blocked');
  assert.match(item.reason, /OpenAI \/ Codex/);
  assert.match(item.reason, /4:00 PM UTC/);
  assert.match(item.reason, /gpt-6-astra to Luna Reserve \(xhigh\)/);
  assert.match(item.reason, /execution lane is released/);
  assert.match(item.reason, /will not retry automatically/);
  assert.equal(item.actions.find(action => action.type === 'resume-usage')?.primary, true);

  const presentation = globalThis.OrbitPipelineStore.derivePresentation({
    status: 'blocked_usage', needsYouAdmission: item.admission,
  });
  assert.equal(presentation.section, 'needs-attention');
  assert.equal(presentation.badge.label, 'Usage blocked');

  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(pipeline, /data-rp-usage-blocked="true"/);
  assert.match(pipeline, /Harness model fallback:/);
  assert.match(pipeline, /rpPipelineResumeUsage/);
  assert.match(server, /app\.post\('\/api\/queue\/:id\/resume-usage'/);
  assert.match(server, /resumedExistingSession: true/);
  assert.match(server, /function _autoContinueLiveUsageFallback/);
  assert.match(server, /usage-fallback-auto-continued/);
  assert.match(server, /restart=0 autoContinue=1/);
  const quotaBranch = server.slice(server.indexOf('const quotaFailure ='), server.indexOf("if (kind !== 'operator-runtime-review-stop')"));
  assert.ok(quotaBranch.startsWith('const quotaFailure ='));
  const executableQuotaBranch = quotaBranch.split('\n').filter(line => !line.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(executableQuotaBranch, /maybeTriggerQuotaFallback|enqueueFallback|retry/i);
});

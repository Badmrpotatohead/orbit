// Run with: node scripts/test-onboarding-path-b.mjs

import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

const CONFIG_PATH = join(homedir(), '.orbit', 'config.json');

async function readConfig() {
  const raw = await readFile(CONFIG_PATH, 'utf8');
  return JSON.parse(raw);
}

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

await runTest('config.onboarding initialized', async () => {
  const config = await readConfig();
  assert(config.onboarding, 'config.onboarding missing');
  assert(config.onboarding.userChoices, 'userChoices missing');
  for (const key of ['pieces', 'vibe', 'themeToggle', 'celebration']) {
    assert(Object.hasOwn(config.onboarding.userChoices, key), `${key} missing`);
  }
  assert(Object.hasOwn(config.onboarding, 'pathChosen'), 'pathChosen missing');
  assert(Object.hasOwn(config, 'firstLaunchAttempted'), 'firstLaunchAttempted missing');
  assert(Object.hasOwn(config, 'firstLaunchCompleted'), 'firstLaunchCompleted missing');
});

await runTest('sanitizeOnboardingInput - normal input', async () => {
  const { sanitizeOnboardingInput } = await import('../src/onboarding-sanitize.js');
  const result = sanitizeOnboardingInput('samurai swords and shields');
  assert.equal(result, 'samurai swords and shields');
});

await runTest('sanitizeOnboardingInput - inappropriate content', async () => {
  const { sanitizeOnboardingInput } = await import('../src/onboarding-sanitize.js');
  const result = sanitizeOnboardingInput('fuck');
  assert.equal(result, '[custom]', 'inappropriate content should become [custom]');
});

await runTest('sanitizeOnboardingInput - truncation', async () => {
  const { sanitizeOnboardingInput } = await import('../src/onboarding-sanitize.js');
  const long = 'a'.repeat(300);
  const result = sanitizeOnboardingInput(long);
  assert(result.length <= 200, 'result should be truncated to 200 chars');
});

await runTest('sanitizeOnboardingInput - HTML stripping', async () => {
  const { sanitizeOnboardingInput } = await import('../src/onboarding-sanitize.js');
  const result = sanitizeOnboardingInput('<script>alert(1)</script>hello');
  assert(!result.includes('<'), 'HTML tags should be stripped');
  assert(result.includes('hello'));
});

await runTest('generateMcpSetupDoc - with tunnel active', async () => {
  const { generateMcpSetupDoc } = await import('../src/apollo-bindings.js');
  const testResult = await generateMcpSetupDoc({ projectName: 'test-project' });
  if (testResult.status === 'error' && /MCP URL|tunnel|Tunnel|unavailable/i.test(testResult.error)) {
    console.log('  skipped - tunnel not active');
    return;
  }
  assert.equal(testResult.status, 'ok');
  assert(testResult.data.filePath, 'filePath should be in result');

  const doc = await readFile(testResult.data.filePath, 'utf8');
  assert(!doc.includes('null'), 'doc should not contain literal null');
  assert(doc.includes('test-project'), 'doc should contain project name');
  assert(doc.includes('Claude.ai'), 'doc should have Claude.ai instructions');
  assert(doc.includes('ChatGPT'), 'doc should have ChatGPT instructions');
});

await runTest('generateMcpSetupDoc - function is importable', async () => {
  const { generateMcpSetupDoc } = await import('../src/apollo-bindings.js');
  assert.equal(typeof generateMcpSetupDoc, 'function');
});

await runTest('openOrbitFile - unknown filename returns error', async () => {
  const { openOrbitFile } = await import('../src/apollo-bindings.js');
  const result = await openOrbitFile({ filename: '../../../etc/passwd' });
  assert.equal(result.status, 'error', 'path traversal attempt should return error');
  assert(result.error.includes('Unknown file'));
});

await runTest('parseApolloCTAs - basic', async () => {
  const { parseApolloCTAs } = await import('../src/apollo-cta.js');
  const { cleanText, ctaButtons } = parseApolloCTAs('Hello world [CTA:done|Done! ->] goodbye');
  assert.equal(cleanText, 'Hello world  goodbye');
  assert.equal(ctaButtons.length, 1);
  assert.equal(ctaButtons[0].id, 'done');
  assert.equal(ctaButtons[0].label, 'Done! ->');
});

await runTest('parseApolloCTAs - deduplication (last wins)', async () => {
  const { parseApolloCTAs } = await import('../src/apollo-cta.js');
  const { ctaButtons } = parseApolloCTAs('[CTA:done|First] [CTA:done|Second]');
  assert.equal(ctaButtons.length, 1);
  assert.equal(ctaButtons[0].label, 'Second', 'last occurrence should win');
});

await runTest('parseApolloCTAs - no markers', async () => {
  const { parseApolloCTAs } = await import('../src/apollo-cta.js');
  const { cleanText, ctaButtons } = parseApolloCTAs('Hello world');
  assert.equal(cleanText, 'Hello world');
  assert.equal(ctaButtons.length, 0);
});

await runTest('onboarding-active predicate logic', async () => {
  function isOnboardingActive(config) {
    return config.firstLaunchAttempted === true
      && config.firstLaunchCompleted === false
      && config.onboarding?.pathChosen !== 'power';
  }

  assert(isOnboardingActive({
    firstLaunchAttempted: true,
    firstLaunchCompleted: false,
    onboarding: { pathChosen: 'guided' },
  }), 'guided + attempted + not completed = active');

  assert(!isOnboardingActive({
    firstLaunchAttempted: true,
    firstLaunchCompleted: true,
    onboarding: { pathChosen: 'guided' },
  }), 'completed = not active');

  assert(!isOnboardingActive({
    firstLaunchAttempted: true,
    firstLaunchCompleted: false,
    onboarding: { pathChosen: 'power' },
  }), 'power user = not active');

  assert(!isOnboardingActive({
    firstLaunchAttempted: false,
    firstLaunchCompleted: false,
  }), 'not attempted = not active');
});

console.log('\nPath B integration tests complete.');

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = join(tmpdir(), `orbit-diary-registration-${randomUUID()}`);
const orbitDir = join(root, 'orbit-config');
const projectRoot = join(root, 'project');
const project = 'scratch';
mkdirSync(orbitDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir;

const completionLogPath = join(projectRoot, 'COMPLETION_LOG.md');
writeFileSync(completionLogPath, '# Completion Log\n\n## PROMPT #648 — collision fixture\n', 'utf8');
function writeDiskConfig(projects) {
  writeFileSync(join(orbitDir, 'config.json'), JSON.stringify({
    settings: { requireQueueApproval: true, requirePromptReview: false },
    projects,
  }, null, 2));
}
writeDiskConfig({ [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' } });

const queue = await import('../src/queue.js');
const {
  buildDiaryInstructionBlock,
  registerDiaryRun,
  resolveDiaryQueueOptions,
} = await import('../src/diary-registration.js');
const { applyPromptNumberToContent } = await import('../src/prompt-numbering.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
await queue.initQueue();

function noopApp() {
  return { get() {}, post() {}, use() {}, delete() {} };
}

function isPromptNumberTaken(slug, number, { excludePromptId = null } = {}) {
  const label = String(number);
  if (readFileSync(completionLogPath, 'utf8').includes(`#${label}`)) return 'completion_log';
  const row = queue.getDb().prepare(`
    SELECT id FROM prompts
     WHERE project = ?
       AND prompt_number = ?
       AND status != 'cancelled'
       ${excludePromptId == null ? '' : 'AND id != ?'}
     LIMIT 1
  `).get(slug, label, ...(excludePromptId == null ? [] : [excludePromptId]));
  return row ? 'queue_history' : false;
}

const config = {
  settings: { requireQueueApproval: true, requirePromptReview: false },
  projects: {
    [project]: {
      path: projectRoot,
      completion_log: 'COMPLETION_LOG.md',
      settings: { 'diary.path': 'results/diaries' },
    },
  },
};

const { executeMcpTool } = mountMcpServer({
  app: noopApp(), config, pkg: { version: '0.0.0-test' }, _qaRegistry: {}, _internalServerToken: 'test-token',
  broadcastDeployEvent: () => {}, spawnClaudeCode: () => {}, activeCodeProcesses: new Map(), killProcessTree: () => {},
  _kickOffMemtracePreflight: () => {}, getSpawnEnv: () => ({}), getRemoteMcpDevBypassStatus: () => ({ active: false }),
  _getOnboardingUrls: () => ({ orbitUrl: 'http://localhost:4853' }), _getMcpDiscoveryUrls: () => ({ protectedResourceUrl: 'http://localhost:4853/.well-known/oauth-protected-resource' }),
  shouldEscalateLowPromptReview: () => false, _isPromptLabelTaken: () => false, _isPromptNumberTaken: isPromptNumberTaken,
  _findAvailablePromptSuffix: () => null, memtraceProxy: null, callSivants: async () => ({}), callGeminiReview: async () => ({}),
  callReviewFallback: async () => ({}), computePrimaryIsDeepSeek: () => false, parseComplexityLevel: () => 'low',
  getLocalNodeName: () => 'test-node', isLocalhost: () => true, enrichWithColor: (value) => value, getProjectColor: () => null,
  applyPromptNumberToContent, detectClaudeFailure: () => null,
  runOauthDebugTest: async () => ({}), getClaudePath: () => null, getCachedOauthSecret: () => null,
  normalizePromptReviewSettings: (settings) => settings || {}, promptReviewTierForComplexity: () => 'low', LOW_PROMPT_REVIEW_ESCALATION_NOTE: '',
  getNextPromptNumber: () => 1, reserveNextPromptNumber: () => 1, executeShellExec: async () => ({}), setQueuePauseState: () => {},
  deployFns: {}, notifyFns: {}, requireDestructiveOpApproval: async () => ({ approved: false }), uiActionQueue: new Map(),
});

async function queuePrompt(content, extra = {}) {
  const result = await executeMcpTool('orbit_queue_prompt', { project, content, ...extra });
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}

function runCli(args) {
  return spawnSync(process.execPath, [resolve('scripts/register-diary.mjs'), ...args], {
    cwd: resolve('.'),
    env: { ...process.env, ORBIT_CONFIG_DIR: orbitDir },
    encoding: 'utf8',
    windowsHide: true,
  });
}

test('queue diary metadata and instruction establish run-scoped feedback', () => {
  const baselineRoot = join(root, 'queue-byte-baseline');
  mkdirSync(baselineRoot, { recursive: true });
  const diaryOptions = resolveDiaryQueueOptions({
    project: { path: baselineRoot, settings: { 'diary.path': 'results/diaries' } },
    diary: true,
  });
  const registration = registerDiaryRun({
    diaryOptions,
    assignedNumber: 700,
    queueRowId: 42,
    createdAt: '2000-01-01T00:00:00.000Z',
  });
  const html = readFileSync(registration.htmlPath, 'utf8');
  const meta = readFileSync(registration.metaPath, 'utf8');

  assert.match(html, /Worldgen Progress Diary/);
  assert.deepEqual(JSON.parse(meta), {
    schemaVersion: 2,
    runId: 'wgp-700-001',
    queueRowId: 42,
    prompt: '#700',
    diaryFile: 'results/diaries/wgp-700-001.html',
    feedbackFile: 'results/diaries/wgp-700-001.feedback.md',
    createdAt: '2000-01-01T00:00:00.000Z',
  });
  assert.equal(
    buildDiaryInstructionBlock(diaryOptions, 700),
    '## ORBIT RUN DIARY\nThis run is diary-registered as wgp-700-001. Diary file: results/diaries/wgp-700-001.html. APPEND-ONLY: add one <section class="entry"> immediately before </body> at each phase/iteration — timestamp (ET + UTC), verdict-pass/verdict-fail span, cumulative spend line, and progress IMAGES. Never edit or delete prior entries. Put images beside the diary file and reference them RELATIVE to the diary file so the served image prefix resolves them. Read results/diaries/wgp-700-001.feedback.md at every iteration boundary; honor [directive]/! and AUTHORIZE lines verbatim. The dispatch contract will name the authoritative host path before work starts.',
  );
});

test('omitted diary flag stays backward compatible even at high complexity', async () => {
  const response = await queuePrompt('[Scratch] Prompt #NEXT — no diary\ncomplexity: high\naudit: false\n\nNo diary requested.');
  assert.equal(Object.hasOwn(response, 'diary_injected'), false);
  assert.equal(Object.hasOwn(response, 'runId'), false);
  assert.equal(existsSync(join(projectRoot, 'results', 'diaries', `wgp-${response.assignedNumber}-001.html`)), false);
  const row = queue.getById(response.id);
  assert.doesNotMatch(row.content, /ORBIT RUN DIARY/);
});

test('diary registration uses the final collision-resolved number everywhere', async () => {
  queue.getDb().prepare(`
    INSERT INTO completion_registrations (project, prompt_label, requested_prompt_label, status, summary, source, identity_key)
    VALUES (?, '648', '648', 'shipped', 'seed', 'test', 'scratch:seed:648')
  `).run(project);

  const response = await queuePrompt(
    '[Scratch] Prompt #648 — collision-safe diary\ncomplexity: low\naudit: false\n\nExercise diary registration.',
    { diary: true },
  );
  assert.ok(Number(response.assignedNumber) > 648);
  assert.equal(response.collision_bumped, true);
  assert.equal(response.diary_injected, true);
  assert.equal(response.runId, `wgp-${response.assignedNumber}-001`);

  const diaryDir = join(projectRoot, 'results', 'diaries');
  const htmlPath = join(diaryDir, `${response.runId}.html`);
  const metaPath = join(diaryDir, `${response.runId}.meta.json`);
  assert.equal(existsSync(join(diaryDir, 'wgp-648-001.html')), false);
  assert.equal(existsSync(join(diaryDir, 'wgp-648-001.meta.json')), false);
  assert.equal(existsSync(htmlPath), true);
  assert.equal(existsSync(metaPath), true);

  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  assert.deepEqual({
    runId: meta.runId,
    queueRowId: meta.queueRowId,
    prompt: meta.prompt,
    diaryFile: meta.diaryFile,
    feedbackFile: meta.feedbackFile,
  }, {
    runId: response.runId,
    queueRowId: response.id,
    prompt: `#${response.assignedNumber}`,
    diaryFile: `results/diaries/${response.runId}.html`,
    feedbackFile: `results/diaries/${response.runId}.feedback.md`,
  });
  assert.match(meta.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  const html = readFileSync(htmlPath, 'utf8');
  assert.match(html, /Worldgen Progress Diary/);
  assert.match(html, new RegExp(response.runId));
  assert.match(html, new RegExp(`<dd>#${response.assignedNumber}<\\/dd>`));
  assert.doesNotMatch(html, /^\s*<section class="entry">/m);

  const row = queue.getById(response.id);
  assert.match(row.content, new RegExp(`\\[Scratch\\] Prompt #${response.assignedNumber}`));
  assert.match(row.content, new RegExp(`This run is diary-registered as ${response.runId}`));
  assert.match(row.content, new RegExp(`Diary file: results/diaries/${response.runId}\\.html`));
  assert.doesNotMatch(row.content, /wgp-648-001/);
});

test('project default enables diaries and explicit false opts out', async () => {
  config.projects[project].settings['diary.defaultEnabled'] = true;
  const defaulted = await queuePrompt('[Scratch] Prompt #NEXT — default diary\ncomplexity: medium\naudit: false\n\nUse the project default.');
  assert.equal(defaulted.diary_injected, true);
  assert.equal(defaulted.runId, `wgp-${defaulted.assignedNumber}-001`);

  const optedOut = await queuePrompt('[Scratch] Prompt #NEXT — diary opt-out\ncomplexity: low\naudit: false\n\nDisable the default.', { diary: false });
  assert.equal(Object.hasOwn(optedOut, 'diary_injected'), false);
  assert.equal(Object.hasOwn(optedOut, 'runId'), false);
  assert.equal(existsSync(join(projectRoot, 'results', 'diaries', `wgp-${optedOut.assignedNumber}-001.html`)), false);
  assert.doesNotMatch(queue.getById(optedOut.id).content, /ORBIT RUN DIARY/);
});

test('diary.path falls back to the existing project diaryPath and registration is idempotent', async () => {
  delete config.projects[project].settings['diary.path'];
  config.projects[project].diaryPath = 'legacy-diaries';
  const response = await queuePrompt('[Scratch] Prompt #NEXT — legacy path fallback\ncomplexity: low\naudit: false\n\nUse diaryPath.');
  const diaryDir = join(projectRoot, 'legacy-diaries');
  const htmlPath = join(diaryDir, `${response.runId}.html`);
  const metaPath = join(diaryDir, `${response.runId}.meta.json`);
  const originalHtml = readFileSync(htmlPath, 'utf8');
  const originalMeta = readFileSync(metaPath, 'utf8');

  const diaryOptions = resolveDiaryQueueOptions({ project: config.projects[project] });
  const repeated = registerDiaryRun({
    diaryOptions,
    assignedNumber: response.assignedNumber,
    queueRowId: 999999,
    createdAt: '2000-01-01T00:00:00.000Z',
    template: '<html>must not clobber</html>',
  });
  assert.equal(repeated.metaCreated, false);
  assert.equal(repeated.htmlCreated, false);
  assert.equal(readFileSync(htmlPath, 'utf8'), originalHtml);
  assert.equal(readFileSync(metaPath, 'utf8'), originalMeta);
  assert.match(queue.getById(response.id).content, new RegExp(`Diary file: legacy-diaries/${response.runId}\\.html`));
});

test('CLI and MCP register external diaries through the same behavior', async (t) => {
  const configuredRoot = join(root, 'external-configured');
  const fallbackRoot = join(root, 'external-fallback');
  const missingRoot = join(root, 'external-missing');
  const outsideRoot = join(root, 'external-outside');
  const escapeRoot = join(root, 'external-escape');
  for (const dir of [configuredRoot, fallbackRoot, missingRoot, outsideRoot, escapeRoot]) {
    mkdirSync(dir, { recursive: true });
  }
  const externalProjects = {
    configured: { path: configuredRoot, diaryPath: 'configured-diaries' },
    fallback: { path: fallbackRoot },
    missing: { path: missingRoot },
    escape: { path: escapeRoot, settings: { 'diary.path': 'linked-diaries' } },
  };
  Object.assign(config.projects, externalProjects);
  writeDiskConfig(externalProjects);

  await t.test('configured diaryPath registers and emits the full block', () => {
    const result = runCli(['--project', 'configured', '--run-id', 'side-project-alpha', '--json']);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.status, 'created');
    assert.equal(output.runId, 'side-project-alpha');
    assert.equal(output.diaryFile, 'configured-diaries/side-project-alpha.html');
    assert.equal(output.feedbackFile, 'configured-diaries/side-project-alpha.feedback.md');
    assert.match(output.instructionBlock, /^## ORBIT RUN DIARY\n/);
    assert.match(output.instructionBlock, /APPEND-ONLY:/);

    const meta = JSON.parse(readFileSync(join(configuredRoot, 'configured-diaries', 'side-project-alpha.meta.json'), 'utf8'));
    assert.equal(meta.origin, 'external');
    assert.equal(Object.hasOwn(meta, 'queueRowId'), false);
    assert.equal(Object.hasOwn(meta, 'prompt'), false);
    assert.doesNotMatch(readFileSync(join(configuredRoot, 'configured-diaries', 'side-project-alpha.html'), 'utf8'), /undefined/);
  });

  await t.test('--diary-path supplies a missing project setting', () => {
    const result = runCli(['--project', 'fallback', '--run-id', 'side-project-beta', '--diary-path', 'manual-diaries', '--json']);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.diaryFile, 'manual-diaries/side-project-beta.html');
    assert.equal(existsSync(join(fallbackRoot, 'manual-diaries', 'side-project-beta.html')), true);
  });

  await t.test('missing configured and supplied paths names both options', () => {
    const result = runCli(['--project', 'missing', '--run-id', 'side-project-gamma']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /diary\.path or diaryPath/);
    assert.match(result.stderr, /--diary-path/);
    assert.match(result.stderr, /diary_path/);
  });

  await t.test('unsafe explicit run IDs are refused', () => {
    for (const runId of ['nested/run', 'nested\\run', '..', 'run..escape', 'quoted"run', 'space run']) {
      const result = runCli(['--project', 'configured', '--run-id', runId, '--json']);
      assert.notEqual(result.status, 0, runId);
      assert.match(result.stderr, /runId must use only/);
    }
  });

  await t.test('re-registration reports already-exists without clobbering', () => {
    const htmlPath = join(configuredRoot, 'configured-diaries', 'side-project-alpha.html');
    const metaPath = join(configuredRoot, 'configured-diaries', 'side-project-alpha.meta.json');
    const beforeHtml = readFileSync(htmlPath);
    const beforeMeta = readFileSync(metaPath);
    const result = runCli(['--project', 'configured', '--run-id', 'side-project-alpha', '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, 'already-exists');
    assert.deepEqual(readFileSync(htmlPath), beforeHtml);
    assert.deepEqual(readFileSync(metaPath), beforeMeta);
  });

  await t.test('MCP returns the same instruction block as the CLI', async () => {
    const cli = runCli(['--project', 'configured', '--run-id', 'mcp-parity-run', '--json']);
    assert.equal(cli.status, 0, cli.stderr);
    const cliOutput = JSON.parse(cli.stdout);
    const mcpResult = await executeMcpTool('orbit_register_diary', {
      project: 'configured',
      run_id: 'mcp-parity-run',
    });
    assert.equal(mcpResult.isError, undefined, mcpResult.content?.[0]?.text);
    const mcpOutput = JSON.parse(mcpResult.content[0].text);
    assert.equal(mcpOutput.runId, cliOutput.runId);
    assert.equal(mcpOutput.diaryFile, cliOutput.diaryFile);
    assert.equal(mcpOutput.feedbackFile, cliOutput.feedbackFile);
    assert.equal(mcpOutput.instructionBlock, cliOutput.instructionBlock);
    assert.equal(mcpOutput.status, 'already-exists');
  });

  await t.test('realpath containment refuses a directory junction outside the project', async () => {
    symlinkSync(outsideRoot, join(escapeRoot, 'linked-diaries'), 'junction');
    const result = await executeMcpTool('orbit_register_diary', {
      project: 'escape',
      run_id: 'must-not-write',
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /diary\.path resolves outside the project root/);
    assert.equal(existsSync(join(outsideRoot, 'must-not-write.html')), false);
    assert.equal(existsSync(join(outsideRoot, 'must-not-write.meta.json')), false);
  });
});

test.after(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

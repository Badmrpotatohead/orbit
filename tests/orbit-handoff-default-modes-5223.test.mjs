import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'orbit-handoff-default-modes-5223-'));
const orbitConfigDir = join(root, 'orbit-config');
const defaultsDir = join(root, 'defaults');
const sharedDefaultPath = join(defaultsDir, 'core', 'handoff-default.md');
const overrideRoot = join(root, 'override-project');
const inheritRoot = join(root, 'inherit-project');
const dangerousRoot = join(root, 'dangerous-project');

for (const dir of [orbitConfigDir, join(defaultsDir, 'core'), overrideRoot, inheritRoot, dangerousRoot]) {
  mkdirSync(dir, { recursive: true });
}
writeFileSync(sharedDefaultPath, 'original shared rules\n', 'utf8');

const previousConfigDir = process.env.ORBIT_CONFIG_DIR;
const previousDefaultsDir = process.env.ORBIT_DEFAULTS_DIR;
process.env.ORBIT_CONFIG_DIR = orbitConfigDir;
process.env.ORBIT_DEFAULTS_DIR = defaultsDir;

const { mountMcpServer } = await import('../src/mcp-server.js');

function noopApp() {
  return { get() {}, post() {}, use() {}, delete() {} };
}

const config = {
  settings: {},
  projects: {
    override: {
      path: overrideRoot,
      context_dir: 'context',
      handoffDefaultMode: 'override',
      settings: {},
    },
    inherit: {
      path: inheritRoot,
      context_dir: 'context',
      handoffDefaultMode: 'inherit',
      settings: {},
    },
    dangerous: {
      path: dangerousRoot,
      context_dir: relative(dangerousRoot, join(defaultsDir, 'core')),
      handoffDefaultMode: 'override',
      settings: {},
    },
  },
};

const { executeMcpTool } = mountMcpServer({
  app: noopApp(),
  config,
  pkg: { version: '0.0.0-test' },
  _qaRegistry: {},
  _internalServerToken: 'test-token',
  broadcastDeployEvent: () => {},
  spawnClaudeCode: () => {},
  activeCodeProcesses: new Map(),
  killProcessTree: () => {},
  _kickOffMemtracePreflight: () => {},
  getSpawnEnv: () => ({}),
  getRemoteMcpDevBypassStatus: () => ({ active: false }),
  _getOnboardingUrls: () => ({}),
  _getMcpDiscoveryUrls: () => ({}),
  shouldEscalateLowPromptReview: () => false,
  _isPromptLabelTaken: () => false,
  _isPromptNumberTaken: () => false,
  _findAvailablePromptSuffix: () => null,
  memtraceProxy: null,
  callSivants: async () => ({}),
  callGeminiReview: async () => ({}),
  callReviewFallback: async () => ({}),
  computePrimaryIsDeepSeek: () => false,
  parseComplexityLevel: () => 'low',
  getLocalNodeName: () => 'test-node',
  isLocalhost: () => true,
  enrichWithColor: value => value,
  getProjectColor: () => null,
  applyPromptNumberToContent: value => value,
  detectClaudeFailure: () => null,
  runOauthDebugTest: async () => ({}),
  getClaudePath: () => null,
  getCachedOauthSecret: () => null,
  normalizePromptReviewSettings: settings => settings || {},
  promptReviewTierForComplexity: () => 'low',
  LOW_PROMPT_REVIEW_ESCALATION_NOTE: '',
  getNextPromptNumber: () => 1,
  reserveNextPromptNumber: () => 1,
  executeShellExec: async () => ({}),
  setQueuePauseState: () => {},
  deployFns: {},
  notifyFns: {},
  requireDestructiveOpApproval: async () => ({ approved: false }),
  uiActionQueue: new Map(),
});

function responseText(result) {
  return result?.content?.[0]?.text;
}

test('orbit_handoff keeps project and shared default updates explicitly separated', async () => {
  const projectResult = await executeMcpTool('orbit_handoff', {
    mode: 'update_project_default',
    project: 'override',
    content: 'override-only rules',
  });
  assert.notEqual(projectResult.isError, true);
  assert.equal(readFileSync(join(overrideRoot, 'context', 'handoff-default.md'), 'utf8'), 'override-only rules\n');
  assert.equal(readFileSync(sharedDefaultPath, 'utf8'), 'original shared rules\n');

  const inheritResult = await executeMcpTool('orbit_handoff', {
    mode: 'update_project_default',
    project: 'inherit',
    content: 'must not write',
  });
  assert.equal(inheritResult.isError, true);
  assert.equal(responseText(inheritResult), "This project uses Orbit's shared handoff rules. Changing the shared rules would affect every project. Choose whether to give this project its own rules or update the shared rules for all projects.");
  assert.equal(existsSync(join(inheritRoot, 'context', 'handoff-default.md')), false);
  assert.equal(readFileSync(sharedDefaultPath, 'utf8'), 'original shared rules\n');

  const unconfirmedResult = await executeMcpTool('orbit_handoff', {
    mode: 'update_shared_default',
    content: 'unconfirmed shared rules',
  });
  assert.equal(unconfirmedResult.isError, true);
  assert.equal(responseText(unconfirmedResult), 'This will change the handoff rules for every project on this machine. Confirm to continue.');
  assert.equal(readFileSync(sharedDefaultPath, 'utf8'), 'original shared rules\n');

  const scopedSharedResult = await executeMcpTool('orbit_handoff', {
    mode: 'update_shared_default',
    project: 'override',
    confirm: true,
    content: 'scoped shared rules',
  });
  assert.equal(scopedSharedResult.isError, true);
  assert.match(responseText(scopedSharedResult), /does not accept a project/);
  assert.equal(readFileSync(sharedDefaultPath, 'utf8'), 'original shared rules\n');

  const confirmedResult = await executeMcpTool('orbit_handoff', {
    mode: 'update_shared_default',
    confirm: true,
    content: 'confirmed shared rules',
  });
  assert.notEqual(confirmedResult.isError, true);
  assert.equal(readFileSync(sharedDefaultPath, 'utf8'), 'confirmed shared rules\n');
});

test('deprecated update_default remains project-only and logs its deprecation', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = message => warnings.push(String(message));
  try {
    const aliasResult = await executeMcpTool('orbit_handoff', {
      mode: 'update_default',
      project: 'override',
      content: 'alias project rules',
    });
    assert.notEqual(aliasResult.isError, true);
    assert.match(responseText(aliasResult), /Deprecation notice/);
    assert.equal(readFileSync(join(overrideRoot, 'context', 'handoff-default.md'), 'utf8'), 'alias project rules\n');
    assert.equal(readFileSync(sharedDefaultPath, 'utf8'), 'confirmed shared rules\n');

    const inheritAliasResult = await executeMcpTool('orbit_handoff', {
      mode: 'update_default',
      project: 'inherit',
      content: 'must not write',
    });
    assert.equal(inheritAliasResult.isError, true);
    assert.equal(readFileSync(sharedDefaultPath, 'utf8'), 'confirmed shared rules\n');

    const dangerousAliasResult = await executeMcpTool('orbit_handoff', {
      mode: 'update_default',
      project: 'dangerous',
      content: 'must not reach canonical shared rules',
    });
    assert.equal(dangerousAliasResult.isError, true);
    assert.equal(readFileSync(sharedDefaultPath, 'utf8'), 'confirmed shared rules\n');
    assert.ok(warnings.length >= 3);
    assert.ok(warnings.every(message => /deprecated/.test(message)));
  } finally {
    console.warn = originalWarn;
  }
});

test('both default update paths reject Session Summary blocks without writing', async () => {
  const sessionBlock = '## Session Summary - 2026-07-15T12:00:00Z\nshould not be accepted';
  const projectBefore = readFileSync(join(overrideRoot, 'context', 'handoff-default.md'), 'utf8');
  const sharedBefore = readFileSync(sharedDefaultPath, 'utf8');

  const projectResult = await executeMcpTool('orbit_handoff', {
    mode: 'update_project_default',
    project: 'override',
    content: sessionBlock,
  });
  const sharedResult = await executeMcpTool('orbit_handoff', {
    mode: 'update_shared_default',
    confirm: true,
    content: sessionBlock,
  });

  assert.equal(projectResult.isError, true);
  assert.equal(sharedResult.isError, true);
  assert.match(responseText(projectResult), /cannot contain Session Summary blocks/);
  assert.match(responseText(sharedResult), /cannot contain Session Summary blocks/);
  assert.equal(readFileSync(join(overrideRoot, 'context', 'handoff-default.md'), 'utf8'), projectBefore);
  assert.equal(readFileSync(sharedDefaultPath, 'utf8'), sharedBefore);
});

test.after(() => {
  if (previousConfigDir === undefined) delete process.env.ORBIT_CONFIG_DIR;
  else process.env.ORBIT_CONFIG_DIR = previousConfigDir;
  if (previousDefaultsDir === undefined) delete process.env.ORBIT_DEFAULTS_DIR;
  else process.env.ORBIT_DEFAULTS_DIR = previousDefaultsDir;
  rmSync(root, { recursive: true, force: true });
});

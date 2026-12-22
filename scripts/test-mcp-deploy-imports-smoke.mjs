import assert from 'node:assert/strict';
import { mountMcpServer } from '../src/mcp-server.js';

function createNoopApp() {
  return {
    get() {},
    post() {},
    use() {},
    delete() {},
  };
}

function parseToolJson(result, toolName) {
  assert.equal(result?.isError, undefined, `${toolName} returned isError`);
  const text = result?.content?.[0]?.text;
  assert.equal(typeof text, 'string', `${toolName} did not return text content`);
  assert.doesNotMatch(text, /Cannot find module|ERR_MODULE_NOT_FOUND|\.\.\/deploy\.js/, `${toolName} returned an import failure`);
  return JSON.parse(text);
}

function parseToolError(result, toolName) {
  assert.equal(result?.isError, true, `${toolName} did not return isError`);
  const text = result?.content?.[0]?.text;
  assert.equal(typeof text, 'string', `${toolName} did not return text content`);
  return JSON.parse(text);
}

const calls = [];
const deployFns = {
  railwayListProjects: async () => {
    calls.push(['railwayListProjects']);
    return [{ id: 'rail_proj', name: 'Railway Project', environments: [], services: [] }];
  },
  railwayGetEnvs: async (projectId, environmentId, serviceId) => {
    calls.push(['railwayGetEnvs', projectId, environmentId, serviceId]);
    return [{ name: 'NODE_ENV', value: 'production' }];
  },
  railwaySetEnv: async (projectId, environmentId, serviceId, key, value) => {
    calls.push(['railwaySetEnv', projectId, environmentId, serviceId, key, value]);
    return { upserted: true, key };
  },
  railwaySyncEnvs: async (projectId, environmentId, serviceId, envMap) => {
    calls.push(['railwaySyncEnvs', projectId, environmentId, serviceId, envMap]);
    return { synced: Object.keys(envMap).length, failed: [] };
  },
  railwayDeleteEnv: async (projectId, environmentId, serviceId, key) => {
    calls.push(['railwayDeleteEnv', projectId, environmentId, serviceId, key]);
    return { deleted: true, key };
  },
  railwayDeploy: async (projectId, serviceId, environmentId) => {
    calls.push(['railwayDeploy', projectId, serviceId, environmentId]);
    return { deployed: true, serviceId, environmentId, latest: null };
  },
  railwayLogs: async (projectId, serviceId, lines, environmentId) => {
    calls.push(['railwayLogs', projectId, serviceId, lines, environmentId]);
    return { ok: true, source: 'railwayLogs', projectId, serviceId, lines, environmentId };
  },
  railwayDeployments: async (projectId, serviceId) => {
    calls.push(['railwayDeployments', projectId, serviceId]);
    return [{ id: 'deploy_1', status: 'SUCCESS' }];
  },
  railwayStatus: async (projectId, serviceId) => {
    calls.push(['railwayStatus', projectId, serviceId]);
    return { provider: 'railway', status: 'healthy', projectId, serviceId };
  },
  vercelStatus: async (projectId) => {
    calls.push(['vercelStatus', projectId]);
    return { provider: 'vercel', state: 'READY', projectId };
  },
};

const notifyFns = {
  slackNotify: async () => ({ ok: true }),
  discordNotify: async () => ({ ok: true }),
  slackDeployNotify: async (project, channel, deployInfo) => {
    calls.push(['slackDeployNotify', project, channel, deployInfo.provider || deployInfo.state]);
    return { ok: true, project, channel, deployInfo };
  },
};

const { executeMcpTool } = mountMcpServer({
  app: createNoopApp(),
  config: {
    token: 'test-token',
    projects: {
      vercel_proj: { path: 'C:\\test\\vercel', vercel_project_id: 'prj_test' },
      railway_proj: {
        path: 'C:\\test\\railway',
        railway_project_id: 'rail_proj',
        railway_service_id: 'rail_svc',
      },
    },
  },
  pkg: { version: '0.0.0-test' },
  _qaRegistry: {},
  _internalServerToken: 'test-internal-token',
  broadcastDeployEvent: () => {},
  spawnClaudeCode: () => {},
  activeCodeProcesses: new Map(),
  killProcessTree: () => {},
  _kickOffMemtracePreflight: () => {},
  getSpawnEnv: () => ({}),
  getRemoteMcpDevBypassStatus: () => ({ active: false }),
  _getOnboardingUrls: () => ({ orbitUrl: 'http://localhost:4853' }),
  _getMcpDiscoveryUrls: () => ({ protectedResourceUrl: 'http://localhost:4853/.well-known/oauth-protected-resource' }),
  shouldEscalateLowPromptReview: () => false,
  _isPromptLabelTaken: () => false,
  _isPromptNumberTaken: () => false,
  _findAvailablePromptSuffix: () => '1',
  memtraceProxy: null,
  callGeminiApi: async () => ({}),
  callGeminiReview: async () => ({}),
  parseComplexityLevel: () => 'low',
  getLocalNodeName: () => 'test-node',
  isLocalhost: () => true,
  enrichWithColor: value => value,
  getProjectColor: () => null,
  applyPromptNumberToContent: content => content,
  detectClaudeFailure: () => null,
  runOauthDebugTest: async () => ({}),
  getClaudePath: () => null,
  getCachedOauthSecret: () => null,
  normalizePromptReviewSettings: settings => settings || {},
  promptReviewTierForComplexity: () => null,
  LOW_PROMPT_REVIEW_ESCALATION_NOTE: '',
  getNextPromptNumber: () => 1,
  executeShellExec: async () => ({}),
  setQueuePauseState: () => {},
  deployFns,
  notifyFns,
});

try {
  const projects = parseToolJson(await executeMcpTool('orbit_railway_list_projects', {}), 'orbit_railway_list_projects');
  assert.equal(projects[0].id, 'rail_proj');
  assert.deepEqual(calls.shift(), ['railwayListProjects']);

  const envs = parseToolJson(await executeMcpTool('orbit_railway_get_envs', {
    projectId: 'rail_proj',
    serviceId: 'rail_svc',
    environmentId: 'rail_env',
  }), 'orbit_railway_get_envs');
  assert.equal(envs[0].name, 'NODE_ENV');
  assert.deepEqual(calls.shift(), ['railwayGetEnvs', 'rail_proj', 'rail_env', 'rail_svc']);

  const setEnv = parseToolJson(await executeMcpTool('orbit_railway_set_env', {
    projectId: 'rail_proj',
    serviceId: 'rail_svc',
    environmentId: 'rail_env',
    key: 'SIVANTS_GOOGLE_API_KEY',
    value: '',
  }), 'orbit_railway_set_env');
  assert.equal(setEnv.upserted, true);
  assert.deepEqual(calls.shift(), ['railwaySetEnv', 'rail_proj', 'rail_env', 'rail_svc', 'SIVANTS_GOOGLE_API_KEY', '']);

  const invalidSetEnv = parseToolError(await executeMcpTool('orbit_railway_set_env', {
    projectId: 'bad id',
    serviceId: 'rail_svc',
    environmentId: 'rail_env',
    key: 'OK',
    value: 'x',
  }), 'orbit_railway_set_env invalid id');
  assert.equal(invalidSetEnv.code, 'VALIDATION_ERROR');
  assert.equal(calls.length, 0, 'validation failure should not call Railway handler');

  const syncEnv = parseToolJson(await executeMcpTool('orbit_railway_sync_envs', {
    projectId: 'rail_proj',
    serviceId: 'rail_svc',
    environmentId: 'rail_env',
    envMap: { A: '1', B: true },
  }), 'orbit_railway_sync_envs');
  assert.equal(syncEnv.synced, 2);
  assert.deepEqual(calls.shift(), ['railwaySyncEnvs', 'rail_proj', 'rail_env', 'rail_svc', { A: '1', B: true }]);

  const deleteEnv = parseToolJson(await executeMcpTool('orbit_railway_delete_env', {
    projectId: 'rail_proj',
    serviceId: 'rail_svc',
    environmentId: 'rail_env',
    key: 'A',
  }), 'orbit_railway_delete_env');
  assert.equal(deleteEnv.deleted, true);
  assert.deepEqual(calls.shift(), ['railwayDeleteEnv', 'rail_proj', 'rail_env', 'rail_svc', 'A']);

  const deploy = parseToolJson(await executeMcpTool('orbit_railway_deploy', {
    projectId: 'rail_proj',
    serviceId: 'rail_svc',
    environmentId: 'rail_env',
  }), 'orbit_railway_deploy');
  assert.equal(deploy.deployed, true);
  assert.deepEqual(calls.shift(), ['railwayDeploy', 'rail_proj', 'rail_svc', 'rail_env']);

  const logs = parseToolJson(await executeMcpTool('orbit_railway_logs', {
    projectId: 'rail_proj',
    serviceId: 'rail_svc',
    environmentId: 'rail_env',
    lines: 25,
  }), 'orbit_railway_logs');
  assert.equal(logs.ok, true);
  assert.deepEqual(calls.shift(), ['railwayLogs', 'rail_proj', 'rail_svc', 25, 'rail_env']);

  const deployments = parseToolJson(await executeMcpTool('orbit_railway_deployments', {
    projectId: 'rail_proj',
    serviceId: 'rail_svc',
  }), 'orbit_railway_deployments');
  assert.equal(deployments[0].id, 'deploy_1');
  assert.deepEqual(calls.shift(), ['railwayDeployments', 'rail_proj', 'rail_svc']);

  const vercelNotify = parseToolJson(await executeMcpTool('orbit_slack_deploy_notify', {
    project: 'vercel_proj',
    channel: '#deploys',
  }), 'orbit_slack_deploy_notify vercel');
  assert.equal(vercelNotify.ok, true);
  assert.equal(vercelNotify.deployInfo.projectId, 'prj_test');
  assert.deepEqual(calls.shift(), ['vercelStatus', 'prj_test']);
  assert.deepEqual(calls.shift(), ['slackDeployNotify', 'vercel_proj', '#deploys', 'vercel']);

  const railwayNotify = parseToolJson(await executeMcpTool('orbit_slack_deploy_notify', {
    project: 'railway_proj',
    channel: '#deploys',
  }), 'orbit_slack_deploy_notify railway');
  assert.equal(railwayNotify.ok, true);
  assert.equal(railwayNotify.deployInfo.projectId, 'rail_proj');
  assert.deepEqual(calls.shift(), ['railwayStatus', 'rail_proj', 'rail_svc']);
  assert.deepEqual(calls.shift(), ['slackDeployNotify', 'railway_proj', '#deploys', 'railway']);

  console.log('PASS: MCP deploy import smoke test passed');
  process.exit(0);
} catch (err) {
  console.error(err);
  process.exit(1);
}

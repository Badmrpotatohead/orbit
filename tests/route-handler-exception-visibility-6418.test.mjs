// #6418 — route handlers must not swallow exceptions. A 5xx catch that neither
// logs the error nor puts its message on the wire is the class that hid the
// requeue throw and the unnamed dcg binary.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  auditRouteHandlerExceptionVisibility,
  findSwallowedRouteCatches,
  formatVisibilityAudit,
  listRouteHandlerFiles,
} from './helpers/route-handler-exception-visibility.mjs';
import { describeRouteException, logRouteException } from '../src/logger.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = listRouteHandlerFiles(ROOT);
const QUEUE_ROUTES = 'src/routes/queue.js';
const REQUEUE_SIGNATURE = 'src/routes/queue.js :: POST /queue/:project/:id/requeue :: SUPERSEDE_DISPOSITION_FAILED';

// Historical public-error helpers return a stable operator code and omit the
// exception. They stay visible here so the set cannot grow. The requeue swallow
// is intentionally absent — that is the defect this prompt closes.
const REVIEWED_SWALLOWS = {
  'src/routes/bridge.js :: DELETE /api/bridge/channels/:id :: bridgeError': 'Bridge public error helper; exception is not on the wire.',
  'src/routes/bridge.js :: DELETE /api/bridge/channels/:id/participants/:pid :: bridgeError': 'Bridge public error helper; exception is not on the wire.',
  'src/routes/bridge.js :: GET /api/bridge/channels/:id/brief :: bridgeError': 'Bridge public error helper; exception is not on the wire.',
  'src/routes/bridge.js :: GET /api/bridge/channels/:id/messages :: bridgeError': 'Bridge public error helper; exception is not on the wire.',
  'src/routes/bridge.js :: GET /api/bridge/channels/:id/participants :: bridgeError': 'Bridge public error helper; exception is not on the wire.',
  'src/routes/bridge.js :: GET /api/bridge/channels/:id/poll :: bridgeError': 'Bridge public error helper; exception is not on the wire.',
  'src/routes/bridge.js :: GET /api/bridge/channels/:id/vault-token :: bridgeError': 'Bridge public error helper; exception is not on the wire.',
  'src/routes/bridge.js :: GET /api/bridge/channels/mine :: bridgeError': 'Bridge public error helper; exception is not on the wire.',
  'src/routes/bridge.js :: POST /api/bridge/channels :: bridgeError': 'Bridge public error helper; exception is not on the wire.',
  'src/routes/bridge.js :: POST /api/bridge/channels/:id/join :: bridgeError': 'Bridge public error helper; exception is not on the wire.',
  'src/routes/bridge.js :: POST /api/bridge/channels/:id/participants :: bridgeError': 'Bridge public error helper; exception is not on the wire.',
  'src/routes/captures.js :: GET /mobile :: res.status(500).send(\'Dashboard not found\');': 'Static asset miss; no caught exception identity.',
  'src/routes/captures.js :: GET /mobile/*path :: res.status(500).send(\'Dashboard not found\');': 'Static asset miss; no caught exception identity.',
  'src/routes/deploy.js :: GET /deploy/vault-entries/:slug :: deployFailedResponse': 'Deploy public error helper; exception is not on the wire.',
  'src/routes/deploy.js :: POST /deploy/health/:slug/draft-fix :: deployFailedResponse': 'Deploy public error helper; exception is not on the wire.',
  'src/routes/devtools.js :: GET /api/settings/api-usage :: Could not load API usage.': 'Opaque usage-card failure; follow-up to name the source.',
  'src/routes/mcp-connections.js :: DELETE /api/mcp/connections/:id :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: GET /api/mcp/connections :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: GET /api/mcp/connections/:id/tools :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: GET /api/mcp/dev-prefs :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: GET /api/mcp/gallery :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: GET /api/mcp/logs :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: GET /api/mcp/tools/:id/history :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: PATCH /api/mcp/tools/:id :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: POST /api/mcp/connections :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: POST /api/mcp/connections/:id/activate :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: POST /api/mcp/connections/:id/refresh :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: POST /api/mcp/connections/:id/suggest-read-unclassified :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: POST /api/mcp/connections/:id/test :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: POST /api/mcp/debug-mode :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: POST /api/mcp/test-confirm-dismiss :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: POST /api/mcp/tools/:id/disable :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/mcp-connections.js :: POST /api/mcp/tools/:id/enable :: mcpConnectionError': 'MCP public error helper; exception is not on the wire.',
  'src/routes/onboarding.js :: GET /${assetFile} :: res.status(500).send(internalErrorMessage(QUBIC_ROOT_ASSET_ERROR_REF));': 'Onboarding static preview; exception is not on the wire.',
  'src/routes/onboarding.js :: GET /api/onboarding/download-qubic :: onboardingError': 'Onboarding public error helper; exception is not on the wire.',
  'src/routes/onboarding.js :: GET /api/onboarding/guide :: onboardingError': 'Onboarding public error helper; exception is not on the wire.',
  'src/routes/onboarding.js :: GET /api/onboarding/urls :: onboardingError': 'Onboarding public error helper; exception is not on the wire.',
  'src/routes/onboarding.js :: GET /onboarding/generate :: onboardingError': 'Onboarding public error helper; exception is not on the wire.',
  'src/routes/onboarding.js :: GET /qubic-preview :: res.status(500).send(internalErrorMessage(QUBIC_PREVIEW_ERROR_REF));': 'Onboarding static preview; exception is not on the wire.',
  'src/routes/onboarding.js :: GET /qubic-preview/*splat :: res.status(500).send(internalErrorMessage(QUBIC_ASSET_ERROR_REF));': 'Onboarding static preview; exception is not on the wire.',
  'src/routes/onboarding.js :: POST /api/onboarding/guided/dismiss :: onboardingError': 'Onboarding public error helper; exception is not on the wire.',
  'src/routes/onboarding.js :: POST /api/onboarding/install-qubic :: onboardingError': 'Onboarding public error helper; exception is not on the wire.',
  'src/routes/onboarding.js :: POST /api/onboarding/milestone :: onboardingError': 'Onboarding public error helper; exception is not on the wire.',
  'src/routes/onboarding.js :: POST /api/onboarding/path :: onboardingError': 'Onboarding public error helper; exception is not on the wire.',
  'src/routes/onboarding.js :: POST /api/qubic/apollo-move :: onboardingError': 'Onboarding public error helper; exception is not on the wire.',
  'src/routes/onboarding.js :: POST /onboarding/create-demo-project :: onboardingError': 'Onboarding public error helper; exception is not on the wire.',
  'src/routes/queue.js :: PATCH /api/prompts/:id/metadata :: queueError': 'Queue public error helper; exception is not on the wire.',
  'src/routes/queue.js :: POST /api/prompts/:id/run-review :: queueError': 'Queue public error helper; exception is not on the wire.',
  'src/routes/queue.js :: POST /queue/:id/prioritize :: queueError': 'Queue public error helper; exception is not on the wire.',
  'src/routes/settings.js :: DELETE /api/project-groups/:name :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: DELETE /api/settings/mcp-servers/:name :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: DELETE /config/model-tier-profiles/:id :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: DELETE /config/project/:project :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /api/github/connection :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /api/github/repos :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /api/new-project/default-path :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /api/project-groups :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /api/projects/:slug/github :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /api/settings/mcp-servers :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /api/settings/mcp-servers/runpod/tools :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /api/settings/mcp-servers/vault-keys :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /api/sivants/apollo-settings :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /api/vault/autobackup-status :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /config/captures :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /config/layout :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /config/model-tier-profiles :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /config/model-tiers :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /config/pd-tab-configs :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /config/project-order :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /config/settings :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: GET /config/sub-tab-colors :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: PATCH /api/project-groups/:name :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /api/github/connect/cancel :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /api/mcp-servers/test :: res.status(err.statusCode || 500).json({ ok: false, toolCount: 0, error: SETTING': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /api/project-groups :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /api/projects/:slug/github-repo :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /api/projects/:slug/github-repo/auto :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /api/projects/:slug/github/regenerate-secret :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /api/projects/:slug/regenerate-agent-files :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /api/settings/mcp-servers :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /api/sivants/apollo-settings :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /api/vault/recovery-backup :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /config/captures :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /config/layout :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /config/model-tier-profiles/:id/apply :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /config/pd-tab-configs :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /config/progress/:project :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /config/project-order :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /config/project/:slug/init-path :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /config/reload :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /config/sub-tab-colors :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: POST /projects/:slug/settings :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: PUT /api/settings/mcp-servers/:name :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/routes/settings.js :: PUT /config/project-field/:project :: settingsError': 'Settings public error helper; exception is not on the wire.',
  'src/server.js :: GET /api/project-projections :: The controller projection cache is unavailable.': 'Projection cache miss uses a fixed operator sentence.',
  'src/server.js :: GET /api/projects/:slug/git-log :: git not found': 'git-log ENOENT branch; killed/timeout branches propagate.',
  'src/server.js :: POST /api/glossary/suggest :: Failed to save submission': 'Glossary suggest uses a fixed operator sentence.',
  'src/server.js :: POST /api/mobile/transcribe :: Voice transcription failed. Try again.': 'Mobile transcribe uses a fixed operator sentence.',
  'src/server.js :: POST /api/nodes/:nodeId/project-snapshot :: res.status(503).json({ ok: false, authoritative: false, result: { resultVersion:': 'Offline-node snapshot returns a fixed protocol body.',
};

test('#6418 route-handler files include src/routes and server registrations', () => {
  assert.ok(FILES.includes(QUEUE_ROUTES));
  assert.ok(FILES.includes('src/server.js'));
  assert.ok(FILES.some(file => file.startsWith('src/routes/')));
  assert.ok(!FILES.some(file => file.endsWith('.test.js')));
});

test('#6418 every 5xx route catch logs the error or puts its message on the wire', () => {
  const report = auditRouteHandlerExceptionVisibility({
    root: ROOT,
    files: FILES,
    expectedFailures: REVIEWED_SWALLOWS,
  });
  assert.deepEqual(
    { unexpected: report.unexpected, stale: report.stale },
    { unexpected: [], stale: [] },
    `\n${formatVisibilityAudit(report)}\n`,
  );
});

test('#6418 the requeue swallow is not a reviewed exemption', () => {
  assert.equal(Object.hasOwn(REVIEWED_SWALLOWS, REQUEUE_SIGNATURE), false);
});

test('#6418 logRouteException returns a grepable diagnostic that includes the thrown message', () => {
  const described = describeRouteException(new Error('disposition planner exploded'));
  assert.equal(described.message, 'disposition planner exploded');
  const reported = logRouteException('POST /queue/:project/:id/requeue', new Error('disposition planner exploded'), { rowId: 10646 });
  assert.match(reported.diagnosticId, /^rte-/);
  assert.equal(reported.message, 'disposition planner exploded');
});

test('#6418 the historical requeue swallow is detected', () => {
  const historical = `
    app.post('/queue/:project/:id/requeue', async (req, res) => {
      try {
        await supersedeDisposition(Number(id));
      } catch (error) {
        return res.status(500).json({
          ok: false,
          error: 'SUPERSEDE_DISPOSITION_FAILED',
          code: 'SUPERSEDE_DISPOSITION_FAILED',
          classification: identity.classification,
          nextAction: 'recover_disposition',
        });
      }
    });
  `;
  const violations = findSwallowedRouteCatches(historical, QUEUE_ROUTES);
  assert.ok(
    violations.some(item => item.signature === REQUEUE_SIGNATURE),
    `expected ${REQUEUE_SIGNATURE}, got: ${violations.map(item => item.signature).join(', ')}`,
  );
});

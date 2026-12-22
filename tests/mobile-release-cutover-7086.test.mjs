import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  LEGACY_MOBILE_RELEASE_RETIRED_CODE,
  rejectLegacyMobileReleaseStart,
} from '../src/legacy-mobile-build-route-telemetry.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const releaseRoutes = readFileSync(new URL('../src/routes/release.js', import.meta.url), 'utf8');
const mobileProjectDetail = readFileSync(new URL('../orbit-mobile/src/components/ProjectDetail.tsx', import.meta.url), 'utf8');
const mobileApi = readFileSync(new URL('../orbit-mobile/src/services/api.ts', import.meta.url), 'utf8');
const legacyMobileProjects = readFileSync(new URL('../src/modules/mobile-projects.js', import.meta.url), 'utf8');
const apolloOperate = readFileSync(new URL('../src/apollo/bindings/operate.js', import.meta.url), 'utf8');

function sourceBetween(source, start, end) {
  const startIndex = source.indexOf(start);
  const endIndex = source.indexOf(end, startIndex + start.length);
  assert.ok(startIndex >= 0, `missing source marker: ${start}`);
  assert.ok(endIndex > startIndex, `missing source marker: ${end}`);
  return source.slice(startIndex, endIndex);
}

test('Mobile Builds has one reachable read-only history render and points release work to Dispatch', () => {
  const renderer = sourceBetween(
    dashboard,
    'async function loadPdMobileBuildsContent',
    '\nfunction _mbOpenExternal',
  );
  const historyOnlyReturn = renderer.indexOf('\n  return;');
  assert.ok(historyOnlyReturn > 0, 'history-only renderer must stop before retired controls');
  const reachable = renderer.slice(0, historyOnlyReturn);

  assert.match(reachable, /data-mobile-builds-mode="history-only"/);
  assert.match(reachable, /mbs\.recentBuilds\.map\(build => _mbRenderBuildEntry\(build\)\)/);
  assert.match(reachable, /Release actions moved to Dispatch/);
  assert.match(reachable, /pdOpenDispatchFromLegacy\('/);
  assert.doesNotMatch(reachable, /mbStartBuild|mbStartIosBuild|mbCancelBuild|mbOpenShipModal|mbSubmitShip/);
  assert.doesNotMatch(reachable, /method:\s*'POST'/);

  const opener = sourceBetween(dashboard, 'function pdOpenDispatchFromLegacy', '\nasync function loadPdMobileBuildsContent');
  assert.match(opener, /switchPdInnerTab\(winId, 'builds_1'\)/);
  assert.match(opener, /restorePdHiddenTab\(winId, 'builds_1'\)/);

  for (const [name, next] of [
    ['mbStartIosBuild', '// #6053'],
    ['mbStartBuild', 'async function mbCancelBuild'],
    ['mbCancelBuild', '// ---- Ship Modal ----'],
    ['mbOpenShipModal', 'function mbShipProductionGate'],
    ['mbSubmitShip', '// State maps keyed by cKey'],
  ]) {
    const action = sourceBetween(dashboard, `async function ${name}`, `\n${next}`);
    const retiredReturn = action.indexOf('\n  return;');
    assert.ok(retiredReturn > 0, `${name} must stop at its Dispatch redirect`);
    assert.match(action.slice(0, retiredReturn), /pdOpenDispatchFromLegacy\(cKey\)/);
  }

  const legacyRenderer = sourceBetween(legacyMobileProjects, 'function _buildsBodyHtml', '\n  // ── Retired ship-build modal');
  assert.match(legacyRenderer, /Read-only build history/);
  assert.match(legacyRenderer, /Release actions moved to Dispatch/);
  assert.doesNotMatch(legacyRenderer, /data-ob-pj-build-trigger|data-ob-pj-build-cancel/);
  const legacyExports = sourceBetween(legacyMobileProjects, 'g.MobileProjects = {', '\n  if (document.readyState');
  assert.doesNotMatch(legacyExports, /openShipBuildModal|shipBuildContentHtml|shipBuildState/);
});

test('Dispatch renders only configured modern lanes while preserving legacy rows as history', () => {
  const renderer = sourceBetween(dashboard, 'function _pbRenderBuilds', '\nconst _PB_LOG_STYLE');
  assert.match(renderer, /const config = releaseConfig;/);
  assert.match(renderer, /const laneCards = st\.lanes\.map\(lane => _pbRenderLane/);
  assert.doesNotMatch(renderer, /_pbRenderLegacyAndroidLane/);
  assert.doesNotMatch(renderer, /mbOpenShipModal/);
  assert.match(renderer, /Legacy Android rows remain read-only/);

  const drawer = sourceBetween(dashboard, 'function _pbRenderDrawer', '\nasync function _pbRefreshNodes');
  assert.match(drawer, /This historical record remains readable/);
  assert.doesNotMatch(drawer, /Review mobile ship|mbOpenShipModal/);
});

test('legacy history row renderer still renders pre-cutover records', () => {
  const rendererSource = sourceBetween(dashboard, 'function _mbRenderBuildEntry', '\nfunction _mbCleanupBuildStream');
  const render = new Function(
    'esc',
    '_mbTargetLabel',
    '_mbFormatDuration',
    '_mbRemoteBuildKey',
    `${rendererSource}; return _mbRenderBuildEntry;`,
  )(
    value => String(value),
    target => `Historical ${target}`,
    () => '5m',
    (node, id) => `${node}:${id}`,
  );
  const html = render({
    id: 41,
    target: 'android-release-aab',
    status: 'succeeded',
    exit_code: 0,
    started_at: '2026-07-19 10:00:00',
    duration_ms: 300000,
    artifactExists: false,
  });
  assert.match(html, /data-build-key="local:41"/);
  assert.match(html, /data-status="success"/);
  assert.match(html, /Historical android-release-aab/);
});

test('direct legacy write requests receive a stable Dispatch tombstone', () => {
  const response = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  rejectLegacyMobileReleaseStart('/api/projects/:slug/mobile-build')({}, response);
  assert.equal(response.statusCode, 410);
  assert.equal(response.body.ok, false);
  assert.equal(response.body.code, LEGACY_MOBILE_RELEASE_RETIRED_CODE);
  assert.equal(response.body.dispatch.tab, 'builds_1');
  assert.match(response.body.error, /Dispatch/);
});

test('every legacy write route records telemetry and refuses before old implementation code', () => {
  for (const route of [
    '/api/projects/:slug/mobile-build',
    '/api/projects/:slug/mobile-build/:id/cancel',
    '/api/builds/start',
    '/api/builds/cancel/:id',
    '/api/projects/:slug/ship',
  ]) {
    const routeIndex = server.indexOf(`'${route}'`);
    assert.ok(routeIndex >= 0, `missing ${route}`);
    const registration = server.slice(routeIndex, routeIndex + 500);
    assert.match(registration, new RegExp(`legacyMobileBuildRouteTelemetry\\('${route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'\\)`));
    assert.match(registration, new RegExp(`rejectLegacyMobileReleaseStart\\('${route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'\\)`));
  }
  assert.doesNotMatch(server, /new BuildRunner\s*\(/);

});

test('connected-Mac iOS starts remain on the modern release lifecycle', () => {
  const route = sourceBetween(
    releaseRoutes,
    "app.post('/release/mobile-build/:nodeId/:project'",
    "\n  app.get('/release/remote-builds/:nodeId/:project'",
  );
  assert.match(route, /createReleaseIntent/);
  assert.match(route, /requestRemoteBuild/);
  assert.doesNotMatch(route, /BuildRunner|rejectLegacyMobileReleaseStart/);

  const starter = sourceBetween(
    mobileProjectDetail,
    'const handleShipConfirmed',
    '\n  const handleBuildCancel',
  );
  assert.match(starter, /api\.startDispatchMobileBuild/);
  assert.doesNotMatch(starter, /api\.startMobileBuild/);
  assert.doesNotMatch(mobileApi, /startMobileBuild|cancelMobileBuild/);
});

test('Apollo direct mobile build action is a Dispatch tombstone, not another legacy writer', () => {
  assert.doesNotMatch(apolloOperate, /new BuildRunner\s*\(/);
  const triggerBuild = sourceBetween(apolloOperate, "export const triggerBuild = withAudit('orbit.triggerBuild'", '\n// ── orbit.triggerDeploy');
  assert.match(triggerBuild, /'Release start moved to Dispatch'/);
  assert.match(triggerBuild, /Open the project Dispatch tab/);
  assert.doesNotMatch(triggerBuild, /_buildRunnerFactory\(|\.start\(\)|getActiveBuild/);
});

test('the only retained UI cancellation path consumes Dispatch typed cancellation state', () => {
  const cancellation = sourceBetween(dashboard, 'async function pdBuildsCancelBuild', '\nvar _pdBuildsSettingsEditor');
  assert.match(cancellation, /['"]\/release\/build\/['"]\s*\+\s*[^;\n]+['"]\/cancel['"]/);
  assert.match(cancellation, /['"]\/release\/remote-build\/['"]\s*\+\s*[^;\n]+['"]\/cancel['"]/);
  assert.match(cancellation, /fetch\(route,\s*\{\s*method:\s*'POST'\s*\}\)/);
  assert.match(cancellation, /data\?\.status === 'cancelled'/);
  assert.match(cancellation, /row\.status = data\?\.status \|\| row\.status/);
  assert.doesNotMatch(cancellation, /\/api\/projects\/.*mobile-build/);

  const mobileCancellation = sourceBetween(mobileProjectDetail, 'const handleBuildCancel', '\n  const openCompletionDetail');
  assert.match(mobileCancellation, /activeBuildRef\.engine === 'legacy'/);
  assert.match(mobileCancellation, /api\.cancelRemoteDispatchBuild/);
  assert.match(mobileCancellation, /api\.cancelDispatchBuild/);
  assert.doesNotMatch(mobileCancellation, /api\.cancelMobileBuild/);
  assert.match(mobileProjectDetail, /activeBuildRef\?\.engine === 'dispatch'/);
});

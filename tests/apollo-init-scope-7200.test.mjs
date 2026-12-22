import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { findApolloUndefinedCalls } from '../scripts/check-duplicate-top-level-functions.mjs';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

const REMOVED_APOLLO_MODEL_FUNCTIONS = [
  '_apolloSaveSivantsApolloChat',
  '_apolloSyncSavedSubscriptionModel',
  '_apolloModelDefault',
  '_apolloCurrentModelEntry',
  '_apolloRenderModelSelector',
  '_apolloRerenderModelPicker',
  '_apolloModelToggleDropdown',
  '_apolloModelCloseDropdown',
  '_apolloOpenModelManage',
  '_apolloModelDetachOutsideClick',
  '_apolloModelSelect',
  '_apolloModelAddKey',
  '_apolloRefreshModelsAfterVaultChange',
  '_apolloPrefsSetModel',
];

test('dashboard classic scope resolves every direct Apollo init/sidebar call', () => {
  const result = findApolloUndefinedCalls();
  assert.deepEqual(result.parseErrors, []);
  assert.deepEqual(result.findings, []);
});

test('classic-scope regression catches a missing direct call and accepts a declared one', () => {
  const page = 'src/dashboard.html';
  const missing = new Map([
    [page, '<script>function initApolloAI() { missingApolloStartupFunction(); } function apolloLoadSidebar() { missingSidebarFunction(); }</script>'],
  ]);
  const missingResult = findApolloUndefinedCalls(page, { sourceByFile: missing });
  assert.deepEqual(missingResult.findings.map(({ name, function: owner }) => ({ name, owner })), [
    { name: 'missingApolloStartupFunction', owner: 'initApolloAI' },
    { name: 'missingSidebarFunction', owner: 'apolloLoadSidebar' },
  ]);

  const fixed = new Map([
    [page, '<script>function missingApolloStartupFunction() {} function missingSidebarFunction() {} function initApolloAI() { missingApolloStartupFunction(); } function apolloLoadSidebar() { missingSidebarFunction(); }</script>'],
  ]);
  assert.deepEqual(findApolloUndefinedCalls(page, { sourceByFile: fixed }).findings, []);

  const scopeGuard = readFileSync(new URL('../scripts/precommit-scope-guard.mjs', import.meta.url), 'utf8');
  assert.match(scopeGuard, /findApolloUndefinedCalls\(\)/);
  assert.match(scopeGuard, /apolloScope\.findings/);
});

test('the #7121 model-picker removals have no surviving references in Apollo sources', () => {
  const mobileSource = readFileSync(new URL('../orbit-mobile/src/components/Chat.tsx', import.meta.url), 'utf8');
  for (const name of REMOVED_APOLLO_MODEL_FUNCTIONS) {
    assert.equal(dashboard.includes(name), false, `dashboard.html still references removed ${name}`);
    assert.equal(mobileSource.includes(name), false, `mobile Chat.tsx still references removed ${name}`);
  }
});

test('hash-route Apollo failures are recorded and rendered as a visible banner', () => {
  const routeStart = dashboard.indexOf("if (window.location.hash === '#apollo')");
  const routeEnd = dashboard.indexOf('\n  // ── Auth gate:', routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart, 'Apollo hash-route block must be present');
  const route = dashboard.slice(routeStart, routeEnd);
  assert.match(route, /try\s*\{\s*return await initApolloAI\(\);/);
  assert.match(route, /window\._apolloRecordBootError\?\.\('init-failure'/);
  assert.match(route, /_apolloShowBootFailureBanner\(message\)/);

  const bannerStart = dashboard.indexOf('function _apolloShowBootFailureBanner(');
  const bannerEnd = dashboard.indexOf('\n}\n\n// Critical variables hoisted', bannerStart);
  assert.ok(bannerStart >= 0 && bannerEnd > bannerStart, 'Apollo boot banner helper must be present');
  const banner = dashboard.slice(bannerStart, bannerEnd);
  assert.match(banner, /apollo-boot-failure-banner/);
  assert.match(banner, /role.*alert/);
  assert.match(banner, /Apollo failed to start:/);
});

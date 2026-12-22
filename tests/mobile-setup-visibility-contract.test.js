import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const settings = readFileSync(resolve(__dirname, '../src/modules/settings.js'), 'utf8');
const settingsSidebar = readFileSync(resolve(__dirname, '../src/modules/settings-sidebar.js'), 'utf8');

test('mobile setup settings use flat persisted keys and optimistic toggle handlers', () => {
  assert.match(settings, /state\.settings\.mobileSetupHiddenFromSidebar === true/);
  assert.match(settings, /state\.settings\.mobileSetupAutoHideOnPair !== false/);
  assert.match(settings, /window\.mobileSetupShouldShow = _mobileSetupShowInSidebar;/);
  assert.match(settings, /mobileSetupSetHiddenFromSidebar\(this\)/);
  assert.match(settings, /mobileSetupSetAutoHideOnPair\(this\)/);
  assert.match(settings, /settingsSavePreference\(\s*'mobileSetupHiddenFromSidebar'/);
  assert.match(settings, /settingsSavePreference\(\s*'mobileSetupAutoHideOnPair'/);
  assert.doesNotMatch(settings, /_mobileSetupPrefsMatch/);
});

test('settings sidebar visibility refresh reads the shared mobile setup predicate', () => {
  assert.match(settingsSidebar, /window\.mobileSetupShouldShow\(\)/);
  assert.match(settingsSidebar, /ss\.hiddenTabs\.add\('mobile-setup'\)/);
  assert.match(settingsSidebar, /ss\.hiddenTabs\.delete\('mobile-setup'\)/);
});

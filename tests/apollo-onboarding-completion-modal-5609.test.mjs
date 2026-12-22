import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const apolloWindow = readFileSync(resolve('electron/apollo-window.js'), 'utf8');
const main = readFileSync(resolve('electron/main.js'), 'utf8');
const preload = readFileSync(resolve('electron/preload.cjs'), 'utf8');
const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');

test('onboarding completion temporarily removes visible Apollo and restores it afterwards', () => {
  assert.match(apolloWindow, /export function suspendApolloForOnboardingCompletion\(\)/);
  assert.match(apolloWindow, /apolloWindow\.hide\(\)/);
  assert.match(apolloWindow, /export function restoreApolloAfterOnboardingCompletion\(\)/);
  assert.match(apolloWindow, /apolloWindow\.showInactive\(\)/);
  assert.match(main, /ipcMain\.handle\('onboarding:completion-modal-apollo'/);
  assert.match(main, /BrowserWindow\.fromWebContents\(event\.sender\) !== win/);
  assert.match(preload, /setCompletionModalApolloState: \(action\) => ipcRenderer\.invoke\('onboarding:completion-modal-apollo', action\)/);
  assert.match(dashboard, /options\.source === 'completed-onboarding'/);
  assert.match(dashboard, /setCompletionModalApolloState\?\.\('suspend'\)/);
  assert.match(dashboard, /setCompletionModalApolloState\?\.\('restore'\)/);
  assert.match(dashboard, /window\.location\.hash === '#apollo'/);
});

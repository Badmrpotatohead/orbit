import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = dirname(fileURLToPath(import.meta.url));
const stateSource = readFileSync(resolve(__dirname, '../src/modules/state.js'), 'utf8');

function createStore() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    runScripts: 'dangerously',
    url: 'http://localhost/',
  });
  dom.window.eval(stateSource);
  return dom.window.orbitNotificationStore;
}

test('a shipped verdict retracts an earlier prompt failure toast for the queue row key', () => {
  const store = createStore();
  const promptToastKey = 'queue:5163';
  store.addNotification({
    type: 'error',
    message: 'orbit #5163 failed — transient runner error',
    category: 'prompt-failure',
    source: 'queue',
    meta: { promptToastKey },
  });

  store.setPipelineItem({
    queueRowId: 5163,
    promptNumber: 5163,
    project: 'orbit',
    terminalReason: { state: 'SHIPPED' },
  });

  assert.equal(store.notifications.items.some(item => item.meta?.promptToastKey === promptToastKey), false);
});

test('a terminal failed verdict retains exactly one keyed failure toast', () => {
  const store = createStore();
  const promptToastKey = 'queue:5164';
  store.addNotification({
    type: 'warning',
    message: 'orbit #5164 issue — retrying',
    category: 'prompt-transient',
    source: 'queue',
    meta: { promptToastKey },
  });

  store.reconcilePromptVerdict({
    promptToastKey,
    terminalState: 'FAILED',
    notification: {
      message: 'orbit #5164 failed — terminal verdict',
      category: 'prompt-failure',
      source: 'queue',
    },
  });

  const keyed = store.notifications.items.filter(item => item.meta?.promptToastKey === promptToastKey);
  assert.equal(keyed.length, 1);
  assert.equal(keyed[0].type, 'error');
  assert.match(keyed[0].message, /terminal verdict/);
});

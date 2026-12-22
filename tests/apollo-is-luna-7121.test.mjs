import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
const server = readFileSync(resolve('src/server.js'), 'utf8');
const chat = readFileSync(resolve('src/chat.js'), 'utf8');
const mobileUi = readFileSync(resolve('orbit-mobile/src/components/Chat.tsx'), 'utf8');
const mobileModule = readFileSync(resolve('src/modules/mobile-apollo.js'), 'utf8');


test('Apollo included routes resolve the chat setting while explicit BYOK selections stay explicit', () => {
  assert.match(server, /model: APOLLO_DEFAULT_MODEL,/);
  assert.match(chat, /if \(_apollo === true && !apolloGuidedQuestionRail && !explicitByok\)/);
  assert.match(chat, /resolveIncludedApolloChatModel\(config\)/);
  assert.match(server, /return resolveIncludedApolloChatModel\(loadConfig\(\)\)/);
  assert.equal(existsSync(resolve('src', 'mobile-' + 'chat.js')), false);
  assert.match(server, /\/api\/apollo\/chat/);
  assert.match(mobileModule, /\/api\/apollo\/chat/);
  assert.doesNotMatch(mobileModule, /MOBILE_APOLLO_MODELS|data-ob-ap-pref-model/);
});

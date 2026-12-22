// #4737 - Mobile Apollo TTS must not fall back to browser/system voices.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { APOLLO_VOICE_ID } from '../src/apollo-tts.js';

const source = readFileSync(resolve('orbit-mobile/src/components/Chat.tsx'), 'utf8');

test('Apollo configured TTS voice is British James', () => {
  assert.equal(APOLLO_VOICE_ID, 'lUTamkMw7gOzZbFIwmq4');
});

test('mobile Apollo chat never speaks via browser Web Speech fallback', () => {
  assert.doesNotMatch(source, /new\s+SpeechSynthesisUtterance/);
  assert.doesNotMatch(source, /\.speechSynthesis\.speak\(/);
});

test('manual speaker button plays the returned Apollo audio stream', () => {
  const start = source.indexOf('const handleVoiceToggle = async () => {');
  assert.notEqual(start, -1, 'handleVoiceToggle must exist');
  const end = source.indexOf('const sendMessage = async () => {', start);
  assert.notEqual(end, -1, 'handleVoiceToggle block must end before sendMessage');
  const block = source.slice(start, end);

  assert.match(block, /await\s+playApolloTts\(lastAssistantText,\s*currentConversationId\s*\|\|\s*undefined,\s*true\)/);
  assert.doesNotMatch(block, /api\.speakApollo/);
});

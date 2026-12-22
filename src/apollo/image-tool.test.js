// ============================================================
// Apollo Image Studio tool-call contract tests
// ============================================================
// Run via: node --test src/apollo/image-tool.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APOLLO_IMAGE_GENERATE_TOOL,
  apolloImageErrorEnvelope,
  apolloImageSuccessEnvelope,
  apolloToolNotFoundEnvelope,
  normalizeApolloImageToolName,
  parseImageStudioSseText,
} from './image-tool.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('canonical and legacy image tool names normalize to orbit_image_generate', () => {
  for (const name of [
    'orbit_image_generate',
    'generate_image',
    'is_generate_image',
    'is.generateImages',
    'mcp.orbit.is_generate_image',
  ]) {
    assert.equal(normalizeApolloImageToolName(name), APOLLO_IMAGE_GENERATE_TOOL, name);
  }
});

test('unsupported Sivants Studio tool names do not silently normalize', () => {
  assert.equal(normalizeApolloImageToolName('is.generateVideo'), null);
  assert.equal(normalizeApolloImageToolName('mcp.orbit.is_generate_video'), null);
});

test('Sivants Studio SSE payloads parse into a standardized success envelope with artifact', () => {
  const sse = [
    'data: {"type":"chunk","text":"working"}',
    'data: {"type":"done","results":[{"filePath":"C:/tmp/orbit.png","fileUri":"file:///C:/tmp/orbit.png"}],"passNumber":7,"outputDir":"C:/tmp","costCredits":1}',
    '',
  ].join('\n');
  const done = parseImageStudioSseText(sse).find((evt) => evt.type === 'done');
  const env = apolloImageSuccessEnvelope(done, {
    prompt: 'test prompt',
    conversationId: 'conversation-1',
  });
  assert.equal(env.ok, true);
  assert.equal(env.tool, APOLLO_IMAGE_GENERATE_TOOL);
  assert.equal(env.canonicalTool, APOLLO_IMAGE_GENERATE_TOOL);
  assert.equal(env.filePath, 'C:/tmp/orbit.png');
  assert.equal(env.file_path, 'C:/tmp/orbit.png');
  assert.equal(env.preview_url, 'file:///C:/tmp/orbit.png');
  assert.equal(env.data.filePath, 'C:/tmp/orbit.png');
  assert.equal(env.artifact.type, 'image');
  assert.equal(env.artifact.conversationId, 'conversation-1');
});

test('error and unsupported-tool envelopes are human-readable and structured', () => {
  const credit = apolloImageErrorEnvelope('Not enough credits.', {
    code: 'INSUFFICIENT_CREDITS',
    status: 402,
  });
  assert.equal(credit.ok, false);
  assert.equal(credit.error, true);
  assert.equal(credit.status, 402);
  assert.equal(credit.code, 'INSUFFICIENT_CREDITS');
  assert.equal(credit.message, 'Not enough credits.');
  assert.equal(credit.summary, 'Not enough credits.');

  const missing = apolloToolNotFoundEnvelope('is.generateVideo');
  assert.equal(missing.code, 'TOOL_NOT_FOUND');
  assert.equal(missing.message, 'Tool Not Found: is.generateVideo');
});

test('dashboard action marker path dispatches through canonical Apollo tool-call and emits artifacts', () => {
  const html = readFileSync(resolve(ROOT, 'src/dashboard.html'), 'utf8');
  const start = html.indexOf('async function handleGenerateImage');
  const end = html.indexOf('async function handleReadFile');
  assert.ok(start !== -1 && end !== -1, 'handleGenerateImage block not found');
  const body = html.slice(start, end);
  assert.match(body, /\/api\/apollo\/tool-call/);
  assert.match(body, /name:\s*'orbit_image_generate'/);
  assert.match(body, /apolloArtifacts\?\.emit\?\.\(result\.artifact\)/);
  assert.match(html, /is_generate_image:\s*handleGenerateImage/);
});

test('server documents a single Apollo API path and shared Sivants Studio service endpoint', () => {
  const server = readFileSync(resolve(ROOT, 'src/server.js'), 'utf8');
  assert.match(server, /app\.post\('\/api\/apollo\/tool-call'/);
  assert.match(server, /async function _runApolloImageGenerateTool/);
  assert.match(server, /normalizeApolloImageToolName\(toolName\)/);
  assert.match(server, /http:\/\/localhost:\$\{isPort\}\/api\/generate/);
});

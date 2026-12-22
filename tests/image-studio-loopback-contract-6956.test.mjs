import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { checkImageStudioHealth } from '../src/image-studio-process.js';
import { localServiceUrl } from '../src/local-origin.js';

const root = process.cwd();
const dashboard = readFileSync(join(root, 'src', 'dashboard.html'), 'utf8');

function dashboardFunction(name, nextName) {
  const start = dashboard.indexOf(`function ${name}(`);
  const nextSignature = nextName.includes('function ') ? nextName : `function ${nextName}(`;
  const end = dashboard.indexOf(nextSignature, start);
  assert.ok(start >= 0 && end > start, `dashboard must keep ${name} before ${nextName}`);
  return dashboard.slice(start, end);
}

test('the Image Studio frame consumes the successful health probe origin', async () => {
  const originalFetch = globalThis.fetch;
  let probeUrl = null;
  globalThis.fetch = async (url) => {
    probeUrl = String(url);
    return { status: 200, text: async () => '{"ok":true}' };
  };
  try {
    const health = await checkImageStudioHealth(4854);
    const frameFactory = new Function(`${dashboardFunction('buildImageStudioFrameUrl', '_navigateImageStudioFrame')} return buildImageStudioFrameUrl;`);
    const buildFrameUrl = frameFactory();
    const frameUrl = buildFrameUrl(health.origin, { orbit_embedded: '1', orbit_port: '4853' });

    assert.equal(probeUrl, localServiceUrl(4854, '/api/health'));
    assert.equal(new URL(frameUrl).host, new URL(probeUrl).host);
    assert.equal(new URL(frameUrl).hostname, '127.0.0.1');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a failed Image Studio frame navigation replaces the blank frame with Retry', () => {
  const script = [
    'var _imageStudioModeLoadState = \'idle\';',
    'var _imageStudioFrameLoadTimer = null;',
    'var _imageStudioFrameNavigationCleanup = null;',
    'const esc = (value) => String(value);',
    dashboardFunction('_showImageStudioFrameLoadError', 'buildImageStudioFrameUrl'),
    dashboardFunction('buildImageStudioFrameUrl', '_navigateImageStudioFrame'),
    dashboardFunction('_navigateImageStudioFrame', 'async function renderImageStudioView'),
    'return { _navigateImageStudioFrame, state: () => _imageStudioModeLoadState };',
  ].join('\n');
  const { _navigateImageStudioFrame, state } = new Function(script)();
  const frame = new EventTarget();
  frame.style = {};
  frame.attributes = new Map();
  frame.setAttribute = (name, value) => frame.attributes.set(name, value);
  frame.removeAttribute = (name) => frame.attributes.delete(name);
  const status = { style: {}, innerHTML: '' };

  _navigateImageStudioFrame(frame, status);
  frame.setAttribute('src', 'http://127.0.0.1:4854/');
  frame.dispatchEvent(new Event('error'));

  assert.equal(frame.attributes.has('src'), false);
  assert.equal(frame.style.display, 'none');
  assert.equal(status.style.display, 'flex');
  assert.match(status.innerHTML, /Sivants Studio couldn't load/);
  assert.match(status.innerHTML, /Retry/);
  assert.equal(state(), 'error');
});

test('Image Studio request sites use the shared IPv4 local-service URL builder', () => {
  const sourceFiles = [
    'src/apollo/bindings/imagestudio.js',
    'src/image-studio-process.js',
    'src/mcp-tools/billing.js',
    'src/mobile-icons.js',
    'src/mobile-image.js',
    'src/mobile-library.js',
    'src/mobile-video.js',
    'src/routes/onboarding.js',
    'src/server.js',
    'src/tools.js',
  ];
  for (const file of sourceFiles) {
    const source = readFileSync(join(root, file), 'utf8');
    assert.match(source, /localServiceUrl/, `${file} must use localServiceUrl for Image Studio`);
  }
  assert.doesNotMatch(
    dashboardFunction('renderImageStudioView', 'retryImageStudioMode'),
    /http:\/\/localhost:\$\{studioPort\}/,
    'the frame must not independently select localhost',
  );
});

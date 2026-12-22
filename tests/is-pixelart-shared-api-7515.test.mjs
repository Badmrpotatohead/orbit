import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import * as espree from 'espree';

import { createBillingToolCategory } from '../src/mcp-tools/billing.js';
import { CONTROL_PLANE_WRITE_TOOLS } from '../src/mcp-repo-effect-classifier.js';
import { MCP_WRITE_TOOL_NAMES } from '../src/mcp-tool-effects.js';

const definitionSource = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');

function toolSchema(name) {
  let match = null;
  function visit(node) {
    if (!node || typeof node !== 'object' || match) return;
    if (node.type === 'ObjectExpression') {
      const objectName = node.properties.find(property => property.key?.name === 'name')?.value?.value;
      const schema = node.properties.find(property => property.key?.name === 'inputSchema')?.value;
      if (objectName === name && schema) match = vm.runInNewContext(`(${definitionSource.slice(...schema.range)})`);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  }
  visit(espree.parse(definitionSource, { ecmaVersion: 'latest', sourceType: 'module', range: true }));
  return match;
}

const plans = {
  'tileset-topdown': { lower_description: 'grass', upper_description: 'stone', transition_description: '', tile_size: 16, outline: null, shading: null, detail: null, text_guidance_scale: 8, tile_strength: 1, tileset_adherence: 100, tileset_adherence_freedom: 500, transition_size: 0, seed: null },
  'tileset-sidescroller': { lower_description: 'grass ledge', lower_base_tile_id: null, transition_description: '', tile_size: 16, outline: null, shading: null, detail: null, text_guidance_scale: 8, tile_strength: 1, tileset_adherence: 100, tileset_adherence_freedom: 500, transition_size: 0, seed: null },
  'tileset-isometric': { description: 'stone block', image_size: { width: 32, height: 32 }, isometric_tile_shape: 'block', text_guidance_scale: 8, outline: 'lineless', shading: 'basic shading', detail: 'medium detail', isometric_tile_size: 16, seed: null, init_image_strength: 300 },
  'map-objects': { description: 'oak tree', image_size: { width: 128, height: 128 }, view: 'high top-down', outline: 'single color outline', shading: 'medium shading', detail: 'medium detail', text_guidance_scale: 8, seed: null },
  'object-1dir': { description: 'wooden chest', view: 'top-down', size: 64 },
  'object-8dir': { description: 'armored knight' },
  'object-states': { sourceObjectId: 'object-state-source', edit_description: 'covered in frost', seed: null },
  'object-animation': { sourceObjectId: 'object-animation-source', animation_description: 'gentle idle', directions: ['south'], frame_count: 8 },
  sprites: { prompt: 'small forest ranger', size: 64 },
};

const startPaths = new Map([
  ['tileset-topdown', '/api/pixellab/create-tileset'],
  ['tileset-sidescroller', '/api/pixellab/create-tileset-sidescroller'],
  ['tileset-isometric', '/api/pixellab/create-isometric-tile'],
  ['map-objects', '/api/pixellab/map-objects'],
  ['object-1dir', '/api/pixellab/create-1-direction-object'],
  ['object-8dir', '/api/pixellab/create-8-direction-object'],
  ['object-states', '/api/pixellab/objects/object-state-source/states'],
  ['object-animation', '/api/pixellab/objects/object-animation-source/animations'],
  ['sprites', '/api/pixellab/generate'],
]);

test('#7515 registers one dispatcher with all nine scoped plan schemas and write classification', () => {
  const schema = toolSchema('is_pixelart_generate');
  assert.ok(schema);
  assert.deepEqual([...schema.required].sort(), ['outputDir', 'params', 'tool']);
  assert.deepEqual([...schema.properties.tool.enum], Object.keys(plans));
  assert.deepEqual(Array.from(schema.properties.params.oneOf, option => option.title), Object.keys(plans));
  assert.equal(schema.properties.outputDir.type, 'string');
  assert.ok(MCP_WRITE_TOOL_NAMES.has('is_pixelart_generate'));
  assert.ok(CONTROL_PLANE_WRITE_TOOLS.has('is_pixelart_generate'));
});

test('#7515 map-object MCP options match the native Image Studio route contract', () => {
  const schema = toolSchema('is_pixelart_generate');
  const mapObject = schema.properties.params.oneOf.find(option => option.title === 'map-objects');
  assert.deepEqual(Array.from(mapObject.properties.outline.enum), ['single color outline', 'selective outline', 'lineless']);
  assert.deepEqual(Array.from(mapObject.properties.shading.enum), ['flat shading', 'basic shading', 'medium shading', 'detailed shading']);
  assert.deepEqual(Array.from(mapObject.properties.detail.enum), ['low detail', 'medium detail', 'high detail']);
});

test('#7515 dispatches all nine tools through their native Image Studio routes', async () => {
  const savedFetch = globalThis.fetch;
  const outputDir = mkdtempSync(join(tmpdir(), 'orbit-pixelart-7515-'));
  const calls = [];
  const outputs = new Map();
  let operation = 0;
  globalThis.fetch = async (url, init = {}) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/health') return Response.json({ ok: true });
    calls.push({ pathname, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (pathname === '/api/pixellab/generate') return Response.json({ images: [{ base64: 'c3ByaXRl', mimeType: 'image/png' }] });
    if (pathname === '/api/pixellab/create-1-direction-object') {
      return Response.json({ operationId: 'plop_review_fixture_1234567890', status: 'review_required', candidate_count: 4, next_action: 'select_frames' });
    }
    if (pathname.endsWith('/tileset')) return Response.json({ status: 'completed', tileset: { tiles: Array.from({ length: 16 }, (_, index) => ({ id: `t${index}`, image: { base64: 'b3V0cHV0', format: 'png' }, description: { long: 'x'.repeat(500) } })) } });
    if (pathname.includes('/operations/')) return Response.json({ image: { base64: 'b3V0cHV0' }, status: 'completed' });
    operation += 1;
    return Response.json({ operationId: `plop_completed_fixture_${String(operation).padStart(20, '0')}`, status: 'completed', pricing: { usd: 0.01 } });
  };
  const billing = createBillingToolCategory({ config: { projects: {} } });
  try {
    for (const [tool, params] of Object.entries(plans)) {
      const result = await billing.execute('is_pixelart_generate', { tool, params, outputDir });
      assert.equal(result.isError, undefined, `${tool}: ${result.content[0].text}`);
      const parsed = JSON.parse(result.content[0].text);
      outputs.set(tool, parsed);
      assert.ok(result.content[0].text.length < 10_000, `${tool} response must stay below the MCP backstop`);
      assert.equal(parsed.ok, true, tool);
      assert.equal(parsed.tool, tool);
      assert.equal(parsed.outputDir, outputDir);
      if (tool === 'object-1dir') {
        assert.equal(parsed.code, 'REVIEW_REQUIRED');
        assert.equal(parsed.gate, 'candidate-review-before-reference');
      } else {
        assert.equal(parsed.status, 'completed');
      }
      assert.ok(calls.some(call => call.pathname === startPaths.get(tool)), `missing native route for ${tool}`);
    }
    const spriteBody = calls.find(call => call.pathname === '/api/pixellab/generate').body;
    assert.deepEqual(spriteBody, { prompt: plans.sprites.prompt, model: 'bitforge', width: 64, height: 64, variations: 1 });
    assert.ok(existsSync(join(outputDir, 'sprites-base-1.png')));
    assert.ok(existsSync(outputs.get('tileset-topdown').manifestPath));
    assert.ok(existsSync(outputs.get('tileset-sidescroller').manifestPath));
    assert.equal(calls.find(call => call.pathname.endsWith('/states')).body.sourceObjectId, undefined);
    assert.equal(calls.find(call => call.pathname.endsWith('/animations')).body.sourceObjectId, undefined);
  } finally {
    globalThis.fetch = savedFetch;
    rmSync(outputDir, { recursive: true, force: true });
  }
});

test('#7515 refuses gate bypasses and preserves native entitlement failures', async () => {
  const savedFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/health') return Response.json({ ok: true });
    calls.push(pathname);
    return Response.json({ ok: false, code: 'ENTITLEMENT_BLOCKED', error: 'PixelLab entitlement is unavailable.' }, { status: 403 });
  };
  const billing = createBillingToolCategory({ config: { projects: {} } });
  const outputDir = mkdtempSync(join(tmpdir(), 'orbit-pixelart-7515-gates-'));
  try {
    const bypass = await billing.execute('is_pixelart_generate', {
      tool: 'object-1dir',
      params: { ...plans['object-1dir'], style_images: [{ base64: 'bypass' }] },
      outputDir,
    });
    assert.equal(bypass.isError, true);
    assert.match(bypass.content[0].text, /INVALID_PIXELART_PLAN/);
    assert.equal(calls.length, 0);

    const noReference = await billing.execute('is_pixelart_generate', {
      tool: 'object-states', params: { edit_description: 'frozen' }, outputDir,
    });
    assert.equal(noReference.isError, true);
    assert.match(noReference.content[0].text, /sourceObjectId/);
    assert.equal(calls.length, 0);

    const blocked = await billing.execute('is_pixelart_generate', { tool: 'object-8dir', params: plans['object-8dir'], outputDir });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /ENTITLEMENT_BLOCKED/);
    assert.deepEqual(calls, ['/api/pixellab/create-8-direction-object']);
  } finally {
    globalThis.fetch = savedFetch;
    rmSync(outputDir, { recursive: true, force: true });
  }
});

test('#7515 global generation cancellation aborts an in-flight Pixel Art dispatcher', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/health' || pathname === '/api/generate/cancel') return Response.json({ ok: true });
    if (pathname === '/api/pixellab/create-8-direction-object') {
      return Response.json({ operationId: 'plop_pending_fixture_1234567890', status: 'processing' });
    }
    throw new Error(`unexpected request: ${pathname}`);
  };
  const billing = createBillingToolCategory({ config: { projects: {} } });
  const outputDir = mkdtempSync(join(tmpdir(), 'orbit-pixelart-7515-cancel-'));
  try {
    const generation = billing.execute('is_pixelart_generate', { tool: 'object-8dir', params: plans['object-8dir'], outputDir });
    await Promise.resolve();
    const cancelled = await billing.execute('is_cancel_generation', {});
    assert.equal(cancelled.isError, undefined);
    const result = await generation;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /IS_CANCELLED/);
  } finally {
    globalThis.fetch = savedFetch;
    rmSync(outputDir, { recursive: true, force: true });
  }
});

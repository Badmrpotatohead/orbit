import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as espree from 'espree';
import sharp from 'sharp';
import { createBillingToolCategory } from '../src/mcp-tools/billing.js';

const ORBIT_ROOT = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const source = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
const schemas = new Map();
function visit(node) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'ObjectExpression') {
    const name = node.properties.find(p => p.key?.name === 'name')?.value?.value;
    const schema = node.properties.find(p => p.key?.name === 'inputSchema')?.value;
    if (name?.startsWith('is_') && schema) schemas.set(name, vm.runInNewContext(`(${source.slice(...schema.range)})`));
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') visit(value);
  }
}
visit(espree.parse(source, { ecmaVersion: 'latest', sourceType: 'module', range: true }));
const retired = {
  is_topup_credits: ['amount'], is_world_gen_start: ['prompt'], is_generate_video: ['imageUrl', 'model', 'elements'],
  is_generate_icon_batch: ['mode', 'prompt'], is_refine_image: ['provider', 'strength'], is_upscale_image: ['provider'],
  is_editor_kontext_edit: ['imageUrl', 'projectId'], is_editor_inpaint: ['imageUrl', 'maskUrl'],
  is_editor_outpaint: ['imageUrl'], is_editor_restore_photo: ['imageUrl', 'hd'],
  is_generate_image: ['negativePrompt', 'transparentBackground'], is_generate_image_b64: ['negativePrompt', 'transparentBackground'],
  is_list_passes: ['limit', 'offset'], is_remove_background: ['imagePath'], is_delete_icon_generation: ['sessionId', 'passId'],
  is_save_pass_metadata: ['projectId'], is_create_character: ['description', 'imageDataUri'],
  is_update_character: ['description', 'imageDataUri'], is_cancel_generation: ['generationId'],
};
test('retired inputs are neither advertised nor silently accepted', async () => {
  const billing = createBillingToolCategory({ config: { projects: {} } });
  for (const [name, fields] of Object.entries(retired)) {
    for (const field of [...fields, 'idempotencyKey']) {
      assert.equal(schemas.get(name).properties[field], undefined, `${name}.${field}`);
      const result = await billing.execute(name, { [field]: 'obsolete' });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Unsupported input/);
    }
  }
  for (const [name, schema] of schemas) {
    for (const field of schema.required || []) assert.ok(schema.properties[field], `${name} requires undeclared ${field}`);
  }
});
test('schemas require native amounts, deletion scope, icon prompts, and character references', () => {
  assert.ok(schemas.get('is_topup_credits').required.includes('amount_cents'));
  assert.ok(schemas.get('is_delete_pass').required.includes('outputDir'));
  assert.ok(schemas.get('is_generate_icon_batch').required.includes('icons'));
  assert.ok(schemas.get('is_create_character').required.includes('reference_images'));
  for (const name of ['is_editor_kontext_edit', 'is_editor_inpaint', 'is_editor_outpaint', 'is_editor_restore_photo']) {
    assert.equal(schemas.get(name).properties.imageDataUri.pattern, '^data:image/');
  }
});
test('image generation schemas expose reference modes and exact dimensions without breaking aspect-ratio calls', () => {
  for (const name of ['is_generate_image', 'is_generate_image_b64']) {
    const schema = schemas.get(name);
    assert.deepEqual(Array.from(schema.properties.referenceMode.enum), ['structural', 'style']);
    assert.equal(schema.properties.imagePath.type, 'string');
    assert.equal(schema.properties.strength.minimum, 0);
    assert.equal(schema.properties.strength.maximum, 1);
    assert.equal(schema.properties.width.type, 'integer');
    assert.equal(schema.properties.height.type, 'integer');
    assert.equal(schema.properties.provider.type, 'string');
    assert.equal(schema.required.includes('model'), false);
    assert.equal(schema.required.includes('aspectRatio'), false);
    assert.equal(JSON.stringify(schema.anyOf), JSON.stringify([{ required: ['aspectRatio'] }, { required: ['width', 'height'] }]));
  }
});
test('image tools convert approved references, distinguish structural/style mode, and materialize exact dimensions', async () => {
  const scratchRoot = join(ORBIT_ROOT, '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const workspace = mkdtempSync(join(scratchRoot, 'image-mcp-'));
  const referencePath = join(workspace, 'reference.png');
  await sharp({ create: { width: 96, height: 128, channels: 4, background: '#22aa66' } }).png().toFile(referencePath);

  const savedFetch = globalThis.fetch;
  const requestBodies = [];
  const requestPaths = [];
  let generation = 0;
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).endsWith('/api/health')) return Response.json({ ok: true });
    assert.match(String(url), /\/api\/(?:generate|refine)$/);
    const body = JSON.parse(options.body);
    requestBodies.push(body);
    requestPaths.push(new URL(url).pathname);
    generation += 1;
    const outputPath = join(workspace, `generated-${generation}.png`);
    await sharp({ create: { width: 80, height: 80, channels: 4, background: '#336699' } }).png().toFile(outputPath);
    return new Response(`data: ${JSON.stringify({ type: 'done', passNumber: generation, results: [{ filePath: outputPath, fileUri: `file://${generation}` }] })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  };

  try {
    const billing = createBillingToolCategory({ config: { projects: {} } });
    const structural = await billing.execute('is_generate_image', {
      prompt: 'preserve this layout', model: 'flux-dev', imagePath: referencePath,
      referenceMode: 'structural', strength: 0.2, width: 1120, height: 1824,
    }, { workingSessionWorkspaceRoot: workspace });
    assert.equal(structural.isError, undefined);
    assert.match(requestBodies[0].img2imgImage, /^data:image\/png;base64,/);
    assert.equal(requestBodies[0].img2imgStrength, 0.2);
    assert.equal(requestBodies[0].referenceImage, undefined);
    assert.equal(requestBodies[0].imagePath, undefined);
    assert.equal(requestBodies[0].width, 1120);
    assert.equal(requestBodies[0].height, 1824);
    assert.equal(requestPaths[0], '/api/generate');
    const structuralJson = JSON.parse(structural.content[0].text);
    assert.equal(structuralJson.model, 'flux-dev');
    assert.equal(structuralJson.endpoint, '/api/generate');
    assert.deepEqual(structuralJson.dimensions, { width: 1120, height: 1824 });
    const metadata = await sharp(structuralJson.images[0].path).metadata();
    assert.deepEqual({ width: metadata.width, height: metadata.height }, { width: 1120, height: 1824 });

    const style = await billing.execute('is_generate_image_b64', {
      prompt: 'use this visual language', model: 'flux-pro', width: 320, height: 512,
      imagePath: referencePath, referenceMode: 'style',
    }, { workingSessionWorkspaceRoot: workspace });
    assert.equal(style.isError, undefined);
    assert.match(requestBodies[1].imageUrl, /^data:image\/png;base64,/);
    assert.equal(requestBodies[1].mode, 'style');
    assert.equal(requestBodies[1].img2imgImage, undefined);
    assert.equal(requestBodies[1].width, 320);
    assert.equal(requestBodies[1].height, 512);
    assert.equal(requestPaths[1], '/api/refine');
    assert.equal(style.content[1].type, 'image');
    const styleJson = JSON.parse(style.content[0].text);
    assert.equal(styleJson.model, 'FLUX1.1 [pro]');
    assert.equal(styleJson.endpoint, '/api/refine');
    const styleMetadata = await sharp(styleJson.images[0].path).metadata();
    assert.deepEqual({ width: styleMetadata.width, height: styleMetadata.height }, { width: 320, height: 512 });
  } finally {
    globalThis.fetch = savedFetch;
    rmSync(workspace, { recursive: true, force: true });
  }
});
test('style reference generation fails closed for unsupported models and verifies relay provenance', async () => {
  const scratchRoot = join(ORBIT_ROOT, '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const workspace = mkdtempSync(join(scratchRoot, 'image-mcp-style-contract-'));
  const referencePath = join(workspace, 'reference.png');
  await sharp({ create: { width: 64, height: 64, channels: 4, background: '#663399' } }).png().toFile(referencePath);

  const savedFetch = globalThis.fetch;
  const paidRequests = [];
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).endsWith('/api/health')) return Response.json({ ok: true });
    const path = new URL(url).pathname;
    const body = JSON.parse(options.body);
    paidRequests.push({ path, body });
    if (path === '/api/refine') {
      return Response.json({ results: [{ filePath: null, fileUri: 'fixture-style' }] });
    }
    return new Response(`data: ${JSON.stringify({ type: 'done', model: 'gpt-image-2-5', results: [{ filePath: null, fileUri: 'fixture-structural' }] })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  };

  try {
    const billing = createBillingToolCategory({ config: { projects: {} } });
    for (const name of ['is_generate_image', 'is_generate_image_b64']) {
      const refused = await billing.execute(name, {
        prompt: 'use the reference style', model: 'gpt-image-2-5', aspectRatio: 'square',
        imagePath: referencePath, referenceMode: 'style',
      }, { workingSessionWorkspaceRoot: workspace });
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /STYLE_REFERENCE_MODEL_UNSUPPORTED/);
    }
    assert.deepEqual(paidRequests, [], 'unsupported style requests must not call the relay');

    const defaultStyle = await billing.execute('is_generate_image', {
      prompt: 'use the reference style', aspectRatio: 'square', imagePath: referencePath, referenceMode: 'style',
    }, { workingSessionWorkspaceRoot: workspace });
    assert.equal(defaultStyle.isError, undefined);
    assert.deepEqual(JSON.parse(defaultStyle.content[0].text).model, 'FLUX1.1 [pro]');
    assert.equal(JSON.parse(defaultStyle.content[0].text).endpoint, '/api/refine');
    assert.equal(paidRequests[0].path, '/api/refine');
    assert.match(paidRequests[0].body.imageUrl, /^data:image\/png;base64,/);
    assert.equal(paidRequests[0].body.prompt, 'use the reference style');
    assert.equal(paidRequests[0].body.mode, 'style');
    assert.equal(paidRequests[0].body.numImages, 1);
    assert.equal(paidRequests[0].body.projectId, 'orbit');
    assert.equal(paidRequests[0].body.aspectRatio, 'square');

    const mismatch = await billing.execute('is_generate_image', {
      prompt: 'preserve the structure', model: 'flux-pro', aspectRatio: 'square',
      imagePath: referencePath, referenceMode: 'structural',
    }, { workingSessionWorkspaceRoot: workspace });
    assert.equal(mismatch.isError, true);
    assert.match(mismatch.content[0].text, /IS_GENERATION_MODEL_MISMATCH/);
    assert.match(mismatch.content[0].text, /gpt-image-2-5/);
    assert.match(mismatch.content[0].text, /\/api\/generate/);
  } finally {
    globalThis.fetch = savedFetch;
    rmSync(workspace, { recursive: true, force: true });
  }
});
test('image tools preserve text-only payloads and reject out-of-workspace references before reading', async () => {
  const scratchRoot = join(ORBIT_ROOT, '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const workspace = mkdtempSync(join(scratchRoot, 'image-mcp-boundary-'));
  const allowlistedRoot = mkdtempSync(join(scratchRoot, 'image-mcp-allowlist-'));
  const allowlistedImage = join(allowlistedRoot, 'allowed.png');
  await sharp({ create: { width: 64, height: 64, channels: 4, background: '#553399' } }).png().toFile(allowlistedImage);
  const savedFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).endsWith('/api/health')) return Response.json({ ok: true });
    bodies.push(JSON.parse(options.body));
    return new Response('data: {"type":"done","passNumber":1,"results":[{"filePath":null,"fileUri":"fixture"}]}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const billing = createBillingToolCategory({ config: {
      projects: { orbit: { path: workspace } },
      imageStudio: { imagePathAllowlist: [allowlistedRoot] },
    } });
    for (const name of ['is_generate_image', 'is_generate_image_b64']) {
      const result = await billing.execute(name, { prompt: 'text only', model: 'flux-dev', aspectRatio: 'portrait' });
      assert.equal(result.isError, undefined);
    }
    for (const body of bodies) {
      assert.equal(body.aspectRatio, 'portrait');
      assert.equal(body.img2imgImage, undefined);
      assert.equal(body.referenceImage, undefined);
      assert.equal(body.width, undefined);
      assert.equal(body.height, undefined);
    }
    const allowlisted = await billing.execute('is_generate_image', {
      prompt: 'allowed style', model: 'flux-pro', aspectRatio: 'square',
      imagePath: allowlistedImage, referenceMode: 'style',
    });
    assert.equal(allowlisted.isError, undefined);
    assert.match(bodies.at(-1).imageUrl, /^data:image\/png;base64,/);
    assert.equal(bodies.at(-1).mode, 'style');
    const rejected = await billing.execute('is_generate_image', {
      prompt: 'blocked', model: 'flux-dev', aspectRatio: 'square',
      imagePath: join(ORBIT_ROOT, 'src', 'mcp-server.js'), referenceMode: 'structural',
    });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /outside the configured workspace/);
    assert.doesNotMatch(rejected.content[0].text, /data:image|base64/i);
  } finally {
    globalThis.fetch = savedFetch;
    rmSync(workspace, { recursive: true, force: true });
    rmSync(allowlistedRoot, { recursive: true, force: true });
  }
});
test('HTTP errors, empty generations, failed streams and zero deletions are MCP failures', async () => {
  const savedFetch = globalThis.fetch;
  let reply;
  globalThis.fetch = async url => String(url).endsWith('/api/health')
    ? Response.json({ ok: true }) : reply();
  const billing = createBillingToolCategory({ config: { projects: {} } });
  try {
    for (const makeReply of [() => Response.json({ error: 'bad body' }, { status: 400 }), () => Response.json({ error: 'failed' }), () => Response.json({ deleted: false })]) {
      reply = makeReply;
      assert.equal((await billing.execute('is_delete_world', { worldId: 'fixture' })).isError, true);
    }
    reply = () => Response.json({ deleted: 0 });
    assert.equal((await billing.execute('is_delete_pass', { passId: 'fixture-pass1-v1.png', outputDir: 'fixture' })).isError, true);
    for (const name of ['is_generate_image', 'is_generate_image_b64', 'is_generate_preview']) {
      reply = () => new Response('data: {"type":"done","results":[]}\n\n', { headers: { 'content-type': 'text/event-stream' } });
      assert.equal((await billing.execute(name, { prompt: 'fixture' })).isError, true);
    }
    for (const [name, events] of [
      ['is_generate_video', [{ type: 'error', message: 'provider failed' }]],
      ['is_generate_icon_batch', [{ type: 'batch-done', completedIcons: 0 }]],
      ['is_generate_icon_batch', [{ type: 'icon-error' }, { type: 'batch-done', completedIcons: 1 }]],
    ]) {
      reply = () => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
      assert.equal((await billing.execute(name, {})).isError, true);
    }
  } finally { globalThis.fetch = savedFetch; }
});

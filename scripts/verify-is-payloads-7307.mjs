import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import express from 'express';
import sharp from 'sharp';
import * as espree from 'espree';
import { createBillingToolCategory } from '../src/mcp-tools/billing.js';

// Run only against explicitly supplied source. No Image Studio startup, keys, vault,
// production storage or external network code is imported or executed.
const sourcePath = process.argv[2];
assert.ok(sourcePath, 'Usage: node scripts/verify-is-payloads-7307.mjs <Image Studio/server.js>');
const source = fs.readFileSync(sourcePath, 'utf8');
const ast = espree.parse(source, { ecmaVersion: 'latest', sourceType: 'script', range: true });
const scratch = path.resolve('.orbit/tmp');
fs.mkdirSync(scratch, { recursive: true });
const root = fs.mkdtempSync(path.join(scratch, 'is-payloads-7307-'));
const outputDir = path.join(root, 'output');
fs.mkdirSync(outputDir);
const png = await sharp({ create: { width: 320, height: 320, channels: 4, background: '#8899aa' } }).png().toBuffer();
const dataUri = `data:image/png;base64,${png.toString('base64')}`;
const fixture = path.join(outputDir, 'fixture.png');
fs.writeFileSync(fixture, png);
const calls = [];
const capture = (label, value) => { calls.push({ label, value }); return value; };
const require = createRequire(import.meta.url);
const isolatedOs = { homedir: () => root, tmpdir: () => root };
const charModule = { exports: {} };
vm.runInNewContext(fs.readFileSync(path.join(path.dirname(sourcePath), 'characters.js'), 'utf8'), {
  require: id => { assert.ok(['fs', 'path', 'os', 'sharp'].includes(id)); return id === 'os' ? isolatedOs : require(id); },
  module: charModule, exports: charModule.exports, Buffer, console,
});
const app = express();
app.use(express.json({ limit: '20mb' }));
let settings = { projects: [] }, sessionIndex = { sessionIds: [] }, worlds = { worlds: [] }, iconMetadata = {};
const requests = [];
app.use((req, res, next) => {
  const read = new Set();
  const body = req.body;
  if (body && !Array.isArray(body)) req.body = new Proxy(body, { get(target, key) { read.add(key); return target[key]; } });
  requests.push({ method: req.method, path: req.path, body, read });
  next();
});
const ctx = vm.createContext({
  app, fs, path, os: isolatedOs, sharp, crypto, Buffer, console, AbortSignal,
  require: id => { assert.equal(id, 'sharp'); return sharp; },
  process: { env: { ORBIT_IMAGE_STUDIO_CHILD: '1' } },
  OUTPUT_BASE: outputDir, actualPort: 0, SIVANTS_API: 'https://mock-payment.invalid',
  getSivantsJwt: async () => null,
  getKeys: () => ({ fal: 'mock', recraft: 'mock', removebg: 'mock' }),
  fetch: async (url, init) => {
    assert.equal(url, 'https://mock-payment.invalid/stripe/checkout/topup');
    capture('checkout', JSON.parse(init.body));
    return { ok: true, json: async () => ({ url: 'https://mock-payment.invalid/checkout', credits: 500 }) };
  },
  loadSettings: () => settings,
  saveSettings: value => { settings = value; },
  DEFAULT_PROJECTS: [],
  safeSessionId: value => value,
  makeId: () => crypto.randomUUID(),
  iconSessionPath: id => path.join(root, `${id}.json`),
  loadIconSessionIndex: () => sessionIndex,
  saveIconSessionIndex: value => { sessionIndex = value; },
  characters: charModule.exports,
  savePassMetadataRecord: (dir, metadata) => fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify(metadata)),
  latestPassMetadataByNumber: () => new Map(),
  sanitizeFileSegment: value => value.replace(/[^a-zA-Z0-9_-]/g, '_'),
  escapeRegExp: value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  toHttpUri: value => `http://fixture.invalid/${path.basename(value)}`,
  isGeminiImageRequest: () => false,
  broadcastSSE: () => {},
  cancelGenerationFlag: false,
  cancelIconGenFlag: false,
  activeIconGenerationKeys: new Set(),
  migrateIconGenerationMetadata: () => iconMetadata,
  writeIconGenerationMetadata: (_dir, value) => { iconMetadata = value; },
  normalizeGenerationSessionId: value => value || 'legacy',
  imageUriToDataUri: async value => { capture('refineSource', value); return dataUri; },
  uploadImageToPublicUrl: async value => { capture('upload', value); return 'https://fixture.invalid/image'; },
  downloadToBuffer: async () => png,
  downloadFile: async (_url, file) => fs.writeFileSync(file, 'mock video'),
  removeBackgroundWithRemoveBg: async options => { capture('removebg', options.filePath); fs.writeFileSync(options.outputPath, png); return {}; },
  removeBackgroundLocal: async () => {},
  imageDimensionsFromDataUri: async value => { capture('dimensions', value); return { width: 320, height: 320 }; },
  normalizeMaskDataUri: async value => { capture('mask', value); return value; },
  createOutpaintFillPayload: async (image, expandPx, direction) => { capture('outpaint', { image, expandPx, direction }); return { imageDataUri: image, maskDataUri: dataUri, width: 340, height: 320, cost: 0 }; },
  bufferToPngDataUri: value => `data:image/png;base64,${value.toString('base64')}`,
  calculateFluxFillCost: () => 0,
  uniquePassImagePath: (dir, id, pass, variation) => path.join(dir, `${id}-pass${pass}-v${variation}.png`),
  legacyPassImagePath: (dir, id, pass, variation) => path.join(dir, `${id}-pass${pass}-v${variation}.png`),
  createLegacyAlias: () => false,
  resolveWorldOutputDir: dir => dir || outputDir,
  resolveWlKey: async () => 'mock',
  resolveBlockadeKey: async () => 'mock',
  readWorldsFile: () => worlds,
  writeWorldsFile: (_dir, value) => { worlds = value; },
  upsertWorldEntry: (_dir, entry) => worlds.worlds.push(entry),
  worldLabs: { startWorldGen: async (_media, _model, options) => { capture('world', options); return { operation_id: 'disposable-world' }; } },
  blockade: {
    getStyles: async () => [{ id: 1, name: 'fixture' }],
    generateSkybox: async options => { capture('skybox', options); return { id: 'fixture' }; },
    pollSkybox: async () => ({ file_url: 'https://fixture.invalid/pano.png' }),
    buildPanoramaProvenance: () => ({}),
    downloadSkyboxWithProvenance: async (_url, file) => { fs.writeFileSync(file, png); return {}; },
    exportMesh: async () => ({}),
  },
  createRecraftStyleFromReference: async options => { capture('recraft', options); return { style_id: 'mock-style' }; },
  detectImageMime: () => 'image/png',
  videoConstraints: { validateVideoOptions: (_provider, options) => ({ ok: true, ...options, aspect_ratio: '16:9' }) },
  falAdapter: {
    initFal: () => {},
    getRequiredKey: () => ({ key: 'mock' }),
    buildStyledPrompt: prompt => prompt,
    routeImageGeneration: async (provider, prompt, options) => { capture('image', { provider, prompt, options }); return 'https://fixture.invalid/image'; },
    imageToImage: async (_image, prompt, strength, count) => { capture('refine', { prompt, strength, count }); return Array(count).fill('https://fixture.invalid/image'); },
    keepStyleGenerate: async (_image, prompt, strength, count) => { capture('refine', { prompt, strength, count }); return Array(count).fill('https://fixture.invalid/image'); },
    upscaleImage: async image => { capture('upscale', image); return 'https://fixture.invalid/image'; },
    generateFluxKontext: async (_image, prompt) => { capture('kontext', prompt); return 'https://fixture.invalid/image'; },
    generateFluxFill: async (_image, _mask, prompt) => { capture('fill', prompt); return 'https://fixture.invalid/image'; },
    VIDEO_PROVIDER_MAP: { 'kling3-standard': { id: 'mock-video', provider: 'fal' } },
    VIDEO_MODEL_CAPS: { 'mock-video': { aspectRatios: ['16:9'] } },
    generateVideo: async (_provider, prompt, options) => { capture('video', { prompt, options }); return 'https://fixture.invalid/video'; },
    classifyError: error => ({ message: error.message }),
  },
});
for (const name of ['normalizeProject', 'validateProjects', 'normalizeIconSession', 'writeIconSession', 'runEditorKontextEdit']) {
  const node = ast.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === name);
  assert.ok(node, name);
  vm.runInContext(source.slice(...node.range), ctx);
}
const routes = new Set(['/api/health', '/api/projects', '/api/icon-sessions', '/api/characters', '/api/characters/:id', '/api/passes/metadata', '/api/passes/:projectId', '/api/passes/delete', '/api/generate', '/api/generate-video', '/api/world-gen/start', '/api/world-gen/:id', '/api/skybox/generate', '/api/icon-gen/generate', '/api/refine', '/api/upscale', '/api/editor/kontext', '/api/editor/inpaint', '/api/editor/outpaint', '/api/editor/restore', '/api/remove-bg', '/api/icon-passes/delete', '/api/credits/topup', '/api/generate/cancel', '/api/recraft/create-style']);
for (const node of ast.body) {
  const call = node.expression;
  if (call?.callee?.object?.name === 'app' && routes.has(call.arguments?.[0]?.value)) vm.runInContext(source.slice(...node.range), ctx);
}
const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
const billing = createBillingToolCategory({ config: { projects: {}, imageStudio: { port: server.address().port } } });
const results = [];
async function invoke(name, args, expectedError = false) {
  const result = await billing.execute(name, args);
  assert.equal(!!result.isError, expectedError, `${name}: ${result.content?.[0]?.text}`);
  let parsed;
  try { parsed = JSON.parse(result.content[0].text); } catch { parsed = result.content[0].text; }
  results.push(`${name}: ${expectedError ? 'expected failure' : 'PASS'}`);
  return parsed;
}
try {
  await invoke('is_save_projects', { projects: [{ id: 'fixture', name: 'Disposable' }] });
  assert.equal(settings.projects[0].id, 'fixture');
  const session = await invoke('is_save_icon_session', { session: { id: 'session-fixture', name: 'Disposable session', icons: [{ name: 'star', prompt: 'a star' }] } });
  assert.equal(session.name, 'Disposable session');
  const character = await invoke('is_create_character', { name: 'Disposable character', notes: 'original', reference_images: [{ dataUri, angle: 'front', is_primary: true }] });
  assert.equal(character.notes, 'original');
  const updated = await invoke('is_update_character', { id: character.id, notes: 'updated' });
  assert.equal(updated.notes, 'updated');
  await invoke('is_save_pass_metadata', { outputDir, metadata: { passNumber: 1, favorite: true } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(outputDir, 'metadata.json'))).favorite, true);
  for (const name of ['is_generate_image', 'is_generate_image_b64', 'is_generate_preview']) {
    const args = { prompt: 'fixture image', aspectRatio: 'square', outputDir };
    if (name !== 'is_generate_preview') args.model = 'flux-schnell';
    const result = await invoke(name, args);
    assert.equal(result.images.length, 1);
  }
  await invoke('is_generate_video', { provider: 'kling3-standard', prompt: 'fixture motion', imageToVideo: dataUri, duration: 5, outputDir });
  assert.equal(calls.find(call => call.label === 'video').value.options.image, dataUri);
  await invoke('is_world_gen_start', { textPrompt: 'fixture world', outputDir });
  assert.equal(calls.find(call => call.label === 'world').value.text_prompt, 'fixture world');
  await invoke('is_skybox_generate', { prompt: 'fixture skybox', styleId: '1', outputDir });
  assert.equal(calls.find(call => call.label === 'skybox').value.prompt, 'fixture skybox');
  await invoke('is_generate_icon_batch', { sessionId: 'fixture', icons: [{ name: 'star', prompt: 'fixture star' }], provider: 'flux', style: 'Default', outputDir });
  assert.ok(calls.some(call => call.label === 'image' && call.value.prompt === 'fixture star'));
  for (const mode of ['variations', 'direction', 'style']) await invoke('is_refine_image', { imageUrl: 'https://fixture.invalid/image', prompt: 'fixture refine', mode, numImages: 2, outputDir });
  assert.deepEqual(calls.filter(call => call.label === 'refine').map(call => [call.value.strength, call.value.count]), [[0.3, 2], [0.7, 2], [0.3, 2]]);
  await invoke('is_upscale_image', { imageUrl: 'https://fixture.invalid/image', scale: 2, outputDir });
  await invoke('is_editor_kontext_edit', { imageDataUri: dataUri, prompt: 'fixture edit' });
  await invoke('is_editor_inpaint', { imageDataUri: dataUri, maskDataUri: dataUri, prompt: 'fixture fill' });
  await invoke('is_editor_outpaint', { imageDataUri: dataUri, expandPx: 20, direction: 'right', prompt: 'fixture expand' });
  await invoke('is_editor_restore_photo', { imageDataUri: dataUri, scratch: true, colorize: true });
  assert.ok(calls.some(call => call.label === 'kontext' && call.value.includes('remove all scratches') && call.value.includes('colorize')));
  await invoke('is_remove_background', { filePath: fixture });
  assert.equal(calls.find(call => call.label === 'removebg').value, fixture);
  await invoke('is_list_passes', { projectId: 'orbit', outputDir });
  await invoke('is_get_pass', { passId: 'orbit-pass1-v1.png', outputDir });
  // Confirm exact disposable directory and project/pass before destructive calls.
  assert.ok(outputDir.startsWith(root + path.sep));
  const victim = path.join(outputDir, 'orbit-pass1-v1.png');
  assert.ok(fs.existsSync(victim));
  const sentinel = path.join(outputDir, 'other-pass1-v1.png');
  fs.writeFileSync(sentinel, png);
  await invoke('is_delete_pass', { passId: 'orbit-pass1-v1.png', outputDir });
  assert.equal(fs.existsSync(victim), false);
  assert.ok(fs.existsSync(sentinel));
  await invoke('is_delete_pass', { passId: 'orbit-pass1-v1.png', outputDir }, true);
  assert.ok(fs.existsSync(path.join(outputDir, 'pass_1_star.png')));
  await invoke('is_delete_icon_generation', { fileName: 'pass_1_star.png', outputDir });
  assert.equal(fs.existsSync(path.join(outputDir, 'pass_1_star.png')), false);
  assert.ok(fs.existsSync(sentinel));
  assert.equal(worlds.worlds.length, 1);
  await invoke('is_delete_world', { worldId: 'disposable-world', outputDir });
  assert.equal(worlds.worlds.length, 0);
  await invoke('is_delete_world', { worldId: 'absent-world', outputDir }, true);
  await invoke('is_cancel_generation', {});
  await invoke('is_create_recraft_style', { imageDataUri: dataUri });
  ctx.getSivantsJwt = async () => 'mock-jwt-not-a-real-token';
  await invoke('is_topup_credits', { amount_cents: 500 });
  assert.equal(calls.filter(call => call.label === 'checkout').length, 1);
  assert.equal(calls.find(call => call.label === 'checkout').value.amount_cents, 500);
  for (const amount_cents of [0, -1, 0.5, '500']) await invoke('is_topup_credits', { amount_cents }, true);
  for (const [name, args] of [['is_generate_video', { imageToVideo: 'https://fixture.invalid/image' }], ['is_editor_inpaint', { imageDataUri: dataUri, maskDataUri: 'https://fixture.invalid/mask' }], ['is_generate_image', { negativePrompt: 'ignored' }], ['is_delete_pass', { passId: 'orbit-pass1-v1.png' }]]) await invoke(name, args, true);
  // Every request-body property must be read by the actual route or its helper.
  for (const request of requests) {
    if (request.body && !Array.isArray(request.body)) {
      for (const key of Object.keys(request.body)) assert.ok(request.read.has(key), `${request.method} ${request.path}: unread ${key}`);
    }
  }
  console.log(results.join('\n'));
  console.log('PASS: all transmitted body fields consumed; real handler/provider-boundary assertions; deletion sentinel retained; mocked checkout received 500 cents; no external payment call possible.');
} finally {
  await new Promise(resolve => server.close(resolve));
  assert.ok(root.startsWith(scratch + path.sep));
  fs.rmSync(root, { recursive: true, force: true });
}

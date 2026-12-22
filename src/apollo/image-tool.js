// ============================================================
// Apollo Image Studio tool-call contract
// ============================================================

export const APOLLO_IMAGE_GENERATE_TOOL = 'orbit_image_generate';

const APOLLO_IMAGE_GENERATE_ALIASES = new Map([
  [APOLLO_IMAGE_GENERATE_TOOL, APOLLO_IMAGE_GENERATE_TOOL],
  ['generate_image', APOLLO_IMAGE_GENERATE_TOOL],
  ['is_generate_image', APOLLO_IMAGE_GENERATE_TOOL],
  ['is.generateImages', APOLLO_IMAGE_GENERATE_TOOL],
  ['mcp.orbit.is_generate_image', APOLLO_IMAGE_GENERATE_TOOL],
]);

export function normalizeApolloImageToolName(name) {
  if (typeof name !== 'string') return null;
  return APOLLO_IMAGE_GENERATE_ALIASES.get(name.trim()) || null;
}

export function isApolloImageToolName(name) {
  return normalizeApolloImageToolName(name) === APOLLO_IMAGE_GENERATE_TOOL;
}

export function apolloToolNotFoundEnvelope(name) {
  const toolName = typeof name === 'string' && name.trim() ? name.trim() : 'unknown';
  return {
    ok: false,
    error: true,
    status: 404,
    code: 'TOOL_NOT_FOUND',
    tool: toolName,
    canonicalTool: null,
    message: `Tool Not Found: ${toolName}`,
    summary: `Tool Not Found: ${toolName}`,
    data: null,
  };
}

export function apolloImageErrorEnvelope(message, {
  code = 'IMAGE_GENERATION_FAILED',
  status = 500,
  tool = APOLLO_IMAGE_GENERATE_TOOL,
  details = null,
} = {}) {
  const humanMessage = message || 'Image generation failed.';
  return {
    ok: false,
    error: true,
    status,
    code,
    tool,
    canonicalTool: APOLLO_IMAGE_GENERATE_TOOL,
    message: humanMessage,
    summary: humanMessage,
    data: details,
  };
}

export function parseImageStudioSseText(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data: '))
    .map((line) => {
      try { return JSON.parse(line.slice(6)); }
      catch { return null; }
    })
    .filter(Boolean);
}

function firstImageFromPayload(payload = {}) {
  const results = Array.isArray(payload.results) ? payload.results : [];
  const images = Array.isArray(payload.images) ? payload.images : [];
  return results[0] || images[0] || payload.result || payload.image || null;
}

export function buildApolloImageArtifact({ filePath, fileUri, prompt, conversationId }) {
  if (!filePath && !fileUri) return null;
  const source = filePath || fileUri || 'generated-image.png';
  const name = String(source).split(/[\\/]/).pop() || 'generated-image.png';
  return {
    id: `image-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    type: 'image',
    title: name,
    content: { images: [{ path: filePath || null, url: fileUri || null, name }] },
    pinned: false,
    createdAt: new Date().toISOString(),
    conversationId: conversationId || 'apollo',
    meta: { prompt: prompt || null, source: APOLLO_IMAGE_GENERATE_TOOL },
  };
}

export function apolloImageSuccessEnvelope(payload = {}, {
  prompt = null,
  tool = APOLLO_IMAGE_GENERATE_TOOL,
  conversationId = null,
} = {}) {
  const image = firstImageFromPayload(payload) || {};
  const filePath = image.filePath || image.file_path || payload.filePath || payload.file_path || null;
  const fileUri = image.fileUri || image.file_uri || image.url || image.imageUrl
    || payload.fileUri || payload.file_uri || payload.url || payload.preview_url || null;
  const passNumber = payload.passNumber ?? payload.pass_number ?? null;
  const outputDir = payload.outputDir || payload.output_dir || null;
  const creditsUsed = payload.costCredits ?? payload.credits_used ?? payload.creditsUsed ?? null;
  const artifact = buildApolloImageArtifact({ filePath, fileUri, prompt, conversationId });
  const summary = filePath || fileUri
    ? 'Generated image with Sivants Studio.'
    : 'Sivants Studio completed generation but did not return an image path.';

  return {
    ok: true,
    error: false,
    status: 'ok',
    tool,
    canonicalTool: APOLLO_IMAGE_GENERATE_TOOL,
    summary,
    data: {
      filePath,
      fileUri,
      passNumber,
      outputDir,
      creditsUsed,
      artifact,
      raw: payload,
    },
    artifact,
    filePath,
    fileUri,
    file_path: filePath,
    preview_url: fileUri,
    passNumber,
    outputDir,
    credits_used: creditsUsed,
  };
}

export const APOLLO_IMAGE_TOOL_ALIASES = Object.freeze([...APOLLO_IMAGE_GENERATE_ALIASES.keys()]);

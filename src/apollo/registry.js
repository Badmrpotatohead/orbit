// ============================================================
// Orbit — Apollo Per-Binding Metadata Registry (Phase 0)
// ============================================================

/**
 * @typedef {Object} BindingMetadata
 * @property {string} name              - Fully qualified, e.g. "orbit.queuePrompt"
 * @property {string} description       - One-line description
 * @property {'Read'|'Queue'|'Operate'|'Build'|'Generate'} tier
 * @property {boolean} destructive
 * @property {boolean} affectsProduction
 * @property {boolean} batchable
 * @property {number|null} watchTimeout      - Async only, ms; null for sync bindings
 * @property {string[]} surfaceableEvents    - e.g. ['completed','failed','cancelled']
 * @property {string[]} parameters           - Parameter names in order
 */

const VALID_TIERS = new Set(['Read', 'Queue', 'Operate', 'Build', 'Generate']);

/**
 * Throws if the metadata declaration contains contradictions.
 * Called on every entry at module load — drift fails loudly at startup.
 * @param {BindingMetadata} meta
 */
export function validateBindingMetadata(meta) {
  // The mcp.* namespace is reserved for MCP connections (Apollo Phase 8b).
  // A native OrbitService binding can never claim it — reject at registration.
  if (typeof meta.name === 'string' && meta.name.toLowerCase().startsWith('mcp.')) {
    throw new Error(`[apollo/registry] "${meta.name}": Reserved namespace: mcp.* is reserved for MCP connections.`);
  }
  if (!VALID_TIERS.has(meta.tier)) {
    throw new Error(`[apollo/registry] "${meta.name}": unknown tier "${meta.tier}"`);
  }
  if (meta.affectsProduction && meta.tier === 'Read') {
    throw new Error(`[apollo/registry] "${meta.name}": affectsProduction:true is incompatible with tier:Read`);
  }
  if (meta.batchable && meta.destructive) {
    throw new Error(`[apollo/registry] "${meta.name}": batchable:true combined with destructive:true is not allowed`);
  }
  if (meta.watchTimeout !== null && (meta.tier === 'Read' || meta.tier === 'Queue')) {
    throw new Error(`[apollo/registry] "${meta.name}": watchTimeout must be null for tier:${meta.tier} (sync-only)`);
  }
}

/** @type {Readonly<Record<string, BindingMetadata>>} */
export const BINDINGS = Object.freeze({

  // ── Read tier (8) ─────────────────────────────────────────────────────────
  'orbit.status': {
    name: 'orbit.status',
    description: 'Live status across all projects or one',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectSlug'],
  },
  'orbit.completions': {
    name: 'orbit.completions',
    description: 'Last N completion log entries',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectSlug', 'count'],
  },
  'orbit.queueList': {
    name: 'orbit.queueList',
    description: 'Pending/running/waiting prompts',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectSlug'],
  },
  'orbit.serverStatus': {
    name: 'orbit.serverStatus',
    description: 'Dev server state',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectSlug'],
  },
  'orbit.sandboxStatus': {
    name: 'orbit.sandboxStatus',
    description: 'Active sandbox session state',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectSlug'],
  },
  'orbit.readFile': {
    name: 'orbit.readFile',
    description: 'Read a file (subject to security layers)',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectSlug', 'relativePath'],
  },
  'orbit.listFiles': {
    name: 'orbit.listFiles',
    description: 'List files in a directory',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectSlug', 'relativePath'],
  },
  'orbit.getContextFiles': {
    name: 'orbit.getContextFiles',
    description: 'Read project context files',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectSlug'],
  },
  'orbit.gitStatus': {
    name: 'orbit.gitStatus',
    description: 'Working-tree git status (porcelain)',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectSlug'],
  },
  'orbit.openFile': {
    name: 'orbit.openFile',
    description: 'Opens a known Orbit doc file in the OS default application',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['filename'],
  },
  'orbit_neon_query': {
    name: 'orbit_neon_query',
    description: 'Execute a Neon SQL query. Static fallback requires confirmation; classifyPlan computes read-only metadata per SQL call.',
    tier: 'Operate', destructive: false, affectsProduction: true,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['project', 'sql'],
  },
  'orbit_supabase_query': {
    name: 'orbit_supabase_query',
    description: 'Execute a Supabase SQL query. Static fallback requires confirmation; classifyPlan computes read-only metadata per SQL call.',
    tier: 'Operate', destructive: false, affectsProduction: true,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['project', 'sql'],
  },

  // ── Queue tier (3) ────────────────────────────────────────────────────────
  'orbit.queuePrompt': {
    name: 'orbit.queuePrompt',
    description: 'Queue a prompt (always confirm)',
    tier: 'Queue', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectSlug', 'content', 'complexity'],
  },
  'orbit.cancelPrompt': {
    name: 'orbit.cancelPrompt',
    description: 'Cancel a queued prompt',
    tier: 'Queue', destructive: true, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectSlug', 'promptId'],
  },
  'orbit.approvePrompt': {
    name: 'orbit.approvePrompt',
    description: 'Approve a pending prompt',
    tier: 'Queue', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectSlug', 'promptId'],
  },

  // ── Operate tier (11) including embedImage reclassification ──────────────
  'orbit.saveOnboardingChoices': {
    name: 'orbit.saveOnboardingChoices',
    description: 'Persist sanitized onboarding choices',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['choices'],
  },
  'orbit.setOnboardingPath': {
    name: 'orbit.setOnboardingPath',
    description: 'Persist onboarding path choice',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['path'],
  },
  'orbit.startServer': {
    name: 'orbit.startServer',
    description: 'Start a dev server',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: 30_000,
    surfaceableEvents: ['started', 'failed'],
    parameters: ['projectSlug', 'serverName'],
  },
  'orbit.stopServer': {
    name: 'orbit.stopServer',
    description: 'Stop a dev server',
    tier: 'Operate', destructive: true, affectsProduction: false,
    batchable: false, watchTimeout: 15_000,
    surfaceableEvents: ['stopped', 'failed'],
    parameters: ['projectSlug', 'serverName'],
  },
  'orbit.createSandboxSession': {
    name: 'orbit.createSandboxSession',
    description: 'Create new sandbox',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: 60_000,
    surfaceableEvents: ['created', 'failed'],
    parameters: ['projectSlug', 'branch'],
  },
  'orbit.promoteSandbox': {
    name: 'orbit.promoteSandbox',
    description: 'Promote sandbox to live',
    tier: 'Operate', destructive: true, affectsProduction: true,
    batchable: false, watchTimeout: 30_000,
    surfaceableEvents: ['promoted', 'failed'],
    parameters: ['projectSlug'],
  },
  'orbit.discardSandbox': {
    name: 'orbit.discardSandbox',
    description: 'Discard sandbox',
    tier: 'Operate', destructive: true, affectsProduction: false,
    batchable: false, watchTimeout: 15_000,
    surfaceableEvents: ['discarded', 'failed'],
    parameters: ['projectSlug'],
  },
  'orbit.gitAddCommitPush': {
    name: 'orbit.gitAddCommitPush',
    description: 'Stage, commit, and push working-tree changes',
    tier: 'Operate', destructive: true, affectsProduction: true,
    batchable: false, watchTimeout: 60_000,
    surfaceableEvents: ['completed', 'failed'],
    parameters: ['projectSlug', 'message', 'paths'],
  },
  'orbit.generateMcpSetupDoc': {
    name: 'orbit.generateMcpSetupDoc',
    description: 'Generates a pre-filled MCP setup handoff doc and saves it to disk',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectName'],
  },

  // ── Build tier (2) ────────────────────────────────────────────────────────
  'orbit.triggerBuild': {
    name: 'orbit.triggerBuild',
    description: 'Retired compatibility action that directs mobile release starts to Dispatch',
    tier: 'Build', destructive: false, affectsProduction: true,
    batchable: false, watchTimeout: 1_800_000,
    surfaceableEvents: ['completed', 'failed', 'cancelled'],
    parameters: ['projectSlug', 'platform'],
  },
  'orbit.triggerDeploy': {
    name: 'orbit.triggerDeploy',
    description: 'Trigger deploy',
    tier: 'Build', destructive: false, affectsProduction: true,
    batchable: false, watchTimeout: 1_800_000,
    surfaceableEvents: ['completed', 'failed', 'cancelled'],
    parameters: ['projectSlug', 'target'],
  },

  // ── Generate tier (1) ─────────────────────────────────────────────────────
  'orbit.generateImage': {
    name: 'orbit.generateImage',
    description: 'Sivants Studio generation',
    tier: 'Generate', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: 300_000,
    surfaceableEvents: ['completed', 'failed', 'cancelled'],
    parameters: ['prompt', 'model', 'projectSlug'],
  },

  // ── Operate reclassification (spec line 210) ──────────────────────────────
  'orbit.embedImage': {
    // Spec line 210: Operate-tier despite being in the Generate category.
    // Overwrites a project file — always requires Mode 2 confirmation.
    name: 'orbit.embedImage',
    description: 'Embed generated image into project file',
    tier: 'Operate', destructive: true, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectSlug', 'sourcePath', 'targetPath'],
  },

  // ── Image Studio HTTP bindings (IS Prompt #195) ───────────────────────────
  // Apollo native bindings that call http://localhost:4854. Separate from the
  // MCP-sourced `is_*` tools registered dynamically under `mcp.<server>.<tool>`.

  // Read tier
  'is.getProjects': {
    name: 'is.getProjects',
    description: 'List Sivants Studio projects',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: [],
  },
  'is.getSettings': {
    name: 'is.getSettings',
    description: 'Read Sivants Studio settings (providers, API keys present, paths)',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: [],
  },
  'is.getCredits': {
    name: 'is.getCredits',
    description: 'Current Sivants Studio credit balance — call before any generation',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: [],
  },
  'is.getTransactions': {
    name: 'is.getTransactions',
    description: 'Sivants Studio credit transaction history',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: [],
  },
  'is.getCostTable': {
    name: 'is.getCostTable',
    description: 'Per-model cost table — REQUIRED before estimating generation cost',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: [],
  },
  'is.getImgPricing': {
    name: 'is.getImgPricing',
    description: 'Image generation pricing (per provider/model)',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: [],
  },
  'is.getVideoPricing': {
    name: 'is.getVideoPricing',
    description: 'Video generation pricing (per provider/model/duration)',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: [],
  },
  'is.listPasses': {
    name: 'is.listPasses',
    description: 'List image generation passes for a project',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectId', 'outputDir'],
  },
  'is.listVideos': {
    name: 'is.listVideos',
    description: 'List video generation outputs for a project',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectId', 'outputDir'],
  },
  'is.listWorlds': {
    name: 'is.listWorlds',
    description: 'List World Gen worlds for a project',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectId', 'outputDir'],
  },
  'is.listIconSessions': {
    name: 'is.listIconSessions',
    description: 'List icon generation sessions',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: [],
  },
  'is.listCharacters': {
    name: 'is.listCharacters',
    description: 'List saved characters (reference images + descriptions)',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: [],
  },
  'is.health': {
    name: 'is.health',
    description: 'Sivants Studio reachability probe (2s timeout) — call ONCE at session start',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: [],
  },
  'is.getProviderStatus': {
    name: 'is.getProviderStatus',
    description: 'Which Sivants Studio providers are configured. Tries /api/provider-status; on 404 derives from is.getSettings. Route cached for session.',
    tier: 'Read', destructive: false, affectsProduction: false,
    batchable: true, watchTimeout: null, surfaceableEvents: [],
    parameters: [],
  },

  // Queue tier — idempotent state writes, no cost
  'is.saveProjects': {
    name: 'is.saveProjects',
    description: 'Persist the Sivants Studio project list',
    tier: 'Queue', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projects'],
  },
  'is.saveIconSession': {
    name: 'is.saveIconSession',
    description: 'Persist an icon session (create or update)',
    tier: 'Queue', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['session'],
  },
  'is.setActiveIconSession': {
    name: 'is.setActiveIconSession',
    description: 'Mark an icon session as active',
    tier: 'Queue', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['sessionId'],
  },
  'is.createCharacter': {
    name: 'is.createCharacter',
    description: 'Create a saved character (reference image + description)',
    tier: 'Queue', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['name', 'description', 'imageDataUri'],
  },
  'is.updateCharacter': {
    name: 'is.updateCharacter',
    description: 'Update fields on a saved character',
    tier: 'Queue', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['id', 'name', 'description', 'imageDataUri'],
  },
  'is.savePassMetadata': {
    name: 'is.savePassMetadata',
    description: 'Save metadata for a generation pass',
    tier: 'Queue', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectId', 'outputDir', 'metadata'],
  },
  'is.saveWinners': {
    name: 'is.saveWinners',
    description: 'Persist the selected winners for a generation pass',
    tier: 'Queue', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectId', 'outputDir', 'winners'],
  },

  // Operate tier — generation (costs real credits)
  // ALL require user confirmation with cost estimate from is.getCostTable
  // before invocation. Bindings emit a fresh idempotencyKey per call.
  'is.generateImages': {
    name: 'is.generateImages',
    description: 'Generate images. OPERATE tier — costs credits. Confirm with cost estimate from is.getCostTable before calling.',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['provider', 'model', 'prompt', 'count', 'size', 'style', 'referenceImage', 'projectId', 'outputDir', 'characterId'],
  },
  'is.generateVideo': {
    name: 'is.generateVideo',
    description: 'Generate video. OPERATE tier — costs credits. Confirm cost. For Wan 2.5 i2v use Anchor/Release pattern; for Veo 3.1 audio toggle saves ~33-50% credits.',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['provider', 'model', 'prompt', 'imageUrl', 'duration', 'projectId', 'outputDir', 'elements'],
  },
  'is.generateIconBatch': {
    name: 'is.generateIconBatch',
    description: 'Generate icon batch. Requires sessionId from is.listIconSessions or is.saveIconSession. OPERATE tier — costs credits. Confirm cost.',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['sessionId', 'mode', 'prompt', 'icons', 'provider', 'style'],
  },
  'is.refineImage': {
    name: 'is.refineImage',
    description: 'Refine an existing image. OPERATE tier — costs credits. Confirm cost.',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['imageUrl', 'prompt', 'provider', 'strength'],
  },
  'is.upscaleImage': {
    name: 'is.upscaleImage',
    description: 'Upscale an existing image. OPERATE tier — costs credits. Confirm cost.',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['imageUrl', 'provider', 'scale'],
  },
  'is.worldGenStart': {
    name: 'is.worldGenStart',
    description: 'Start a new World Gen run. OPERATE tier — costs credits. Returns worldId for subsequent is.worldGenExpand calls.',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['prompt', 'projectId'],
  },
  'is.worldGenExpand': {
    name: 'is.worldGenExpand',
    description: 'Expand an existing world. Requires worldId from is.worldGenStart or is.listWorlds. OPERATE tier — costs credits. Confirm cost.',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['worldId', 'prompt'],
  },
  'is.skyboxGenerate': {
    name: 'is.skyboxGenerate',
    description: 'Generate a skybox. OPERATE tier — costs credits. Confirm cost.',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['prompt', 'styleId'],
  },
  'is.editorKontextEdit': {
    name: 'is.editorKontextEdit',
    description: 'Edit image with natural language via FLUX Kontext. $0.04/edit flat. No mask needed — describe change. POST /api/editor/kontext',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['imageUrl', 'prompt', 'projectId'],
  },
  'is.editorInpaint': {
    name: 'is.editorInpaint',
    description: 'Inpaint a masked region via FLUX Pro Fill. $0.05/MP. User must draw mask first — Apollo cannot draw masks. POST /api/editor/inpaint',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['imageUrl', 'maskUrl', 'prompt'],
  },
  'is.editorOutpaint': {
    name: 'is.editorOutpaint',
    description: 'Extend image canvas via outpainting (FLUX Pro Fill). $0.05/MP. Apollo can call directly. direction: all|left|right|top|bottom. POST /api/editor/outpaint',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['imageUrl', 'expandPx', 'direction', 'prompt'],
  },
  'is.editorRestorePhoto': {
    name: 'is.editorRestorePhoto',
    description: 'Restore old/damaged photos via jpghd.com. Repairs scratches, fading. Optionally colorizes B&W. POST /api/editor/restore',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['imageUrl', 'scratch', 'colorize', 'hd'],
  },

  // Operate tier — destructive / billing
  'is.cancelGeneration': {
    name: 'is.cancelGeneration',
    description: 'Cancel active image/video generation. May not refund credits if generation already started.',
    tier: 'Operate', destructive: true, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['generationId'],
  },
  'is.cancelIconGeneration': {
    name: 'is.cancelIconGeneration',
    description: 'Cancel the active icon generation. May not refund credits if generation already started.',
    tier: 'Operate', destructive: true, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: [],
  },
  'is.deletePass': {
    name: 'is.deletePass',
    description: 'Delete a generation pass from disk',
    tier: 'Operate', destructive: true, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['projectId', 'outputDir', 'passNumber'],
  },
  'is.deleteWorld': {
    name: 'is.deleteWorld',
    description: 'Delete a World Gen world',
    tier: 'Operate', destructive: true, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['worldId'],
  },
  'is.deleteCharacter': {
    name: 'is.deleteCharacter',
    description: 'Delete a saved character',
    tier: 'Operate', destructive: true, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['id'],
  },
  'is.deleteIconGeneration': {
    name: 'is.deleteIconGeneration',
    description: 'Delete an icon pass within an icon session',
    tier: 'Operate', destructive: true, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['sessionId', 'passId'],
  },
  'is.topupCredits': {
    // affectsProduction:false — this charges a credit card, but does not
    // mutate a production deployment (the curated set of
    // affectsProduction:true bindings is deploy/promote/build/push only).
    // tier:Operate + the description already force user confirmation.
    name: 'is.topupCredits',
    description: 'Top up Sivants Studio credits. amount is in USD CENTS (e.g. 500 = $5.00). OPERATE tier — moves real money. Confirm "Add $X.XX?" with user.',
    tier: 'Operate', destructive: false, affectsProduction: false,
    batchable: false, watchTimeout: null, surfaceableEvents: [],
    parameters: ['amount'],
  },
});

// Run validation at module load — drift between spec and registry fails loudly at startup.
for (const meta of Object.values(BINDINGS)) {
  validateBindingMetadata(meta);
}

/**
 * Returns metadata for a binding by name, or null if not found.
 * @param {string} name
 * @returns {BindingMetadata | null}
 */
export function getBindingMetadata(name) {
  return BINDINGS[name] ?? null;
}

/**
 * Throws if any name in `names` is missing from BINDINGS.
 * @param {string[]} names
 */
export function assertAllBindingsDeclared(names) {
  for (const name of names) {
    if (!BINDINGS[name]) {
      throw new Error(`[apollo/registry] assertAllBindingsDeclared: "${name}" is not declared in BINDINGS`);
    }
  }
}

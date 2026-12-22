// ============================================================
// Orbit - Apollo setup document helpers
// ============================================================

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCoreContextDir } from '../context.js';
import { orbitDir } from '../paths.js';
import { findLatestReferenceDoc } from '../reference-staleness.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = join(__dirname, '..', '..');

export const APOLLO_SETUP_DOCS_DIR = join(orbitDir, 'docs');
export const APOLLO_MCP_SETUP_DOC_PATH = join(APOLLO_SETUP_DOCS_DIR, 'orbit-mcp-setup.md');
const DEV_DOCS_DIR = join(projectRoot, 'resources', 'docs');
const PACKAGED_DOCS_DIR = join(process.resourcesPath || projectRoot, 'docs');
// resolvePackagedDocPath (hoisted function declaration below) prefers the repo's
// resources/docs and falls back to <resources>/docs in a packaged build. These three
// previously hardcoded DEV_DOCS_DIR with no fallback, so the Guide doc cards that use
// them ('guide-how-orbit-works.md', 'orbit-core-features.md') pointed inside the asar
// at a path that does not exist once packaged, and every tester got the
// "Orbit guide file is still unavailable" toast. Dev never saw it: the repo path
// resolves fine there. Keep these going through the resolver.
export const ORBIT_QUICK_START_DOC_PATH = resolvePackagedDocPath('orbit-quick-start.md');
export const ORBIT_HOW_ORBIT_WORKS_DOC_PATH = resolvePackagedDocPath('how-orbit-works.md');
export const ORBIT_HANDBOOK_DOC_PATH = resolvePackagedDocPath('orbit-handbook.md');

function resolveCoreDocPath(filename) {
  // Dev repo: context/core takes precedence (supports project overrides via
  // the same resolution order the context system itself uses).
  const devCorePath = join(projectRoot, 'context', 'core', filename);
  if (existsSync(devCorePath)) return devCorePath;
  // Packaged/user install: getCoreContextDir() handles env-var override,
  // defaults/core in the repo, resources/core-context in packaged Electron,
  // and the fallback — identical to the resolution path in context.js.
  return join(getCoreContextDir(), filename);
}

function resolveOrbitReferenceDocPath() {
  // In the development repository the canonical registry remains versioned;
  // always select the latest one. Releases ship that content under this stable
  // filename so installed copies never encode a specific registry version.
  return findLatestReferenceDoc(projectRoot, 'orbit') || resolveCoreDocPath('orbit-reference.md');
}

export const ORBIT_REFERENCE_DOC_PATH = resolveOrbitReferenceDocPath();
export const ORBIT_PROMPT_REVIEW_GUIDE_DOC_PATH = resolveCoreDocPath('orbit-prompt-review-guide.md');
export const ORBIT_HANDOFF_DEFAULT_DOC_PATH = resolveCoreDocPath('handoff-default.md');

function resolvePackagedDocPath(filename) {
  const devPath = join(DEV_DOCS_DIR, filename);
  if (existsSync(devPath)) return devPath;
  return join(PACKAGED_DOCS_DIR, filename);
}

export function activeMcpUrlFromConfig(config) {
  const tunnelUrl = config?.tunnel?.url;
  if (!tunnelUrl || typeof tunnelUrl !== 'string' || !tunnelUrl.trim()) return null;
  return tunnelUrl.trim().replace(/\/+$/, '') + '/mcp-v2';
}

function resolveMcpBearerToken(config) {
  const candidates = [
    config?.token,
    config?.tokens?.mcp,
  ];
  const token = candidates.find(value => typeof value === 'string' && value.trim());
  if (token) {
    return {
      value: token.trim(),
      note: 'Use this as the Authorization Bearer token when Claude.ai asks for connector authentication.',
    };
  }
  return {
    value: '<generate-token-in-orbit-settings>',
    note: 'No reusable plaintext MCP token is stored in config; existing MCP tokens may be stored as hashes and cannot be displayed again. Generate one from Orbit Settings -> MCP, then paste that new token here.',
  };
}

export function buildMcpSetupDoc(config, projectName) {
  const mcpUrl = activeMcpUrlFromConfig(config);
  if (!mcpUrl) {
    return { ok: false, error: 'Active MCP URL is unavailable. Complete tunnel setup before generating the MCP handoff doc.', code: 'MCP_URL_MISSING' };
  }

  const bearerToken = resolveMcpBearerToken(config);
  const projectLabel = typeof projectName === 'string' && projectName.trim()
    ? projectName.trim()
    : 'your Orbit project';
  const content = [
    '# Orbit MCP Setup',
    '',
    `Generated: ${new Date().toISOString()}`,
    `Project: ${projectLabel}`,
    '',
    '## Your Orbit MCP URL',
    '',
    'Paste this URL into your chat agent MCP connector:',
    '',
    '```',
    mcpUrl,
    '```',
    '',
    '## Authorization Bearer Token',
    '',
    'Add this token when configuring the MCP server in Claude.ai:',
    '',
    '```',
    `Authorization: Bearer ${bearerToken.value}`,
    '```',
    '',
    bearerToken.note,
    '',
    '## Claude.ai',
    '',
    '1. Open https://claude.ai/settings/connectors',
    '2. Add a custom connector named Orbit.',
    `3. Paste the MCP URL above: ${mcpUrl}`,
    '4. Add the Authorization Bearer token above when Claude asks for authentication.',
    '5. Connect it, then allow Orbit tools when Claude asks.',
    '',
    '## ChatGPT',
    '',
    'ChatGPT requires Developer Mode for MCP. Enable Developer Mode, add a new MCP server named Orbit, and paste the MCP URL above.',
    '',
    '## What Orbit Is',
    '',
    'Orbit is a desktop mission control for AI coding agents. The person you are helping plans work by chatting with you; you queue prompts into Orbit\'s Pipeline, where they wait for the person\'s approval; a coding agent on their machine (Claude Code, Codex, or Antigravity) then builds and commits the change; Orbit records every result in a per-project completion log. You are the planner. Orbit is the execution, approval, and memory layer.',
    '',
    '## Available Tools',
    '',
    '- `orbit_queue_prompt` - Queue a coding prompt to Orbit\'s pipeline',
    '- `orbit_get_completions` - Check what has shipped for a project',
    '- `orbit_status` - Get current project status and active prompt',
    '- `orbit_handoff` - Read or write session handoff context',
    '- `orbit_code_search` - Search codebase semantically via Memtrace',
    '- `orbit_list_projects` - List all registered projects',
    '',
    'These six are the core. Orbit exposes many more tools (git, deploys, databases, image generation) — discover them as needed rather than reading the full list up front.',
    '',
    '## Workflow Rules (follow these exactly)',
    '',
    'Prompt header format:',
    '[Project] #NNNN - Description of what this does',
    'complexity: low|medium|high|ludicrous|local',
    '',
    '- Always include the complexity: tag — it routes the prompt to the right model tier. LOW = routine fixes/docs that do not change business logic. MEDIUM = new features or significant logic changes. HIGH = structural or security-critical changes. LOCAL = runs on the operator\'s own local model server and costs nothing; use it only when explicitly asked, because Orbit never picks it automatically.',
    '- LOW prompts: queue directly with orbit_queue_prompt — Orbit\'s dashboard approval is the human gate.',
    '- MEDIUM/HIGH/LUDICROUS prompts: draft the prompt in a fenced block, STOP, and wait for the person\'s explicit approval in a separate message before queueing. Never draft and queue in the same response.',
    '- Always call orbit_get_completions before numbering a new prompt — never guess numbers. Each project numbers independently. The assignedNumber returned by orbit_queue_prompt is canonical.',
    '- Before claiming something shipped or hasn\'t shipped, check orbit_get_completions. The completion log is the only source of truth.',
    '- Session continuity: when a session ends, write a summary via orbit_handoff (mode="write"); when a new session starts, read it back (mode="read") so you resume with full context instead of asking the person to re-explain.',
    '',
    '## The Completion Log',
    '',
    'Every project keeps an append-only completion log. Each shipped prompt becomes an entry with its prompt number, a one-line description, the git commit hash, the files changed, and completion notes from the agent that built it. This is Orbit\'s memory: orbit_get_completions reads it, and the commit hash is the proof — a claim of "shipped" is only as good as a real commit that changed real implementation files. When something seems off (a fix that "shipped" but the bug persists), read the entry\'s changed files and notes before drafting a new prompt; often the previous fix touched the wrong thing, and the log tells you exactly what it touched.',
    '',
    '## First Actions After Connecting',
    '',
    '1. Call orbit_status (no arguments) to see all projects and their state.',
    '2. Call orbit_list_projects for the full registry.',
    '3. Ask the person which project to focus on, then call orbit_get_completions for it to learn what recently shipped.',
    'Then you are oriented — offer to draft the next prompt.',
    '',
    '## Immediate Context',
    '',
    'You can read Orbit\'s full feature reference yourself over MCP — no attachment needed. Call orbit_get_context_file with name="orbit-reference" and the project slug to pull the canonical registry; Orbit resolves its location regardless of where it is installed. It is large (~60KB), so prefer targeted reads: pull it once when you need deep feature detail, not at every session start. For day-to-day work, orbit_status + orbit_get_completions + the handoff are enough context.',
    '',
    '## Test Prompt',
    '',
    'After the connector is active, ask the agent to run this read-only connection test:',
    '',
    '```prompt',
    `This is a connection test for ${projectLabel}. Call orbit_status to get the current project status and orbit_get_completions with count=1 to get the most recently shipped prompt. Reply with what you find. Do not modify any files. expected_outcome=none`,
    '```',
    '',
    'When the agent replies with the current status and most recent completion, return to Apollo and click [I\'m done ->].',
  ].join('\n');

  if (content.includes('null')) {
    return { ok: false, error: 'Generated MCP setup doc failed validation.', code: 'DOC_VALIDATION_FAILED' };
  }

  return { ok: true, mcpUrl, content };
}

export async function generateMcpSetupDocFile(config, { projectName } = {}) {
  const built = buildMcpSetupDoc(config, projectName);
  if (!built.ok) return built;

  try {
    await mkdir(APOLLO_SETUP_DOCS_DIR, { recursive: true });
  } catch (err) {
    return { ok: false, error: `Could not create setup docs directory: ${err.message}`, code: err.code || 'MKDIR_FAILED' };
  }

  try {
    await writeFile(APOLLO_MCP_SETUP_DOC_PATH, built.content, 'utf8');
  } catch (err) {
    return { ok: false, error: `Could not write MCP setup doc: ${err.message}`, code: err.code || 'WRITE_FAILED' };
  }

  const artifact = {
    id: `file-${randomUUID()}`,
    type: 'file',
    title: 'orbit-mcp-setup.md',
    content: {
      path: APOLLO_MCP_SETUP_DOC_PATH,
      filename: 'orbit-mcp-setup.md',
      mimeType: 'text/markdown',
    },
    pinned: false,
    createdAt: new Date().toISOString(),
    conversationId: 'apollo',
  };

  return {
    ok: true,
    path: APOLLO_MCP_SETUP_DOC_PATH,
    filename: 'orbit-mcp-setup.md',
    mcpUrl: built.mcpUrl,
    artifact,
  };
}

export function resolveKnownOrbitDoc(filename) {
  if (!filename || typeof filename !== 'string') {
    return { ok: false, error: 'filename is required', code: 'INVALID_FILENAME' };
  }
  const key = filename.trim();
  if (!key || key.includes('..') || key.includes('/') || key.includes('\\')) {
    return { ok: false, error: 'Invalid filename. Known Orbit doc keys only.', code: 'PATH_TRAVERSAL_REJECTED' };
  }

  const map = {
    'quick-start-guide': resolvePackagedDocPath('orbit-quick-start.md'),
    'orbit-quick-start.md': resolvePackagedDocPath('orbit-quick-start.md'),
    'orbit-setup-checklist.md': resolvePackagedDocPath('orbit-setup-checklist.md'),
    'how-orbit-works': resolvePackagedDocPath('how-orbit-works.md'),
    'how-orbit-works.md': resolvePackagedDocPath('how-orbit-works.md'),
    'guide-how-orbit-works.md': ORBIT_HOW_ORBIT_WORKS_DOC_PATH,
    'orbit-handbook': resolvePackagedDocPath('orbit-handbook.md'),
    'orbit-handbook.md': resolvePackagedDocPath('orbit-handbook.md'),
    'orbit-core-features.md': ORBIT_HANDBOOK_DOC_PATH,
    'orbit-reference': ORBIT_REFERENCE_DOC_PATH,
    'orbit-reference.md': ORBIT_REFERENCE_DOC_PATH,
    'guide-memtrace.md': ORBIT_REFERENCE_DOC_PATH,
    'guide-sandbox-sessions.md': ORBIT_REFERENCE_DOC_PATH,
    'guide-sweep.md': ORBIT_REFERENCE_DOC_PATH,
    'guide-audits.md': ORBIT_REFERENCE_DOC_PATH,
    'mcp-setup': APOLLO_MCP_SETUP_DOC_PATH,
    'orbit-mcp-setup.md': APOLLO_MCP_SETUP_DOC_PATH,
    // #4689 — Guide setup-checklist "Where" chip targets. Bare keys only; the
    // traversal guard above (rejects '..' '/' '\') stays intact and these never
    // arrive as slashed client paths.
    'orbit-prompt-review-guide.md': ORBIT_PROMPT_REVIEW_GUIDE_DOC_PATH,
    'handoff-default.md': ORBIT_HANDOFF_DEFAULT_DOC_PATH,
  };
  const path = map[key];
  if (!path) return { ok: false, error: `Unknown Orbit doc file: ${key}`, code: 'UNKNOWN_FILE' };
  if (!existsSync(path)) return { ok: false, error: `Orbit doc file does not exist: ${key}`, code: 'ENOENT', path };
  return { ok: true, path, filename: key };
}

// Brainstorm front door 1 (#8480): plan a new project in an agent session.
//
// One service owns create → launch → first message, resume and discard. It uses
// the Agent Sessions launch handler itself (the same authority the desktop sheet,
// the phone and handoff use) and `deliverFirstMessage`, the handoff delivery.
// The pieces it needs from the running app are injected so tests drive it with
// fakes and the live check drives it with the real handler.
//
// What a brainstorm may touch: its draft row, and its own scratch folder under
// Orbit's data directory (<orbitDir>/brainstorms/<id>/). That folder is never a
// registered project and is never added to config.projects.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import toml from '@iarna/toml';
import { defaultHarnessForProvider } from './coding-runner-registry.js';

export const BRAINSTORM_TIER_KEY = 'brainstorm';
export const BRAINSTORM_RUNNERS = Object.freeze(['claude-code', 'codex']);
export const BRAINSTORM_MCP_SERVER_NAME = 'orbit_brainstorm';
export const BRAINSTORM_MCP_PATH = '/mcp-brainstorm';
export const BRAINSTORM_SESSION_HEADER = 'X-Orbit-Brainstorm-Session';
export const BRAINSTORM_NO_MODEL_NOTE = 'No Brainstorm model is set in Settings → Model Tiers, so this session launches on your default session model.';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_RELATIVE = ['defaults', 'skills', 'orbit-brainstorm', 'SKILL.md'];

/**
 * The shipped skill, read by absolute path. A path inside app.asar is skipped:
 * the agent CLI cannot read it, so packaged builds use the extraResources copy.
 * Nothing is ever copied into a user or project skill folder.
 */
export function resolveBrainstormSkillPath({ repoRoot = REPO_ROOT, resourcesPath = process.resourcesPath, exists = existsSync } = {}) {
  const candidates = [join(repoRoot, ...SKILL_RELATIVE)];
  if (resourcesPath) candidates.push(join(resourcesPath, ...SKILL_RELATIVE));
  return candidates.find(candidate => !/app\.asar[\\/]/i.test(candidate) && exists(candidate)) || null;
}

export function brainstormWorkspaceRoot(orbitDir, draftId) {
  if (!orbitDir || !/^[0-9a-f-]{36}$/i.test(String(draftId || ''))) throw new Error('A brainstorm workspace needs Orbit\'s data directory and a draft id.');
  return join(orbitDir, 'brainstorms', String(draftId));
}

const lower = value => String(value || '').trim().toLowerCase();
const normalizeAgent = value => { const id = lower(value); return id === 'claude' ? 'claude-code' : id; };

/**
 * What the launch dialog shows before anything starts: the Brainstorm model from
 * Settings → Model Tiers resolved to its runner, or — with none set — the user's
 * default session model, said in so many words. Never a substitute model.
 */
export function brainstormLaunchPlan(config, { fallbackAgentId = 'claude-code' } = {}) {
  const tier = config?.modelTiers?.[BRAINSTORM_TIER_KEY] || {};
  const provider = lower(tier.provider);
  const model = String(tier.custom || tier.model || '').trim();
  if (!provider || !model) {
    const agentId = BRAINSTORM_RUNNERS.includes(normalizeAgent(fallbackAgentId)) ? normalizeAgent(fallbackAgentId) : 'claude-code';
    return { ok: true, configured: false, source: 'default', provider: null, agentId, modelId: null, note: BRAINSTORM_NO_MODEL_NOTE };
  }
  const harness = tier.harness && lower(tier.harness) !== 'automatic' ? lower(tier.harness) : defaultHarnessForProvider(provider);
  const agentId = normalizeAgent(harness);
  if (!BRAINSTORM_RUNNERS.includes(agentId)) {
    return { ok: false, configured: true, source: 'brainstorm', provider, agentId: agentId || null, modelId: model,
      refusal: `Brainstorm sessions run on Claude Code or Codex. The Brainstorm model (${model}) resolves to ${harness || 'no harness'}; choose an Anthropic or OpenAI model in Settings → Model Tiers → Brainstorm.` };
  }
  return { ok: true, configured: true, source: 'brainstorm', provider, agentId, modelId: model,
    note: `Runs on ${model}, the Brainstorm model from Settings → Model Tiers.` };
}

/**
 * The model this launch uses. An explicit choice in the dialog wins; `modelId: ''`
 * is an explicit "default session model". Changing the runner away from the
 * Brainstorm model's runner without picking a model launches on that runner's
 * default, and says so — the Brainstorm model is never sent to the wrong CLI.
 */
export function resolveBrainstormLaunchChoice(plan, body = {}) {
  const requestedAgent = normalizeAgent(body.agentId);
  const agentId = requestedAgent || plan.agentId;
  if (!BRAINSTORM_RUNNERS.includes(agentId)) return { ok: false, refusal: 'Brainstorm sessions run on Claude Code or Codex.' };
  if (Object.hasOwn(body, 'modelId') && body.modelId != null) {
    const chosen = String(body.modelId).trim();
    if (chosen && chosen !== 'agent-default') return { ok: true, agentId, modelId: chosen, modelSource: chosen === plan.modelId && agentId === plan.agentId ? plan.source : 'chosen', note: `Runs on ${chosen}, chosen for this launch.` };
    return { ok: true, agentId, modelId: null, modelSource: 'default', note: 'Runs on your default session model, chosen for this launch.' };
  }
  if (agentId !== plan.agentId) return { ok: true, agentId, modelId: null, modelSource: 'default', note: 'Runs on this agent\'s default session model.' };
  return { ok: true, agentId, modelId: plan.modelId, modelSource: plan.source, note: plan.note };
}

/**
 * The session's own MCP entry: only the brainstorm endpoint, with this launch's
 * credential. Claude Code reads it with --mcp-config from the scratch folder and
 * may call just the two brainstorm tools without a prompt; Codex takes the same
 * entry as a -c override, the way queued Codex runs receive theirs.
 */
export function buildBrainstormMcpLaunch({ agentId, workspaceRoot, token, port, writeFile = writeFileSync, mkdir = mkdirSync }) {
  if (!Number.isInteger(Number(port)) || Number(port) <= 0) throw new Error('Orbit\'s local port is unknown, so the brainstorm tools cannot be connected.');
  const url = `http://127.0.0.1:${Number(port)}${BRAINSTORM_MCP_PATH}`;
  const headers = { [BRAINSTORM_SESSION_HEADER]: token };
  if (agentId === 'claude-code') {
    const configPath = join(workspaceRoot, '.orbit-brainstorm', 'mcp.json');
    mkdir(dirname(configPath), { recursive: true });
    writeFile(configPath, `${JSON.stringify({ mcpServers: { [BRAINSTORM_MCP_SERVER_NAME]: { type: 'http', url, headers } } }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    // #8483 — commit is pre-allowed too: it only raises the approval card, and
    // nothing runs until the user approves that card on the dashboard.
    const allowed = ['orbit_brainstorm_save', 'orbit_brainstorm_get', 'orbit_brainstorm_commit'].map(tool => `mcp__${BRAINSTORM_MCP_SERVER_NAME}__${tool}`).join(',');
    return { url, configPath, extraArgs: ['--mcp-config', configPath, '--allowedTools', allowed] };
  }
  if (agentId === 'codex') {
    const entry = { url, http_headers: headers, startup_timeout_sec: 30 };
    return { url, configPath: null, extraArgs: ['-c', `mcp_servers.${BRAINSTORM_MCP_SERVER_NAME}=${toml.stringify.value(entry)}`] };
  }
  throw new Error('Brainstorm sessions run on Claude Code or Codex.');
}

export function brainstormFirstMessage({ skillPath, draftId }) {
  return `Read ${skillPath} and follow it. Draft ID: ${draftId}. Start by asking what the idea is.`;
}

function cardsText(cards) {
  if (!cards?.length) return '(no cards saved yet)';
  return cards.map((card, index) => `${index + 1}. [${card.kind}] ${card.title}\n${card.body}`).join('\n\n');
}

export function brainstormResumeMessage({ skillPath, draft }) {
  return [
    `Read ${skillPath} and follow it. Draft ID: ${draft.id}.`,
    'This resumes a saved draft. Do not start over: the saved brief and cards are below. Show the user where things stand and ask what they want to change.',
    '',
    'Saved brief:',
    draft.brief?.trim() ? draft.brief.trim() : '(no brief saved yet)',
    '',
    'Saved cards:',
    cardsText(draft.cards),
  ].join('\n');
}

/** Plain-text exports for the draft view's Copy buttons. */
export function brainstormCopyText(draft) {
  return { brief: draft?.brief || '', cards: cardsText(draft?.cards || []) };
}

export function createBrainstormService({
  store,
  orbitDir,
  loadConfig,
  port,
  launchSession,
  deliverFirstMessage,
  getLiveSession,
  endSession,
  structuredSupported = () => false,
  skillPath = () => resolveBrainstormSkillPath(),
  lastUsedAgentId = () => 'claude-code',
  token = () => randomBytes(32).toString('base64url'),
}) {
  const resuming = new Set();
  const isLive = sessionId => {
    if (!sessionId) return false;
    const record = getLiveSession(sessionId);
    return Boolean(record && !record.endedAt && !record.endInProgress);
  };
  const reportedModelFor = sessionId => (isLive(sessionId) ? getLiveSession(sessionId)?.reportedModel || null : null);
  const fail = (status, reason, message, extra = {}) => ({ status, body: { ok: false, refused: status === 409, reason, message, error: message, ...extra } });
  const plan = () => brainstormLaunchPlan(loadConfig(), { fallbackAgentId: lastUsedAgentId() });
  const view = draft => {
    if (!draft) return null;
    if (draft.status === 'active') store.recordReportedModel(draft.id, reportedModelFor(draft.agentSessionId));
    const fresh = store.get(draft.id);
    return { ...fresh, sessionLive: isLive(fresh.agentSessionId), copy: brainstormCopyText(fresh) };
  };

  async function launchFor(draft, body, message) {
    const current = plan();
    if (current.ok === false) return fail(409, 'brainstorm-runner-unsupported', current.refusal);
    const choice = resolveBrainstormLaunchChoice(current, body);
    if (!choice.ok) return fail(409, 'brainstorm-runner-unsupported', choice.refusal);
    const workspaceRoot = draft.workspaceRoot || brainstormWorkspaceRoot(orbitDir, draft.id);
    mkdirSync(workspaceRoot, { recursive: true });
    const credential = token();
    let mcp;
    try { mcp = buildBrainstormMcpLaunch({ agentId: choice.agentId, workspaceRoot, token: credential, port: port() }); }
    catch (error) { return fail(500, 'brainstorm-tools-unavailable', error.message); }
    const title = `Brainstorm: ${draft.workingTitle || 'new project'}`;
    const runnerId = choice.agentId === 'claude-code' ? 'claude' : choice.agentId;
    const launched = await launchSession({
      agentId: choice.agentId,
      workspaceRoot,
      projectName: title,
      sessionName: title,
      ...(choice.modelId ? { modelId: choice.modelId } : {}),
      profileKind: 'full_access',
      channelMode: structuredSupported(runnerId) ? 'structured' : 'pty',
      confirmationReceiptId: String(body.confirmationReceiptId),
      cols: Number(body.cols) || 120,
      rows: Number(body.rows) || 30,
    }, { extraArgs: mcp.extraArgs, brainstormId: draft.id });
    const started = launched?.body || {};
    if ((launched?.status || 500) >= 400 || started.ok === false || !started.sessionId) {
      const refusal = started.message || started.error || 'The brainstorm session could not start.';
      return { status: launched?.status >= 400 ? launched.status : 409, body: { ...started, ok: false, step: 'launch', reason: started.reason || 'launch-failed', message: refusal, error: refusal, draftId: draft.id } };
    }
    const sessionId = started.sessionId;
    store.bindSession(draft.id, { sessionId, token: credential, model: started.modelId || choice.modelId || null, agentId: started.agentId || choice.agentId });
    let delivered;
    try { delivered = deliverFirstMessage(sessionId, message); }
    catch (error) { delivered = { ok: false, reason: String(error?.message || error) }; }
    const result = {
      draftId: draft.id, sessionId, title, agentId: started.agentId || choice.agentId, agentLabel: started.agentLabel || null,
      modelId: started.modelId || choice.modelId || null, modelSource: choice.modelSource, modelNote: choice.note,
      channelMode: started.channelMode || null, workspaceRoot, ...(started.slotYield ? { slotYield: started.slotYield } : {}),
    };
    if (!delivered?.ok) return { status: 409, body: { ok: false, step: 'deliver', reason: delivered?.reason || 'deliver-failed', message: 'The session started, but Orbit could not send it the brainstorm instructions.', ...result } };
    return { status: 200, body: { ok: true, ...result } };
  }

  return {
    isLive,
    reportedModelFor,
    plan() {
      const current = plan();
      return { ...current, skillAvailable: Boolean(skillPath()) };
    },
    list() { return store.listActive().map(view); },
    /** #8483 — committed drafts, kept for good, each linking to its project. */
    created() { return store.listCommitted().map(draft => ({ ...draft, sessionLive: false, copy: brainstormCopyText(draft) })); },
    get(id) { return view(store.get(id)); },
    async start(body = {}) {
      if (!body.confirmationReceiptId) return fail(400, 'confirmation-required', 'Starting a brainstorm session needs your confirmation.');
      const current = plan();
      if (current.ok === false) return fail(409, 'brainstorm-runner-unsupported', current.refusal);
      const skill = skillPath();
      if (!skill) return fail(500, 'brainstorm-skill-missing', 'The brainstorm skill file is missing from this Orbit install.');
      const draft = store.create({ workingTitle: body.workingTitle, workspaceRootFor: id => brainstormWorkspaceRoot(orbitDir, id) });
      const launched = await launchFor(draft, body, brainstormFirstMessage({ skillPath: skill, draftId: draft.id }));
      // A launch that never produced a session leaves no empty draft in the list.
      if (!launched.body.sessionId) store.abandon(draft.id);
      return launched;
    },
    async resume(id, body = {}) {
      const draftId = String(id || '');
      if (resuming.has(draftId)) return fail(409, 'resume-in-progress', 'This draft is already being resumed.');
      resuming.add(draftId);
      try {
        const draft = store.get(draftId);
        if (!draft) return fail(404, 'draft-not-found', 'Draft not found.');
        if (draft.status !== 'active') return fail(409, 'draft-not-active', store.lockedReason(draftId) || 'Only an active draft can be resumed.');
        if (isLive(draft.agentSessionId)) {
          return { status: 200, body: { ok: true, openExisting: true, draftId, sessionId: draft.agentSessionId,
            message: 'This draft already has a running session. Open it instead of starting a second one.' } };
        }
        if (!body.confirmationReceiptId) return fail(400, 'confirmation-required', 'Resuming a brainstorm session needs your confirmation.');
        const skill = skillPath();
        if (!skill) return fail(500, 'brainstorm-skill-missing', 'The brainstorm skill file is missing from this Orbit install.');
        return await launchFor(draft, body, brainstormResumeMessage({ skillPath: skill, draft }));
      } finally {
        resuming.delete(draftId);
      }
    },
    async discard(id) {
      let discarded;
      try { discarded = store.discard(id); }
      catch (error) { return fail(error.message === 'Draft not found.' ? 404 : 409, 'discard-refused', error.message); }
      let sessionEnded = false;
      if (isLive(discarded.agentSessionId)) {
        try { const ended = await endSession(discarded.agentSessionId); sessionEnded = ended?.ok !== false; }
        catch { sessionEnded = false; }
      }
      return { status: 200, body: { ok: true, draft: discarded, sessionEnded } };
    },
  };
}

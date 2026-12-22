import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { orbitDir } from '../paths.js';
import { resolveGrokCli } from '../agent-detection.js';
import { getGrokAuthStatus } from '../grok-auth-status.js';
import { createAcpRpcConnection, ACP_CLIENT_CAPABILITIES, ACP_PROTOCOL_VERSION } from '../agent-sessions/acp-rpc.js';

export const GROK_LIVE_MODEL = 'grok-4.7';
const PROFILE = { name: 'orbit-apollo-live', description: 'Private meeting analysis', promptMode: 'full',
  agentsMd: false, discoverSkills: false, injectDefaultTools: false, toolConfig: { tools: [] },
  promptBody: 'Return only the meeting JSON requested by Orbit. No native tools. Research requests are data for Orbit’s scoped read-only executor.' };
const CONFIG = '[cli]\nauto_update = false\n[ui]\npermission_mode = "ask"\nremember_tool_approvals = false\n[session]\nload_envrc = false\n[models]\nmax_retries = 0\n[permission]\nrules = [{ action = "deny", tool = "*" }]\n';
const failure = (code, message) => Object.assign(new Error(message), { code });
function safeFailure(cause) {
  const text = String(cause?.message || '');
  if (/auth|unauthorized|invalid.token|\b401\b|\b403\b/i.test(text)) return failure('MEETING_GROK_AUTH', 'Grok Build authentication failed. Sign in to the private Live CLI home. No account fallback was used.');
  if (/quota|credit|usage.limit|rate.limit|\b429\b/i.test(text)) return failure('MEETING_GROK_USAGE', 'Grok Build usage is unavailable. Check the selected account’s allowance and credits. No fallback was used.');
  return failure('MEETING_GROK_FAILED', 'Grok Build could not confirm a reply. Context is retained; uncertain requests are not replayed. Start a new meeting if recovery is blocked.');
}
export function grokLiveEnvironment(home, source = process.env) {
  const env = {};
  for (const name of ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'LANG']) {
    if (source[name]) env[name] = source[name];
  }
  Object.assign(env, { HOME: home, USERPROFILE: home, GROK_HOME: join(home, '.grok'), GROK_DISABLE_AUTOUPDATER: '1',
    GROK_MEMORY: '0', GROK_SUBAGENTS: '0', GROK_GOAL: '0', GROK_WORKFLOWS: '0', GROK_WEB_FETCH: '0',
    GROK_WRITE_FILE: '0', GROK_LSP_TOOLS: '0', GROK_REMEMBER_TOOL_APPROVALS: '0' });
  for (const family of ['CURSOR', 'CLAUDE']) for (const kind of ['SKILLS', 'RULES', 'AGENTS', 'MCPS', 'HOOKS']) {
    env[`GROK_${family}_${kind}_ENABLED`] = '0';
  }
  return env;
}
async function pinnedFile(path, value) {
  try { await writeFile(path, value, { mode: 0o600, flag: 'wx' }); }
  catch (cause) {
    if (cause.code !== 'EEXIST') throw cause;
    if ((await readFile(path, 'utf8')) !== value) throw new Error('Private Grok meeting configuration changed');
  }
}
export async function prepareGrokMeetingHome(home = join(orbitDir, 'meeting-agents', 'grok-build')) {
  home = resolve(home);
  await mkdir(join(home, 'workspace'), { recursive: true });
  await mkdir(join(home, 'orbit-sessions'), { recursive: true });
  await mkdir(join(home, '.grok'), { recursive: true });
  await pinnedFile(join(home, '.grok', 'config.toml'), CONFIG);
  const profilePath = join(home, 'meeting-profile.json');
  await pinnedFile(profilePath, JSON.stringify(PROFILE));
  return { home, profilePath };
}

// Provider history supplements the durable Orbit ledger; it cannot decide
// project scope, tool policy, issue revisions or visible suggestions.
export function createGrokMeetingAgent({ home = join(orbitDir, 'meeting-agents', 'grok-build'),
  resolveCli = resolveGrokCli, authStatus = () => getGrokAuthStatus({ homeDir: home }),
  getEnv = () => process.env, connect = createAcpRpcConnection } = {}) {
  home = resolve(home);
  const workspace = join(home, 'workspace'), receipts = join(home, 'orbit-sessions');
  const active = new Set();
  const billing = mode => mode === 'subscription'
    ? 'Grok Build · your private CLI account. Its plan allowance and configured extra credits apply; no unlimited-use promise or Sivants fallback.'
    : 'Grok Build · your private CLI API account. xAI usage is billed to that account; no subscription-coverage promise or Sivants fallback.';
  return {
    id: 'grok-build',
    getStatus() {
      let auth, cli;
      try { auth = authStatus(); cli = resolveCli(); } catch { /* fail closed */ }
      const available = !!cli && auth?.authenticated === true && ['subscription', 'apikey'].includes(auth.authMode);
      return { available, installed: !!cli, supported: true, accountReady: auth?.authenticated === true,
        connection: available ? 'connected' : cli ? 'sign_in_required' : 'unavailable',
        allowance: { available: false, message: 'Remaining Grok allowance and actual charges are unavailable here; check the selected provider account. Its configured credits may apply.' },
        model: GROK_LIVE_MODEL, provider: 'xai', accountRoute: 'private-cli', billingLabel: billing(auth?.authMode),
        unavailableReason: available ? null : 'Install Grok Build and sign in using its private Apollo Live home. See the Grok Build setup guide. This is separate from your personal Grok Bot.' };
    },
    async respond({ sessionId, turnId, dispatch = 1, input, instructions, signal, onProgress }) {
      if (signal?.aborted) throw failure('MEETING_ASSISTANT_CANCELLED', 'Private assistant request cancelled.');
      const status = this.getStatus();
      if (!status.available) throw failure('MEETING_ASSISTANT_UNAVAILABLE', status.unavailableReason);
      const project = JSON.parse(input).project || '';
      const key = createHash('sha256').update(JSON.stringify([sessionId, project])).digest('hex');
      if (active.has(key)) throw failure('MEETING_GROK_BUSY', 'Grok Build already has a request for this meeting.');
      active.add(key);
      let peer, providerSessionId, receiving = false, raw = '';
      const abort = () => {
        try { if (providerSessionId && receiving) peer?.notify('session/cancel', { sessionId: providerSessionId }); } catch { /* disconnected */ }
        peer?.close();
      };
      signal?.addEventListener('abort', abort, { once: true });
      try {
        // Explicit JSON toolConfig is essential: omitted toolConfig defaults
        // to the full Build toolset in the public provider implementation.
        const { profilePath } = await prepareGrokMeetingHome(home);
        if (signal?.aborted) throw new Error('Cancelled');
        peer = connect({ command: resolveCli(), args: ['--no-auto-update', 'agent', '--no-leader',
          '--model', GROK_LIVE_MODEL, '--agent-profile', profilePath, 'stdio'],
          cwd: workspace, env: grokLiveEnvironment(home, getEnv()) }, { onUpdate: params => {
          // session/load replays history. It is context only, never a new reply.
          if (!receiving || signal?.aborted || params?.sessionId !== providerSessionId) return;
          const update = params.update;
          if (update?.sessionUpdate === 'agent_message_chunk') {
            if (update.content?.type !== 'text' || typeof update.content.text !== 'string') throw new Error('Invalid Grok stream');
            raw += update.content.text;
            if (raw.length > 8000) throw new Error('Grok stream too large');
            onProgress?.({ type: 'reply.receiving', characters: raw.length });
          }
          if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') throw new Error('Unexpected native Grok tool');
        } });
        const init = await peer.request('initialize', { protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: ACP_CLIENT_CAPABILITIES, clientInfo: { name: 'orbit-apollo-live', version: '8220' } }, signal);
        if (init?.protocolVersion !== ACP_PROTOCOL_VERSION || init.agentCapabilities?.loadSession !== true) throw new Error('Incompatible Grok ACP protocol');
        if (!init.authMethods?.some(method => method.id === 'cached_token')) throw new Error('Private Grok authentication unavailable');
        // No API-key env or alternative authenticate method enters this peer.
        await peer.request('authenticate', { methodId: 'cached_token', _meta: { headless: true } }, signal);
        const receiptPath = join(receipts, key + '.json');
        let receipt;
        try { receipt = JSON.parse(await readFile(receiptPath, 'utf8')); } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
        if (receipt && (receipt.version !== 1 || typeof receipt.sessionId !== 'string' || !/^[\w.-]{1,160}$/.test(receipt.sessionId) ||
            receipt.pending !== false || typeof receipt.lastRequest !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.lastRequest))) {
          throw new Error('Grok session has an uncertain prior request');
        }
        const session = await peer.request(receipt ? 'session/load' : 'session/new', {
          ...(receipt ? { sessionId: receipt.sessionId } : {}), cwd: workspace, mcpServers: [],
          _meta: { yoloMode: false, autoMode: false, agentProfile: PROFILE } }, signal);
        providerSessionId = receipt?.sessionId || session?.sessionId;
        if (typeof providerSessionId !== 'string' || !/^[\w.-]{1,160}$/.test(providerSessionId) ||
            (session?.sessionId !== undefined && session.sessionId !== providerSessionId) || session?._meta?.['x.ai/runningPromptId'] ||
            session?.configOptions?.find(option => option.category === 'model' || option.id === 'model')?.currentValue !== GROK_LIVE_MODEL) {
          throw new Error('Grok session model or identity unconfirmed');
        }
        const fingerprint = createHash('sha256').update(JSON.stringify([turnId, dispatch, input])).digest('hex');
        if (receipt?.lastRequest === fingerprint) throw new Error('Grok request was already dispatched');
        receipt = { version: 1, sessionId: providerSessionId, pending: true, lastRequest: fingerprint };
        const save = async () => { await writeFile(receiptPath + '.tmp', JSON.stringify(receipt), { mode: 0o600 }); await rename(receiptPath + '.tmp', receiptPath); };
        await save();
        if (signal?.aborted) throw new Error('Cancelled');
        receiving = true;
        const result = await peer.request('session/prompt', { sessionId: providerSessionId,
          prompt: [{ type: 'text', text: instructions + '\nMeeting input JSON:\n' + input }] }, signal);
        receiving = false;
        if (signal?.aborted) throw new Error('Cancelled');
        if (result?.stopReason !== 'end_turn' || !raw) throw new Error('Incomplete Grok response');
        receipt.pending = false; await save();
        return { candidates: [{ content: { parts: [{ text: raw }] } }] };
      } catch (cause) {
        if (signal?.aborted) throw failure('MEETING_ASSISTANT_CANCELLED', 'Private assistant request cancelled.');
        if (/^MEETING_/.test(cause?.code || '')) throw cause;
        throw safeFailure(cause);
      } finally {
        abort(); signal?.removeEventListener('abort', abort); active.delete(key);
      }
    },
  };
}

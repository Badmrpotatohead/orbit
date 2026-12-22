import { createHash } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import { spawnCodexAppServerChannel } from '../agent-sessions/codex-app-server-channel.js';
import { codexReviewConfig } from '../agent-sessions/codex-review-channel.js';

const error = code => Object.assign(new Error(code), { code });
const validModel = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,159}$/.test(value);
const validThread = value => typeof value === 'string' && /^[\w-]{1,200}$/.test(value);
const paidCliPlans = new Set(['plus', 'pro', 'team', 'business', 'enterprise', 'edu']);
export const CODEX_MEETING_MESSAGES = Object.freeze({
  CODEX_AUTH_REQUIRED: 'Sign in to Codex with ChatGPT on this computer, then retry. No Sivants credits were used.',
  CODEX_PLAN_UNAVAILABLE: 'This ChatGPT plan has no confirmed Codex CLI access. Check your plan and workspace permissions.',
  CODEX_MODEL_UNAVAILABLE: 'The selected Codex model is unavailable. Choose an accessible model explicitly.',
  CODEX_QUOTA_EXHAUSTED: 'Your ChatGPT usage limit was reached. Wait for renewal or manage usage in ChatGPT. No Sivants credits were used.',
  CODEX_CONNECTION_LOST: 'Codex disconnected. The meeting thread is saved; this turn will not be replayed automatically.',
  CODEX_TOOLS_DENIED: 'Codex requested a tool outside the private meeting permissions. The request was denied.',
  CODEX_RPC_FAILED: 'Codex could not complete this turn. Your transcript is retained.',
  CODEX_CANCELLED: 'The Codex meeting turn was interrupted.',
});

export function buildCodexMeetingLaunch({ command, prefixArgs = [], cwd, baseEnv = process.env }) {
  const env = {};
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key];
  }
  return { command, cwd, env, args: [...prefixArgs, 'app-server', '--listen', 'stdio://',
    '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"',
    '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'features.hooks=false'] };
}

// A meeting transport adapter, using Agent Sessions' existing app-server channel.
// It never executes provider tools. Research requests remain JSON data handled by
// meeting-assistant's common allowlist, validation, evidence and curation loop.
export function createCodexMeetingAgent({ getLaunch, channelFactory = spawnCodexAppServerChannel }) {
  let channel, connecting, inspection, active, settings, accountKey, workspace, thread = null, boundSession = null, epoch = 0;
  let status = { available: false, model: null, reason: 'CODEX_AUTH_REQUIRED', modelAccess: 'unverified' };
  function getStatus() {
    return { ...status, provider: 'openai', billingLabel: 'Uses your ChatGPT plan and its usage limits. Never falls back to Sivants credits.',
      supported: true, accountReady: status.available ? true : status.reason === 'CODEX_AUTH_REQUIRED' ? false : null,
      connection: status.available ? 'connected' : status.reason === 'CODEX_AUTH_REQUIRED' ? 'sign_in_required' : 'reconnect_required',
      allowance: status.reason === 'CODEX_QUOTA_EXHAUSTED' ? { ...status.allowance, blocked: true, message: CODEX_MEETING_MESSAGES.CODEX_QUOTA_EXHAUSTED } : status.allowance || null,
      unavailableReason: status.reason ? CODEX_MEETING_MESSAGES[status.reason] : null,
      memoryLabel: 'Only this meeting’s supplied context is used. ChatGPT memory and Projects are not inherited.' };
  }
  function close() {
    const previous = channel; channel = null; connecting = null;
    epoch++;
    thread = null; boundSession = null;
    active?.reject(error('CODEX_CONNECTION_LOST')); active = null;
    previous?.kill();
  }
  function fail(code) {
    status = { ...status, available: false, reason: code };
    const turn = active; active = null; turn?.reject(error(code));
    close();
  }
  function exhausted(value) {
    const limits = [value?.rateLimitsByLimitId?.codex || value?.rateLimits || value].filter(limit =>
      !limit?.limitId || limit.limitId === 'codex' || limit.limitId === status.model);
    return limits.some(limit => limit?.rateLimitReachedType || [limit?.primary, limit?.secondary].some(window => window?.usedPercent >= 100));
  }
  function frame(message, source) {
    if (channel !== source || !message) return;
    if (message.method && message.id !== undefined) {
      // Managed OAuth renews in Codex. External-token mode is deliberately not
      // selected; a renewal request in that mode requires reauthentication.
      source.sendRpc({ id: message.id, error: { code: -32601, message: 'Unavailable in private meeting assistance' } });
      fail(message.method === 'account/chatgptAuthTokens/refresh' ? 'CODEX_AUTH_REQUIRED' : 'CODEX_TOOLS_DENIED');
      return;
    }
    const p = message.params;
    if (message.method === 'account/updated' && p?.authMode !== 'chatgpt') { fail('CODEX_AUTH_REQUIRED'); return; }
    if (message.method === 'account/rateLimits/updated' && exhausted(p)) { fail('CODEX_QUOTA_EXHAUSTED'); return; }
    if (/mcp_startup/.test(message.method || '') || message.method === 'mcpServer/status/updated') { fail('CODEX_TOOLS_DENIED'); return; }
    if (!active || p?.threadId !== thread?.threadId) return;
    const turnId = p.turnId || p.turn?.id;
    if (message.method === 'turn/started' && !active.id) active.id = turnId;
    if (!turnId || turnId !== active.id) return;
    if (message.method === 'item/started' && !['userMessage', 'agentMessage', 'reasoning', 'contextCompaction'].includes(p.item?.type)) {
      fail('CODEX_TOOLS_DENIED'); return;
    }
    if (message.method === 'item/agentMessage/delta') {
      active.text += typeof p.delta === 'string' ? p.delta : '';
      if (active.text.length > 8000) { fail('CODEX_RPC_FAILED'); return; }
      active.progress?.({ type: 'reply.receiving', characters: active.text.length });
    }
    if (message.method === 'item/completed' && p.item?.type === 'agentMessage') {
      if (typeof p.item.text !== 'string' || p.item.text.length > 8000) { fail('CODEX_RPC_FAILED'); return; }
      active.text = p.item.text;
    }
    if (message.method === 'turn/completed') {
      const turn = active; active = null;
      if (p.turn.status !== 'completed') {
        const details = JSON.stringify(p.turn.error || {}).toLowerCase();
        const code = p.turn.status === 'interrupted' ? 'CODEX_CANCELLED'
          : /quota|usage.?limit|rate.?limit|429/.test(details) ? 'CODEX_QUOTA_EXHAUSTED'
            : /auth|401|token/.test(details) ? 'CODEX_AUTH_REQUIRED'
              : /model/.test(details) ? 'CODEX_MODEL_UNAVAILABLE' : 'CODEX_RPC_FAILED';
        status = { ...status, reason: code, available: false };
        turn.reject(error(code));
      } else {
        status = { ...status, modelAccess: 'verified-for-last-turn' };
        turn.resolve({ candidates: [{ content: { parts: [{ text: turn.text }] } }] });
      }
    }
  }
  async function connect() {
    if (connecting) return connecting;
    const generation = epoch;
    connecting = (async () => {
      const launch = await getLaunch();
      if (generation !== epoch) throw error('CODEX_CONNECTION_LOST');
      if (!launch?.command) throw error('CODEX_AUTH_REQUIRED');
      workspace = resolvePath(launch.cwd);
      const source = channelFactory({ ...launch, rpcMode: true,
        onEvent: decoded => frame(decoded.event, source),
        onExit: () => { if (channel === source) fail('CODEX_CONNECTION_LOST'); },
        onChannelFault: () => { if (channel === source) fail('CODEX_CONNECTION_LOST'); } });
      channel = source;
      await source.request('initialize', { clientInfo: { name: 'orbit_live', title: 'Apollo Live', version: '1' }, capabilities: { experimentalApi: true } });
      source.sendRpc({ method: 'initialized' });
      settings = (await source.request('config/read', { cwd: launch.cwd, includeLayers: false }))?.config || {};
      if (Object.keys(settings.model_providers?.openai || {}).length || settings.chatgpt_base_url &&
          settings.chatgpt_base_url.replace(/\/$/, '') !== 'https://chatgpt.com/backend-api') throw error('CODEX_AUTH_REQUIRED');
    })();
    return connecting;
  }
  async function inspectNow(model, signal) {
    // A bounded readiness check performs no inference, login or billable fallback.
    const timeout = setTimeout(() => fail('CODEX_CONNECTION_LOST'), 30000); timeout.unref?.();
    const generation = epoch;
    const abort = () => { if (epoch === generation) fail('CODEX_CANCELLED'); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (signal?.aborted) throw error('CODEX_CANCELLED');
      await connect();
      const source = channel;
      const result = await source.request('account/read', { refreshToken: true });
      if (result?.account?.type !== 'chatgpt') throw error('CODEX_AUTH_REQUIRED');
      const plan = result.account.planType;
      if (!paidCliPlans.has(plan)) throw error('CODEX_PLAN_UNAVAILABLE');
      if (!result.account.email) throw error('CODEX_AUTH_REQUIRED');
      const identity = createHash('sha256').update(result.account.email).digest('hex');
      if (thread && (thread.accountKey !== identity || thread.model !== model)) throw error('CODEX_AUTH_REQUIRED');
      if (accountKey && accountKey !== identity) status = { ...status, modelAccess: 'unverified' };
      accountKey = identity;
      const limits = await source.request('account/rateLimits/read');
      const reported = limits?.rateLimitsByLimitId?.codex || limits?.rateLimits;
      const windows = [reported?.primary, reported?.secondary].map((window, index) =>
        Number.isFinite(window?.usedPercent) && window.usedPercent >= 0 ?
          (index === 0 ? 'Primary' : 'Secondary') + ' provider allowance: ' + window.usedPercent + '% used' : null).filter(Boolean);
      status = { ...status, allowance: windows.length ? { blocked: exhausted(limits), message: windows.join(' · ') } : null };
      if (exhausted(limits)) throw error('CODEX_QUOTA_EXHAUSTED');
      const catalog = await source.request('model/list', {});
      const models = (catalog?.data || []).filter(item => validModel(item.model)).map(item => ({ id: item.model,
        label: typeof item.displayName === 'string' ? item.displayName.slice(0, 160) : item.model }));
      status = { ...status, models, plan };
      if (!validModel(model) || !models.some(item => item.id === model)) throw error('CODEX_MODEL_UNAVAILABLE');
      status = { available: true, model, plan, models, allowance: status.allowance, modelAccess: status.model === model ? status.modelAccess : 'unverified', reason: null };
    } catch (e) {
      const code = Object.hasOwn(CODEX_MEETING_MESSAGES, e.code) ? e.code : 'CODEX_CONNECTION_LOST';
      status = { ...status, model: validModel(model) ? model : null, available: false, reason: code };
      close();
    } finally { clearTimeout(timeout); signal?.removeEventListener('abort', abort); }
    return getStatus();
  }
  function inspect(model, { signal } = {}) {
    // Polling and a direct request may arrive together; they share one channel
    // and serialize readiness so an older check cannot close a newer connection.
    inspection = (inspection || Promise.resolve()).catch(() => {}).then(() => inspectNow(model, signal));
    return inspection;
  }
  const agent = {
    id: 'codex', inspect, getStatus,
    async getInstallationStatus() {
      try { return { installed: !!(await getLaunch())?.command, supported: true }; }
      catch { return { installed: false, supported: true }; }
    },
    async respond({ sessionId, input, instructions, signal, onProgress, transportState, saveTransportState }) {
      if (!status.available) throw error(status.reason || 'CODEX_AUTH_REQUIRED');
      if (active) throw error('CODEX_RPC_FAILED');
      if (signal?.aborted) throw error('CODEX_CANCELLED');
      const source = channel;
      const abort = () => {
        if (channel !== source) return;
        if (active?.id) source.sendRpc({ id: 'orbit-live-interrupt', method: 'turn/interrupt', params: { threadId: thread?.threadId, turnId: active.id } });
        const turn = active; active = null; turn?.reject(error('CODEX_CANCELLED')); close();
      };
      signal?.addEventListener('abort', abort, { once: true });
      try {
        if (boundSession && boundSession !== sessionId) throw error('CODEX_RPC_FAILED');
        if (!thread) {
          if (transportState && (!validThread(transportState.threadId) || transportState.model !== status.model || transportState.accountKey !== accountKey)) throw error('CODEX_AUTH_REQUIRED');
          const result = await source.request(transportState ? 'thread/resume' : 'thread/start', {
            ...(transportState ? { threadId: transportState.threadId, excludeTurns: true } : {}),
            cwd: workspace,
            model: status.model, modelProvider: 'openai', approvalPolicy: 'never', sandbox: 'read-only',
            baseInstructions: instructions, config: codexReviewConfig(settings),
          });
          if (!validThread(result?.thread?.id) || transportState && result.thread.id !== transportState.threadId ||
              result.model !== status.model || result.modelProvider !== 'openai' || result.approvalPolicy !== 'never' ||
              result.sandbox?.type !== 'readOnly' || result.sandbox.networkAccess !== false ||
              !Array.isArray(result.runtimeWorkspaceRoots) || result.runtimeWorkspaceRoots.length > 1 ||
              result.runtimeWorkspaceRoots.some(root => typeof root !== 'string' || resolvePath(root) !== workspace)) throw error('CODEX_TOOLS_DENIED');
          thread = { threadId: result.thread.id, model: status.model, accountKey }; boundSession = sessionId;
          if (typeof saveTransportState !== 'function') throw error('CODEX_RPC_FAILED');
          // Persist the identity before sending any meeting content.
          await saveTransportState(thread);
        }
        if (signal?.aborted || channel !== source) throw error('CODEX_CANCELLED');
        const response = new Promise((resolve, reject) => { active = { id: null, text: '', progress: onProgress, resolve, reject }; });
        response.catch(() => {});
        const result = await source.request('turn/start', { threadId: thread.threadId, input: [{ type: 'text', text: input }],
          approvalPolicy: 'never' });
        if (channel === source && active) active.id ||= result?.turn?.id;
        return await response;
      } catch (e) {
        const code = Object.hasOwn(CODEX_MEETING_MESSAGES, e.code) ? e.code : 'CODEX_RPC_FAILED';
        if (channel === source) fail(code);
        throw error(code);
      } finally { signal?.removeEventListener('abort', abort); }
    },
    close(sessionId) { if (!sessionId || !boundSession || boundSession === sessionId) close(); },
  };
  return agent;
}

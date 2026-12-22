import { spawnStructuredChannel } from './structured-channel.js';
import { classifyStructuredEvent } from './structured-stream.js';
import { NATIVE_REVIEW_SCHEMA, NATIVE_REVIEW_INSTRUCTIONS } from './review-native.js';

// A codec below the Agent Sessions broker, not another session owner. Protocol
// setup never sends model input. The caller must await ready before binding a turn.
export function codexReviewConfig(config = {}) {
  return {
    forced_login_method: 'chatgpt', model_provider: 'openai',
    project_doc_max_bytes: 0, developer_instructions: '',
    include_apps_instructions: false, web_search: 'disabled',
    agents: { enabled: false },
    tools: { update_plan: { enabled: false }, experimental_request_user_input: { enabled: false } },
    features: Object.fromEntries([
      'apps', 'plugins', 'hooks', 'shell_tool', 'unified_exec', 'multi_agent',
      'multi_agent_v2', 'browser_use', 'computer_use', 'view_image', 'image_generation',
      'code_mode_host', 'code_mode', 'workspace_dependencies', 'skill_search',
      'goals', 'sleep_tool', 'in_app_local_automation', 'tool_suggest', 'memories',
      'request_permissions_tool', 'deferred_executor',
    ].map(name => [name, false])),
    // Empty TOML tables merge with the user's settings. Disable each discovered
    // server explicitly, without modifying the user's configuration or credentials.
    mcp_servers: Object.fromEntries(Object.keys(config.mcp_servers || {}).map(name => [name, { enabled: false }])),
  };
}

export function spawnCodexReviewChannel({ model, effort = 'default', onEvent, onExit, onChannelFault,
  handshakeTimeoutMs = 30000, ...options }) {
  let transport, threadId, timer, active = null, stopped = false, nextId = 1;
  const completedTurns = new Set();
  const pending = new Map();
  let resolveReady, rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  // Launch is synchronous; route code attaches its await after ownership is bound.
  ready.catch(() => {});
  const emit = event => onEvent?.(classifyStructuredEvent(event));
  function fail(reason) {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    rejectReady(new Error(reason));
    for (const entry of pending.values()) entry.reject(new Error(reason));
    pending.clear();
    if (active) { clearTimeout(active.timer); active = null; emit({ type: 'result', is_error: true }); }
    onChannelFault?.(reason);
    transport?.kill();
  }
  function write(message) {
    const sent = transport.writeLine(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    if (!sent?.ok) throw new Error(sent?.reason || 'codex-write-failed');
  }
  function request(method, params) {
    const id = `orbit-${nextId++}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try { write({ id, method, params }); }
      catch (error) { pending.delete(id); reject(error); }
    });
  }
  timer = setTimeout(() => fail('codex-review-handshake-timeout'), handshakeTimeoutMs);
  timer.unref?.();
  transport = spawnStructuredChannel({ ...options,
    onChannelFault: fail,
    onExit: event => { fail('codex-review-exited'); onExit?.(event); },
    onEvent: decoded => {
      const message = decoded.event;
      if (!message || stopped) return;
      if (message.method && message.id !== undefined) {
        // No approval, filesystem, executable tool, or credential request is serviced.
        try { write({ id: message.id, error: { code: -32601, message: 'Unavailable in prompt review' } }); }
        finally { fail('codex-review-unexpected-client-request'); }
        return;
      }
      if (pending.has(message.id)) {
        const entry = pending.get(message.id); pending.delete(message.id);
        message.error ? entry.reject(new Error('codex-review-protocol-error')) : entry.resolve(message.result);
        return;
      }
      const p = message.params;
      if (message.method?.includes('mcp_startup') || message.method === 'mcpServer/status/updated') {
        fail('codex-review-connector-started'); return;
      }
      if (!active || p?.threadId !== threadId) return;
      const eventTurnId = p.turnId || p.turn?.id;
      if (!eventTurnId || completedTurns.has(eventTurnId)) return;
      if (message.method === 'turn/started' && !active.id) active.id = eventTurnId;
      if (active.id !== eventTurnId) return;
      if (message.method === 'thread/tokenUsage/updated') {
        const usage = p.tokenUsage?.last;
        if (usage) active.usage = { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens,
          cache_read_input_tokens: usage.cachedInputTokens, reasoning_output_tokens: usage.reasoningOutputTokens };
      }
      if (message.method === 'item/started' && !['userMessage', 'agentMessage', 'reasoning', 'contextCompaction'].includes(p.item?.type)) {
        fail('codex-review-unexpected-tool'); return;
      }
      if (message.method === 'item/completed' && p.item?.type === 'agentMessage') {
        if (active.id && p.turnId !== active.id) return;
        active.id ||= p.turnId;
        active.text = p.item.text;
      }
      if (message.method === 'turn/completed') {
        if (active.id && p.turn?.id !== active.id) return;
        const turn = active; active = null;
        clearTimeout(turn.timer);
        completedTurns.add(eventTurnId);
        let output;
        try { output = JSON.parse(turn.text); } catch { /* reported as a failed turn */ }
        emit({ type: 'result', session_id: threadId, structured_output: output,
          usage: turn.usage, is_error: p.turn?.status !== 'completed' || !output });
      }
    },
  });
  (async () => {
    await request('initialize', { clientInfo: { name: 'orbit_review', version: '1' }, capabilities: { experimentalApi: true } });
    write({ method: 'initialized' });
    const account = await request('account/read', { refreshToken: false });
    if (account?.account?.type !== 'chatgpt') throw new Error('codex-review-subscription-required');
    const settings = await request('config/read', { cwd: options.cwd, includeLayers: false });
    if (Object.keys(settings?.config?.model_providers?.openai || {}).length) {
      throw new Error('codex-review-provider-override-refused');
    }
    if (settings?.config?.chatgpt_base_url && settings.config.chatgpt_base_url.replace(/\/$/, '') !== 'https://chatgpt.com/backend-api') {
      throw new Error('codex-review-alternate-endpoint-refused');
    }
    const started = await request('thread/start', {
      cwd: options.cwd, model, modelProvider: 'openai', approvalPolicy: 'never',
      sandbox: 'read-only', ephemeral: true, environments: [],
      baseInstructions: NATIVE_REVIEW_INSTRUCTIONS, config: codexReviewConfig(settings?.config),
    });
    if (!started?.thread?.id || started.model !== model || started.modelProvider !== 'openai'
        || started.approvalPolicy !== 'never' || started.sandbox?.type !== 'readOnly'
        || started.sandbox.networkAccess !== false || !Array.isArray(started.runtimeWorkspaceRoots)
        || started.runtimeWorkspaceRoots.length !== 0) throw new Error('codex-review-isolation-unverified');
    if (stopped) return;
    threadId = started.thread.id;
    clearTimeout(timer);
    emit({ type: 'system', subtype: 'init', session_id: threadId, model, tools: [], apiKeySource: 'none', reviewAuth: 'chatgpt' });
    resolveReady();
  })().catch(error => fail(error.message));
  return {
    ...transport, ready,
    get stderrTail() { return transport.stderrTail; },
    get decoderState() { return transport.decoderState; },
    writeLine(line) {
      if (stopped || !threadId) return { ok: false, reason: 'codex-review-not-ready' };
      let message;
      try { message = JSON.parse(line); } catch { return { ok: false, reason: 'invalid-envelope' }; }
      if (message.type !== 'user' || active || !Array.isArray(message.message?.content)
          || message.message.content.some(part => part.type !== 'text' || typeof part.text !== 'string')) {
        return { ok: false, reason: 'codex-review-envelope-refused' };
      }
      if (completedTurns.size >= 256) return { ok: false, reason: 'codex-review-turn-limit' };
      const turn = { id: null, text: '', timer: setTimeout(() => fail('codex-review-turn-timeout'), 120000) }; active = turn;
      turn.timer.unref?.();
      request('turn/start', { threadId, input: message.message.content.map(part => ({ type: 'text', text: part.text })),
        environments: [], approvalPolicy: 'never', outputSchema: NATIVE_REVIEW_SCHEMA,
        ...(effort === 'default' ? {} : { effort }) })
        .then(result => { if (active === turn) turn.id ||= result?.turn?.id; })
        .catch(() => fail('codex-review-turn-start-failed'));
      return { ok: true };
    },
    kill(signal) {
      stopped = true; clearTimeout(timer); clearTimeout(active?.timer); active = null;
      const error = new Error('codex-review-closed'); rejectReady(error);
      for (const entry of pending.values()) entry.reject(error);
      pending.clear(); return transport.kill(signal);
    },
  };
}

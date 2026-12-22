import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { MuseClient, spawnMspConnection, readSessionDurability, EXPECTED_SCHEMA_FINGERPRINT } from '@muse-code/sdk';
import { resolveMuseCli } from '../agent-detection.js';
import { orbitDir } from '../paths.js';

// Pin the preview's wire surface as well as its npm dependency. The SDK only
// warns on schema drift; this adapter refuses it before sending meeting data.
export const MUSE_LIVE_SCHEMA = 'sha256:6de32db08bbbe0deb478d2bfcaba001e9fb490986bc80db3aceb4d996abf7df9';
export const MUSE_LIVE_SDK = '1.4.7';
const MODEL = 'muse-spark-1.3-contributor';
const unavailable = reason => Object.assign(new Error(reason), { code: 'MEETING_ASSISTANT_UNAVAILABLE' });
const cancelled = () => Object.assign(new Error('Private assistant request cancelled.'), { code: 'MEETING_ASSISTANT_CANCELLED' });

// Only OS launch essentials and the explicit Meta API credential enter the
// private host. User plugins, hooks, personal memory and provider overrides do
// not accompany the user's ordinary Muse CLI installation.
export function museLiveEnvironment(home, source = process.env) {
  const env = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TMP', 'TEMP', 'LANG']) {
    if (source[key]) env[key] = source[key];
  }
  return { ...env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'),
    TBH_CREDENTIAL_BACKEND: 'file', TBH_DISABLE_TELEMETRY: '1', MUSE_EXPERIMENTAL_SDK_ENABLED: 'on',
    ...(source.META_API_KEY ? { META_API_KEY: source.META_API_KEY } : {}) };
}

function untilAbort(promise, signal) {
  if (signal?.aborted) return Promise.reject(cancelled());
  if (!signal) return promise;
  let abort;
  const interrupted = new Promise((_, reject) => { abort = () => reject(cancelled()); signal.addEventListener('abort', abort, { once: true }); });
  return Promise.race([promise, interrupted]).finally(() => signal.removeEventListener('abort', abort));
}

export function createMuseMeetingAgent({ home = join(orbitDir, 'meeting-agents', 'muse-code'),
  resolveCli = resolveMuseCli, getEnv = () => process.env, spawnHost = spawnMspConnection,
  createClient = host => new MuseClient(host.connection, { host, durability: readSessionDurability(host.initializeResult) }),
} = {}) {
  home = resolve(home);
  const workspace = join(home, 'workspace'), receipts = join(home, 'orbit-sessions');
  const active = new Set();
  async function open(signal) {
    const cli = resolveCli();
    if (!cli) throw unavailable('Install Muse Code before selecting the Muse Code preview.');
    if (EXPECTED_SCHEMA_FINGERPRINT !== MUSE_LIVE_SCHEMA) throw unavailable('Muse Code SDK pin changed; adapter validation is required.');
    await mkdir(workspace, { recursive: true }); await mkdir(receipts, { recursive: true });
    await mkdir(join(home, '.config', 'muse'), { recursive: true });
    // run.toolset is the explicit tool selection (an array, not a named
    // toolset string). An empty selection leaves research to Orbit's loop.
    const settingsPath = join(home, '.config', 'muse', 'settings.json');
    const settings = JSON.stringify({ schema_version: 1, run: { toolset: [] } });
    try { await writeFile(settingsPath, settings, { mode: 0o600, flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if ((await readFile(settingsPath, 'utf8')).trim() !== settings) throw unavailable('Orbit’s private Muse Code settings changed. Restore the tool-free meeting configuration before using Live.');
    }
    const handshake = spawnHost({ command: cli, args: ['serve', '--disable-shell', '--disable-write'],
      cwd: workspace, env: museLiveEnvironment(home, getEnv()) });
    try {
      const host = await untilAbort(handshake.initialize({ clientInfo: { name: 'orbit_apollo_live', version: '8219' },
        capabilities: { experimentalApi: true, requestedCapabilities: [], userInputDialogs: false } }), signal);
      const init = host.initializeResult;
      if (init?.schema?.version !== 1 || init.schema.fingerprint !== MUSE_LIVE_SCHEMA || init.experimentalApi !== true ||
          readSessionDurability(init).kind !== 'durable') throw unavailable('Muse Code preview protocol is incompatible. Update and validate the CLI/SDK pair before using Live.');
      const account = await untilAbort(host.connection.request('account/read', {}), signal);
      if (account?.credentialRequired !== true || !['envKey', 'apiKey', 'accountLogin'].includes(account.state)) {
        throw unavailable('Muse Code needs META_API_KEY or a login in Orbit’s private Muse Code home. The ordinary CLI login is separate.');
      }
      return { host, handshake, account };
    } catch (error) { await handshake.close().catch(() => {}); throw error; }
  }
  const billing = state => state === 'accountLogin'
    ? 'Muse Code preview · private CLI login. Meta plan and usage limits apply; coverage is unverified. No consumer Muse memory access.'
    : ['envKey', 'apiKey'].includes(state)
      ? 'Muse Code preview · Meta API key. Meta token usage is billed separately; no Sivants or consumer subscription coverage.'
      : 'Muse Code preview · requires separate Meta credentials. Authentication and plan coverage are unverified; no Sivants or consumer subscription coverage.';
  return {
    id: 'muse-code',
    async getStatus({ signal, probe = true } = {}) {
      if (!resolveCli()) return { available: false, installed: false, supported: true, model: MODEL, provider: 'meta',
        connection: 'not_installed', preview: true, billingLabel: billing(), unavailableReason: 'Install Muse Code before selecting the Muse Code preview.' };
      if (!probe) return { available: false, installed: true, supported: true, accountReady: null, model: MODEL, provider: 'meta',
        connection: 'not_checked', preview: true, billingLabel: billing(), unavailableReason: 'Select Muse Code to check its private account and connection.' };
      let opened;
      try {
        opened = await open(signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000));
        return { available: true, model: MODEL, provider: 'meta', route: `muse-code-sdk:${MUSE_LIVE_SDK}:${opened.account.state}`,
          installed: true, supported: true, accountReady: true, connection: 'connected',
          billingLabel: billing(opened.account.state), preview: true };
      } catch (error) {
        return { available: false, model: MODEL, provider: 'meta', preview: true, billingLabel: billing(),
          installed: true, supported: true, accountReady: false, connection: 'reconnect_required',
          unavailableReason: error.code === 'MEETING_ASSISTANT_UNAVAILABLE' ? error.message : 'Muse Code preview connection failed. Check the private CLI login and supported protocol.' };
      } finally { await opened?.handshake.close().catch(() => {}); }
    },
    async respond({ sessionId, input, instructions, signal, onProgress }) {
      if (signal?.aborted) throw cancelled();
      // Project changes start a separate provider conversation. Never allow a
      // participant's project text to choose a provider session or disk path.
      const project = JSON.parse(input).project || '';
      const key = createHash('sha256').update(JSON.stringify([sessionId, project])).digest('hex');
      if (active.has(key)) throw new Error('Muse Code meeting request is already running.');
      active.add(key);
      let opened, client, turn, providerSessionId;
      try {
        opened = await open(signal);
        client = createClient(opened.host);
        const receiptPath = join(receipts, key + '.json');
        let receipt;
        try { receipt = JSON.parse(await readFile(receiptPath, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (receipt && (receipt.schema !== MUSE_LIVE_SCHEMA || typeof receipt.sessionId !== 'string' ||
            !/^[\w.-]{1,160}$/.test(receipt.sessionId))) throw new Error('Invalid Muse Code meeting checkpoint');
        const session = await untilAbort(receipt ? client.resumeSession({ sessionId: receipt.sessionId }) :
          client.startSession({ providerId: 'meta', modelId: MODEL, workspaceRoot: workspace, approvalMode: 'denyUnmatched' }), signal);
        providerSessionId = session.sessionId;
        const snapshot = session.opening?.result?.session;
        if (snapshot?.activeTurnId !== null || snapshot.modelId !== MODEL || snapshot.providerId !== 'meta' ||
            resolve(snapshot.workspaceRoot || '') !== workspace ||
            (receipt && (!Array.isArray(session.opening.result.pendingRequests) || session.opening.result.pendingRequests.length))) {
          throw new Error('Muse Code session route or recovery state could not be confirmed');
        }
        // Reassert mode after resume rather than inheriting a stored grant.
        const mode = await untilAbort(opened.host.connection.command('session/setApprovalMode', { sessionId: session.sessionId, mode: 'denyUnmatched' }), signal);
        if (mode?.effectiveMode?.mode !== 'denyUnmatched') throw new Error('Muse Code did not confirm the meeting approval mode');
        session.onApproval(request => {
          const deny = request.availableChoices?.find(choice => choice.decision === 'denied' && choice.scope === 'once');
          if (!deny) throw new Error('Muse Code offered no denial choice');
          return { choiceId: deny.choiceId };
        });
        session.onApprovalError(() => { void opened.handshake.close().catch(() => {}); });
        session.onGapError(() => { void opened.handshake.close().catch(() => {}); });
        if (!receipt) {
          await writeFile(receiptPath + '.tmp', JSON.stringify({ schema: MUSE_LIVE_SCHEMA, sessionId: session.sessionId }), { mode: 0o600 });
          await rename(receiptPath + '.tmp', receiptPath);
        }
        // Reserve before a model request. Uncertain paid requests are never
        // replayed on resume; the meeting record retains its own turn ledger.
        if (signal?.aborted) throw cancelled();
        turn = await untilAbort(session.sendUserTurn({ input: [{ type: 'text', text: instructions + '\nMeeting input JSON:\n' + input }],
          ifBusy: 'queue', reasoningEffort: 'low' }), signal);
        const messages = new Map();
        const deltas = (async () => {
          let characters = 0;
          for await (const delta of turn.deltas()) {
            if (typeof delta.delta !== 'string') throw new Error('Invalid Muse Code stream delta');
            characters += delta.delta.length;
            if (characters > 8000) throw new Error('Muse Code stream too large');
            onProgress?.({ type: 'reply.receiving', characters });
          }
        })();
        const stream = (async () => {
          for await (const item of turn.items()) {
            if (!['userMessage', 'agentMessage', 'reasoning', 'compaction'].includes(item.kind)) throw new Error('Unexpected native Muse Code tool or item');
            if (item.kind !== 'agentMessage') continue;
            if (item.cutOff || (item.status === 'completed' && typeof item.text !== 'string') || (item.text?.length || 0) > 8000) throw new Error('Invalid Muse Code output');
            messages.set(item.itemId, { ...item, text: item.text || '' });
            const characters = [...messages.values()].reduce((size, value) => size + value.text.length, 0);
            if (characters > 8000) throw new Error('Muse Code output too large');
            onProgress?.({ type: 'reply.receiving', characters });
          }
          const outcome = await turn.completed;
          if (outcome.kind !== 'completed' || outcome.params.terminal !== 'completed' || !session.fold.current) throw new Error('Muse Code request failed or its outcome is uncertain');
          const completed = [...messages.values()].filter(item => item.status === 'completed');
          if (!completed.length || completed.length !== messages.size) throw new Error('Muse Code response is incomplete');
          return { candidates: [{ content: { parts: [{ text: completed.map(item => item.text).join('') }] } }] };
        })();
        return (await untilAbort(Promise.all([stream, deltas]), signal))[0];
      } catch (error) {
        // No retry and no transport fallback after any uncertain request.
        if (turn && opened) void opened.host.connection.command('turn/cancel', { sessionId: providerSessionId, turnId: turn.turnId }).catch(() => {});
        throw error;
      } finally {
        await (client ? client.close() : opened?.handshake.close())?.catch(() => {});
        active.delete(key);
      }
    },
  };
}

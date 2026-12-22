// Opt-in, authenticated read-only smoke. Never opens a login UI or reads tokens.
import { resolve, join } from 'node:path';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createCodexMeetingAgent, buildCodexMeetingLaunch } from '../src/plugins/codex-meeting-agent.js';
import { createMeetingAssistant } from '../src/plugins/meeting-assistant.js';
import { spawnCodexAppServerChannel } from '../src/agent-sessions/codex-app-server-channel.js';
const args = process.argv.slice(2), option = name => args[args.indexOf(name) + 1];
if (!args.includes('--codex-entry') || !args.includes('--model')) throw new Error('Supply --codex-entry and --model explicitly');
const model = option('--model'), entry = resolve(option('--codex-entry'));
const workspace = join(process.cwd(), '.orbit', 'tmp', 'codex-live-smoke-workspace');
await mkdir(workspace, { recursive: true });
const agent = createCodexMeetingAgent({ getLaunch: async () => buildCodexMeetingLaunch({ command: process.execPath, prefixArgs: [entry], cwd: workspace }),
  channelFactory: options => {
    const channel = spawnCodexAppServerChannel(options), request = channel.request.bind(channel);
    channel.request = async (method, params) => {
      const result = await request(method, params);
      if (method === 'thread/start' || method === 'thread/resume') console.log(JSON.stringify({
        threadIsolation: method, modelMatches: result?.model === model, openaiProvider: result?.modelProvider === 'openai',
        approvalPolicy: result?.approvalPolicy, readOnly: result?.sandbox?.type === 'readOnly',
        networkAccess: result?.sandbox?.networkAccess, workspaceRootCount: result?.runtimeWorkspaceRoots?.length }));
      return result;
    };
    return channel;
  } });
const timeout = setTimeout(() => { agent.close(); process.exitCode = 1; }, 60000);
try {
  const status = await agent.inspect(model);
  console.log(JSON.stringify({ authenticatedReadiness: status.available, reason: status.reason, model, catalogEntries: status.models?.length || 0, modelAccess: status.modelAccess }));
  if (!status.available) process.exitCode = 1;
  else if (args.includes('--turns')) {
    const assistant = createMeetingAssistant({ agent }), directory = join(process.cwd(), '.orbit', 'tmp');
    await mkdir(directory, { recursive: true });
    const file = join(directory, 'codex-live-smoke-8218.json');
    let state, progress = 0;
    const request = { sessionId: 'codex-live-smoke', kind: 'reply', message: 'What is the fixture release blocker? Answer briefly using only the supplied transcript.',
      segments: [{ id: 'smoke', isFinal: true, text: 'The fixture release is blocked by migration.', speakerLabel: 'Fixture' }], history: [],
      signal: AbortSignal.timeout(45000), onEvent: event => { if (event.type === 'reply.receiving') progress++; },
      saveTransportState: async value => { state = value; await writeFile(file, JSON.stringify(value), { mode: 0o600 }); } };
    const first = await assistant.ask(request);
    agent.close();
    state = JSON.parse(await readFile(file, 'utf8'));
    const resumedStatus = await agent.inspect(model);
    if (!resumedStatus.available) throw new Error('Resume readiness failed');
    const second = await assistant.ask({ ...request, transportState: state });
    console.log(JSON.stringify({ authenticatedStart: !!first.text, authenticatedResume: !!second.text,
      streamedProgressEvents: progress, modelAccess: agent.getStatus().modelAccess, nativeTools: 'disabled', billing: 'ChatGPT' }));
  }
} catch (error) {
  // Only the finite, host-owned error code is safe to print.
  console.log(JSON.stringify({ smokeFailed: /^CODEX_[A-Z_]+$/.test(error.code || '') ? error.code : 'unconfirmed' }));
  process.exitCode = 1;
} finally { clearTimeout(timeout); agent.close(); }

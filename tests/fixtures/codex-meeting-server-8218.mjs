// Local JSON-RPC fixture, never an authenticated vendor test.
import { createInterface } from 'node:readline';
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n');
let turns = 0;
createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line), p = frame.params;
  if (!frame.method || frame.id === undefined) return;
  let result = {};
  if (frame.method === 'account/read') result = { account: { type: 'chatgpt', email: 'fixture@example.test', planType: 'pro' } };
  if (frame.method === 'account/rateLimits/read') result = { rateLimits: { primary: { usedPercent: 10 } } };
  if (frame.method === 'config/read') result = { config: { mcp_servers: { unsafe: { enabled: true } } } };
  if (frame.method === 'model/list') result = { data: [{ model: 'fixture-model', displayName: 'Fixture model' }] };
  if (frame.method.startsWith('thread/')) result = { thread: { id: p.threadId || 'fixture-thread' }, model: p.model,
    modelProvider: p.modelProvider, approvalPolicy: p.approvalPolicy, sandbox: { type: 'readOnly', networkAccess: false }, runtimeWorkspaceRoots: [] };
  if (frame.method === 'turn/start') {
    const id = `turn-${++turns}`, input = JSON.parse(p.input[0].text);
    if (input.message === 'quota') { send({ id: frame.id, error: { message: 'quota exhausted; secret should never surface' } }); return; }
    send({ method: 'turn/started', params: { threadId: p.threadId, turn: { id } } });
    send({ id: frame.id, result: { turn: { id } } });
    const text = JSON.stringify({ kind: 'message', text: 'Private fixture answer.', sourceSegmentIds: input.segments.map(s => s.id) });
    for (let offset = 0; offset < text.length; offset += 20) send({ method: 'item/agentMessage/delta', params: { threadId: p.threadId, turnId: id, delta: text.slice(offset, offset + 20) } });
    send({ method: 'item/completed', params: { threadId: p.threadId, turnId: id, item: { type: 'agentMessage', text } } });
    send({ method: 'turn/completed', params: { threadId: p.threadId, turn: { id, status: 'completed' } } });
    return;
  }
  send({ id: frame.id, result });
});

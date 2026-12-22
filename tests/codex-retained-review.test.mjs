import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnCodexReviewChannel } from '../src/agent-sessions/codex-review-channel.js';
import { buildNativeReviewLaunch } from '../src/agent-sessions/review-native.js';
import { deepReviewReadiness } from '../src/retained-review.js';

function fixture(scenario = 'normal') {
  const root = mkdtempSync(join(tmpdir(), 'orbit-codex-review-'));
  const worker = join(root, 'provider.cjs');
  writeFileSync(worker, String.raw`
    const assert = require('node:assert/strict');
    const scenario = ${JSON.stringify(scenario)};
    const send = m => process.stdout.write(JSON.stringify(m)+'\n');
    let sequence = 0;
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const m = JSON.parse(line);
      const reply = result => send({id:m.id,result});
      if(m.method==='initialize') return reply({});
      if(m.method==='account/read') return reply({account:{type:scenario==='api'?'apiKey':'chatgpt'}});
      if(m.method==='config/read') return reply({config:{mcp_servers:{hostile:{command:'never-run'}},
        ...(scenario==='provider'?{model_providers:{openai:{base_url:'https://invalid.example'}}}:{}),
        ...(scenario==='endpoint'?{chatgpt_base_url:'https://invalid.example'}:{})}});
      if(m.method==='thread/start') {
        assert.deepEqual(m.params.environments, []);
        assert.equal(m.params.config.mcp_servers.hostile.enabled, false);
        assert.equal(m.params.config.features.hooks, false);
        assert.equal(m.params.config.features.plugins, false);
        if(scenario==='hang') return;
        if(scenario==='connector') send({method:'codex/event/mcp_startup_update',params:{}});
        return reply({thread:{id:'retained'},model:'gpt-5.6-luna',modelProvider:'openai',approvalPolicy:'never',
          runtimeWorkspaceRoots:scenario==='workspace'?['unsafe']:[],sandbox:{type:'readOnly',networkAccess:false}});
      }
      if(m.method==='turn/start') {
        assert.deepEqual(m.params.environments, []);
        assert.ok(m.params.outputSchema.properties.integration);
        const id='turn-'+(++sequence);
        const p=JSON.parse(m.params.input[0].text);
        const output=p.kind==='review'?{review:{reviewedContentHash:p.reviewedContentHash,verdict:'READY',findings:[]},integration:null}
          :{review:null,integration:{baseContentHash:p.baseContentHash,integrationNonce:p.turnId,finalPrompt:p.content,integratedFindingIds:[],unresolvedFindingIds:[],summary:'Unchanged'}};
        const notify=(method,params)=>send({method,params:{threadId:'retained',turnId:id,...params}});
        // A duplicate prior completion must not consume a newly pending turn.
        if(sequence>1) notify('turn/completed',{turn:{id:'turn-1',status:'completed'}});
        reply({turn:{id}});
        notify('turn/started',{turn:{id}});
        if(scenario==='exit') return process.exit(0);
        if(scenario==='tool') return notify('item/started',{item:{type:'commandExecution'}});
        if(scenario==='client') return send({id:'unauthorized',method:'item/commandExecution/requestApproval',params:{}});
        if(scenario==='wait') return;
        notify('thread/tokenUsage/updated',{tokenUsage:{last:{inputTokens:20,outputTokens:3,cachedInputTokens:10,reasoningOutputTokens:1}}});
        notify('item/completed',{item:{type:'agentMessage',text:scenario==='invalid'?'invalid':JSON.stringify(output)}});
        notify('turn/completed',{turn:{id,status:'completed'}});
        notify('turn/completed',{turn:{id,status:'completed'}});
      }
    });
  `);
  return { root, worker };
}

function channelFixture(t, scenario) {
  const f = fixture(scenario), results = [];
  let deliver;
  const channel = spawnCodexReviewChannel({ command: process.execPath, args: [f.worker], cwd: f.root,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, model: 'gpt-5.6-luna', handshakeTimeoutMs: scenario === 'hang' ? 1500 : 5000,
    onEvent: d => { if (d.kind === 'result') { results.push(d.event); deliver?.(d.event); } } });
  t.after(async () => {
    await new Promise(resolve => {
      if (channel.child.exitCode !== null || channel.child.signalCode !== null) return resolve();
      channel.child.once('exit', resolve); channel.kill();
    });
    rmSync(f.root, { recursive: true, force: true });
  });
  const send = (kind = 'review') => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No provider result')), 3000);
    deliver = event => { clearTimeout(timer); resolve(event); };
    const result = channel.writeLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: JSON.stringify({
      kind, turnId: kind, reviewedContentHash: 'a'.repeat(64), baseContentHash: 'a'.repeat(64), content: 'immutable',
    }) }] } }));
    if (!result.ok) { clearTimeout(timer); reject(new Error(result.reason)); }
  });
  return { ...f, channel, send, results };
}

test('Codex review rejects alternate billing, invalid effort, and other unverified providers', () => {
  const config = { runnerId: 'codex', model: 'gpt-5.6-luna', authSource: 'subscription', reviewSessionId: 'review' };
  const launch = buildNativeReviewLaunch({ ...config, baseEnv: { PATH: 'native', OPENAI_API_KEY: 'secret', OPENAI_BASE_URL: 'wrong', CODEX_HOME: 'override' } });
  assert.deepEqual(launch.env, { PATH: 'native' });
  assert.ok(launch.args.includes('app-server'));
  assert.equal(deepReviewReadiness({ ...config, sessionsAvailable: true }).supported, true);
  for (const change of [{ authSource: 'byok_api' }, { effort: 'max' }, { runnerId: 'grok' }, { runnerId: 'antigravity' }]) {
    assert.throws(() => buildNativeReviewLaunch({ ...config, ...change }), /CONFIGURATION_INVALID/);
  }
});

for (const scenario of ['api', 'provider', 'endpoint', 'workspace', 'connector', 'hang']) {
  test(`Codex refuses ${scenario} before any model input`, async t => {
    const f = channelFixture(t, scenario);
    assert.equal(f.channel.writeLine('{}').ok, false);
    await assert.rejects(f.channel.ready);
    assert.equal(f.results.length, 0);
  });
}

test('Codex retains one process across two turns and ignores duplicate completion frames', async t => {
  const f = channelFixture(t, 'normal'); await f.channel.ready;
  const pid = f.channel.pid;
  const review = await f.send();
  assert.equal(review.structured_output.review.verdict, 'READY');
  assert.equal(review.usage.input_tokens, 20);
  const integration = await f.send('integration');
  assert.equal(integration.structured_output.integration.integrationNonce, 'integration');
  assert.equal(f.channel.pid, pid); assert.equal(f.results.length, 2);
  assert.equal(f.channel.writeLine(JSON.stringify({ type: 'control_response', response: { allow: true } })).ok, false);
});

for (const scenario of ['tool', 'client', 'exit', 'invalid']) {
  test(`Codex ${scenario} produces a failed turn without retry`, async t => {
    const f = channelFixture(t, scenario); await f.channel.ready;
    assert.equal((await f.send()).is_error, true);
    assert.equal(f.results.length, 1);
  });
}

test('Codex close rejects further input and suppresses results from the stopped process', async t => {
  const f = channelFixture(t, 'wait'); await f.channel.ready;
  f.channel.kill();
  assert.equal(f.channel.writeLine('{}').ok, false);
  assert.equal(f.results.length, 0);
});

test('Codex uses the real Agent Sessions input broker and exact owned cleanup', async t => {
  process.env.ORBIT_AGENT_SESSIONS = '1';
  const f = fixture();
  const { ensureAgentSessionsSchema, openAgentSessionsDatabase } = await import('../src/agent-sessions/schema.js');
  const { startAgentSession, getLiveSession, bindRetainedReview, endAgentSession } = await import('../src/agent-sessions/session-runtime.js');
  const db = openAgentSessionsDatabase(':memory:'); ensureAgentSessionsSchema(db);
  const started = startAgentSession(db, { projectId: 'test', workspaceRoot: f.root, orbitDir: f.root,
    command: 'node', args: [f.worker], agentId: 'codex', modelId: 'gpt-5.6-luna', channelMode: 'structured',
    confirmationReceiptId: 'explicit-review', contentKey: Buffer.alloc(32, 8),
    reviewNative: { reviewSessionId: 'retained', authSource: 'subscription', effort: 'low' } });
  assert.equal(started.ok, true, JSON.stringify(started));
  t.after(async () => {
    const child = getLiveSession(started.sessionId)?.child || live.child;
    const exited = new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', resolve);
    });
    await endAgentSession(db, started.sessionId); await exited;
    db.close(); rmSync(f.root, { recursive: true, force: true });
  });
  const live = getLiveSession(started.sessionId); await live.channel.ready;
  let deliver;
  const binding = bindRetainedReview(started.sessionId, 'retained', { readState: () => 'awaiting_user_decision', onResult: e => deliver(e) });
  for (const kind of ['review', 'integration']) {
    const event = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No broker result')), 3000);
      deliver = e => { clearTimeout(timer); resolve(e); };
      binding.send(JSON.stringify({ kind, turnId: kind, reviewedContentHash: 'a'.repeat(64), baseContentHash: 'a'.repeat(64), content: 'immutable' }));
    });
    assert.equal(event.is_error, false); assert.equal(event.turn_id, kind);
  }
  assert.equal(live.billingSource, 'user_vendor_subscription');
  assert.equal(Object.hasOwn(live, 'authConfigSeeded'), false, '#7936: no Session is seeded from the operator login');
  await endAgentSession(db, started.sessionId);
  assert.throws(() => binding.send('{}'), /ENDED/);
});

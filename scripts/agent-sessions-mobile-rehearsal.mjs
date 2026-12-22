#!/usr/bin/env node
// Prompt #7018: deterministic Phase 1 mobile viewer rehearsal. It launches the
// shipped structured runtime against the fake protocol agent, then drives that
// Session only through a mobile viewer socket. It spends no model tokens.

import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.ORBIT_AGENT_SESSIONS = '1';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const { ensureAgentSessionsSchema, openAgentSessionsDatabase } = await import('../src/agent-sessions/schema.js');
const {
  CHANNEL_MODES,
  attachViewer,
  endAgentSession,
  startAgentSession,
} = await import('../src/agent-sessions/session-runtime.js');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, label) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(40);
  }
  throw new Error(`timed out waiting for ${label}`);
}

class MobileViewer extends EventEmitter {
  readyState = 1;
  frames = [];
  send(raw) { this.frames.push(JSON.parse(raw)); }
  close() { this.readyState = 3; this.emit('close'); }
  sendToOrbit(frame) { this.emit('message', JSON.stringify(frame)); }
}

const scratchRoot = join(repoRoot, '.orbit', 'tmp', `agent-sessions-mobile-${process.pid}`);
const workspace = join(scratchRoot, 'project');
const orbitDir = join(scratchRoot, 'orbit');
mkdirSync(workspace, { recursive: true });
mkdirSync(orbitDir, { recursive: true });
writeFileSync(join(workspace, 'README.md'), '# mobile rehearsal\n', 'utf8');
process.env.ORBIT_FAKE_AGENT_TARGET_DIR = workspace.replace(/\\/g, '/');

const db = openAgentSessionsDatabase(join(scratchRoot, 'agent-sessions.db'));
ensureAgentSessionsSchema(db);
let sessionId = null;

try {
  const started = startAgentSession(db, {
    projectId: 'orbit',
    projectName: 'Orbit',
    workspaceRoot: workspace,
    agentId: 'claude-code',
    agentLabel: 'Claude Code',
    command: process.execPath,
    args: [join(repoRoot, 'tests', 'fixtures', 'fake-structured-agent.mjs')],
    orbitDir,
    confirmationReceiptId: 'mobile-rehearsal-confirmation',
    contentKey: Buffer.alloc(32, 29),
    recordingRequested: false,
    channelMode: CHANNEL_MODES.STRUCTURED,
  });
  if (!started.ok) throw new Error(`launch refused: ${started.reason} ${started.message || ''}`);
  sessionId = started.sessionId;

  const phone = new MobileViewer();
  const attached = attachViewer(sessionId, phone, db, { viewerKind: 'mobile' });
  if (!attached.ok || !attached.hasLease) throw new Error('mobile viewer did not receive the first input lease');

  phone.sendToOrbit({ type: 'message', text: 'do the thing' });
  await until(() => phone.frames.some(frame => frame.type === 'permission-ask'), 'permission ask');
  const ask = phone.frames.find(frame => frame.type === 'permission-ask').ask;
  phone.sendToOrbit({ type: 'permission-answer', requestId: ask.requestId, decision: 'allow' });
  const approvedPath = String(ask.input?.file_path || '');
  await until(() => approvedPath && existsSync(approvedPath), 'approved fake-agent action');

  phone.sendToOrbit({ type: 'message', text: 'structure must be rejected', epoch: 'phone-authored' });
  if (!phone.frames.some(frame => frame.type === 'frame-refused' && String(frame.reason).startsWith('client-structure-forbidden:'))) {
    throw new Error('phone-authored structure was not rejected');
  }

  console.log('MOBILE_AGENT_SESSION_REHEARSAL_PROVED');
  console.log('checks=mobile-attach,lease,message,permission-answer,agent-action,structure-refusal');
} finally {
  if (sessionId) await endAgentSession(db, sessionId, { reason: 'mobile-rehearsal-finished' }).catch(() => {});
  db.close?.();
  rmSync(scratchRoot, { recursive: true, force: true });
  delete process.env.ORBIT_FAKE_AGENT_TARGET_DIR;
}

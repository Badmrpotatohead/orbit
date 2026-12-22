'use strict';

const { createHash, randomUUID } = require('node:crypto');

const READ_OPERATIONS = new Set(['project.list', 'context.read', 'connected.read']);
const OUTWARD_OPERATIONS = new Set(['queue.create', 'meeting.chat', 'meeting.speak', 'connected.write']);
const TERMINAL = new Set(['confirmed', 'denied', 'cancelled', 'unknown_outcome']);
const MAX_EXECUTIONS = 200;

function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function deriveParams(draft, operation) {
  if (operation === 'connected.read' || operation === 'connected.write') {
    const payload = JSON.parse(draft.body);
    if (!draft.target?.startsWith('mcp.') || !payload || typeof payload !== 'object' || Array.isArray(payload) ||
        !payload.args || typeof payload.args !== 'object' || Array.isArray(payload.args)) throw new Error('Draft must contain a connected tool and JSON {project,args}');
    return { name: draft.target, project: payload.project || null, args: payload.args, readOnly: operation === 'connected.read' };
  }
  if (operation === 'project.list') return {};
  if (operation === 'context.read') {
    if (!draft.target || !draft.body || !/^[\w.-]{1,200}$/.test(draft.target) ||
        !/^[\w.-]{1,200}$/.test(draft.body) || ['.', '..'].includes(draft.body)) {
      throw new Error('Draft must name a registered project and context file');
    }
    return { project: draft.target, name: draft.body };
  }
  if (operation === 'queue.create') {
    if (!/^[\w.-]{1,200}$/.test(draft.target || '') || !draft.summary ||
        draft.summary.length > 160 || /[\r\n]/.test(draft.summary) || !draft.body) {
      throw new Error('Draft must contain an exact project, title, and body');
    }
    return { project: draft.target, title: draft.summary, body: draft.body };
  }
  if (operation === 'meeting.chat' || operation === 'meeting.speak') {
    if (!draft.body) throw new Error('Draft must contain the exact words to send');
    if (operation === 'meeting.speak' && (draft.body.length > 500 ||
        (draft.body.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || []).filter(s => s.trim()).length > 2)) {
      throw new Error('Use meeting chat for replies longer than two sentences or 500 characters');
    }
    return { text: draft.body };
  }
  throw new Error('Action is not in the Apollo Live allowlist');
}

function safeResult(value) {
  let serialized;
  try { serialized = JSON.stringify(value); } catch { return { unrenderable: true }; }
  if (serialized === undefined) return null;
  if (serialized.length > 200_000) return { truncated: true, bytes: Buffer.byteLength(serialized) };
  return JSON.parse(serialized);
}

function createActionExecutor({ api, provider, getSession, save, active } = {}) {
  if (!api || typeof getSession !== 'function' || typeof save !== 'function' ||
      typeof active !== 'function') throw new TypeError('Executor needs host APIs and session guards');
  let killed = false;
  const flights = new Map();
  const controllers = new Map();
  const startedCalls = new Set();

  function current(sessionId, draftId, revision, digest, operation) {
    const session = getSession();
    if (!session || session.id !== sessionId || !active(session) || killed) throw new Error('Meeting action is no longer active');
    const draft = Array.isArray(session.drafts) && session.drafts.find(item => item.id === draftId);
    if (!draft || draft.sessionId !== sessionId || draft.revision !== revision ||
        draft.digest !== digest || draft.executable !== false || draft.needsApproval !== true ||
        draft.status === 'cancelled' || draft.status === 'rejected') throw new Error('Draft changed or review was withdrawn');
    if (OUTWARD_OPERATIONS.has(operation) && draft.status !== 'approved_for_rehearsal') {
      throw new Error('Outward action needs the exact draft review first');
    }
    if (READ_OPERATIONS.has(operation) && !['pending', 'approved_for_rehearsal'].includes(draft.status)) {
      throw new Error('Read action needs an open draft');
    }
    if (READ_OPERATIONS.has(operation) && !['answer', 'research'].includes(draft.intent)) {
      throw new Error('Read action must come from an answer or research draft');
    }
    if (OUTWARD_OPERATIONS.has(operation) && draft.intent !== 'outward') {
      throw new Error('Outward action must come from an outward draft');
    }
    return { session, draft };
  }

  async function persist(record) {
    await save(record);
  }

  async function dispatch(operation, params, signal, guards = {}) {
    if (operation === 'connected.read' || operation === 'connected.write') {
      if (typeof api.executeConnectedTool !== 'function') throw new Error('Connected tools unavailable');
      const value = await api.executeConnectedTool(params, { signal, ...guards });
      return { confirmed: value?.confirmed === true, value };
    }
    if (operation === 'project.list') {
      if (typeof api.getProjects !== 'function') throw new Error('Project listing is unavailable');
      return { confirmed: true, value: await api.getProjects() };
    }
    if (operation === 'context.read') {
      if (typeof api.readProjectContextFile !== 'function') throw new Error('Context reading is unavailable');
      const value = await api.readProjectContextFile(params.project, params.name);
      return { confirmed: !value?.error, value };
    }
    if (operation === 'queue.create') {
      if (typeof api.queuePrompt !== 'function') throw new Error('Queueing is unavailable');
      const value = await api.queuePrompt(params);
      return { confirmed: value?.queued === true, value };
    }
    if (operation === 'meeting.chat') {
      if (typeof provider?.sendChat !== 'function') throw new Error('Meeting chat is unavailable');
      const value = await provider.sendChat(params.text, { signal });
      return { confirmed: value?.confirmed === true, value };
    }
    if (operation === 'meeting.speak') {
      if (typeof provider?.speak !== 'function') throw new Error('Meeting speech is unavailable');
      const value = await provider.speak(params.text, { signal });
      return { confirmed: value?.confirmed === true, value };
    }
    throw new Error('Action is not in the Apollo Live allowlist');
  }

  async function execute({ sessionId, draftId, expectedRevision, expectedDigest, operation } = {}) {
    if (!READ_OPERATIONS.has(operation) && !OUTWARD_OPERATIONS.has(operation)) {
      throw new Error('Action is not in the Apollo Live allowlist');
    }
    const { session, draft } = current(sessionId, draftId, expectedRevision, expectedDigest, operation);
    const params = deriveParams(draft, operation);
    if (!Array.isArray(session.executions)) session.executions = [];
    const key = hash([sessionId, draftId, expectedRevision, expectedDigest, operation, params]);
    const existing = session.executions.find(item => item.draftId === draftId && item.revision === expectedRevision);
    if (existing) {
      if (existing.key !== key) throw new Error('A different action already used this draft revision');
      return flights.get(key) || existing;
    }
    if (session.executions.some(item => item.draftId === draftId &&
        ['dispatching', 'confirmed', 'unknown_outcome'].includes(item.status))) {
      throw new Error('This draft already has an action with a possible external effect');
    }
    if (session.executions.length >= MAX_EXECUTIONS) throw new Error('Action history limit reached');
    const record = { id: randomUUID(), key, sessionId, draftId, revision: expectedRevision,
      ...(draft.sourceKind === 'private-assistant' ? { sourceKind: 'private-assistant' } : {}),
      digest: expectedDigest, operation, params, status: 'prepared', approved: false,
      result: null, error: null };
    session.executions.push(record);
    const controller = new AbortController();
    controllers.set(key, controller);
    const flight = (async () => {
      try {
        // The prepared record must be durable before a prompt or outward call can begin.
        await persist(record);
        if (killed || controller.signal.aborted || record.status === 'cancelled') return record;
        if (OUTWARD_OPERATIONS.has(operation)) {
          record.status = 'awaiting_approval';
          await persist(record);
          if (killed || controller.signal.aborted || record.status === 'cancelled') return record;
        }
        if (OUTWARD_OPERATIONS.has(operation) && operation !== 'connected.write') {
          const approval = await api.requestApproval?.({
            operation: 'apollo_live_action',
            description: `${operation}: ${draft.summary}`,
            details: { sessionId, draftId, revision: expectedRevision, digest: expectedDigest,
              action: operation, params },
          });
          if (!approval?.approved) {
            if (record.status !== 'cancelled') {
              record.status = 'denied';
              record.error = approval?.reason || 'Approval unavailable';
              await persist(record);
            }
            return record;
          }
          record.approved = true;
        }
        try { current(sessionId, draftId, expectedRevision, expectedDigest, operation); }
        catch {
          if (record.status !== 'cancelled') {
            record.status = 'cancelled';
            record.error = 'Session or draft changed before dispatch';
            await persist(record);
          }
          return record;
        }
        if (controller.signal.aborted || record.status === 'cancelled') return record;
        if (operation !== 'connected.write') {
          record.status = 'dispatching';
          await persist(record);
          if (killed || controller.signal.aborted || record.status !== 'dispatching') return record;
          startedCalls.add(key);
        }
        const response = await dispatch(operation, params, controller.signal, {
          assertCurrent: () => current(sessionId, draftId, expectedRevision, expectedDigest, operation),
          beforeDispatch: operation === 'connected.write' ? async ({ approved }) => {
            if (!approved || killed || controller.signal.aborted || record.status !== 'awaiting_approval') {
              throw new Error('Connected approval is no longer current');
            }
            current(sessionId, draftId, expectedRevision, expectedDigest, operation);
            record.approved = true;
            record.status = 'dispatching';
            await persist(record);
            if (killed || controller.signal.aborted || record.status !== 'dispatching') {
              throw new Error('Connected dispatch was cancelled before tool call');
            }
          } : undefined,
          onCallStart: operation === 'connected.write' ? () => {
            if (killed || controller.signal.aborted || record.status !== 'dispatching') {
              throw new Error('Connected dispatch was cancelled before tool call');
            }
            startedCalls.add(key);
          } : undefined,
        });
        if (operation === 'connected.write') record.approved = response.value?.approved === true;
        if (record.status === 'cancelled' || record.status === 'unknown_outcome') {
          return record;
        }
        if (response.value?.denied === true) {
          record.status = 'denied';
          record.error = 'Connected action was not approved';
        } else if (killed || controller.signal.aborted || !active(getSession()) ||
            record.status !== 'dispatching') {
          record.status = startedCalls.has(key) ? 'unknown_outcome' : 'cancelled';
          record.error = startedCalls.has(key)
            ? 'Action may have completed after the meeting stopped'
            : 'Action stopped before dispatch';
        } else if (response.confirmed) {
          record.status = 'confirmed';
          record.result = safeResult(response.value);
        } else {
          record.status = 'unknown_outcome';
          record.error = 'The action did not return a confirmed receipt';
          record.result = safeResult(response.value);
        }
        await persist(record);
        return record;
      } catch (error) {
        if (startedCalls.has(key)) {
          record.status = 'unknown_outcome';
          record.error = 'The action outcome could not be confirmed';
        } else if (record.status !== 'cancelled') {
          record.status = 'cancelled';
          record.error = 'Approval or storage was unavailable before dispatch';
        }
        try { await persist(record); } catch { /* Runtime reports storage failure. */ }
        return record;
      } finally {
        controllers.delete(key);
        flights.delete(key);
        startedCalls.delete(key);
      }
    })();
    flights.set(key, flight);
    return flight;
  }

  async function refresh() {
    const session = getSession();
    if (!session || !Array.isArray(session.executions) || !active(session) || killed ||
        typeof api.getQueuedPrompt !== 'function') return [];
    const changed = [];
    for (const record of session.executions) {
      if (record.operation !== 'queue.create' || record.status !== 'confirmed' ||
          !record.result?.id) continue;
      const latest = await api.getQueuedPrompt(record.result.id);
      if (latest && typeof latest.status === 'string' && latest.status !== record.queueStatus) {
        record.queueStatus = latest.status;
        record.result = { ...record.result, status: latest.status };
        changed.push(record);
      }
    }
    if (changed.length) await persist(null);
    return changed;
  }

  async function recover() {
    const session = getSession();
    if (!session || !Array.isArray(session.executions)) return [];
    const changed = [];
    for (const record of session.executions) {
      if (record.status === 'dispatching') {
        record.status = 'unknown_outcome';
        record.error = 'Orbit restarted before the action response was confirmed';
        changed.push(record);
      } else if (record.status === 'prepared' || record.status === 'awaiting_approval') {
        record.status = 'cancelled';
        record.error = 'Orbit restarted before dispatch';
        changed.push(record);
      }
    }
    if (changed.length) await persist(null);
    return changed;
  }

  async function kill() {
    if (killed) return;
    killed = true;
    const session = getSession();
    for (const record of session?.executions || []) {
      if (TERMINAL.has(record.status)) continue;
      if (record.status === 'dispatching' && startedCalls.has(record.key)) {
        record.status = 'unknown_outcome';
        record.error = 'Meeting stopped while action outcome was pending';
      } else {
        record.status = 'cancelled';
        record.error = 'Meeting stopped before dispatch';
      }
    }
    for (const controller of controllers.values()) controller.abort();
    if (session) await persist(null);
  }

  function snapshot() {
    const session = getSession();
    return (session?.executions || []).map(item => JSON.parse(JSON.stringify(item)));
  }

  return { execute, refresh, recover, kill, snapshot };
}

module.exports = { createActionExecutor };

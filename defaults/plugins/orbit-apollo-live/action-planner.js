'use strict';

// A pure, conservative mapping from reviewed draft fields to an existing operation.
// The executor remains responsible for release checks, host binding, approval, and dispatch.
function plainObject(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
function exactProject(target, projects) {
  return Array.isArray(projects) && projects.some((item) => (typeof item === 'string' ? item : item && item.slug) === target);
}
function unresolved(reason) { return { operation: null, reason }; }

function planFromDraft(draft, { tools = [], projects = [] } = {}) {
  if (!plainObject(draft) || !['answer', 'research', 'outward'].includes(draft.intent)) {
    return unresolved('Draft intent needs clarification.');
  }
  if (draft.sourceKind === 'private-assistant') {
    return draft.proposalOperation === 'queue.create' && draft.intent === 'outward' && exactProject(draft.target, projects) &&
      typeof draft.summary === 'string' && draft.summary.trim() && draft.summary.length <= 160 && !/[\r\n]/.test(draft.summary) &&
      typeof draft.body === 'string' && draft.body.trim() && draft.body.length <= 4000
      ? { operation: 'queue.create' } : unresolved('Private proposal needs an exact registered project and reviewed work.');
  }
  const target = typeof draft.target === 'string' ? draft.target.trim() : '';
  const body = typeof draft.body === 'string' ? draft.body.trim() : '';
  const summary = typeof draft.summary === 'string' ? draft.summary.trim() : '';
  const source = typeof draft.sourceText === 'string' ? draft.sourceText.trim() : '';
  const command = source.replace(/^(?:(?:hey|hi|hello)\s+)?apollo[,!]\s*/i, '');

  // Connected tools require the exact catalog name and a bound project/args JSON body.
  const tool = Array.isArray(tools) ? tools.find((item) => item && item.name === target && typeof item.readOnly === 'boolean') : null;
  if (tool) {
    let payload;
    try { payload = JSON.parse(body); } catch { return unresolved('Connected tool body must be JSON with project and args.'); }
    if (!plainObject(payload) || typeof payload.project !== 'string' || !exactProject(payload.project, projects) ||
        !plainObject(payload.args) || Object.keys(payload).some((key) => !['project', 'args'].includes(key))) {
      return unresolved('Connected tool needs an exact registered project and an args object.');
    }
    if (!tool.readOnly && draft.intent !== 'outward') return unresolved('Connected write requires outward intent and review.');
    return { operation: tool.readOnly ? 'connected.read' : 'connected.write' };
  }
  if (target && Array.isArray(tools) && tools.some((item) => item && typeof item.name === 'string' && item.name.toLowerCase() === target.toLowerCase())) {
    return unresolved('Connected tool name must match the catalog exactly.');
  }

  if (!target && !body && /^(?:list|show|what are|which)\s+(?:(?:my|the|available)\s+)?projects?\s*[?.!]?$/i.test(command)) {
    return { operation: 'project.list' };
  }

  if (exactProject(target, projects) && ['answer', 'research'].includes(draft.intent) &&
      /^[\w.-]+\.md$/i.test(body) && !body.includes('..')) {
    return { operation: 'context.read' };
  }

  if (exactProject(target, projects) && draft.intent === 'outward' && summary && summary.length <= 160 &&
      body && /\b(?:research|investigate|analy[sz]e|queue|work on)\b/i.test(source)) {
    return { operation: 'queue.create' };
  }

  return unresolved('No exact operation match; ask for clarification or review the draft manually.');
}

module.exports = { planFromDraft };

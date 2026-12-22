'use strict';
const { randomUUID } = require('node:crypto');

function connectionInput(args) {
  const fields = ['project', 'inboxName', 'letter', 'description', 'vercelProject', 'keyEnv', 'secretEnv', 'rotate', 'mode'];
  if (!args || Object.keys(args).some(key => !fields.includes(key))) throw new Error('Invalid connection fields.');
  const text = (key, max, required = true) => {
    const value = args[key];
    if (value === undefined && !required) return undefined;
    if (typeof value !== 'string' || value.length > max || (required && !value.trim()) || /[\r\n\u0000-\u001f]/.test(value)) throw new Error('Invalid connection fields.');
    return value.trim();
  };
  const mode = args.mode ?? 'app-reports';
  if (!['client', 'app-reports'].includes(mode)) throw new Error('Invalid connection fields.');
  if (mode === 'client' && ['vercelProject', 'keyEnv', 'secretEnv', 'rotate'].some(key => Object.hasOwn(args, key))) throw new Error('Invalid connection fields.');
  const input = { project: text('project', 120), inboxName: text('inboxName', 200), mode };
  if (mode === 'app-reports') Object.assign(input, { vercelProject: text('vercelProject', 100), keyEnv: args.keyEnv ?? 'TRIAGE_REPORT_KEY',
    secretEnv: args.secretEnv ?? 'TRIAGE_REPORT_SECRET', rotate: args.rotate ?? false });
  // Keep every approved value visible within the existing card's 8 rows / 400 characters per value.
  for (const key of ['letter', 'description']) { const value = text(key, key === 'letter' ? 4 : 300, false); if (value !== undefined) input[key] = value; }
  if (mode === 'app-reports' && (!/^[a-z0-9][a-z0-9_-]*$/i.test(input.vercelProject) ||
      ![input.keyEnv, input.secretEnv].every(value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(value)) ||
      input.keyEnv === input.secretEnv || typeof input.rotate !== 'boolean')) throw new Error('Invalid connection fields.');
  return input;
}

function createProjectConnection({ getState, projects, call, save, heartbeat, approve }) {
  function registered(slug) {
    if (!projects().some(project => project.slug === slug)) throw new Error('Project is not registered.');
  }
  function paired() {
    if (getState().connection !== 'connected') throw new Error('Pair Triage in the plugin panel first.');
  }
  const modules = async () => (await call('modules')).modules;
  const projectInbox = (items, project) => items.find(item => item.project === project);
  function findInbox(items, input) {
    const mapped = projectInbox(items, input.project);
    const named = items.find(item => item.name.toLowerCase() === input.inboxName.toLowerCase());
    if (mapped && named && mapped.id !== named.id) throw new Error('Project is already mapped to another inbox.');
    const inbox = named || mapped;
    if (inbox?.project && inbox.project !== input.project) throw new Error('Inbox is mapped to another project.');
    if (mapped && mapped.name.toLowerCase() !== input.inboxName.toLowerCase()) throw new Error('Project is already mapped to another inbox.');
    return inbox;
  }
  return {
    async status(args = {}) {
      if (Object.keys(args).some(key => key !== 'project')) throw new Error('Invalid status fields.');
      if (args.project) registered(args.project);
      const state = getState();
      let items = [], remoteAvailable = false;
      if (state.connection === 'connected') {
        try { items = await modules(); remoteAvailable = true; } catch { /* Pairing remains readable before Triage ships v1.1. */ }
      }
      return { paired: state.connection === 'connected', connection: state.connection, workspace: state.workspace,
        remoteAvailable,
        projects: projects().filter(project => !args.project || args.project === project.slug).map(project => {
          const inbox = projectInbox(items, project.slug);
          return { project: project.slug, allowed: state.allowed.includes(project.slug),
            inbox: inbox ? { id: inbox.id, name: inbox.name } : null, hasActiveAppKey: inbox ? !!inbox.activeKey : null,
            lastConnection: state.connectionResults?.[project.slug] ?? null };
        }) };
    },
    async tickets(args) {
      if (!args || Object.keys(args).some(key => key !== 'project')) throw new Error('Invalid ticket fields.');
      registered(args.project); paired();
      const inbox = projectInbox(await modules(), args.project);
      if (!inbox) return { project: args.project, inbox: null, tickets: [] };
      const result = await call('tickets', { id: inbox.id });
      return { project: args.project, inbox: { id: inbox.id, name: inbox.name }, tickets: result.tickets };
    },
    async connect(args) {
      const input = connectionInput(args);
      registered(input.project); paired();
      const initialState = getState();
      const identity = JSON.stringify([initialState.installId, initialState.baseUrl, initialState.workspace]);
      const before = findInbox(await modules(), input);
      const needsKey = input.mode === 'app-reports' && (!before?.activeKey || input.rotate);
      const needsAllow = !initialState.allowed.includes(input.project);
      const needsMap = before?.project !== input.project;
      const steps = [
        { step: 'inbox', action: before ? 'reuse' : 'create', target: input.inboxName },
        ...(input.mode === 'client' ? [] : [{ step: 'appKey', action: needsKey ? input.rotate && before?.activeKey ? 'rotate' : 'create' : 'reuse' },
        { step: 'vercelEnv', action: needsKey ? 'write' : 'noop', target: input.vercelProject,
          names: [input.keyEnv, input.secretEnv], environments: ['production', 'preview'], encrypted: true }]),
        { step: 'allowProject', action: needsAllow ? 'allow' : 'noop', target: input.project },
        { step: 'mapping', action: needsMap ? 'map' : 'noop', target: input.project },
      ];
      const lines = [
        ['Inbox', `${before ? 'Reuse' : 'Create'} ${input.inboxName}`],
        ...(input.mode === 'client' ? [['Credentials', 'No app key, vault access or Vercel changes']] : [['App key', needsKey ? `${input.rotate && before?.activeKey ? 'Rotate; revoke old key after env write' : 'Create'}; revoke new key if env write fails` : 'Reuse active key; no new key or env write'],
        ['Vercel', needsKey ? `${input.vercelProject}: ${input.keyEnv}, ${input.secretEnv}; encrypted; production + preview` : `${input.vercelProject}: no changes`],
        ['Vault', needsKey ? 'Use vercel credential server-side for these env writes only; no standing grant' : 'No vault use or grant']]),
        ['Project access', needsAllow ? `Allow ${input.project} in the Triage plugin` : `${input.project} already allowed`],
        ['Mapping', needsMap ? `Map ${input.inboxName} to ${input.project}` : 'Already mapped'],
      ];
      if (!before && input.letter) lines.push(['Inbox letter', input.letter]);
      if (!before && input.description) lines.push(['Inbox description', input.description]);
      const plan = { ...input, inboxId: before?.id ?? null, activeKeyId: before?.activeKey?.id ?? null,
        steps, presentation: { title: `Connect ${input.project} to Triage`, summaryLines: lines,
          warning: needsAllow ? 'Triage will be able to claim fix requests for this project. Queue rows still require operator approval.' : null,
          approveLabel: 'Approve & connect', requestedBy: 'an agent · orbit_triage_connect_project', sourceLabel: 'Triage plugin' } };
      if (!needsKey && !needsAllow && !needsMap) return { connected: true, noop: true, steps: steps.map(step => ({ ...step, status: 'noop' })) };
      const outcomes = [];
      const result = await approve(plan, async writeAppEnv => {
        // An approval authorizes this exact snapshot, never a changed install/inbox/key.
        registered(input.project); paired();
        if (identity !== JSON.stringify([getState().installId, getState().baseUrl, getState().workspace])) throw new Error('Pairing changed; request a new plan.');
        let inbox = findInbox(await modules(), input);
        if (JSON.stringify(inbox || null) !== JSON.stringify(before || null) ||
            getState().allowed.includes(input.project) !== !needsAllow) throw new Error('Connection changed; request a new plan.');
        let current = 'inbox';
        try {
          if (!inbox) inbox = (await call('ensureModule', { body: { name: input.inboxName, ...(input.letter === undefined ? {} : { letter: input.letter }),
            ...(input.description === undefined ? {} : { description: input.description }) } })).module;
          // A concurrent creator must never silently expand this approved plan.
          if ((!before && (inbox.activeKey || inbox.project)) || inbox.name.toLowerCase() !== input.inboxName.toLowerCase()) throw new Error('Inbox changed.');
          outcomes.push({ step: current, status: before ? 'reused' : 'complete' });
          if (needsKey) {
            current = 'appKey';
            const key = await call('makeKey', { id: inbox.id, body: { requestId: randomUUID(), expectedActiveKeyId: before?.activeKey?.id ?? null } });
            outcomes.push({ step: current, status: 'complete' });
            current = 'vercelEnv';
            try { await writeAppEnv({ publicKey: key.publicKey, secret: key.secret }); }
            catch {
              outcomes.push({ step: current, status: 'failed' });
              current = 'revokeNewKey';
              await call('revokeKey', { id: inbox.id, keyId: key.id });
              outcomes.push({ step: current, status: 'complete' });
              return { connected: false, steps: outcomes };
            }
            outcomes.push({ step: current, status: 'complete' });
            if (before?.activeKey) {
              current = 'revokeOldKey';
              await call('revokeKey', { id: inbox.id, keyId: before.activeKey.id });
              outcomes.push({ step: current, status: 'complete' });
            }
          } else if (input.mode === 'app-reports') outcomes.push({ step: 'appKey', status: 'reused' }, { step: 'vercelEnv', status: 'noop' });
          current = 'allowProject';
          if (needsAllow) {
            getState().allowed.push(input.project);
            try { await save(); } catch { getState().allowed = getState().allowed.filter(slug => slug !== input.project); throw new Error('Could not save allowance.'); }
          }
          outcomes.push({ step: 'allowProject', status: needsAllow ? 'complete' : 'noop' });
          // Mapping accepts only the allowlisted projects in the last heartbeat.
          current = 'heartbeat';
          if (await heartbeat() === false) throw new Error('Allowance heartbeat was not accepted.');
          outcomes.push({ step: current, status: 'complete' });
          current = 'mapping';
          if (needsMap) await call('mapModule', { id: inbox.id, body: { project: input.project } });
          outcomes.push({ step: current, status: needsMap ? 'complete' : 'noop' });
          return { connected: true, steps: outcomes };
        } catch { outcomes.push({ step: current, status: 'failed' }); return { connected: false, steps: outcomes }; }
      });
      // #8474 — a card still waiting on the operator is not an outcome: nothing is recorded.
      if (result?.pending) return result;
      const readback = result?.denied ? { denied: true, connected: false, plan: steps, steps: [] } : result;
      if (result?.denied) return readback;
      for (const { step } of steps) {
        if (!readback.steps.some(outcome => outcome.step === step)) readback.steps.push({ step, status: 'not_run' });
      }
      (getState().connectionResults ||= {})[input.project] = readback;
      await save();
      return readback;
    },
  };
}
module.exports = { createProjectConnection, connectionInput };

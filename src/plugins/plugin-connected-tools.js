// #8091: plugins reuse only enabled, classified Apollo connection bindings.
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
export function connectedToolIsRead(binding) {
  return String(binding?.tier).toLowerCase() === 'read' &&
    binding.destructive === false && binding.affectsProduction === false;
}

export function createConnectedToolAccess({ pluginId, manifest, projects, getBindings, callTool, requestApproval }) {
  function bindings(project) {
    if (!manifest?.permissions?.includes('connected-tools')) throw new Error('Connected tools are not declared');
    if (project && !Object.hasOwn(projects || {}, project)) throw new Error('Project is not registered');
    return getBindings(project || null).filter(item => item?.name?.startsWith('mcp.') && !item.hasSuspiciousText);
  }
  return {
    list(project) {
      return bindings(project).slice(0, 100).map(item => ({ name: item.name, description: item.description,
        readOnly: connectedToolIsRead(item), schema: JSON.parse(JSON.stringify(item.parameterSchema)) }));
    },
    async execute({ project, name, args, readOnly = true },
      { signal, assertCurrent, beforeDispatch, onCallStart } = {}) {
      if (!args || typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args).length > 20_000) throw new Error('Invalid connected tool arguments');
      const snapshot = JSON.parse(JSON.stringify(args));
      let binding = bindings(project).find(item => item.name === name);
      if (!binding || signal?.aborted) throw new Error('Connected tool unavailable');
      const bindingIdentity = JSON.stringify([binding._mcpMeta, binding.parameterSchema, binding.tier, binding.destructive, binding.affectsProduction]);
      let valid;
      try { valid = new AjvJsonSchemaValidator().getValidator(binding.parameterSchema)(snapshot).valid; } catch { valid = false; }
      if (!valid) throw new Error('Connected tool arguments do not match its schema');
      const wasRead = connectedToolIsRead(binding);
      if (readOnly && !wasRead) throw new Error('This connected tool requires action approval');
      let approved = false;
      if (!wasRead) {
        const approval = await requestApproval({ operation: 'apollo_live_action',
          description: `Apollo Live: ${name}`, details: { pluginId, project, name, args: JSON.parse(JSON.stringify(snapshot)) } });
        // #8474 — the card is still up: waiting, not denied.
        if (approval?.pending) return { confirmed: false, pending: true, status: approval.status, requestId: approval.requestId,
          operation: approval.operation, requestedAt: approval.requestedAt, message: approval.message };
        if (!approval?.approved || signal?.aborted) return { confirmed: false, denied: true };
        approved = true;
      }
      // Approval does not hold authority while the operator is deciding or while
      // the caller durably records the imminent dispatch.
      const recheck = () => {
        const current = bindings(project).find(item => item.name === name);
        if (!current || signal?.aborted || (wasRead && !connectedToolIsRead(current)) ||
            JSON.stringify([current._mcpMeta, current.parameterSchema, current.tier,
              current.destructive, current.affectsProduction]) !== bindingIdentity) {
          throw new Error('Connected tool changed before execution');
        }
        if (assertCurrent?.() === false) throw new Error('Draft is no longer current');
        return current;
      };
      let current = recheck();
      if (typeof beforeDispatch === 'function') {
        if (await beforeDispatch({ approved }) === false) throw new Error('Connected dispatch was cancelled');
        current = recheck();
      }
      onCallStart?.();
      const value = await callTool(current, snapshot, { signal });
      return { confirmed: value?.status === 'ok', approved, value };
    },
  };
}

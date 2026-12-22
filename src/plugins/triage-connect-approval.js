// Private host capability. The callback and short-lived writer never cross MCP.
export function createTriageConnectionApproval({ pluginId, requestApproval, writeEnv }) {
  return async (plan, execute) => {
    if (pluginId !== 'orbit-triage') throw new Error('Private Triage capability unavailable.');
    plan = structuredClone(plan);
    const approval = await requestApproval({ operation: 'triage_connect_project',
      description: `Connect ${plan.project} to Triage`, details: plan });
    // #8474 — still waiting on the card: neither approved nor denied.
    if (approval?.pending) return { pending: true, status: approval.status, requestId: approval.requestId,
      operation: approval.operation, requestedAt: approval.requestedAt, message: approval.message };
    if (!approval?.approved) return { denied: true };
    if (plan.mode === 'client') return execute();
    let used = false, active = true;
    try { return await execute(async ({ publicKey, secret }) => {
      if (!active || used) throw new Error('Triage env authorization already consumed.');
      used = true;
      try {
        await writeEnv(plan.vercelProject, plan.keyEnv, publicKey, ['production', 'preview']);
        await writeEnv(plan.vercelProject, plan.secretEnv, secret, ['production', 'preview']);
      } catch {
        // Deploy errors may contain a provider response echoing the submitted value.
        // No provider error, env value, or credential may reach a caller or logger.
        throw new Error('Triage app environment write failed.');
      }
    }); } finally { active = false; }
  };
}

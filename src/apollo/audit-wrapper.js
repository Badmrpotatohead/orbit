// ============================================================
// Orbit — Apollo withAudit Wrapper (Phase 1d)
// ============================================================

import { logApolloAction } from './audit.js';
import { getCurrentApolloContext } from './context-storage.js';

export function _createWithAudit(auditFn) {
  return function withAudit(bindingName, fn) {
    return async function (...args) {
      const t0 = Date.now();
      let envelope;
      try {
        envelope = await fn.apply(this, args);
      } catch (err) {
        throw err;
      }

      let ctx = getCurrentApolloContext();
      if (!ctx) {
        const lastArg = args[args.length - 1];
        if (lastArg && typeof lastArg === 'object' && lastArg.conversationId) {
          ctx = lastArg;
        }
      }

      if (ctx?.conversationId && ctx?.turnId) {
        try {
          const params = args[1] ?? {};
          const projectSlug = params.projectSlug ?? null;
          auditFn({
            binding: bindingName,
            projectSlug,
            parameters: params,
            envelope,
            durationMs: Date.now() - t0,
            conversationId: ctx.conversationId,
            turnId: ctx.turnId,
          });
        } catch (err) {
          console.error('[apollo-audit-failure]', err);
        }
      }

      return envelope;
    };
  };
}

export const withAudit = _createWithAudit(logApolloAction);

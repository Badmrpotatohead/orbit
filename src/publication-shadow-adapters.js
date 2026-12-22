const ADAPTER_SOURCE_SITES = Object.freeze({
  'normal-publication': 'finalization-publish:normal-publication',
  'bounded-publisher': 'worktree-run-integration:bounded-publisher',
  'dead-owner-recovery': 'run-branch-reconciler:dead-owner-inspection',
  'stalled-finalizing-sweep': 'worktree-recovery-spine:stalled-finalizing-sweep',
  'auto-push': 'finalization-publish:auto-push',
  'operator-recovery': 'worktree-run-integration:operator-recovery',
  'terminal-projection': 'queue:terminal-projection',
  'publication-workspace': 'publication-workspace:phase2-diagnostic',
});

let configuredRuntime = null;
let diagnosticsSink = () => {};

export function configurePublicationShadowRuntime(runtime, { onDiagnostic = () => {} } = {}) {
  configuredRuntime = runtime || null;
  diagnosticsSink = typeof onDiagnostic === 'function' ? onDiagnostic : () => {};
  return configuredRuntime;
}

export function resetPublicationShadowRuntimeForTests() {
  configuredRuntime = null;
  diagnosticsSink = () => {};
}

export function publicationShadowRuntime() {
  return configuredRuntime;
}

function observe(adapter, evidence = {}) {
  const productionResult = evidence.productionResult;
  if (!configuredRuntime?.enabled) return productionResult;
  const runtime = configuredRuntime;
  const onDiagnostic = diagnosticsSink;
  const sourceSite = evidence.sourceSite || ADAPTER_SOURCE_SITES[adapter];
  // Yield through the event-loop check phase before doing shadow work. A
  // microtask is still on the request turn and used to let repository probes
  // freeze every socket until they completed. Runtime observation is cache-only;
  // any cold identity hydration runs asynchronously in the Git worker pool.
  setImmediate(() => {
    Promise.resolve()
      .then(() => runtime.observe({ ...evidence, adapter, sourceSite }))
      .then(result => {
      if (result?.observed === false && !result?.disabled) {
        onDiagnostic({ adapter, sourceSite, reason: result.reason || 'shadow-observation-skipped' });
      }
      })
      .catch(error => {
        onDiagnostic({ adapter, sourceSite, reason: 'shadow-adapter-failure', error: error?.message || String(error) });
      });
  });
  return productionResult;
}

export const observeNormalPublication = evidence => observe('normal-publication', evidence);
export const observeBoundedPublisher = evidence => observe('bounded-publisher', evidence);
export const observeDeadOwnerRecovery = evidence => observe('dead-owner-recovery', evidence);
export const observeStalledFinalizingSweep = evidence => observe('stalled-finalizing-sweep', evidence);
export const observeAutoPush = evidence => observe('auto-push', evidence);
export const observeOperatorRecovery = evidence => observe('operator-recovery', evidence);
export const observeTerminalProjection = evidence => observe('terminal-projection', evidence);
export const observePublicationWorkspace = evidence => observe('publication-workspace', evidence);

/**
 * Run production exactly once and return its result unchanged. Shadow failure
 * is diagnosed only after the production action has reached its existing result.
 */
export async function withPublicationShadowObservation({ adapter, evidence = {}, productionAction } = {}) {
  if (typeof productionAction !== 'function') throw new TypeError('productionAction is required');
  const result = await productionAction();
  observe(adapter, { ...evidence, productionResult: result });
  return result;
}

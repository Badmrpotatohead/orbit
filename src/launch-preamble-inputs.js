import { loadConfig, getGlobalContextDir } from './config.js';
import { buildManifestContextSection, getDefaultsGlobalDir, getCoreContextDir } from './context.js';
import { resolveRuntimeRuleContract } from './project-rule-file-service.js';
import { loadFileLocks } from './file-locks.js';
import { configuredCanonicalBranchForProject, resolveCanonicalRefAsync } from './worktree-run-isolation.js';

// Read once per launch, reuse for the baseline and final composition. All
// filesystem walks and canonical-ref probes run in the scan executor.
export async function prepareLaunchPreambleInputs({ projectConfig, projectPath, promptContent, projectSlug, runner }) {
  let config = {};
  try { config = loadConfig(); } catch { /* match the preamble's config fallback */ }
  let ruleContract;
  try {
    ruleContract = resolveRuntimeRuleContract({ projectConfig, projectPath, slug: projectSlug, runner, executionOnly: true });
  } catch (error) {
    // Preserve the existing composition fallback without retrying synchronous
    // rule-file discovery on the server thread.
    ruleContract = { contractVersion: null, runner, autoLoadedRulesFile: null,
      autoLoadedStatus: null, autoLoadedVerified: false, canonicalSource: null,
      injectedBlock: null, skippedRuleBlocks: [], unverifiedRuleFiles: [],
      decision: 'resolution-error', notice: '', reason: error.message };
  }
  const classification = /\b(?:prompt[- ]routing|product defaults?|model tiers?|complexity tiers?|prompt composition|queue prompt)\b/i.test(String(promptContent || ''))
    ? 'queued-prompt-routing' : 'queued';
  const globalOrbitContext = buildManifestContextSection(
    config.global_context_dir || getGlobalContextDir(), getDefaultsGlobalDir(), getCoreContextDir(), classification,
    { projectConfig: projectConfig || (projectPath ? { path: projectPath, context_dir: 'context' } : null) },
  );
  let canonicalBranch = configuredCanonicalBranchForProject(projectConfig || {});
  if (!canonicalBranch && (projectConfig?.path || projectPath)) {
    try {
      canonicalBranch = String(await resolveCanonicalRefAsync({ projectRoot: projectConfig?.path || projectPath }))
        .replace(/^refs\/heads\//, '').trim();
      if (canonicalBranch === 'HEAD') canonicalBranch = null;
    } catch { /* preserve the existing non-repository fallback */ }
  }
  let fileLocks = [];
  try { if (projectSlug) fileLocks = loadFileLocks(projectSlug); } catch { /* advisory */ }
  return { ruleContract, globalOrbitContext, canonicalBranch, fileLocks };
}

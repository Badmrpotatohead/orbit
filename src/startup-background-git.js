export async function scanCanonicalWorktreeDriftsSequentially({
  projects = {},
  inspect,
  log = () => {},
  delayMs = 1_500,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  if (typeof inspect !== 'function') {
    throw new TypeError('scanCanonicalWorktreeDriftsSequentially: inspect function required');
  }

  const entries = Object.entries(projects || {}).filter(([, project]) => project?.path);
  let inspected = 0;
  let failures = 0;
  let files = 0;

  for (const [slug, project] of entries) {
    if (inspected > 0 && delayMs > 0) await wait(delayMs);
    try {
      const snapshot = await inspect({ projectRoot: project.path, project: slug });
      files += Number(snapshot?.files) || 0;
    } catch (error) {
      failures += 1;
      log(`[integration] canonical-worktree-drift inspection-error project=${slug} error=${error?.message || error}`);
    }
    inspected += 1;
  }

  return { inspected, failures, files };
}

export async function reconcileConfiguredWorkspacesBounded({
  projects = {},
  reconcile,
  log = () => {},
  maxProjects = 4,
  wallBudgetMs = 10_000,
  now = () => Date.now(),
  yieldTurn = () => new Promise(resolve => setImmediate(resolve)),
} = {}) {
  if (typeof reconcile !== 'function') {
    throw new TypeError('reconcileConfiguredWorkspacesBounded: reconcile function required');
  }
  const startedAt = now();
  const candidates = Object.entries(projects || {}).filter(([, project]) => (
    project?.path && project?.settings?.worktree?.workspaceBranch
  ));
  let reconciled = 0;
  let failures = 0;
  let remaining = candidates.length;
  for (const [slug, project] of candidates) {
    if (reconciled >= maxProjects || now() - startedAt >= wallBudgetMs) break;
    try {
      await reconcile({
        projectRoot: project.path,
        project: slug,
        projectConfig: project,
        canonicalRef: project?.gitPublish?.branch
          ? `refs/heads/${String(project.gitPublish.branch).replace(/^refs\/heads\//, '')}`
          : null,
        workspaceBranch: project.settings.worktree.workspaceBranch,
      });
    } catch (error) {
      failures += 1;
      log(`[workspace-lifecycle] startup reconciliation failed project=${slug} error=${error?.message || error}`);
    }
    reconciled += 1;
    remaining -= 1;
    await yieldTurn();
  }
  return {
    candidates: candidates.length,
    reconciled,
    failures,
    remaining,
    bounded: remaining > 0,
    elapsedMs: Math.max(0, now() - startedAt),
  };
}

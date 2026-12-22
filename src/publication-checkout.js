// A refspec controls what Git sends, but pre-push hooks run in the caller's
// checkout. Never verify an integrated commit against a preserved workspace.
// This is execution context for the existing publisher, not another publisher.
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';

export async function pushFromPublicationCheckout({ cwd, tip, args, project, runGit, options = {}, provision }) {
  const checked = async (command, dir = cwd) => {
    const result = await runGit(dir === cwd ? command : ['-C', dir, ...command], cwd, { timeoutMs: 30_000, timeout: 30_000 });
    if ((result?.status ?? result?.code) !== 0) throw new Error(String(result?.stderr || result?.error?.message || `git ${command[0]} failed`));
    return String(result.stdout || '').trim();
  };
  // A clean checkout already at this exact tip needs no additional context.
  const head = await checked(['rev-parse', 'HEAD']);
  const dirty = await checked(['status', '--porcelain=v1', '--untracked-files=normal']);
  if (head === tip && !dirty) return runGit(args, cwd, options);

  const scratch = join(cwd, '.orbit', 'tmp');
  await mkdir(scratch, { recursive: true });
  const target = await mkdtemp(join(scratch, 'publication-'));
  let added = false;
  try {
    await checked(['worktree', 'add', '--detach', target, tip]);
    added = true;
    // Validate population before dependency installation. No reset/restore repair.
    if (await checked(['rev-parse', 'HEAD'], target) !== tip || !await checked(['ls-files'], target)) {
      throw new Error('Publication checkout was not populated at the exact publish tip');
    }
    if (await checked(['status', '--porcelain=v1'], target)) throw new Error('Publication checkout is dirty before verification');
    if (provision) await provision(target);
    else {
      const { provisionRunDependenciesAsync, worktreeConfigForProject } = await import('./worktree-run-isolation.js');
      const config = worktreeConfigForProject(project);
      // Pool ownership belongs to a run. A publisher instead installs its own
      // dependencies with the same configured typed provision/prepare commands.
      await provisionRunDependenciesAsync({ projectRoot: cwd, worktreePath: target,
        worktreeConfig: { ...config, dependencyMode: config.provision?.command ? 'install' : config.dependencyMode,
          fallbackMode: 'isolated-publication', fallbackFromDependencyMode: config.dependencyMode } });
    }
    // Normal Git hooks remain enabled and receive the exact source tree.
    return await runGit(['-C', target, ...args], cwd, options);
  } finally {
    if (added) {
      // This fresh, uniquely owned checkout contains no operator work. Failed
      // checks keep their output in the existing publisher's durable result.
      await runGit(['worktree', 'remove', '--force', target], cwd, { timeoutMs: 60_000, timeout: 60_000 });
    }
  }
}

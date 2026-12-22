// The one project context-file write (#8483).
//
// `orbit_write_context` (src/mcp-server.js) and the brainstorm commit's brief
// step (src/brainstorm-commit.js) both call writeProjectContextFile.
//
// #7607 - orbit_write_context used to write filePath inside the registered
// checkout and then run `git add`, `git commit`, `git push` and even
// `git pull --no-rebase` there (767d14a55). That is a write AND a commit on a
// canonical checkout, and the pull could move the operator's branch under them.
// The write now happens inside the shared funnel's detached publication
// worktree and is published from there; the registered checkout is only ever
// fast-forwarded by the existing clean-checkout-only sync.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { enqueueCanonicalTrackedChange } from './canonical-tracked-publication.js';
import { PROTECTED_CONTEXT_NAMES, resolveContextToolPath } from './context-tool-paths.js';
import { syncProjectCoreContextToDefaults } from './context.js';
import { runGitInWorker } from './git-executor.js';
import { log as defaultLog } from './logger.js';

/**
 * Write `<project>/<context_dir>/<name>.md` through the tracked publication path.
 * Returns { ok:false, error } for a refused name, otherwise
 * { ok, name, path, relativePath, bytes, publication }; `ok` is true only when
 * the publication committed (or found the identical file already committed).
 */
export async function writeProjectContextFile({
  projectSlug,
  project,
  name,
  content,
  toolName = 'orbit_write_context',
  runGit = runGitInWorker,
  enqueue = enqueueCanonicalTrackedChange,
  syncDefaults = syncProjectCoreContextToDefaults,
  log = defaultLog,
}) {
  const contextDir = join(project.path, project.context_dir || 'context');
  const target = resolveContextToolPath({
    baseDir: contextDir,
    name,
    protectedNames: PROTECTED_CONTEXT_NAMES,
    toolName,
  });
  if (target.error) return { ok: false, error: target.error, name };
  const safeName = target.name;
  mkdirSync(contextDir, { recursive: true });
  const filePath = target.path;
  const bytes = Buffer.byteLength(content, 'utf8');
  const contextRelative = relative(project.path, filePath).replace(/\\/g, '/');
  const publication = await enqueue({
    batchKey: 'context',
    projectSlug,
    project,
    projectRoot: project.path,
    paths: [contextRelative],
    message: `MCP: ${toolName} wrote ${safeName}.md`,
    runGit,
    log,
    mutate: (worktreePath) => {
      const targetPath = join(worktreePath, ...contextRelative.split('/'));
      mkdirSync(dirname(targetPath), { recursive: true });
      if (existsSync(targetPath) && readFileSync(targetPath, 'utf8') === content) return { changed: false };
      writeFileSync(targetPath, content, 'utf8');
      return { changed: true };
    },
  });
  // Keep the local mirrors the tool has always maintained OUTSIDE the
  // tracked publication: defaults/ sync is a non-tracked Orbit artifact.
  syncDefaults(project, filePath, content, { logger: log });
  log(`[${toolName}] path: ${filePath} | bytes: ${bytes} | session: mcp | published: ${publication?.ok === true ? (publication.commit || 'no-change') : `failed:${publication?.reason || 'unknown'}`}`);
  return { ok: publication?.ok === true, name: safeName, path: filePath, relativePath: contextRelative, bytes, publication };
}

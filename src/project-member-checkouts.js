import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { membershipError } from './project-membership.js';

/** Node-local storage only. Never sync this table in relay project rosters. */
export function createProjectMemberCheckouts({ db, localNodeId, verifyLocalRepository, resolveProjectRepositoryId, platform = process.platform }) {
  if (!localNodeId || typeof verifyLocalRepository !== 'function' || typeof resolveProjectRepositoryId !== 'function') {
    throw new TypeError('Local node, repository verification and trusted project identity resolution are required.');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS project_member_checkouts (
    project_id TEXT NOT NULL, node_id TEXT NOT NULL, canonical_path TEXT NOT NULL,
    platform TEXT NOT NULL, shell TEXT NOT NULL, github_repository_id TEXT NOT NULL,
    PRIMARY KEY(project_id, node_id)
  )`);
  const allowedShells = platform === 'win32' ? ['powershell', 'pwsh', 'cmd'] : ['bash', 'zsh', 'sh'];
  function canonical(path) {
    if (typeof path !== 'string' || !isAbsolute(path)) throw membershipError('invalid_checkout', 'Register an absolute local checkout path.', 400);
    const resolved = realpathSync.native(path);
    if (!statSync(resolved).isDirectory()) throw membershipError('invalid_checkout', 'Checkout must be a directory.', 400);
    return resolved;
  }
  return Object.freeze({
    async register({ projectId, nodeId, canonicalPath, shell }) {
      if (nodeId !== localNodeId) throw membershipError('remote_checkout_denied', 'Only this node can register its local checkout.');
      if (!allowedShells.includes(shell)) throw membershipError('invalid_shell', 'Choose a supported local shell.', 400);
      const path = canonical(canonicalPath);
      const githubRepositoryId = await resolveProjectRepositoryId(projectId);
      const verifiedId = await verifyLocalRepository(path);
      if (!/^[1-9]\d*$/.test(String(githubRepositoryId)) || String(verifiedId) !== String(githubRepositoryId)) {
        throw membershipError('repository_mismatch', 'Local checkout does not match the verified GitHub repository.');
      }
      db.prepare(`INSERT INTO project_member_checkouts VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, node_id) DO UPDATE SET canonical_path = excluded.canonical_path,
          platform = excluded.platform, shell = excluded.shell, github_repository_id = excluded.github_repository_id`)
        .run(projectId, localNodeId, path, platform, shell, String(githubRepositoryId));
      return { projectId, nodeId: localNodeId, canonicalPath: path, platform, shell };
    },
    async executionContext({ projectId, nodeId }) {
      if (nodeId !== localNodeId) throw membershipError('remote_checkout_denied', 'A remote path cannot be used as a local execution path.');
      const row = db.prepare('SELECT * FROM project_member_checkouts WHERE project_id = ? AND node_id = ?').get(projectId, localNodeId);
      if (!row) throw membershipError('checkout_mapping_missing', 'Register this project checkout on the executing node before running.', 409);
      const githubRepositoryId = await resolveProjectRepositoryId(projectId);
      const path = canonical(row.canonical_path);
      if (path !== row.canonical_path || row.platform !== platform || !allowedShells.includes(row.shell)
          || row.github_repository_id !== String(githubRepositoryId)
          || String(await verifyLocalRepository(path)) !== row.github_repository_id) {
        throw membershipError('checkout_mapping_stale', 'Local checkout registration changed. Register it again.', 409);
      }
      return { cwd: path, platform, shell: row.shell,
        preamble: `Executing node platform: ${platform}. Shell: ${row.shell}. Working directory: ${JSON.stringify(path)}.` };
    },
  });
}

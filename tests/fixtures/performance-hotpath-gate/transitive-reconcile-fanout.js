// Parent corpus: 0552e6879^ (9b9f320c6f34e9b0531d3cf7e73fcfa5889d67ad).
// Exact needs-you call and per-ref reconciler fan-out are retained.
function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}
export function reconcileRunBranches({ projectSlug, project, db = null } = {}) {
  const projectRoot = resolve(String(project?.path || ''));
  const refs = lines(git(projectRoot, ['for-each-ref', '--format=%(refname)%09%(objectname)', 'refs/heads/run/', 'refs/heads/salvage/', 'refs/salvage/']));
  const branches = [];
  for (const line of refs) {
    const [ref, tip] = line.split('\t');
    const mergeBase = git(projectRoot, ['merge-base', 'HEAD', tip]);
    const branchFiles = lines(git(projectRoot, ['diff', '--name-only', `${mergeBase}..${tip}`]));
    const conflict = git(projectRoot, ['merge-tree', mergeBase, 'HEAD', tip]);
    branches.push({ ref, branchFiles, conflict });
  }
  return { project: projectSlug, branches };
}

app.get('/api/needs-you', requireLocalhostOrToken, (req, res) => {
  const projects = getLiveConfig().projects || {};
  const salvageRefsByProject = {};
  for (const [slug, project] of Object.entries(projects)) {
    salvageRefsByProject[slug] = reconcileRunBranches({ projectSlug: slug, project, db: getDb() }).salvageRefs || [];
  }
  return res.json({ salvageRefsByProject });
});

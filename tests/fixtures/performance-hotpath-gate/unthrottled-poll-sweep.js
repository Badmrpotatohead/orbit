// Parent corpus: 977c55e60^ (42235f5778e469a4cf5dcb492eb1fbd880de6261).
// Extracted call shape: queue poll -> AU cycle -> project map -> git wrapper.
async function gitResult(_command, args, { cwd } = {}) {
  return runGitInWorker(cwd, args);
}
async function inspectOneProject(slug, project) {
  return gitResult('git', ['status', '--porcelain=v1'], { cwd: project.path });
}
async function inspectCanonicalProjectStates(projects = {}) {
  const entries = Object.entries(projects || {}).filter(([, project]) => project?.path);
  return Promise.all(entries.map(([slug, project]) => inspectOneProject(slug, project)));
}
async function cycle() {
  return inspectCanonicalProjectStates(config.projects);
}
async function poll() {
  const _au1Refresh = await cycle();
  return _au1Refresh;
}
setInterval(() => { void poll(); }, 33_000);

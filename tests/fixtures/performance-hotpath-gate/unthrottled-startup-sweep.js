// Parent corpus: be1c5dedd^ (259339f1eef263d97eb02a0805b22cc039fc3b1c), src/server.js.
async function runMechanicalStallHealSweep(options) {
  const entries = Object.entries(options.projectRootsBySlug);
  return Promise.all(entries.map(([slug, projectRoot]) => runGitInWorker(projectRoot, ['status', '--short'])));
}

export async function startOrbit() {
  const _earlyMechanicalHealOptions = { projectRootsBySlug: getLiveConfig().projects || {} };
  const _earlyMechanicalPreview = await runMechanicalStallHealSweep({ ..._earlyMechanicalHealOptions, dryRun: true });
  if (_earlyMechanicalPreview.wouldHeal?.length) log('would heal');
  const _earlyMechanicalHealing = await runMechanicalStallHealSweep(_earlyMechanicalHealOptions);
  app.listen(3167);
  return _earlyMechanicalHealing;
}

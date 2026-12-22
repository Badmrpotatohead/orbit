// Explicit operator repair; never invoked by startup or a settings save.
// Usage: node scripts/repair-coordinator-advisor-7963.mjs --config-dir <dir>
//        --expected-node-name <name> --repair-incomplete-gpt6-transition
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';

const args = process.argv.slice(2);
const value = flag => args[args.indexOf(flag) + 1];
if (!args.includes('--repair-incomplete-gpt6-transition') || !args.includes('--config-dir') || !args.includes('--expected-node-name')) {
  throw new Error('Explicit config directory, expected node name and repair authorization flag are required.');
}
const directory = value('--config-dir');
const expectedNodeName = value('--expected-node-name');
if (!directory || directory.startsWith('--') || !expectedNodeName || expectedNodeName.startsWith('--')) {
  throw new Error('Config directory and expected node name must have values.');
}
process.env.ORBIT_CONFIG_DIR = resolve(directory);
if (!existsSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'))) throw new Error('The existing installation config was not found.');
const { mutateConfig, migrateCoordinatorAdvisorSettings } = await import('../src/config.js');
const { result } = mutateConfig(config => {
  if (config.settings?.nodeName !== expectedNodeName) throw new Error('Installation node name does not match; advisor settings were not changed.');
  const before = config.settings.coordinatorAdvisorModel;
  const changed = migrateCoordinatorAdvisorSettings(config, { repairIncompleteGpt6Transition: true });
  return { changed, before, after: config.settings.coordinatorAdvisorModel, repairCompleted: config._coordinatorAdvisorGpt6RepairCompleted === true };
});
console.log(JSON.stringify(result));

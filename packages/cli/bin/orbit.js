#!/usr/bin/env node
import { Command } from 'commander';
import { addQueueCommand } from '../src/commands/queue.js';
import { cmdLogin, cmdLogout, cmdWhoami } from '../src/commands/auth.js';
import { cmdStatus } from '../src/commands/status.js';
import { cmdCompletions } from '../src/commands/completions.js';

const program = new Command();

program
  .name('orbit')
  .description('Orbit command-line client')
  .version('0.1.0')
  .option('--json', 'print JSON')
  .option('--quiet', 'minimal output')
  .option('--ascii', 'ASCII output');

program.command('login')
  .requiredOption('--token <value>', 'CLI token')
  .requiredOption('--server <url>', 'Orbit server URL')
  .action(opts => cmdLogin(opts));

program.command('logout')
  .option('--server <url>', 'Orbit server URL')
  .option('--local', 'clear local credentials without attempting remote token revocation')
  .action(opts => cmdLogout({ ...program.opts(), ...opts }));

program.command('whoami')
  .option('--server <url>', 'Orbit server URL')
  .action(opts => cmdWhoami({ ...program.opts(), ...opts }));

program.command('status')
  .option('--server <url>', 'Orbit server URL')
  .option('--project <slug>', 'project slug')
  .action(opts => cmdStatus({ ...program.opts(), ...opts }));

addQueueCommand(program);

program.command('approve')
  .argument('<number>', 'prompt number')
  .option('--server <url>', 'Orbit server URL')
  .option('--project <slug>', 'project slug')
  .action((number, opts) => import('../src/commands/queue.js').then(m => m.cmdApprove(number, { ...program.opts(), ...opts })));

program.command('completions')
  .option('--server <url>', 'Orbit server URL')
  .option('--project <slug>', 'project slug')
  .option('--last <n>', 'number of completions', '10')
  .action(opts => cmdCompletions({ ...program.opts(), ...opts }));

program.parseAsync(process.argv).catch(err => {
  const debug = process.argv.includes('--debug');
  console.error(debug ? (err.stack || err.message) : err.message);
  process.exit(err.exitCode || 1);
});

import {
  disarmServerRestartSupervisor,
  getServerRestartSupervisorDisarm,
  rearmServerRestartSupervisor,
} from '../src/server-manager.js';

function minutesFromArgs(args) {
  const index = args.indexOf('--minutes');
  if (index < 0) return undefined;
  return Number(args[index + 1]) * 60_000;
}

const [action = 'status', ...args] = process.argv.slice(2);
let result;
switch (action) {
  case 'disarm':
    result = disarmServerRestartSupervisor({ durationMs: minutesFromArgs(args) });
    break;
  case 'rearm':
    result = rearmServerRestartSupervisor();
    break;
  case 'status':
    result = getServerRestartSupervisorDisarm();
    break;
  default:
    console.error('Usage: node scripts/server-supervisor-maintenance.mjs <disarm [--minutes 1-30]|rearm|status>');
    process.exitCode = 1;
    break;
}

if (result) console.log(JSON.stringify(result));

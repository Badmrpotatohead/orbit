'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { scoreReplay } = require('./core.js');

function runReplay(file = path.join(__dirname, 'replay.json')) {
  if (fs.statSync(file).size > 5_000_000) throw new Error('Replay file exceeds 5 MB. Split it into smaller fixtures.');
  const cases = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(cases) || cases.length > 10_000) throw new Error('Replay must be an array of at most 10,000 labeled segments.');
  const result = scoreReplay(cases);
  const { decisions, ...metrics } = result;
  return { ...metrics, source: path.basename(file),
    warning: 'Transcript rehearsal only. No audio, model latency, provider reliability, or live acceptance is measured.' };
}

if (require.main === module) {
  try { process.stdout.write(JSON.stringify(runReplay(process.argv[2]), null, 2) + '\n'); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
module.exports = { runReplay };

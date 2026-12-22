#!/usr/bin/env node

import { join } from 'node:path';
import { writeClassificationDryRunReport } from '../src/completion-classifier.js';

const root = process.cwd();
const outArg = process.argv.find(arg => arg.startsWith('--out='));
const reportPath = outArg
  ? outArg.slice('--out='.length)
  : join(root, 'context', 'audits', 'audit-3219-classification-dryrun.md');

const { results } = writeClassificationDryRunReport(reportPath);
const totals = results.reduce((acc, result) => {
  acc.rows += result.counts.rows;
  acc.shipped += result.counts.shipped;
  acc.logGap += result.counts.logGap;
  acc.ghost += result.counts.ghost;
  return acc;
}, { rows: 0, shipped: 0, logGap: 0, ghost: 0 });

console.log(`classification dry-run wrote ${reportPath}`);
console.log(`rows=${totals.rows} shipped=${totals.shipped} logGap=${totals.logGap} ghost=${totals.ghost}`);

import {
  isQaIgnored,
  loadQaIgnore,
  printResult,
  readSources,
} from './qa-utils.mjs';
import { classifySecrets } from '../../../src/security/secret-classifier.js';

const CHECK_NAMES = ['qa-secrets-scan', 'secrets-scan', 'secrets'];
const started = Date.now();
const sources = readSources();
const ignore = loadQaIgnore();
const findings = [];

for (const record of sources) {
  const source = record.source;
  for (const match of classifySecrets({ text: source, relativePath: record.rel }).findings) {
    const line = match.line;
    if (isQaIgnored(ignore, CHECK_NAMES, record.rel, `${record.rel}:${line}`)) continue;
    findings.push({
      file: record.rel,
      line,
      type: match.ruleId,
    });
  }
}

const failed = findings.map(item => ({ file: item.file, line: item.line, type: item.type }));

printResult(failed.length === 0, failed, {
  script: 'qa-secrets-scan',
  filesScanned: sources.length,
  findings,
  duration_ms: Date.now() - started,
});

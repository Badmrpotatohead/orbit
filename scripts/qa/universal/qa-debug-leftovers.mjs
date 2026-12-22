import {
  isDevToolingPath,
  isQaIgnored,
  lineNumberForIndex,
  loadQaIgnore,
  printResult,
  readSources,
  stripCommentsAndStrings,
} from './qa-utils.mjs';

const CHECK_NAMES = ['qa-debug-leftovers', 'debug-leftovers', 'debug'];
const started = Date.now();
const sources = readSources(process.cwd(), { runtimeOnly: true });
const ignore = loadQaIgnore();
const findings = [];

function record_(record, line, type) {
  // FIX 3 (#3934): dev tooling under scripts/, tools/, test(s)/ never ships.
  if (isDevToolingPath(record.rel)) return;
  if (isQaIgnored(ignore, CHECK_NAMES, record.rel, `${record.rel}:${line}`)) return;
  findings.push({ file: record.rel, line, type });
}

for (const record of sources) {
  const rawSource = record.inline ? record.source : record.source.replace(/<script\b[\s\S]*?<\/script>/gi, '');
  const source = stripCommentsAndStrings(rawSource);
  for (const match of source.matchAll(/\bdebugger\s*;/g)) {
    record_(record, lineNumberForIndex(source, match.index ?? 0), 'debugger');
  }
  for (const match of source.matchAll(/(?:^|[^\w$.])alert\s*\(/g)) {
    record_(record, lineNumberForIndex(source, match.index ?? 0), 'alert');
  }
}

const failed = findings.map(item => ({ file: item.file, line: item.line, type: item.type }));

printResult(failed.length === 0, failed, {
  script: 'qa-debug-leftovers',
  filesScanned: sources.length,
  findings,
  duration_ms: Date.now() - started,
});

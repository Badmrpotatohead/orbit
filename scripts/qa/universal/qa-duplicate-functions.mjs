import { printResult, readSources, stripCommentsAndStrings } from './qa-utils.mjs';

const started = Date.now();
const sources = readSources(process.cwd(), { runtimeOnly: true }).filter(record => record.inline || /\.(?:js|mjs|cjs|jsx)$/i.test(record.rel));
const duplicates = [];

function topLevelDefinitions(source) {
  const clean = stripCommentsAndStrings(source);
  const defs = new Map();
  let depth = 0;
  let lineStart = 0;
  let line = 1;

  for (let i = 0; i <= clean.length; i++) {
    const ch = clean[i] ?? '\n';
    if (ch === '\n') {
      const text = clean.slice(lineStart, i);
      if (depth === 0) {
        const patterns = [
          /\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g,
          /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g,
        ];
        for (const pattern of patterns) {
          for (const match of text.matchAll(pattern)) {
            const name = match[1];
            if (!defs.has(name)) defs.set(name, []);
            defs.get(name).push(line);
          }
        }
      }
      for (const char of text) {
        if (char === '{') depth += 1;
        else if (char === '}') depth = Math.max(0, depth - 1);
      }
      line += 1;
      lineStart = i + 1;
    }
  }

  return defs;
}

for (const record of sources) {
  const defs = topLevelDefinitions(record.source);
  for (const [name, lines] of defs.entries()) {
    if (lines.length > 1) duplicates.push({ file: record.rel, name, count: lines.length, lines });
  }
}

const failed = duplicates.map(item => ({
  file: item.file,
  name: item.name,
  count: item.count,
  lines: item.lines,
}));

printResult(failed.length === 0, failed, {
  script: 'qa-duplicate-functions',
  filesScanned: sources.length,
  duplicates,
  duration_ms: Date.now() - started,
});

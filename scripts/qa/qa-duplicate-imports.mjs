// qa-duplicate-imports.mjs — Check for duplicate named imports from the same module
// Targets src/server.js and electron/main.js to catch the class of bug that
// caused the unlinkSync crash (a named import appearing in two separate import statements).

import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';

const checks = [];
const failed = [];
const start = Date.now();

function checkValue(name, value, message) {
  checks.push({ name, pass: !!value, message: value ? 'OK' : message });
  if (!value) failed.push({ name, message });
  return !!value;
}

const TARGET_FILES = [
  'src/server.js',
  'electron/main.js',
];

for (const relPath of TARGET_FILES) {
  const absPath = resolve(process.cwd(), relPath);

  if (!existsSync(absPath)) {
    checks.push({ name: `${relPath} exists`, pass: true, message: 'OK — file not present, skipping' });
    continue;
  }

  const source = readFileSync(absPath, 'utf8');
  const lines = source.split('\n');

  // Collect all import statements grouped by module specifier.
  // We only care about named imports: import { a, b } from 'mod'
  // This regex matches: import { ... } from '...' or "..."
  const importsByModule = new Map(); // module -> [{ line, names }]

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = line.match(/^import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/);
    if (!match) continue;

    const rawNames = match[1];
    const moduleName = match[2];

    // Extract individual named imports, stripping aliases (e.g. "foo as bar" → "foo")
    const names = rawNames
      .split(',')
      .map(s => s.trim().split(/\s+as\s+/)[0].trim())
      .filter(Boolean);

    if (!importsByModule.has(moduleName)) {
      importsByModule.set(moduleName, []);
    }
    importsByModule.get(moduleName).push({ lineNum: i + 1, names });
  }

  // For each module, check for any name appearing in more than one import statement
  const duplicates = [];

  for (const [moduleName, statements] of importsByModule) {
    if (statements.length < 2) continue;

    const seen = new Map(); // name -> first lineNum
    for (const { lineNum, names } of statements) {
      for (const name of names) {
        if (seen.has(name)) {
          duplicates.push({
            module: moduleName,
            name,
            firstLine: seen.get(name),
            dupLine: lineNum,
          });
        } else {
          seen.set(name, lineNum);
        }
      }
    }
  }

  const label = `${relPath} — no duplicate named imports`;
  if (duplicates.length === 0) {
    checkValue(label, true, 'OK');
  } else {
    const details = duplicates
      .map(d => `  '${d.name}' from '${d.module}' first at line ${d.firstLine}, duplicated at line ${d.dupLine}`)
      .join('\n');
    checkValue(label, false, `${duplicates.length} duplicate named import(s) found:\n${details}`);
  }
}

const duration_ms = Date.now() - start;
const pass = failed.length === 0;

console.log(JSON.stringify({
  script: 'qa-duplicate-imports',
  pass,
  checks,
  failed,
  skipped: false,
  environment_error: null,
  duration_ms,
}));

process.exit(pass ? 0 : 1);

// qa-broken-refs.mjs — validates inline event handler references against all defined functions
// Scans: dashboard.html inline scripts + all <script src="modules/..."> files

import { readFileSync, existsSync } from 'fs';
import { resolve, dirname, join } from 'path';

const checks = [];
const failed = [];

function checkValue(name, value, message) {
  checks.push({ name, pass: !!value, message: value ? 'OK' : message });
  if (!value) failed.push({ name, message });
  return !!value;
}

// Find the target HTML file
let htmlPath = resolve(process.cwd(), 'src/dashboard.html');
if (!existsSync(htmlPath)) htmlPath = resolve(process.cwd(), 'src/index.html');
if (!existsSync(htmlPath)) htmlPath = resolve(process.cwd(), 'index.html');

if (!checkValue('HTML file found', existsSync(htmlPath), 'No dashboard.html or index.html found')) {
  console.log(JSON.stringify({ script: 'qa-broken-refs', pass: false, checks, failed, skipped: false, environment_error: null, duration_ms: 0 }));
  process.exit(1);
}

const htmlSource = readFileSync(htmlPath, 'utf8');
const htmlDir = dirname(htmlPath);

// Collect all source text to scan for definitions
const sourcesToScan = [htmlSource];

// Follow all local <script src="..."> references
for (const m of htmlSource.matchAll(/<script\s+[^>]*src="([^"]+)"/g)) {
  const src = m[1];
  // Skip CDN and vendor scripts — only follow relative local paths (modules/...)
  if (src.startsWith('http') || src.startsWith('//')) continue;
  // Strip leading slash for path resolution
  const relPath = src.startsWith('/') ? src.slice(1) : src;
  // Resolve relative to src/ directory (same as htmlDir)
  const absPath = join(htmlDir, relPath);
  if (existsSync(absPath)) {
    sourcesToScan.push(readFileSync(absPath, 'utf8'));
  }
}

// Build complete set of defined function names across all sources
const definedFunctions = new Set();

const extractDefinitions = (src) => {
  // function foo(
  for (const m of src.matchAll(/\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
    definedFunctions.add(m[1]);
  }
  // window.foo =
  for (const m of src.matchAll(/window\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g)) {
    definedFunctions.add(m[1]);
  }
  // const/let/var foo =
  for (const m of src.matchAll(/(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g)) {
    definedFunctions.add(m[1]);
  }
  // class Foo
  for (const m of src.matchAll(/\bclass\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
    definedFunctions.add(m[1]);
  }
};

for (const src of sourcesToScan) {
  extractDefinitions(src);
}

// Extract all function names called from inline event attributes
const calledFunctions = new Set();

for (const m of htmlSource.matchAll(/\bon\w+="([^"]+)"/g)) {
  for (const call of m[1].matchAll(/(?<![.\w])([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
    calledFunctions.add(call[1]);
  }
}
for (const m of htmlSource.matchAll(/href="javascript:([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
  calledFunctions.add(m[1]);
}

// Built-in JS globals that don't need to be defined in project files
const globalBuiltins = new Set([
  // Browser APIs
  'alert', 'confirm', 'prompt', 'console', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'fetch', 'open', 'close', 'location',
  'history', 'window', 'document', 'navigator', 'event', 'parseInt',
  'parseFloat', 'encodeURIComponent', 'decodeURIComponent', 'JSON',
  // Constructors and globals
  'Object', 'Array', 'Math', 'Date', 'String', 'Number', 'Boolean',
  'Promise', 'Error', 'RegExp', 'Map', 'Set', 'Symbol', 'Proxy',
  'WeakMap', 'WeakSet', 'ArrayBuffer', 'Uint8Array', 'Int32Array',
  // Keywords that pattern-match as function calls (e.g. async(), new X())
  'undefined', 'null', 'true', 'false', 'if', 'return', 'this', 'new',
  'async', 'await', 'typeof', 'instanceof', 'void', 'delete', 'throw',
  // Electron / Node
  'ipcRenderer', 'require',
  // CSS functions that appear in inline style strings within event handlers
  'rgba', 'rgb', 'hsl', 'hsla', 'var', 'calc', 'scale', 'brightness',
  'translate', 'translateX', 'translateY', 'translateZ', 'translate3d',
  'rotate', 'rotateX', 'rotateY', 'rotateZ', 'skew', 'skewX', 'skewY',
  'matrix', 'matrix3d', 'perspective', 'url', 'contrast', 'saturate',
  'invert', 'opacity', 'blur', 'grayscale', 'sepia', 'drop-shadow',
  'linear-gradient', 'radial-gradient', 'cubic-bezier', 'steps',
]);

const broken = [];
for (const name of calledFunctions) {
  if (!definedFunctions.has(name) && !globalBuiltins.has(name)) {
    broken.push(name);
  }
}

const top20 = broken.slice(0, 20);
checkValue(
  'no broken inline handler references',
  broken.length === 0,
  `${broken.length} undefined function(s) referenced in event handlers: ${top20.join(', ')}${broken.length > 20 ? ' … (top 20 shown)' : ''}`
);

if (checks.every(c => c.pass)) {
  checks.forEach(c => { c.message = `OK — ${calledFunctions.size} handler ref(s) checked across ${sourcesToScan.length} file(s), all defined`; });
}

const pass = failed.length === 0;
console.log(JSON.stringify({ script: 'qa-broken-refs', pass, checks, failed, skipped: false, environment_error: null, duration_ms: 0 }));
process.exit(pass ? 0 : 1);

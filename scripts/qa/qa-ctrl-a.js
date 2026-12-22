// scripts/qa/qa-ctrl-a.js — Verify Ctrl+A behavior + Codex MCP compat gate
// Verifies scope-aware programmatic Ctrl+A implementation.
// Also spawns qa-codex-mcp-compat.mjs (non-blocking to ctrl-a checks; awaited before exit).

import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from '../../src/managed-child-process.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const start = Date.now();
const checks = [];
const failed = [];

function checkValue(name, pass, message) {
  checks.push({ name, pass, message: pass ? 'OK' : message });
  if (!pass) failed.push({ name, message });
  return pass;
}

const dashboardPath = resolve(process.cwd(), 'src/dashboard.html');
let src;
try {
  src = readFileSync(dashboardPath, 'utf8');
} catch (err) {
  checkValue('dashboard.html readable', false, err.message);
  console.log(JSON.stringify({ script: 'qa-ctrl-a', pass: false, checks, failed, skipped: false, environment_error: err.message, duration_ms: Date.now() - start }));
  process.exit(1);
}

// Extract the Ctrl+A handler block
const ctrlAMatch = src.match(/\/\/ #829.*?Ctrl\+A scoped[\s\S]*?\}\s*,\s*true\);/);
const ctrlABlock = ctrlAMatch ? ctrlAMatch[0] : '';

// 1. Must use capture phase
const ctrlAHandlers = src.match(/if\s*\(\(e\.ctrlKey\s*\|\|\s*e\.metaKey\)\s*&&\s*e\.key\s*===\s*['"]a['"]\)/g);
checkValue(
  'Exactly one Ctrl+A handler exists',
  ctrlAHandlers && ctrlAHandlers.length === 1,
  `Found ${ctrlAHandlers ? ctrlAHandlers.length : 0} Ctrl+A handlers, expected 1`
);
checkValue(
  'Ctrl+A handler uses capture phase',
  !!ctrlAMatch && ctrlABlock.includes('true);'),
  'Capture-phase Ctrl+A keydown listener not found'
);

// 2. Must have _lastClickedElement tracker
checkValue(
  '_lastClickedElement mousedown tracker present',
  src.includes('_lastClickedElement = e.target'),
  'Missing _lastClickedElement mousedown tracker'
);

// 3. Must prevent default when not editable
checkValue(
  'Handler prevents default when not editable',
  ctrlABlock.includes('e.preventDefault();') && ctrlABlock.includes('e.stopPropagation();'),
  'Handler does not correctly prevent default and stop propagation'
);

// 4. Must check for contenteditable
checkValue(
  'Handler checks for contenteditable',
  ctrlABlock.includes('active.isContentEditable') || ctrlABlock.includes("active.closest('[contenteditable]')"),
  'Handler does not check for contenteditable elements'
);

// 5. Must use programmatic selectNodeContents
checkValue(
  'Handler uses programmatic selectNodeContents',
  ctrlABlock.includes('selectNodeContents'),
  'Handler does not use programmatic selectNodeContents for panel selection'
);

// 6. Must not use dangerous broad selectors as panel targets
checkValue(
  'No dangerous broad selectors (body/html) in PANEL_SELECTORS',
  !ctrlABlock.includes("'body'") && !ctrlABlock.includes("'html'"),
  'Found broad selector (body/html) in PANEL_SELECTORS — would re-introduce #829 regression'
);

// 7. comp-log-item (actual completion entry class) must be in the list
checkValue(
  'comp-log-item selector present',
  ctrlABlock.includes('.comp-log-item'),
  'Missing .comp-log-item in PANEL_SELECTORS — completion log entries would not be selectable'
);

// 8. orbit-window selector present for floating windows
checkValue(
  'orbit-window selector present',
  ctrlABlock.includes('.orbit-window'),
  'Missing .orbit-window in PANEL_SELECTORS — floating windows would not be selectable'
);

// ─── Codex MCP compat gate (non-blocking to ctrl-a checks above) ────────────

const mcpCompatScript = resolve(__dirname, 'qa-codex-mcp-compat.mjs');
const mcpResult = spawnSync(process.execPath, [mcpCompatScript], {
  encoding: 'utf8',
  timeout: 30000,
  env: { ...process.env },
});

let mcpParsed = null;
try {
  mcpParsed = JSON.parse(mcpResult.stdout || '');
} catch {
  /* leave null — will surface as a failed check */
}

if (mcpParsed?.checks?.length) {
  for (const c of mcpParsed.checks) {
    checkValue(c.name, c.pass, c.message);
  }
} else {
  const errMsg = mcpResult.stderr?.slice(0, 300) || `exit code ${mcpResult.status}`;
  checkValue('qa-codex-mcp-compat ran successfully', false,
    `Script failed or produced no output: ${errMsg}`);
}

// ─── Final result ────────────────────────────────────────────────────────────

const pass = failed.length === 0;
console.log(JSON.stringify({
  script: 'qa-ctrl-a',
  pass,
  checks,
  failed,
  skipped: false,
  environment_error: null,
  duration_ms: Date.now() - start,
}));
process.exit(pass ? 0 : 1);

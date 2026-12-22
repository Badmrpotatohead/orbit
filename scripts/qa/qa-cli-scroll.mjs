// qa-cli-scroll.mjs — Orbit-specific QA script
// Catches the recurring CLI scroll regression (fixed 8+ times)

import { readFileSync } from 'fs';
import { resolve } from 'path';

const dashboardPath = resolve(process.cwd(), 'src/dashboard.html');
const source = readFileSync(dashboardPath, 'utf8');

const checks = [];
const failed = [];

function check(name, condition, message) {
  const pass = condition();
  checks.push({ name, pass, message: pass ? 'OK' : message });
  if (!pass) failed.push({ name, message });
}

check('fitTerminalWithPinning helper exists',
  () => source.includes('function fitTerminalWithPinning'),
  'fitTerminalWithPinning helper function not found — scroll fix may have been removed'
);

check('_pinnedToBottom guard in fitTerminalWithPinning',
  () => {
    // Find the function body and check for an active (uncommented) _pinnedToBottom assignment.
    // We strip comment lines before searching so a commented-out guard still fails this check.
    const fnBodyMatch = source.match(/function fitTerminalWithPinning\b[\s\S]{0,600}?\}/);
    if (!fnBodyMatch) return false;
    const fnBody = fnBodyMatch[0];
    const activeLines = fnBody.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
    return activeLines.includes('_pinnedToBottom');
  },
  '_pinnedToBottom check missing inside fitTerminalWithPinning — scroll will jump on fit'
);

check('.xterm-viewport webkit-scrollbar exists',
  () => source.includes('.xterm-viewport::-webkit-scrollbar'),
  'Missing .xterm-viewport::-webkit-scrollbar — scrollbar may be invisible/ungrabbable'
);

check('.cli-terminal-container webkit-scrollbar exists',
  () => source.includes('.cli-terminal-container .xterm-viewport::-webkit-scrollbar'),
  'Missing .cli-terminal-container .xterm-viewport::-webkit-scrollbar'
);

check('.pd-cli-terminal webkit-scrollbar exists',
  () => source.includes('.pd-cli-terminal .xterm-viewport::-webkit-scrollbar'),
  'Missing .pd-cli-terminal .xterm-viewport::-webkit-scrollbar'
);

check('No bare fitAddon.fit() calls outside fitTerminalWithPinning',
  () => {
    // Strip comment lines before counting.
    // Line containing the actual call also has fitAddon.fit() in console.warn() string arg,
    // so the expected count for a healthy file is exactly 2 (call + string) on one code line.
    const codeLines = source.split('\n').filter(l => !/^\s*(\/\/|\*)/.test(l));
    const codeSource = codeLines.join('\n');
    const allCalls = (codeSource.match(/fitAddon\.fit\(\)/g) || []).length;
    return allCalls <= 2;
  },
  'Found bare fitAddon.fit() calls outside the helper — these bypass the pinned guard'
);

check('xterm-screen has pointer-events: none',
  () => !!(source.includes('.xterm-screen') && source.match(/\.xterm-screen\s*\{[^}]*pointer-events:\s*none/)),
  '.xterm-screen missing pointer-events: none — may block scrollbar interaction'
);

const pass = failed.length === 0;
console.log(JSON.stringify({ script: 'qa-cli-scroll', pass, checks, failed, skipped: false, environment_error: null, duration_ms: 0 }));
process.exit(pass ? 0 : 1);

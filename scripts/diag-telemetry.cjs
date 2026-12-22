// Diagnostic: verify orbit-telemetry.js correctly forwards rate_limits and context_window
// Usage: node scripts/diag-telemetry.js
'use strict';
const path = require('path');
const os = require('os');
const fs = require('fs');

const hookPath = path.join(os.homedir(), '.claude', 'hooks', 'orbit-telemetry.js');
if (!fs.existsSync(hookPath)) {
  console.error('ERROR: orbit-telemetry.js not found at', hookPath);
  process.exit(1);
}

const src = fs.readFileSync(hookPath, 'utf8');

const checks = [
  {
    label: 'rate_limits forwarded from stdin data',
    pass: /data\.rate_limits/.test(src) && /rate_limits\s*=\s*data\.rate_limits/.test(src),
  },
  {
    label: 'context_window forwarded from stdin data',
    pass: /data\.context_window/.test(src) && /context_window/.test(src),
  },
  {
    label: 'No hardcoded used_percentage: 0',
    pass: !src.includes('used_percentage: 0'),
  },
  {
    label: 'Body sends rate_limits (not hardcoded object)',
    pass: /\{\s*model\s*,\s*rate_limits\s*\}/.test(src) || /body\.rate_limits\s*=\s*rate_limits/.test(src) || /rate_limits\b/.test(src.split('const payload')[1] || ''),
  },
  {
    label: 'try-catch wraps JSON.parse',
    pass: /try\s*\{[^}]*JSON\.parse/s.test(src),
  },
  {
    label: 'data declared as outer variable (not const inside try)',
    pass: /let data\s*=/.test(src),
  },
];

let passed = 0;
for (const check of checks) {
  const status = check.pass ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m';
  console.log(`[${status}] ${check.label}`);
  if (check.pass) passed++;
}
console.log(`\n${passed}/${checks.length} checks passed`);
if (passed < checks.length) process.exit(1);

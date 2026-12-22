import { execFileSync, spawnSync } from '../src/managed-child-process.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildProjection, parsePromptNumber } from '../src/completion-projection.js';

const checks = [];
function check(name, pass, detail = '') {
  checks.push({ name, pass, detail });
}

check(
  'projection parses bare subject tag',
  parsePromptNumber('[Orbit] #3445 - title') === '3445',
  'expected [Orbit] #3445 subject to parse as 3445',
);

check(
  'projection ignores body-only prompt tags',
  parsePromptNumber('manual commit\n\nPrompt #9999 in body') === null,
  'body-only tags must not promote a commit',
);

const warnings = [];
const originalWarn = console.warn;
console.warn = msg => warnings.push(String(msg));
let projection;
try {
  projection = buildProjection({
    commits: [
      { hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', shortHash: 'aaaaaaaa', committedAt: '2026-06-14T03:00:00.000Z', author: 'A', message: '[Orbit] #3350 - first' },
      { hash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', shortHash: 'bbbbbbbb', committedAt: '2026-06-14T04:00:00.000Z', author: 'B', message: '[Orbit] Prompt #3350 - second' },
    ],
    promptRows: [],
    slug: 'orbit',
    displayName: 'Orbit',
  });
} finally {
  console.warn = originalWarn;
}

const duplicate = projection.find(e => e.number === '3350');
check(
  'duplicate prompt tags surface projection field',
  !!duplicate?.duplicateTagConflict && duplicate.duplicateTagConflict.count === 2 && duplicate.flags.includes('duplicate-tag'),
  duplicate ? `flags=[${duplicate.flags}] count=${duplicate.duplicateTagConflict?.count || 0}` : 'missing #3350 entry',
);
check(
  'duplicate prompt tags log warning',
  warnings.some(line => /duplicate prompt tags detected: #3350\(2\)/i.test(line)),
  warnings.join(' | '),
);

const foreignProjection = buildProjection({
  commits: [
    { hash: 'cccccccccccccccccccccccccccccccccccccccc', shortHash: 'cccccccc', committedAt: '2026-06-14T04:00:00.000Z', author: 'C', message: '[HFI PROMPT #4000] foreign project' },
  ],
  promptRows: [],
  slug: 'orbit',
  displayName: 'Orbit',
});
check(
  'foreign bracket prompt tags remain rejected',
  !foreignProjection.some(e => e.number === '4000'),
  `projection numbers=[${foreignProjection.map(e => e.number || 'manual').join(',')}]`,
);

const temp = mkdtempSync(join(tmpdir(), 'orbit-gap3-'));
try {
  execFileSync('git', ['init'], { cwd: temp, stdio: 'ignore', ...(process.platform === 'win32' && { windowsHide: true }) });
  execFileSync('git', ['config', 'user.email', 'gap3@example.test'], { cwd: temp, stdio: 'ignore', ...(process.platform === 'win32' && { windowsHide: true }) });
  execFileSync('git', ['config', 'user.name', 'Gap Three'], { cwd: temp, stdio: 'ignore', ...(process.platform === 'win32' && { windowsHide: true }) });
  writeFileSync(join(temp, 'file.txt'), 'one\n');
  execFileSync('git', ['add', 'file.txt'], { cwd: temp, stdio: 'ignore', ...(process.platform === 'win32' && { windowsHide: true }) });
  execFileSync('git', ['commit', '-m', '[Orbit] #3350 - original'], { cwd: temp, stdio: 'ignore', ...(process.platform === 'win32' && { windowsHide: true }) });

  const msgFile = join(temp, 'COMMIT_EDITMSG');
  writeFileSync(msgFile, '[Orbit] #3350 - reused\n\nBody Prompt #9999 ignored.\n');
  const hookScript = resolve('scripts/prompt-number-commit-msg-hook.mjs');
  const result = spawnSync(process.execPath, [hookScript, msgFile], {
    cwd: temp,
    encoding: 'utf8',
    ...(process.platform === 'win32' && { windowsHide: true }),
  });
  check('commit-msg hook exits zero', result.status === 0, `status=${result.status} stderr=${result.stderr}`);
  check(
    'commit-msg hook warns for consumed number',
    /already present/.test(result.stderr) && /Commit is allowed; this hook is warn-only/.test(result.stderr),
    result.stderr,
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}

let allPass = true;
for (const c of checks) {
  console.log(`[${c.pass ? 'PASS' : 'FAIL'}] ${c.name}${c.detail ? ` - ${c.detail}` : ''}`);
  if (!c.pass) allPass = false;
}
process.exit(allPass ? 0 : 1);

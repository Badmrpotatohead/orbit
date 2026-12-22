import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const READ_ONLY_CANONICAL_MODULES = [
  'src/boot-integrity-guard.js',
  'src/index-janitor.js',
  'src/post-publish-assertions.js',
  'src/queue-churn-salvage.js',
  'src/recovery-ref.js',
  'src/startup-git-sync.js',
];

const DIRECT_INDEX_VERB_RE = /\[\s*(['"])(add|rm|reset|restore|read-tree|update-index|merge|rebase|checkout|switch)\1(?:\s*,|\s*\])/g;
const APPLY_INDEX_RE = /\[\s*(['"])apply\1[^\]]*(['"])--(?:index|cached)\2[^\]]*\]/g;
const STASH_INDEX_RE = /\[\s*(['"])stash\1\s*,\s*(['"])(?:apply|pop|push)\2[^\]]*\]/g;

export function findCanonicalIndexWriters(source) {
  const findings = [];
  for (const [kind, pattern] of [
    ['direct-index-verb', DIRECT_INDEX_VERB_RE],
    ['indexed-apply', APPLY_INDEX_RE],
    ['stash-index-verb', STASH_INDEX_RE],
  ]) {
    pattern.lastIndex = 0;
    for (const match of String(source || '').matchAll(pattern)) {
      const commandEnd = String(source).indexOf(']', match.index);
      const command = commandEnd === -1 ? match[0] : String(source).slice(match.index, commandEnd + 1);
      // `restore --worktree` does not stage or otherwise write the index. Keep
      // detecting bare restore calls and every restore that includes --staged.
      if (kind === 'direct-index-verb' && match[2] === 'restore'
        && /(['"])--worktree\1/.test(command) && !/(['"])--staged\1/.test(command)) continue;
      // A recovery-local temporary index is structurally separate from the
      // canonical index. Require the call itself to carry that scope.
      const callOptions = String(source).slice(commandEnd + 1, commandEnd + 300);
      if (kind === 'direct-index-verb'
        && /^\s*,\s*\{\s*env\s*:\s*\{[^}]*\bGIT_INDEX_FILE\s*:/.test(callOptions)) continue;
      const line = String(source).slice(0, match.index).split('\n').length;
      findings.push({ kind, line, command: match[0] });
    }
  }
  return findings;
}

test('finalization, cleanup, and recovery modules cannot write the canonical index', () => {
  const violations = [];
  for (const file of READ_ONLY_CANONICAL_MODULES) {
    for (const finding of findCanonicalIndexWriters(readFileSync(file, 'utf8'))) {
      violations.push({ file, ...finding });
    }
  }
  assert.deepEqual(violations, []);
});

test('guard rejects a future git add in a cleanup module', () => {
  const cleanupModuleWithRegression = `${readFileSync('src/recovery-ref.js', 'utf8')}\nrunGit(root, ['add', '--', 'regression.txt']);\n`;
  assert.deepEqual(findCanonicalIndexWriters(cleanupModuleWithRegression).map(item => item.command), ["['add',"]);
});

test('guard rejects a bare git restore in a cleanup module', () => {
  const cleanupModuleWithRegression = `${readFileSync('src/recovery-ref.js', 'utf8')}\nrunGit(root, ['restore', '--source=HEAD', '--', 'regression.txt']);\n`;
  assert.deepEqual(findCanonicalIndexWriters(cleanupModuleWithRegression).map(item => item.command), ["['restore',"]);
});

test('guard permits an explicitly worktree-only restore', () => {
  assert.deepEqual(findCanonicalIndexWriters("runGit(['restore', '--source=HEAD', '--worktree', '--', 'generated.json']);"), []);
});

test('guard permits a temporary-index writer only when its call scopes GIT_INDEX_FILE', () => {
  assert.deepEqual(findCanonicalIndexWriters("runGit(['read-tree', 'HEAD'], { env: { GIT_INDEX_FILE: temporaryIndex } });"), []);
  assert.deepEqual(findCanonicalIndexWriters("runGit(['read-tree', 'HEAD']);").map(item => item.command), ["['read-tree',"]);
});

test('mixed server cleanup sites contain no automated index repair or stash restore', () => {
  const server = readFileSync('src/server.js', 'utf8');
  assert.doesNotMatch(server, /git-stash-apply-sync-failure/);
  assert.doesNotMatch(server, /lifecycle-index-rebuilt/);
  assert.doesNotMatch(server, /\['read-tree', 'HEAD'\]/);
  assert.match(server, /_repairPoisonedGitIndex[\s\S]*?GIT_OPTIONAL_LOCKS: '0'/);
});

test('legacy held-commit finalization contains no staging fallback', () => {
  const source = readFileSync('src/commit-held-retry.js', 'utf8');
  const legacy = source.slice(source.indexOf('export function completeHeldCommit'));
  assert.deepEqual(findCanonicalIndexWriters(legacy), []);
  assert.match(legacy, /legacy-index-write-disabled/);
});

test('parking helper confines its only index writers to an explicit temporary index', () => {
  const source = readFileSync('src/parked-worktree-ref.js', 'utf8');
  assert.deepEqual(
    findCanonicalIndexWriters(source).map(item => item.command),
    ["['read-tree',", "['add',"],
  );
  assert.match(source, /GIT_INDEX_FILE: indexPath/);
  assert.match(source, /const git = async[\s\S]*?GIT_INDEX_FILE: indexPath[\s\S]*?const base = await git/);
  assert.match(source, /await runGit\(\['update-ref'[\s\S]*?env: \{ GIT_OPTIONAL_LOCKS: '0' \}/);
});

test('shell startup fallback has no executable checkout/index mutation', () => {
  const executable = readFileSync('scripts/git-sync-with-safety.sh', 'utf8')
    .split('\n')
    .filter(line => !/^\s*(?:#|echo\b)/.test(line))
    .join('\n');
  assert.doesNotMatch(executable, /\bgit\b[^\n]*(?:reset|merge|rebase|checkout|switch)\b/);
});

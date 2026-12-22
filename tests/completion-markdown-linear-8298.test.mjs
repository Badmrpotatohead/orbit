import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import {
  PROJECTION_NOTES_SENTINEL, reconcileProjectionNotesSection,
  renderProjectionNotesSection, renderCompactLog, regenerateCompletionMarkdown,
} from '../src/completion-markdown.js';
import { regenerateCompletionMarkdownOffThread } from '../src/completion-projection-worker-client.js';
import { enqueueCanonicalTrackedChange } from '../src/canonical-tracked-publication.js';
import { git, sanitizeGitEnv } from './helpers/git.mjs';

// Byte-for-byte gzip copy of the real archive: 4,065,824 bytes, 3,241 derived
// blocks (1,485,118 bytes). Never read or mutate the operator's archive in tests.
const archive = gunzipSync(readFileSync(new URL('./fixtures/completion-archive-8298.md.gz', import.meta.url))).toString('utf8');
const section = archive.slice(archive.indexOf(PROJECTION_NOTES_SENTINEL));
const entries = [{ number: '8298', source: 'orbit-prompt', description: 'linear merge',
  notes: 'new note', status: 'completed', commit: 'abcdef123456' }];

// Frozen pre-change implementation from 228b1aaac / #4989. Keep this independent
// of the new merger so the golden comparison detects whitespace regressions.
function originalMerge(entries, existingSection = '') {
  let out = renderProjectionNotesSection(entries);
  const renderedNumbers = new Set((entries || [])
    .filter(e => e && e.number && e.notes && String(e.notes).trim())
    .map(e => String(e.number).trim().toLowerCase()));
  const oldBlocks = String(existingSection || '').match(/^##\s+#([^\s—]+)[\s\S]*?(?=^##\s+#|(?![\s\S]))/gm) || [];
  for (const block of oldBlocks) {
    const match = block.match(/^##\s+#([^\s—]+)/);
    const number = match ? String(match[1]).trim().toLowerCase() : '';
    if (!number || renderedNumbers.has(number)) continue;
    renderedNumbers.add(number);
    out = `${out.replace(/\s+$/, '')}\n\n${block.trim()}\n`;
  }
  return out;
}

function scratch(t) {
  const base = resolve('.orbit/tmp');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'markdown-8298-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

let goldenSection;
test('current archive golden bytes and 3,241-block merge budget', t => {
  assert.equal(createHash('sha256').update(archive).digest('hex'),
    '1eac77dbb7f8cfad900f48b1b19eedd1f6cfb66b7131d14b998e8609260beaa0');
  assert.equal((section.match(/^##\s+#/gm) || []).length, 3241);
  const before = performance.now();
  goldenSection = originalMerge(entries, section);
  const beforeMs = performance.now() - before;
  const after = performance.now();
  const actual = reconcileProjectionNotesSection(entries, section);
  const afterMs = performance.now() - after;
  assert.equal(actual, goldenSection);
  assert.ok(afterMs < 200, `merge took ${afterMs}ms`);
  t.diagnostic(`3241 blocks: original=${beforeMs.toFixed(2)}ms linear=${afterMs.toFixed(2)}ms`);

  const root = scratch(t);
  const mainPath = join(root, 'COMPLETION_LOG.md');
  const existingMain = '<!-- project: fixture -->\n| #1 | ✅ | retained | abcdef12 | |\n';
  writeFileSync(mainPath, existingMain);
  writeFileSync(join(root, 'COMPLETION_LOG.archive.md'), archive);
  regenerateCompletionMarkdown({ entries, mainPath });
  assert.equal(readFileSync(mainPath, 'utf8'), renderCompactLog(entries, { existingContent: existingMain }));
  assert.equal(readFileSync(join(root, 'COMPLETION_LOG.archive.md'), 'utf8'),
    archive.slice(0, archive.indexOf(PROJECTION_NOTES_SENTINEL)).replace(/\s+$/, '') + '\n\n' + goldenSection + '\n');
});

test('whitespace, duplicates, empty notes and overlapping identities preserve original bytes', () => {
  for (const old of ['', PROJECTION_NOTES_SENTINEL + '\n\n',
    '## #A — one\r\nnotes\t\r\n\r\n## #a — duplicate\nignored\n',
    '## #8298 — replaced\nold\n\n## #B — kept\nend\u00a0\n\t']) {
    for (const next of [[], entries, [null, { number: 'A', notes: '  ' }],
      [{ number: 'a', notes: 'replacement  \n' }]]) {
      assert.equal(reconcileProjectionNotesSection(next, old), originalMerge(next, old));
    }
  }
});

let fixtureGitEnv;
async function runGit(cwd, args, options = {}) {
  try {
    const result = await new Promise((resolve, reject) => {
      const child = execFile('git', args, {
        cwd, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: options.timeout || 30_000,
        env: { ...fixtureGitEnv, ...options.env, PATH: fixtureGitEnv.PATH, Path: fixtureGitEnv.Path },
      }, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
      child.stdin.end(options.input || '');
    });
    return { status: 0, ...result };
  } catch (error) {
    return { status: 1, stdout: error.stdout || '', stderr: error.stderr || error.message };
  }
}

test('projection publication markdown mutation keeps loop stalls under 50ms', async t => {
  const root = scratch(t);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'COMPLETION_LOG.md'), '');
  writeFileSync(join(repo, 'COMPLETION_LOG.archive.md'), archive);
  git(repo, ['add', '.']);
  git(repo, ['-c', 'core.hooksPath=', 'commit', '-m', 'seed']);
  const remote = join(root, 'remote.git');
  git(root, ['init', '--bare', remote]);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-u', 'origin', 'master']);
  // Sanitize once before measuring. The helper's PATH wrapper discovery does
  // synchronous filesystem reads and is fixture plumbing, not publication work.
  fixtureGitEnv = sanitizeGitEnv();
  const project = { path: repo, slug: 'fixture', gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } };
  let last = performance.now();
  let maximum = 0;
  let regenerationMaximum = 0;
  let regenerating = false;
  let samples = 0;
  const pulse = setInterval(() => {
    const now = performance.now();
    maximum = Math.max(maximum, now - last);
    if (regenerating) regenerationMaximum = Math.max(regenerationMaximum, now - last);
    last = now;
    samples++;
  }, 1);
  let outcome;
  try {
    outcome = await enqueueCanonicalTrackedChange({
      batchKey: 'completion-log', projectSlug: 'fixture', project,
      projectRoot: repo, paths: ['COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md'],
      message: '[orbit skip] completion-registration projection: fixture', runGit,
      mutate: async path => {
        // Measure the owning mutation, excluding native Git spawn/checkout
        // work elsewhere in publication. Include handoff and the first pulse
        // after the worker reply so a synchronous fallback cannot evade it.
        last = performance.now();
        regenerating = true;
        try {
          const logs = await regenerateCompletionMarkdownOffThread({ entries, mainPath: join(path, 'COMPLETION_LOG.md') });
          await delay(5);
          return { changed: logs.mainWritten || logs.archiveWritten };
        } finally { regenerating = false; }
      },
    });
    await delay(5);
  } finally { clearInterval(pulse); }
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.ok(samples > 10, 'event loop must run during publication');
  t.diagnostic(`projection publication markdown loop interval=${regenerationMaximum.toFixed(2)}ms; entire Git publication=${maximum.toFixed(2)}ms; samples=${samples}`);
  assert.ok(regenerationMaximum > 0 && regenerationMaximum < 50, `markdown publication blocked loop for ${regenerationMaximum}ms`);
  assert.equal(readFileSync(join(repo, 'COMPLETION_LOG.archive.md'), 'utf8'),
    archive.slice(0, archive.indexOf(PROJECTION_NOTES_SENTINEL)).replace(/\s+$/, '') + '\n\n' + (goldenSection || reconcileProjectionNotesSection(entries, section)) + '\n');
  assert.equal(git(repo, ['status', '--porcelain']), '');
  assert.equal(git(repo, ['rev-parse', 'HEAD']), git(remote, ['rev-parse', 'master']));
  const runtime = readFileSync(new URL('../src/completion-projection-delta-runtime.js', import.meta.url), 'utf8');
  assert.match(runtime, /mutate: async scratch => \{\s*const logs = await regenerateCompletionMarkdownOffThread\(/);
  // Keep the task's broader publication bound visible as well as the owning
  // mutation measurement. Do not hide unrelated publication stalls by only
  // asserting the worker handoff budget.
  assert.ok(maximum < 50, `entire publication blocked loop for ${maximum}ms (markdown mutation ${regenerationMaximum}ms)`);
});

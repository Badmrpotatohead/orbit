// Pure-JS smoke test for the Memtrace preflight wiring (#1632).
// Skips queue-dependent assertions because better-sqlite3 in this repo is
// built against Electron, not raw Node. Run via:
//   node src/.preflight_smoke.mjs

const { buildPreflightQuery, resolveRepoIdFromList, runPreflightWithTimeout } =
  await import('./memtrace-preflight.js');

let failed = 0;
function assert(cond, msg) {
  if (cond) { console.log(`  ✓ ${msg}`); return; }
  console.error(`  ✗ ${msg}`);
  failed++;
}

console.log('# preflight smoke (pure JS)');

console.log('\n## buildPreflightQuery strips routing tags');
{
  const q = buildPreflightQuery('[Orbit] Prompt #1632 — Memtrace preflight\ncomplexity: high\nmodel: claude-opus-4-7\ndepends_on: 1631\n\n## Context\nWe want to run a preflight.\n\n## Task\nDo it.');
  assert(!/\[Orbit\]/.test(q), 'title prefix stripped');
  assert(!/complexity:/.test(q), 'complexity tag stripped');
  assert(!/model:/.test(q), 'model tag stripped');
  assert(!/depends_on:/.test(q), 'depends_on tag stripped');
  assert(/preflight/i.test(q), 'body content preserved');
  assert(q.length <= 500, 'query length capped at 500 chars');
}

console.log('\n## resolveRepoIdFromList precedence + ambiguity');
{
  const repos = [
    { repo_id: 'Orbit', name: 'Orbit', path: 'C:/Sivants Projects/orbit' },
    { repo_id: 'orbit', name: 'orbit', path: 'C:/Sivants Projects/orbit-old' },
  ];
  const exact = resolveRepoIdFromList(repos, { configuredRepoId: 'Orbit' });
  assert(exact.repoId === 'Orbit', 'configured repoId wins');

  const byName = resolveRepoIdFromList(repos, { displayName: 'Orbit' });
  assert(byName.repoId === 'Orbit', 'display-name match is case-sensitive (Orbit)');

  const bySlug = resolveRepoIdFromList(repos, { slug: 'orbit' });
  assert(bySlug.repoId === 'orbit', 'slug match is case-preserving (orbit)');

  const noMatch = resolveRepoIdFromList(repos, { displayName: 'Nope', slug: 'nope', projectPath: 'C:/no/where' });
  assert(noMatch.repoId === null && !noMatch.ambiguous, 'no match returns null without ambiguous');

  const dup = [
    { repo_id: 'a', name: 'Same' },
    { repo_id: 'b', name: 'Same' },
  ];
  const ambig = resolveRepoIdFromList(dup, { displayName: 'Same' });
  assert(ambig.repoId === null && ambig.ambiguous && ambig.candidates.length === 2, 'ambiguous match refuses to pick');

  const emptyList = resolveRepoIdFromList([], { displayName: 'Anything' });
  assert(emptyList.repoId === null && !emptyList.ambiguous, 'empty repo list returns null cleanly');
}

console.log('\n## runPreflightWithTimeout returns unavailable when proxy is missing');
{
  const result = await runPreflightWithTimeout({
    proxy: null,
    projectSlug: 'orbit',
    projectDisplayName: 'Orbit',
    projectPath: 'C:/Sivants Projects/orbit',
    promptContent: 'noop',
  });
  assert(result.status === 'unavailable', 'status === unavailable when proxy null');
  assert(result.risk === 'unknown', 'risk === unknown when unavailable');
  assert(Array.isArray(result.warnings) && result.warnings.length > 0, 'warnings populated');
  assert(Array.isArray(result.likelyFiles), 'likelyFiles is array (never null)');
}

console.log('\n## runPreflightWithTimeout returns unavailable when proxy throws');
{
  const fakeProxy = {
    callTool() { throw new Error('boom'); },
    search() { throw new Error('boom'); },
  };
  const result = await runPreflightWithTimeout({
    proxy: fakeProxy,
    projectSlug: 'orbit',
    projectDisplayName: 'Orbit',
    projectPath: 'C:/Sivants Projects/orbit',
    promptContent: 'noop',
    totalBudgetMs: 1500,
  });
  assert(result.status === 'unavailable', 'status === unavailable when proxy throws');
}

console.log('\n## runPreflightWithTimeout honors total budget timeout');
{
  // Fake proxy that mirrors real MemtraceProxy abort behavior — rejects when the
  // shared AbortSignal fires. If the abort wiring is broken, this test hangs.
  const fakeProxy = {
    async callTool(_name, _args, { signal } = {}) {
      return new Promise((_, reject) => {
        if (signal?.aborted) return reject(new Error('aborted'));
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
    async search({ signal } = {}) {
      return new Promise((_, reject) => {
        if (signal?.aborted) return reject(new Error('aborted'));
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  };
  const t = Date.now();
  const result = await runPreflightWithTimeout({
    proxy: fakeProxy,
    projectSlug: 'orbit',
    projectDisplayName: 'Orbit',
    projectPath: 'C:/Sivants Projects/orbit',
    promptContent: 'noop',
    totalBudgetMs: 700,
  });
  const elapsed = Date.now() - t;
  assert(result.status === 'unavailable', 'timeout falls back to unavailable');
  assert(elapsed < 1800, `timeout fired within budget (elapsed=${elapsed}ms)`);
}

console.log('\n## runPreflightWithTimeout marks empty Memtrace results as unavailable');
{
  const fakeProxy = {
    async callTool(name) {
      if (name === 'list_indexed_repositories') {
        return { content: [{ type: 'text', text: JSON.stringify([{ repo_id: 'orbit', name: 'orbit', path: 'C:/Sivants Projects/orbit' }]) }] };
      }
      return { content: [{ type: 'text', text: '[]' }] };
    },
    async search() { return { content: [{ type: 'text', text: '[]' }] }; },
  };
  const result = await runPreflightWithTimeout({
    proxy: fakeProxy,
    projectSlug: 'orbit',
    projectDisplayName: 'Orbit',
    projectPath: 'C:/Sivants Projects/orbit',
    promptContent: '## Task\nMake a small change.',
    totalBudgetMs: 2000,
  });
  assert(result.status === 'unavailable', 'empty find_code → unavailable (per spec)');
  assert(result.repoId === 'orbit', 'repoId still recorded even when empty');
}

if (failed > 0) {
  console.error(`\n# FAILED ${failed} assertion(s)`);
  process.exit(1);
}
console.log('\n# all preflight smoke checks passed');
// Force-exit because the timeout-test fake holds a leaked unsettled promise
// even after Promise.race settles. The real MemtraceProxy detaches its abort
// listener on settle, so this only affects the smoke harness.
process.exit(0);

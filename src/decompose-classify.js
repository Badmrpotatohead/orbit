// RULE: never scan stdout for CLI-error signatures.
// Agent stdout is its own content — only stderr + non-zero exit indicate a real CLI failure.
// detectFailure is injected so this module is unit-testable in isolation.

/**
 * Classify a resolved spawn result for the decompose path.
 * @param {{ stdout?: string, stderr?: string, code?: number }} result
 * @param {{ detectFailure: (stderr: string) => RegExp|null }} opts
 * @returns {{ ok: boolean, category?: string, message?: string, stdout: string, stderr: string }}
 */
export function classifyDecomposeResult(result, { detectFailure }) {
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  const code = result.code;

  const failPattern = detectFailure(stderr);
  const hit = failPattern ? ((stderr.match(failPattern) || [])[0] || failPattern.source) : '';
  const isRateLimit = !!(failPattern && /rate.?limit|too many requests|\b429\b/i.test(hit));

  if (code !== 0) {
    return {
      ok: false,
      category: isRateLimit ? 'rate_limit' : 'cli',
      message: `Claude Code exited ${code}: ${(stderr || stdout).slice(-300)}`,
      stdout,
      stderr,
    };
  }

  if (failPattern) {
    return {
      ok: false,
      category: isRateLimit ? 'rate_limit' : 'cli',
      message: isRateLimit ? `Claude Code rate limit: ${hit}` : `Claude Code CLI error: ${hit}`,
      stdout,
      stderr,
    };
  }

  return { ok: true, stdout, stderr };
}

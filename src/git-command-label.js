// Git parses these before the command name. Keep value-taking options explicit so
// their values cannot be mistaken for the command in executor diagnostics.
const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set([
  '-C', '-c', '--config-env', '--exec-path', '--git-dir', '--namespace',
  '--super-prefix', '--work-tree',
]);

const GIT_GLOBAL_OPTIONS_WITH_ATTACHED_VALUE = [
  '-C', '-c', '--config-env=', '--exec-path=', '--git-dir=', '--namespace=',
  '--super-prefix=', '--work-tree=',
];

/**
 * Return the git subcommand from argv after consuming global options.
 *
 * This intentionally understands the complete set of global options which take
 * a separate value. Unknown options are still consumed as options, but their
 * possible value cannot safely be inferred without Git's option schema.
 */
export function gitSubcommandFromArgs(args) {
  const tokens = Array.isArray(args) ? args : [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = String(tokens[index] ?? '');
    if (!token) continue;
    if (token === '--') return String(tokens[index + 1] ?? '') || 'unknown';
    if (GIT_GLOBAL_OPTIONS_WITH_VALUE.has(token)) {
      index += 1;
      continue;
    }
    if (GIT_GLOBAL_OPTIONS_WITH_ATTACHED_VALUE.some(option => token.startsWith(option) && token !== option)) continue;
    if (token.startsWith('-')) continue;
    return token;
  }
  return 'unknown';
}

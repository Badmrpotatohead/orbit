import assert from 'node:assert/strict';
import test from 'node:test';

import { gitSubcommandFromArgs } from '../src/git-command-label.js';

test('git shim labels the first command after global options and their values', () => {
  const cases = [
    [['rev-parse', 'HEAD'], 'rev-parse'],
    [['-c', 'core.abbrev=12', '-C', 'C:/repo', 'status', '--porcelain'], 'status'],
    [['-ccore.abbrev=12', '-CC:/repo', 'log', '-1'], 'log'],
    [['--git-dir', '.git', '--work-tree', 'C:/repo', 'show', 'HEAD'], 'show'],
    [['--git-dir=.git', '--work-tree=C:/repo', '--namespace=ci', 'diff'], 'diff'],
    [['--config-env', 'http.proxy=GIT_PROXY', '--exec-path=C:/git-core', 'fetch'], 'fetch'],
    [['--super-prefix', 'submodule/', '--', 'status'], 'status'],
    [['--no-pager', '--bare', 'branch'], 'branch'],
    [['--version'], 'unknown'],
  ];
  for (const [args, expected] of cases) assert.equal(gitSubcommandFromArgs(args), expected, args.join(' '));
});

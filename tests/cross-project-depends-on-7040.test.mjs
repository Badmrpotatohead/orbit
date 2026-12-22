import assert from 'node:assert/strict';
import test from 'node:test';

import { dependencyRef, parseDependsOn, serializeDeps } from '../src/queue.js';
import { dependencyTokensMatchTerminal } from '../src/server.js';

// #7040 — cross-project `depends_on` parsed, validated, stored and displayed
// correctly, but never actually released. The predicate that wakes a waiting
// dependent when its parent reaches a terminal state compared
// `_basePromptNumber(dep)`, which reads only a leading run of digits: for the
// explicit "orbit#5577" form it returned null, so the comparison could not
// match and the dependent stayed 'waiting' indefinitely. Bare same-project
// tokens matched, which is why the feature looked same-project-only.

test('#7040 a bare token still resolves to the declaring row\'s own project', () => {
  assert.deepEqual(
    { ...dependencyRef('5577', 'orbit') },
    { project: 'orbit', number: '5577', canonical: '5577', key: 'orbit#5577' },
  );
  assert.equal(dependencyRef('#5577', 'cadenze').key, 'cadenze#5577');
});

test('#7040 an explicit slug token resolves to the named project, not the declaring one', () => {
  assert.equal(dependencyRef('orbit#5577', 'cadenze').key, 'orbit#5577');
  assert.equal(dependencyRef('orbit #5577', 'cadenze').key, 'orbit#5577');
  assert.equal(dependencyRef('cadenze#12a', 'orbit').key, 'cadenze#12a');
});

test('#7040 a shipped parent wakes a dependent that named it across projects', () => {
  // The regression: this was false before the fix.
  assert.equal(
    dependencyTokensMatchTerminal(['orbit#5577'], 'cadenze', 'orbit', '5577'), true,
    'explicit cross-project dependency must match its shipped parent',
  );
  assert.equal(
    dependencyTokensMatchTerminal(['orbit #5577'], 'cadenze', 'orbit', '5577'), true,
    'whitespace around the separator must not change resolution',
  );
  assert.equal(
    dependencyTokensMatchTerminal(['orbit#5577a'], 'cadenze', 'orbit', '5577'), true,
    'a suffixed dependency still matches its base prompt number',
  );
});

test('#7040 a bare dependency stays scoped to the declaring project', () => {
  assert.equal(
    dependencyTokensMatchTerminal(['5577'], 'orbit', 'orbit', '5577'), true,
    'same-project bare dependency must keep working',
  );
  assert.equal(
    dependencyTokensMatchTerminal(['5577'], 'cadenze', 'orbit', '5577'), false,
    'a bare token must NOT match the same number shipping in another project',
  );
});

test('#7040 a dependency on a different project or number does not match', () => {
  assert.equal(dependencyTokensMatchTerminal(['orbit#5577'], 'cadenze', 'hereforit', '5577'), false);
  assert.equal(dependencyTokensMatchTerminal(['orbit#5577'], 'cadenze', 'orbit', '5578'), false);
  assert.equal(dependencyTokensMatchTerminal([], 'cadenze', 'orbit', '5577'), false);
  assert.equal(dependencyTokensMatchTerminal(['orbit#5577'], 'cadenze', '', '5577'), false);
  assert.equal(dependencyTokensMatchTerminal(['orbit#5577'], 'cadenze', 'orbit', null), false);
});

test('#7040 mixed same- and cross-project dependencies each resolve independently', () => {
  const deps = ['12', 'orbit#5577'];
  assert.equal(dependencyTokensMatchTerminal(deps, 'cadenze', 'cadenze', '12'), true);
  assert.equal(dependencyTokensMatchTerminal(deps, 'cadenze', 'orbit', '5577'), true);
  assert.equal(dependencyTokensMatchTerminal(deps, 'cadenze', 'orbit', '12'), false);
  assert.equal(dependencyTokensMatchTerminal(deps, 'cadenze', 'cadenze', '5577'), false);
});

test('#7040 the cross-project form survives parse and serialization intact', () => {
  const content = '[Orbit] Prompt #1 — probe\ndepends_on: orbit#5577, 12\n\n## Task\nx\n';
  assert.deepEqual(parseDependsOn(content, { strict: true }), ['orbit#5577', '12']);
  assert.equal(serializeDeps(['orbit #5577', '#12']), 'orbit#5577, 12');
});

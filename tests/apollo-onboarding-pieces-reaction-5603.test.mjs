import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const serverSource = readFileSync(resolve('src/server.js'), 'utf8');

// #8579 retired the model-backed 'onboarding_reaction' call: the pieces acknowledgement is
// now purely the deterministic, substantive template.
test('guided pieces acknowledgement is deterministic and names the user\'s actual pieces', () => {
  const offer = serverSource.slice(
    serverSource.indexOf("case 'pieces_prompt_offer':"),
    serverSource.indexOf("case 'pieces_prefilled':", serverSource.indexOf("case 'pieces_prompt_offer':")),
  );

  assert.doesNotMatch(serverSource, /GUIDED_PIECES_REACTION_MODEL|callType: 'onboarding_reaction'/);
  assert.match(serverSource, /A \$\{first\} and a \$\{second\} it is — let's get them made/);
  assert.match(offer, /context\.reaction/);
  assert.doesNotMatch(offer, /Love it\. Icon Gen/);
});

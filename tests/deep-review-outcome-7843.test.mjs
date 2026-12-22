import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { buildSivantsProxyErrorDetails } from '../src/sivants-proxy-error.js';

const source = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const panel = source('../src/modules/retained-review.js');
const pipeline = source('../src/modules/pipeline.js');
const dashboard = source('../src/dashboard.html');
const server = source('../src/server.js');

function functionSource(code, name) {
  const start = code.indexOf(`async function ${name}(`);
  assert.ok(start >= 0, name);
  let depth = 0;
  let end = code.indexOf('{', start);
  for (; end < code.length; end += 1) {
    if (code[end] === '{') depth += 1;
    else if (code[end] === '}' && --depth === 0) return code.slice(start, end + 1);
  }
  throw new Error(`Unclosed ${name}`);
}

test('Deep Review uses Orbit button tiers, materials, focus rings, and narrow rail layout', () => {
  assert.match(panel, /class="gate1-btn-\$\{tier\}"/);
  assert.match(panel, /button\('integration', 'Apply selected changes and return to queue', 'approve'/);
  assert.match(panel, /button\('keep_findings', 'Keep current prompt and close review'\)/);
  assert.match(panel, /button\('cancelled', 'Cancel review', 'danger'\)/);
  assert.match(panel, /background:var\(--rp-surface-warm\)/);
  assert.match(panel, /button:focus-visible/);
  assert.match(panel, /@container \(max-width: 360px\)/);
  assert.doesNotMatch(panel, /#retained-review-root button \{ cursor:pointer; border-radius:999px/);
});

test('terminal actions close the panel and restore the originating card and next step', async () => {
  const events = [];
  const card = {
    scrollIntoView: options => events.push(['scroll', options.block]),
    focus: options => events.push(['focus', options.preventScroll]),
  };
  const sandbox = {
    closeRetainedReviewPanel: () => events.push(['close']),
    rpPipelineRefresh: async () => events.push(['refresh']),
    document: { querySelector: () => card },
    showToast: message => events.push(['receipt', message]),
  };
  vm.createContext(sandbox);
  vm.runInContext(functionSource(panel, '_retainedReviewReturnToQueue'), sandbox);
  await sandbox._retainedReviewReturnToQueue(9, 'Deep Review changes applied. Review the revised prompt, then approve it for launch.');
  assert.deepEqual(events.map(event => event[0]), ['close', 'refresh', 'scroll', 'focus', 'receipt']);
  assert.match(events.at(-1)[1], /then approve it for launch/);
  assert.match(panel, /if \(awaitingAppliedRevision && result\.session\?\.state === 'awaiting_prompt_approval'\)/);
  assert.match(panel, /if \(\['keep_findings', 'cancelled'\]\.includes\(action\) && result\.session\?\.state !== 'closed'\)/);
  assert.match(panel, /error\.textContent = `\$\{failure\.message\} Retry this action or keep the current prompt\.`/);
});

test('applied revision owns the active receipt; kept revision retains the current Luna review', () => {
  assert.match(pipeline, /prompt-review--deep-applied[\s\S]*?Review the revised prompt, then approve it for launch/);
  assert.match(pipeline, /prompt-review--deep-kept[\s\S]*?The current prompt and its Luna review remain active/);
  assert.match(pipeline, /if \(item\?\.deepReview\?\.state === 'applied'\)/);
  assert.match(panel, /Luna review · \$\{session\?\.integration \? 'previous revision' : 'current prompt'\}/);
});

test('proxy failures name the actual Apollo call type', () => {
  const failure = callType => buildSivantsProxyErrorDetails({ provider: 'openai', model: 'test', callType, httpStatus: 502 });
  assert.equal(failure('apollo_chat').message, 'Apollo is temporarily unavailable (502). Your question is safe. Retry the message.');
  assert.match(failure('apollo_review').message, /^Review service temporarily unavailable \(502\)/);
  assert.match(failure('other').message, /^Provider service is temporarily unavailable \(502\)/);
});


test('the retired outcome check has no server path and Apollo chat leaves card evidence alone', () => {
  assert.doesNotMatch(server, /_apolloAutopsyRun|apollo-outcome-chat-evidence|check-with-apollo/);
  const chat = dashboard.slice(dashboard.indexOf('async function apolloSend('), dashboard.indexOf('async function apolloSendSyntheticTurn('));
  assert.doesNotMatch(chat, /apolloAutopsy|apollo_autopsy|item\.apolloAutopsy/);
});

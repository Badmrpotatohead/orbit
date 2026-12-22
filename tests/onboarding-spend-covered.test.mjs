import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const gateSrc = readFileSync(new URL('../src/spend-gate.js', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

const gateFn = gateSrc.slice(
  gateSrc.indexOf('async assertSivantsSpendAllowed(call = {})'),
  gateSrc.indexOf('\n    },', gateSrc.indexOf('async assertSivantsSpendAllowed(call = {})')),
);

// Onboarding passed `onboarding: true` into the dispatcher, where across ~230
// lines it was read exactly once, in a log line. It changed nothing about who
// paid, so a new user watched the guided tour eat their credit balance.
test('an onboarding call is covered, not charged', () => {
  const at = gateFn.indexOf('call.onboarding === true');
  assert.notEqual(at, -1, 'the gate must recognise an onboarding call');
  const branch = gateFn.slice(at, gateFn.indexOf('}', gateFn.indexOf('return', at)));
  assert.match(branch, /state: 'covered'/);
  assert.match(branch, /chargeCredits: false/);
});

// Anything that could debit must sit behind the exemption, or covering the call
// would still leave a charge or a block on the way there.
test('nothing that can charge or block runs before the exemption', () => {
  const at = gateFn.indexOf('call.onboarding === true');
  for (const marker of ['resolveBillingSource({', 'SPEND_HARD_CEILING', 'canSendMessage', 'spendCredits']) {
    const found = gateFn.indexOf(marker);
    assert.ok(found > at, `${marker} must come after the onboarding exemption`);
  }
});

// Onboarding text runs across three providers; the transactions showed both
// google (gemini flash-lite) and anthropic (haiku) rows.
test('every locally settled provider path forwards the flag to the gate', () => {
  const gates = [...server.matchAll(/assertSivantsSpendAllowed\(\{[\s\S]{0,220}?\}\)/g)].map((m) => m[0]);
  assert.ok(gates.length >= 4, `expected the known gate call sites, found ${gates.length}`);
  // The credits-mode Apollo proxy is deliberately excluded. That path does not
  // settle locally -- api.sivants.com deducts server-side and returns
  // _creditsCharged -- so exempting it here would let the call through the
  // pre-flight and still bill the user, which is worse than billing them
  // visibly. Covering it needs the API to honour an onboarding signal.
  const locallySettled = gates.filter((call) => !/provider: apolloProvider/.test(call));
  const missing = locallySettled.filter((call) => !/onboarding:/.test(call));
  assert.deepEqual(missing, [], 'a gate that does not forward the flag still bills onboarding');
});

test('the server-settled proxy is left billing, not silently exempted', () => {
  const at = server.indexOf("assertSivantsSpendAllowed({ provider: apolloProvider");
  assert.notEqual(at, -1, 'the credits-mode pre-flight must still exist');
  const call = server.slice(at, server.indexOf(');', at));
  assert.doesNotMatch(call, /onboarding:/,
    'exempting a pre-flight whose charge happens server-side hides the charge without removing it');
});

test('the google branch does not drop the flag while relabelling callType', () => {
  const at = server.indexOf("return callGeminiApiFn(model, geminiBody,");
  assert.notEqual(at, -1);
  const call = server.slice(at, server.indexOf('\n', at));
  assert.match(call, /\.\.\.options/, 'spreading options is what carries the flag through');
});

// Image generation is watched work the user asked for, and is the one expensive
// call they can repeat at will. It must keep costing credits.
test('image generation is left on its own metered path', () => {
  // Prose explains why images are excluded; only real code is being audited.
  const gateCode = gateFn.replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(gateCode, /image/i,
    'the spend gate must not learn about image calls here');
  const imageCalls = [...server.matchAll(/localServiceUrl\([^)]*generate[^)]*\)/g)];
  assert.ok(imageCalls.length >= 1, 'guided image generation still goes to Image Studio');
});

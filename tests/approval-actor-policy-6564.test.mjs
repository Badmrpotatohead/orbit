import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveApprovalPolicy, classifyApprovalSurface, isApprovalReceiptRepair,
  projectPermitsAutomatedApproval, AUTOMATED_APPROVAL_SETTING } from '../src/approval-actor-policy.js';
import { DISPATCH_WITHOUT_HUMAN_APPROVAL_SETTING } from '../src/dispatch-approval-authority.js';

test('the sole opt-in is the canonical dispatch setting', () => {
  assert.equal(AUTOMATED_APPROVAL_SETTING, DISPATCH_WITHOUT_HUMAN_APPROVAL_SETTING);
});
test('browser metadata, actor labels, tokens and CDP state cannot prove human approval', () => {
  for (const cdp of [false, true]) for (const headers of [{}, {
    origin: 'http://localhost:4853', 'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors', 'x-orbit-actor': 'operator', 'x-orbit-surface': 'dashboard',
    authorization: 'Bearer fixture', 'x-orbit-cdp': String(cdp),
  }, { 'sec-fetch-site': 'cross-site', 'x-orbit-surface': 'mobile' }]) {
    assert.equal(classifyApprovalSurface(headers).surface, 'automation');
    const decision = resolveApprovalPolicy({ headers, project: 'fixture', projectConfig: { settings: {} } });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, 'automated_approval_not_permitted');
  }
});
test('pre_approved and receipt absence never repair human authority', () => {
  for (const status of ['waiting', 'pending', 'queued', 'retrying', 'pending_approval']) {
    const args = { row: { status, pre_approved: 1 }, receiptCount: 0 };
    assert.equal(isApprovalReceiptRepair(args), false);
    assert.equal(resolveApprovalPolicy({ ...args, project: 'fixture', projectConfig: {} }).allowed, false);
  }
});
test('valid opt-in permits only policy automation and remains per-project', () => {
  for (const value of [true, 'true', 1, '1']) {
    const decision = resolveApprovalPolicy({ project: 'fixture', projectConfig: { settings: { dispatchWithoutHumanApproval: value } } });
    assert.equal(decision.allowed, true);
    assert.equal(decision.authority, 'auto_approved_by_policy');
    assert.equal(decision.surface, 'automation');
  }
  for (const value of [undefined, null, false, 'false', 0, {}]) {
    assert.equal(projectPermitsAutomatedApproval({ settings: { dispatchWithoutHumanApproval: value } }, 'fixture'), false);
  }
});

test('a capacity hold mints the approval receipt instead of dropping it', () => {
  // The bug that created the stuck rows: approve-all's capacity branch parked the
  // row as pending with pre_approved=1 and `continue`d, skipping the only call
  // that mints a receipt. Dispatch then rejected it forever with
  // approval-receipt-missing while the card showed it as approved.
  const source = readFileSync(join(process.cwd(), 'src', 'routes', 'queue.js'), 'utf8');
  const gateFn = source.slice(source.indexOf('function _gateApprovalOnDependencies'));
  const body = gateFn.slice(0, gateFn.indexOf('\n  }\n') + 4);
  const capacityBranch = body.slice(body.indexOf('const { slot } = probe;'));
  assert.match(body, /const persistHeldApproval = \(\) => \{[\s\S]*queueApprovePrompt\(/,
    'the held-approval helper must mint a durable approval receipt');
  assert.match(capacityBranch, /persistHeldApproval\(\)/,
    'the capacity branch must mint the approval receipt before parking the row');
  const mintAt = capacityBranch.indexOf('persistHeldApproval()');
  const parkAt = capacityBranch.indexOf('queueSetWaiting(');
  assert.ok(mintAt < parkAt,
    'the receipt must be minted before the row is parked, so a hold never loses it');
});

test('a dependency hold records authority and cascades it before parking the row', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'routes', 'queue.js'), 'utf8');
  const gateFn = source.slice(source.indexOf('function _gateApprovalOnDependencies'));
  const body = gateFn.slice(0, gateFn.indexOf('\n  }\n') + 4);
  const dependencyBranch = body.slice(
    body.indexOf("if (probe.kind === 'dependency')"),
    body.indexOf('if (probe.ok)'),
  );
  assert.match(dependencyBranch, /persistHeldApproval\(\)/,
    'dependency approval must mint durable authority before it becomes a wait');
  assert.match(body, /queuePreApproveWaitingDependencyChain\(/,
    'a held root approval must cascade through its waiting dependency chain');
  assert.ok(
    dependencyBranch.indexOf('persistHeldApproval()') < dependencyBranch.indexOf('queueSetWaiting('),
    'the receipt and cascade must land before the row is parked',
  );
  assert.match(body, /kind: 'approval_error'/,
    'a receipt write failure must fail the approval request instead of painting a false success');
});

test('every HTTP dispatch approval entry point consults the policy -- a new one cannot skip it', () => {
  // Wiring guard. The policy module is worthless if a second approve route
  // forgets it, which is exactly how the pattern finding on this board keeps
  // recurring: guards pointing at code paths production does not take.
  //
  // The routes share one helper rather than each calling resolveApprovalPolicy
  // directly, so this asserts BOTH halves of that arrangement: every approve
  // route body invokes the helper, and the helper is the thing that resolves
  // the policy. Either half alone can be satisfied by dead wiring.
  const source = readFileSync(join(process.cwd(), 'src', 'routes', 'queue.js'), 'utf8');

  const chunks = source.split(/app\.post\(/).slice(1);
  const approveRoutes = [];
  for (const chunk of chunks) {
    const path = (chunk.match(/^'([^']+)'/) || [])[1];
    if (!path || !/approve/.test(path)) continue;
    const policyGate = /gateApprovalActor\(req|gateApprovalSelection\(req/.test(chunk);
    const receiptConsumer = /resolveDispatchApproval\(row[\s\S]*?resolution\.authority !== 'human_approved'/.test(chunk);
    approveRoutes.push({ path, gated: policyGate || receiptConsumer });
  }

  assert.ok(approveRoutes.length >= 3,
    `expected the approve routes to be found, saw ${approveRoutes.map(r => r.path).join(', ')}`);

  const ungated = approveRoutes.filter(route => !route.gated).map(route => route.path);
  assert.deepEqual(ungated, [],
    `every approve route must validate policy or consume an existing native receipt before effects`);

  assert.match(source, /const gateApprovalActor = \(req[\s\S]*?resolveApprovalPolicy\(/,
    'gateApprovalActor must be the helper that resolves the approval policy');
  assert.match(source, /automated_approval_not_permitted|actorGate\.code/,
    'the refusal code must be reachable from the routes');
});

test('proof: an approve route that forgets the gate is detected', () => {
  // Keeps the guard above honest -- it must fail on the shape it claims to catch.
  const forgetful = `
    app.post('/queue/:project/:id/approve-someday', async (req, res) => {
      const result = queueApprovePrompt(Number(req.params.id), {});
      res.json({ ok: true });
    });
  `;
  const chunks = forgetful.split(/app\.post\(/).slice(1);
  const routes = chunks
    .map(chunk => ({
      path: (chunk.match(/^'([^']+)'/) || [])[1],
      gated: /gateApprovalActor\(req/.test(chunk),
    }))
    .filter(route => route.path && /approve/.test(route.path));
  assert.equal(routes.length, 1);
  assert.equal(routes[0].gated, false);
});

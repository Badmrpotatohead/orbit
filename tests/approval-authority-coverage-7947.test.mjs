import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, relative, dirname, resolve } from 'node:path';
import { parse } from 'acorn';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const filesUnder = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
  ? filesUnder(join(dir, entry.name)) : entry.name.endsWith('.js') ? [join(dir, entry.name)] : []);
const grants = new Set(['approveQueueRow', 'approvePrompt', 'approveAll', 'setWaitingPreApproval',
  'issueDelegatedChildReceipt', 'inheritQueueApproval', 'approveCoordinatorGate1', 'createSubtaskQueueEntry',
  'createFollowUpSubtask', 'enqueueRelayMovedPrompt', 'releaseFromWaiting', 'enqueueBuild', 'issueShipBuildReceipt', 'revokeApprovalGraph']);
const gates = new Set(['gateApprovalActor', 'gateApprovalSelection', 'gateCoordinatorAuthority',
  'validateCoordinatorApproval', 'resolveApprovalPolicy', 'resolveDispatchApproval', 'queueResolveDispatchApproval']);
const walk = (node, visit) => {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(child => walk(child, visit));
    else if (value?.type) walk(value, visit);
  }
};

// Walk executed bodies without treating returned/declared methods as calls.
const walkEffects = (node, visit, rootNode = true) => {
  if (!node || typeof node.type !== 'string') return;
  if (!rootNode && /Function/.test(node.type)) return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(child => walkEffects(child, visit, false));
    else if (value?.type) walkEffects(value, visit, false);
  }
};

// Import aliases and local helper reachability are resolved from the AST, not
// endpoint spelling. A new route named /innocent that calls a renamed wrapper
// around a granting writer is discovered without editing an endpoint list.
function inventory(source, filename, { exportedEffects = false, modules = new Map(), visiting = new Set(), fixtures = null, targetExport = null } = {}) {
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true });
  const aliases = new Map(), imports = new Map(), functions = new Map(), endpoints = [];
  walk(ast, node => {
    if (node.type === 'ImportDeclaration' && node.source.value.startsWith('.')) {
      for (const specifier of node.specifiers) if (specifier.imported) imports.set(specifier.local.name, { name: specifier.imported.name, path: resolve(dirname(resolve(root, filename)), node.source.value) });
    }
    if (node.type === 'ImportDeclaration' && /(?:queue|dispatch-approval-authority|approval-actor-policy)\.js$/.test(node.source.value)) {
      for (const specifier of node.specifiers) if (specifier.imported) aliases.set(specifier.local.name, specifier.imported.name);
    }
    if (node.type === 'FunctionDeclaration' && node.id) functions.set(node.id.name, node.body);
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
      && /FunctionExpression/.test(node.init?.type)) functions.set(node.id.name, node.init.body);
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression'
      && !targetExport && ['post', 'patch', 'put', 'delete'].includes(node.callee.property.name) && typeof node.arguments[0]?.value === 'string') {
      endpoints.push({ path: node.arguments[0].value, method: node.callee.property.name,
        nodes: node.arguments.slice(1).map(argument => argument.type === 'Identifier' ? functions.get(argument.name) || argument : argument) });
    }
  });
  if (exportedEffects) {
    for (const node of ast.body) {
      const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : null;
      if (declaration?.type === 'FunctionDeclaration' && (!targetExport || declaration.id.name === targetExport)) endpoints.push({
        path: declaration.id.name, method: 'export', nodes: [declaration.body],
      });
      if (declaration?.type === 'VariableDeclaration') for (const item of declaration.declarations) {
        if (item.id.type === 'Identifier' && item.init && (!targetExport || item.id.name === targetExport))
          endpoints.push({ path: item.id.name, method: 'export', nodes: [item.init] });
      }
    }
  }
  // Named handlers may be declared below registration.
  const importedEffects = local => {
    const imported = imports.get(local);
    if (!imported || grants.has(imported.name) || gates.has(imported.name)) return [];
    // These are the inspected canonical boundaries, not endpoint exemptions.
    // Their schema initialization/read helpers are not approval producers.
    if (['queue.js', 'config.js', 'dispatch-approval-authority.js'].some(name => imported.path === resolve(root, 'src', name))) return [];
    const key = imported.path + ':' + imported.name;
    if (visiting.has(key)) return [];
    const fixture = fixtures?.get(imported.path);
    if (fixture == null && !existsSync(imported.path)) return [];
    if (!modules.has(key)) {
      visiting.add(key);
      try { modules.set(key, inventory(fixture ?? readFileSync(imported.path, 'utf8'), imported.path,
        { exportedEffects: true, modules, visiting, fixtures, targetExport: imported.name })); }
      finally { visiting.delete(key); }
    }
    return modules.get(key).find(entry => entry.method === 'export' && entry.path === imported.name)?.effects || [];
  };
  const effects = (nodes, visited = new Set()) => {
    const found = new Set();
    for (const node of nodes) {
      if (node?.type === 'Identifier') importedEffects(node.name).forEach(effect => found.add(effect));
      walkEffects(node, child => {
      if (child.type === 'CallExpression') {
        const local = child.callee.type === 'Identifier' ? child.callee.name : child.callee.property?.name;
        const name = aliases.get(local) || local;
        importedEffects(local).forEach(effect => found.add(effect));
        effects(child.arguments.filter(arg => /Function/.test(arg.type)), visited).forEach(effect => found.add(effect));
        if (local === 'approveCampaignStep' || (local === 'approve' && child.callee.object?.property?.name === 'fixes')) {
          found.add('grant:security-fix');
          found.add('gate:canonical-security-consumer');
        }
        if (grants.has(name)) found.add(`grant:${name}`);
        // Consumers are registered by inspecting their actual owning authority,
        // with a separate test below guarding that implementation. They cannot
        // mint a new root receipt, unlike approvePrompt/approveQueueRow.
        if (name === 'releaseFromWaiting') found.add('gate:canonical-waiting-consumer');
        if (name === 'enqueueRelayMovedPrompt') found.add('gate:canonical-relay-consumer');
        if (gates.has(name)) found.add(`gate:${name}`);
        if (functions.has(local) && !visited.has(local)) {
          visited.add(local); effects([functions.get(local)], visited).forEach(effect => found.add(effect));
        }
      }
      if ((child.type === 'Literal' && typeof child.value === 'string') || child.type === 'TemplateElement') {
        const sql = child.value?.cooked ?? child.value;
        const assignments = typeof sql === 'string' ? sql.match(/UPDATE\s+prompts\s+SET\s+([\s\S]*?)(?:\bWHERE\b|$)/i)?.[1] : null;
        if (typeof sql === 'string' && (/INSERT\s+INTO\s+queue_approval_receipts/i.test(sql)
          || /\b(?:status\s*=\s*['"](?:pending|running|launching)['"]|pre_approved\s*=\s*1)/i.test(assignments || ''))) found.add('grant:raw-sql');
      }
      });
    }
    return found;
  };
  return endpoints.map(endpoint => {
    const nodes = endpoint.nodes.map(node => node?.type === 'Identifier' ? functions.get(node.name) || node : node);
    return { ...endpoint, filename, effects: [...effects(nodes)] };
  })
    .filter(endpoint => targetExport || endpoint.effects.some(effect => effect.startsWith('grant:')));
}

test('discovered authority-producing endpoints are registered with shared authority before effects', () => {
  const files = [...filesUnder(join(root, 'src/routes')), join(root, 'src/server.js'),
    ...readdirSync(join(root, 'src')).filter(name => /^mcp-.*\.js$/.test(name)).map(name => join(root, 'src', name)),
    ...filesUnder(join(root, 'src/mcp-tools')), ...filesUnder(join(root, 'src/apollo/bindings'))];
  const modules = new Map();
  const entries = files.flatMap(filename => inventory(readFileSync(filename, 'utf8'), relative(root, filename), {
    modules, exportedEffects: /(?:mcp-.*\.js|mcp-tools|apollo[\\/]bindings)/.test(filename),
  }));
  assert.ok(entries.length > 8, `authority census unexpectedly empty: ${JSON.stringify(entries)}`);
  const unregistered = entries.filter(entry => !entry.effects.some(effect => effect.startsWith('gate:')));
  assert.deepEqual(unregistered.map(({ filename, method, path, effects }) => ({ filename, method, path, effects })), [],
    'An authority-producing endpoint has no shared authority registration. Route discovery is independent of this list.');
});

test('coverage detects a new innocently named route, aliased grant, helper bypass and raw SQL effect', () => {
  for (const source of [
    `import { approvePrompt as innocuous } from '../queue.js'; app.post('/new-route', (req,res) => innocuous(1));`,
    `import { approveQueueRow as mutate } from '../dispatch-approval-authority.js'; function wrapper() { return mutate(db, {}); } app.post('/release', wrapper);`,
    `app.post('/sneaky', (req,res) => db.prepare("UPDATE prompts SET status = 'pending', pre_approved = 1 WHERE id = ?").run(1));`,
    `import { revokeApprovalGraph as remediate } from '../dispatch-approval-authority.js'; app.post('/new-remediation', (req,res) => remediate(db, req.body));`,
  ]) {
    const entries = inventory(source, 'injected-new-route.js');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].effects.some(effect => effect.startsWith('gate:')), false);
  }
  const tool = inventory(`import { approvePrompt as grant } from '../queue.js';
    export function newBinding() { return grant(1); }`, 'injected-tool.js', { exportedEffects: true });
  assert.equal(tool.length, 1); assert.equal(tool[0].effects.some(effect => effect.startsWith('gate:')), false);
  assert.equal(inventory(`app.post('/review', (req,res) => db.prepare("UPDATE prompts SET review_status = 'running' WHERE status = 'pending'").run());`, 'review-state.js').length, 0);
  const helperPath = resolve(root, 'injected/helper.js');
  const hidden = inventory(`import { opaque as wrapper } from './helper.js'; app.post('/new-helper-route', wrapper);`, 'injected/routes.js', {
    fixtures: new Map([[helperPath, `import { approvePrompt as grant } from '../src/queue.js'; export function opaque() { return grant(1); }`]]),
  });
  assert.equal(hidden.length, 1); assert.equal(hidden[0].effects.some(effect => effect.startsWith('gate:')), false);
  const guarded = inventory(`import { approvePrompt as grant } from '../queue.js';
    function decide() { return resolveApprovalPolicy({}); }
    app.post('/arbitrary-name', (req,res) => { if (!decide().allowed) return; grant(1); });`, 'guarded.js');
  assert.equal(guarded[0].effects.some(effect => effect.startsWith('gate:')), true);
});

test('selected-graph revocation has one main-owned capability consumer and no affirmative IPC result', () => {
  const authority = readFileSync(join(root, 'src/dispatch-approval-authority.js'), 'utf8');
  const native = readFileSync(join(root, 'src/native-approval-authority.js'), 'utf8');
  const controller = readFileSync(join(root, 'electron/native-approval-confirmation.js'), 'utf8');
  const main = readFileSync(join(root, 'electron/main.js'), 'utf8');
  const revoker = authority.slice(authority.indexOf('export function revokeApprovalGraph('), authority.indexOf('export function revokeQueueApproval('));
  assert.match(revoker, /nativeCapabilityContext\(nativeCapability/);
  assert.match(revoker, /!db.inTransaction/); assert.match(revoker, /current.digest !== preview.digest/);
  assert.ok(revoker.indexOf('current.digest !== preview.digest') < revoker.indexOf('insertReceipt('));
  assert.match(native, /revokeApprovalGraph\(db, \{ preview: subject, nativeCapability: capability \}\)/);
  assert.match(native, /\.immediate\(\)/); assert.match(controller, /previewDigest/);
  assert.match(controller, /\.then\(result => result \|\| NATIVE_APPROVAL_REFRESH\)/);
  assert.match(controller, /return \{ refresh: true, launched: true, queueRowId: request\.rowIds\[0\] \}/);
  assert.match(main, /bootCdpState: _nativeApprovalBootCdpState/);
});

test('canonical grant and settings writers cover every imported caller and arbitrary policy write', () => {
  const queue = readFileSync(join(root, 'src/queue.js'), 'utf8');
  const authority = readFileSync(join(root, 'src/dispatch-approval-authority.js'), 'utf8');
  const config = readFileSync(join(root, 'src/config.js'), 'utf8');
  assert.match(authority, /nativeCapabilityContext\(nativeCapability/);
  assert.match(authority, /auto_approved_by_policy/);
  assert.match(queue, /validateFinalLaunchAuthority/);
  const consumer = queue.slice(queue.indexOf('export function releaseFromWaiting('), queue.indexOf('export function getWaiting('));
  assert.match(consumer, /resolveDispatchApproval\(beforeRow/);
  assert.match(consumer, /if \(!approved\) return false/);
  assert.match(consumer, /\.immediate\(\)/);
  const relay = queue.slice(queue.indexOf('export function enqueueRelayMovedPrompt('), queue.indexOf('export function enqueueRelayMovedPrompt(') + 15000);
  assert.ok(relay.indexOf('relayMoveApprovalContext(') >= 0 && relay.indexOf('relayMoveApprovalContext(') < relay.indexOf('INSERT INTO prompts'));
  assert.match(relay, /humanMove \? 'relay_move' : 'policy_claim'/);
  assert.match(relay, /auto_approved_by_policy/);
  const security = readFileSync(join(root, 'src/security/fixes.js'), 'utf8');
  const fixApprove = security.slice(security.indexOf('async function approve('), security.indexOf('async function get('));
  assert.match(fixApprove, /resolveNativeSecurityFixAuthority\(queueDb, fix\)/);
  assert.doesNotMatch(fixApprove, /queueFix\(|approveQueueRow\(/);
  const campaigns = readFileSync(join(root, 'src/security/service.js'), 'utf8');
  const campaignApprove = campaigns.slice(campaigns.indexOf('async function approveCampaignStep('), campaigns.indexOf('async function verifyCampaignStep('));
  // The authority gate must run before ANY campaignStep call, awaited or returned.
  const authorityAt = campaignApprove.indexOf('resolveNativeSecurityFixAuthority(');
  const firstStepCall = campaignApprove.search(/\bcampaignStep\(/);
  assert.ok(authorityAt >= 0, 'campaign approval must resolve native fix authority');
  assert.ok(firstStepCall >= 0, 'campaign approval must still reach campaignStep');
  assert.ok(authorityAt < firstStepCall);
  assert.match(config, /dispatch_auto_approval_human_authorization_required/);
  // The producer census grows with source imports, including CLI/relay/Apollo,
  // rather than silently restricting coverage to the current REST endpoints.
  const callers = filesUnder(join(root, 'src')).filter(path => {
    const source = readFileSync(path, 'utf8');
    return /import\s+[\s\S]{0,800}?(?:approvePrompt|approveQueueRow|saveConfig|mutateConfig|patchProject)[\s\S]{0,800}?from\s+['"][^'"]+(?:queue|config|dispatch-approval-authority)\.js['"]/.test(source);
  });
  for (const required of ['src/mcp-server.js', 'src/relay-client.js', 'src/apollo/bindings/queue.js', 'src/routes/settings.js']) {
    assert.ok(callers.some(path => relative(root, path).replaceAll('\\', '/') === required), `${required} must be covered by the canonical writer census`);
  }
});

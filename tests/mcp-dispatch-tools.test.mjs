import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DISPATCH_TOOL_DEFINITIONS,
  DISPATCH_TOOL_NAMES,
  createDispatchToolCategory,
} from '../src/mcp-tools/dispatch.js';
import { createMcpToolRegistry } from '../src/mcp-tools/registry.js';
import { appstoreBuilds, appstoreStatus } from '../src/appstore.js';
import { mountReleaseRoutes } from '../src/routes/release.js';
import express from 'express';

const parse = (res) => JSON.parse(res.content[0].text);

function fakeDispatch(overrides = {}) {
  const calls = [];
  return {
    calls,
    async listNodes(params) {
      calls.push({ fn: 'listNodes', params });
      return {
        nodes: [
          { nodeId: 'mac-node-1', label: 'Chriss-Mac-mini', platform: 'darwin', online: true },
        ],
        onlineMacCount: 1,
        ...(params.project ? { project: params.project, capabilities: { 'mac-node-1': { online: true, iosShipConfigured: true } } } : {}),
      };
    },
    async startMobileBuild(params) {
      calls.push({ fn: 'startMobileBuild', params });
      return {
        ok: true,
        buildId: 'bld-ios-1',
        targetNodeId: params.nodeId || 'mac-node-1',
        action: params.action,
        status: 'preparing',
      };
    },
    async startRemoteBuild(params) {
      calls.push({ fn: 'startRemoteBuild', params });
      return {
        ok: true,
        buildId: 'bld-rem-1',
        targetNodeId: params.nodeId,
        target: params.target,
        status: 'preparing',
      };
    },
    async getBuildStatus(params) {
      calls.push({ fn: 'getBuildStatus', params });
      return {
        ok: true,
        targetNodeId: params.nodeId || 'mac-node-1',
        build: { id: params.buildId || 'bld-ios-1', status: 'running' },
        tail: '[fastlane] archiving...',
      };
    },
    async cancelBuild(params) {
      calls.push({ fn: 'cancelBuild', params });
      return {
        ok: true,
        targetNodeId: params.nodeId || 'mac-node-1',
        buildId: params.buildId,
        status: 'cancelled',
      };
    },
    ...overrides,
  };
}

test('dispatch tool definitions match registered tool names', () => {
  assert.deepEqual(
    DISPATCH_TOOL_DEFINITIONS.map((d) => d.name),
    [...DISPATCH_TOOL_NAMES],
  );
  const registry = createMcpToolRegistry([createDispatchToolCategory({ dispatch: fakeDispatch() })]);
  for (const name of DISPATCH_TOOL_NAMES) {
    assert.equal(registry.has(name), true);
    assert.equal(registry.categoryFor(name), 'dispatch');
  }
});

test('orbit_dispatch_nodes lists remote nodes and optional project capability', async () => {
  const api = fakeDispatch();
  const category = createDispatchToolCategory({ dispatch: api });
  const res = await category.execute('orbit_dispatch_nodes', { project: 'hereforit' });
  assert.equal(res.isError, undefined);
  const body = parse(res);
  assert.equal(body.ok, true);
  assert.equal(body.onlineMacCount, 1);
  assert.equal(body.capabilities['mac-node-1'].iosShipConfigured, true);
});

test('orbit_dispatch_mobile_build validates inputs and dispatches ios-ship for operator sessions', async () => {
  const api = fakeDispatch();
  const category = createDispatchToolCategory({ dispatch: api });

  const badAction = await category.execute('orbit_dispatch_mobile_build', { project: 'hereforit', action: 'android' });
  assert.equal(badAction.isError, true);
  assert.equal(parse(badAction).code, 'invalid_action');

  const ok = await category.execute(
    'orbit_dispatch_mobile_build',
    { project: 'hereforit', action: 'ios-ship', version: '1.2.79', build_number: 55 },
    { options: { authorization: { authority: 'operator' } } },
  );
  assert.equal(ok.isError, undefined);
  assert.equal(parse(ok).buildId, 'bld-ios-1');
  assert.deepEqual(api.calls[0].params, {
    project: 'hereforit',
    action: 'ios-ship',
    nodeId: null,
    version: '1.2.79',
    buildNumber: 55,
  });
});

test('operator-only guard blocks project-scoped agents from starting or cancelling dispatch builds', async () => {
  const api = fakeDispatch();
  const category = createDispatchToolCategory({ dispatch: api });
  const agentContext = { options: { authorization: { authority: 'project-agent', requestedProject: 'hereforit' } } };

  for (const [tool, args] of [
    ['orbit_dispatch_mobile_build', { project: 'hereforit', action: 'ios-ship' }],
    ['orbit_dispatch_remote_build', { project: 'hereforit', node_id: 'mac-node-1', target: 'mac' }],
    ['orbit_dispatch_cancel', { build_id: 'bld-ios-1' }],
  ]) {
    const res = await category.execute(tool, args, agentContext);
    assert.equal(res.isError, true);
    assert.equal(parse(res).code, 'operator_required');
  }
  assert.equal(api.calls.length, 0);

  // Read-only status and node discovery remain allowed.
  const nodesRes = await category.execute('orbit_dispatch_nodes', {}, agentContext);
  assert.equal(nodesRes.isError, undefined);
  const statusRes = await category.execute('orbit_dispatch_status', { project: 'hereforit', build_id: 'bld-ios-1' }, agentContext);
  assert.equal(statusRes.isError, undefined);
});

test('orbit_dispatch_status clamps tail_lines and orbit_dispatch_cancel forwards build_id', async () => {
  const api = fakeDispatch();
  const category = createDispatchToolCategory({ dispatch: api });

  const missing = await category.execute('orbit_dispatch_status', {});
  assert.equal(missing.isError, true);

  const status = await category.execute('orbit_dispatch_status', {
    project: 'hereforit',
    build_id: 'bld-ios-1',
    tail_lines: 999,
  });
  assert.equal(status.isError, undefined);
  assert.equal(api.calls[0].params.tailLines, 200);

  const cancelled = await category.execute('orbit_dispatch_cancel', { build_id: 'bld-ios-1' });
  assert.equal(cancelled.isError, undefined);
  assert.equal(parse(cancelled).status, 'cancelled');
});

test('returns dispatch_unavailable when dispatch bridge is not wired', async () => {
  const category = createDispatchToolCategory({ dispatch: null });
  const res = await category.execute('orbit_dispatch_nodes', {});
  assert.equal(res.isError, true);
  assert.equal(parse(res).code, 'dispatch_unavailable');
});

test('appstoreStatus and appstoreBuilds recognize mobile.ios.apple_app_id before throwing NOT_CONFIGURED', async () => {
  await assert.rejects(
    () => appstoreStatus({}),
    (err) => err?.code === 'NOT_CONFIGURED',
  );
  // With mobile.ios.apple_app_id present, it passes the apple_app_id check and proceeds to credential lookup.
  await assert.rejects(
    () => appstoreStatus({ mobile: { ios: { apple_app_id: '6760708999' } } }),
    (err) => err?.message !== 'apple_app_id not set in project config.',
  );
  await assert.rejects(
    () => appstoreBuilds({ appleAppId: '6760708999' }),
    (err) => err?.message !== 'apple_app_id not set in project config.',
  );
});

test('mountReleaseRoutes returns a live dispatch bridge with all 5 methods wired to createDispatchToolCategory', async () => {
  const app = express();
  const dispatch = mountReleaseRoutes({
    app,
    config: { projects: {} },
    requireLocalhost: (_req, _res, next) => next(),
    getConfig: () => ({ projects: {} }),
    getLocalNodeName: () => 'test-node',
    log: () => {},
  });

  assert.equal(typeof dispatch.listNodes, 'function');
  assert.equal(typeof dispatch.startMobileBuild, 'function');
  assert.equal(typeof dispatch.startRemoteBuild, 'function');
  assert.equal(typeof dispatch.getBuildStatus, 'function');
  assert.equal(typeof dispatch.cancelBuild, 'function');

  const category = createDispatchToolCategory({ dispatch });
  const nodesRes = await category.execute('orbit_dispatch_nodes', {});
  assert.equal(nodesRes.isError, undefined);
  const body = parse(nodesRes);
  assert.equal(body.ok, true);
  assert.equal(Array.isArray(body.nodes), true);
  assert.equal(typeof body.onlineMacCount, 'number');

  // With no Mac connected in an isolated test process, mobile build fails cleanly with no_mac_online.
  const noMacRes = await category.execute('orbit_dispatch_mobile_build', {
    project: 'hereforit',
    action: 'ios-ship',
  });
  assert.equal(noMacRes.isError, true);
  assert.equal(parse(noMacRes).code, 'no_mac_online');
});

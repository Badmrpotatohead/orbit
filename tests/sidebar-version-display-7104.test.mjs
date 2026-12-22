import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import { JSDOM } from "jsdom";

const dashboardPath = new URL("../src/dashboard.html", import.meta.url);

async function dashboardSource() {
  return readFile(dashboardPath, "utf8");
}

function sourceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, "could not isolate " + startMarker);
  return source.slice(start, end);
}

test("#7104: sidebar displays the release version and shows a newer published release beside it", async () => {
  const source = await dashboardSource();
  const dom = new JSDOM('<div><span id="sidebar-version"></span><span id="dev-launch-stale-tree-chip">0 behind origin</span></div>');

  const helpers = sourceBetween(source, "function _sidebarCheckoutIndicatorView", "function _nodeSyncStatusView");
  const sidebarVersionSlice = sourceBetween(
    source,
    "const _verEl = document.getElementById('sidebar-version');",
    "// (icon strip removed"
  );

  const context = vm.createContext({
    document: dom.window.document,
    _localNodeSyncStatus: null,
    state: {
      version: "2.7091",
      releaseVersion: "2.163.84",
      versionAvailable: "2.163.85",
      versionAvailability: { state: "behind", available: "2.163.85" },
    },
    _versionAvailabilityView: (running, available, availState) => ({
      version: available || running,
      title: "A newer version is available",
    }),
  });

  vm.runInContext(helpers + "\nfunction renderSidebarVersion() {\n" + sidebarVersionSlice + "\n}\nglobalThis.render = renderSidebarVersion;", context);
  context.render();

  const verEl = dom.window.document.getElementById("sidebar-version");
  const badgeEl = dom.window.document.getElementById("sidebar-version-badge");
  const chipEl = dom.window.document.getElementById("dev-launch-stale-tree-chip");

  assert.equal(verEl.textContent, "v2.163.84");
  assert.match(verEl.title, /Internal build: 2\.7091/);
  assert.equal(verEl.style.color, "");

  assert.ok(badgeEl, "badge should exist when behind");
  assert.equal(badgeEl.textContent, "v2.163.85");
  assert.equal(badgeEl.style.color, "inherit");

  assert.equal(chipEl, null, "dev-launch-stale-tree-chip must be removed");
});

test("#7104: sidebar keeps a newer internal build out of the release badge", async () => {
  const source = await dashboardSource();
  const dom = new JSDOM('<div><span id="sidebar-version"></span><span id="sidebar-version-badge">v2.7095</span></div>');

  const helpers = sourceBetween(source, "function _sidebarCheckoutIndicatorView", "function _nodeSyncStatusView");
  const sidebarVersionSlice = sourceBetween(
    source,
    "const _verEl = document.getElementById('sidebar-version');",
    "// (icon strip removed"
  );

  const context = vm.createContext({
    document: dom.window.document,
    _localNodeSyncStatus: null,
    state: {
      version: "2.7095",
      releaseVersion: "2.163.84",
      versionAvailable: "2.7100",
      versionAvailability: { state: "behind", available: "2.7100" },
    },
    _versionAvailabilityView: (running, available, availState) => ({
      version: running,
      title: "Orbit v2.7095 (up to date)",
    }),
  });

  vm.runInContext(helpers + "\nfunction renderSidebarVersion() {\n" + sidebarVersionSlice + "\n}\nglobalThis.render = renderSidebarVersion;", context);
  context.render();

  const verEl = dom.window.document.getElementById("sidebar-version");
  const badgeEl = dom.window.document.getElementById("sidebar-version-badge");

  assert.equal(verEl.textContent, "v2.163.84");
  assert.equal(verEl.style.color, "");
  assert.equal(badgeEl, null, "internal build availability belongs in the tooltip");
});

test("#7104: _renderSidebarCheckoutIndicator does not color the version or remove badge", async () => {
  const source = await dashboardSource();
  const dom = new JSDOM('<div><span id="sidebar-version">v2.7091</span><span id="sidebar-version-badge">v2.7095</span></div>');

  const helpers = sourceBetween(source, "function _sidebarCheckoutIndicatorView", "function _nodeSyncStatusView");
  const context = vm.createContext({
    document: dom.window.document,
    _localNodeSyncStatus: {
      state: "pulled_not_restarted",
      currentHeadShort: "abcdef0123456789",
      processHeadShort: "0123456789abcdef",
      canonicalBranch: "master",
      behind: 3,
    },
  });

  vm.runInContext(helpers + "\nglobalThis.render = _renderSidebarCheckoutIndicator;", context);
  context.render();

  const verEl = dom.window.document.getElementById("sidebar-version");
  const badgeEl = dom.window.document.getElementById("sidebar-version-badge");

  assert.equal(verEl.style.color, "", "version must have no color override");
  assert.equal(verEl.style.fontWeight, "");
  assert.equal(verEl.style.letterSpacing, "");
  assert.ok(badgeEl, "badge must not be removed by checkout indicator");
  assert.equal(badgeEl.textContent, "v2.7095");
});

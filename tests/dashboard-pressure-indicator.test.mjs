import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const settings = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');

test('#8377 pressure settings name unmapped retention tables in both themes and clear after recovery', () => {
  const start = dashboard.indexOf('function systemPressureSettingsRender()');
  const source = dashboard.slice(start, dashboard.indexOf('function machinePressureIndicatorEnabled()', start));
  for (const theme of ['light', 'dark']) {
    const storageText = { textContent: '' };
    const context = {
      document: { documentElement: { dataset: { theme } }, getElementById: id => id === 'system-pressure-settings-queue-storage' ? storageText : null },
      _systemPressure: { queueStorage: { status: 'degraded', unmappedTables: ['lazy_unmapped'], bytes: 1048576 } },
    };
    runInNewContext(`${source}; systemPressureSettingsRender();`, context);
    assert.match(storageText.textContent, /retention degraded.*missing policy: lazy_unmapped/);
    context._systemPressure.queueStorage = { status: 'ok', unmappedTables: [], bytes: 1048576 };
    runInNewContext('systemPressureSettingsRender();', context);
    assert.doesNotMatch(storageText.textContent, /degraded|missing policy/);
  }
});

test('pressure indicator defaults off while settings detail polling stays live', () => {
  assert.match(dashboard, /systemPressureIndicator: false/);
  assert.match(dashboard, /function systemPressureIndicatorEnabled\(\) \{\s*return window\.state\?\.settings\?\.systemPressureIndicator === true;/);
  assert.match(dashboard, /id="system-pressure-widget"[\s\S]*?style="display:none"/);
  assert.match(dashboard, /function systemPressureSync\(\)[\s\S]*root\.style\.display = enabled \? '' : 'none'[\s\S]*systemPressureRefresh\(\)[\s\S]*_systemPressureTimer = setInterval/);
  assert.match(dashboard, /Detail panel ALWAYS renders, independent of the widget toggle\.[\s\S]*systemPressureSettingsRender\(\)/);
  assert.equal(dashboard.includes('confirmPressureBeforeApproval'), false, 'pressure must not insert an approval gate');
});

test('pressure indicator is a paintable ten-segment vertical bar above the quota glance', () => {
  const quotaAt = dashboard.indexOf('id="sidebar-quota-widget"');
  const pressureAt = dashboard.indexOf('id="system-pressure-widget"');
  const quotaButtonAt = dashboard.indexOf('class="sqw-open-btn"', pressureAt);
  assert.ok(quotaAt >= 0 && pressureAt > quotaAt && pressureAt < quotaButtonAt, 'pressure bar must be inside the quota container and above its glance');
  const widgetMarkup = dashboard.slice(pressureAt, quotaButtonAt);
  assert.equal((widgetMarkup.match(/class="system-pressure-segment /g) || []).length, 10);
  assert.match(dashboard, /#right-icon-strip\{[^}]*z-index:9603[^}]*overflow:visible/);
  // Gauge was deliberately doubled (52->100px shell, 42->84px segment column) so
  // the 10 steps are legible at a glance; these lock the intended size, not the old one.
  assert.match(dashboard, /#right-icon-strip \.system-pressure-widget\{[^}]*width:28px[^}]*height:100px[^}]*overflow:visible/);
  assert.match(dashboard, /system-pressure-segments\{[^}]*width:18px[^}]*height:84px[^}]*flex-direction:column/);
  assert.match(dashboard, /system-pressure-segment\{[^}]*width:100%/);
  assert.match(dashboard, /const filledSegments = Math\.round\(score \/ 10\)[\s\S]*Number\(segment\.dataset\.step\) <= filledSegments/);
  assert.doesNotMatch(widgetMarkup, /Checking system pressure|system-pressure-detail|system-pressure-value|%/);
});

test('clicking the pressure bar deep-links to its detailed developer settings section', () => {
  assert.match(dashboard, /onclick="openSystemPressureSettings\(\)"/);
  assert.match(dashboard, /async function openSystemPressureSettings\(\) \{\s*await openSettings\('developer'\)[\s\S]*system-pressure-settings[\s\S]*scrollIntoView/);
  assert.match(settings, /id="system-pressure-settings-heap"/);
  assert.match(settings, /id="system-pressure-settings-loop"/);
  assert.match(settings, /id="system-pressure-settings-offenders-label"/);
  assert.match(settings, /id="system-pressure-settings-offenders"/);
  assert.match(settings, /id="system-pressure-settings-backlog"/);
  assert.match(settings, /id="system-pressure-settings-history"/);
  assert.match(dashboard, /const offenders = Array\.isArray\(eventLoop\.topOffenders\) \? eventLoop\.topOffenders\.slice\(0, 3\) : \[\]/);
  assert.match(dashboard, /offendersValue\.textContent = text/);
});

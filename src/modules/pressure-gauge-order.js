// Shared pressure-gauge order for the quota rail and Developer settings.
(function (global) {
  'use strict';

  const definitions = Object.freeze([
    Object.freeze({
      key: 'system',
      label: 'Orbit',
      railId: 'system-pressure-widget',
      settingsPrefix: 'system-pressure-settings',
    }),
    Object.freeze({
      key: 'machine',
      label: 'host',
      railId: 'machine-pressure-widget',
      settingsPrefix: 'machine-pressure-settings',
    }),
    // PerfWidget machine health; it has no settings panel here (its toggle is Machine health).
    Object.freeze({
      key: 'pc',
      label: 'PC',
      railId: 'pc-pressure-widget',
      settingsPrefix: null,
    }),
  ]);

  const order = Object.freeze(definitions.map(({ key }) => key));
  const orderIndex = new Map(order.map((key, index) => [key, index]));

  function pressureGaugeOrder() {
    return order.slice();
  }

  function pressureGaugeSort(entries) {
    return entries.slice().sort((left, right) => {
      const leftIndex = orderIndex.get(left?.key) ?? Number.MAX_SAFE_INTEGER;
      const rightIndex = orderIndex.get(right?.key) ?? Number.MAX_SAFE_INTEGER;
      return leftIndex - rightIndex;
    });
  }

  function pressureGaugePairInit(root) {
    if (!root) return;
    const childrenByKey = new Map(
      Array.from(root.children)
        .map((child) => [child.dataset.pressureGaugeKey, child])
        .filter(([key]) => key),
    );
    for (const key of order) {
      const child = childrenByKey.get(key);
      if (child) root.appendChild(child);
    }
    const labels = definitions.map(({ label }) => label);
    root.setAttribute('aria-label', `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]} pressure gauges`);
  }

  global.ORBIT_PRESSURE_GAUGE_DEFINITIONS = definitions;
  global.orbitPressureGaugeOrder = pressureGaugeOrder;
  global.orbitPressureGaugeSort = pressureGaugeSort;
  global.orbitPressureGaugePairInit = pressureGaugePairInit;

  if (global.document) {
    pressureGaugePairInit(global.document.querySelector('.pressure-gauge-pair'));
  }
})(window);

// Bounded read aggregation for Developer Tools; the node supplies every cost
// metric through api-usage-summary.js. This module never calculates charges.
(function installApiUsageNodes(global) {
  const MAX_PAGES = 8;
  const metricKeys = ['calls', 'prompt_tokens', 'completion_tokens', 'total_tokens',
    'estimated_cost_usd', 'actual_cost_usd', 'actual_cost_calls', 'imputed_usd',
    'peak_cost_usd', 'offpeak_cost_usd', 'peak_calls', 'deepseek_calls', 'off_allowlist_sivants_billed'];
  const empty = () => Object.fromEntries(metricKeys.map(key => [key, 0]));
  function add(target, metrics) {
    for (const key of metricKeys) target[key] += Number(metrics[key]) || 0;
  }
  function aggregate(contributions, { since, until, prevSince, days, provider }) {
    const totals = empty(), types = new Map(), providers = new Map(), daily = new Map(), seen = new Set();
    let previous = 0;
    for (let instant = since; instant < until; instant += 86400000) {
      const date = new Date(instant).toISOString().slice(0, 10);
      daily.set(date, { date, ...empty() });
    }
    // Include the UTC date containing the final partial day.
    const finalDate = new Date(until - 1).toISOString().slice(0, 10);
    daily.set(finalDate, daily.get(finalDate) || { date: finalDate, ...empty() });
    const nodes = [];
    for (const contribution of contributions) {
      const { nodeId, nodeLabel, pages = [], status = 'available' } = contribution;
      let excluded = 0, accepted = 0;
      for (const page of pages) {
        excluded += page.excluded || 0;
        for (const record of page.records || []) {
          // IDs are scoped to the authenticated ledger, never to a label, task
          // number or content hash. Repeated pages/relay observations dedup here.
          const key = JSON.stringify([nodeId, record.id]);
          if (!Number.isSafeInteger(record.id) || record.id < 1 || seen.has(key)) continue;
          if (provider !== 'all' && record.provider !== provider) continue;
          if (record.ts < prevSince || record.ts >= until) continue;
          seen.add(key);
          if (record.ts < since) { previous += Number(record.metrics.estimated_cost_usd) || 0; continue; }
          accepted += 1;
          add(totals, record.metrics);
          const typeKey = JSON.stringify([record.call_type, record.billing_source]);
          const type = types.get(typeKey) || { call_type: record.call_type,
            ...(['subscription', 'local'].includes(record.billing_source) ? { billing_source: record.billing_source } : {}), ...empty() };
          add(type, record.metrics); types.set(typeKey, type);
          const providerRow = providers.get(record.provider) || { provider: record.provider, ...empty() };
          add(providerRow, record.metrics); providers.set(record.provider, providerRow);
          const date = new Date(record.ts).toISOString().slice(0, 10);
          const day = daily.get(date) || { date, ...empty() };
          add(day, record.metrics); daily.set(date, day);
        }
      }
      nodes.push({ nodeId, nodeLabel, status, calls: accepted, excluded });
    }
    const sorted = map => [...map.values()].sort((a, b) => b.estimated_cost_usd - a.estimated_cost_usd);
    const coverageComplete = contributions.rosterComplete === true && nodes.every(node => node.status === 'available' && node.excluded === 0);
    return { ok: true, scope: 'all', provider, days, totals,
      by_call_type: sorted(types), byProvider: sorted(providers),
      daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
      delta: { previous_estimated_cost_usd: previous,
        estimated_cost_delta_percent: previous > 0 ? (totals.estimated_cost_usd - previous) / previous * 100 : totals.estimated_cost_usd > 0 ? 100 : 0 },
      coverage: { complete: coverageComplete, nodes,
        rosterComplete: contributions.rosterComplete === true,
        note: 'Native ledger records only. Session/task-linked observations lack persisted event origin and are excluded; their exact totals remain available in Local. Mirrored history imported into a different ledger cannot be identified safely.' } };
  }
  async function load({ days, range, provider, until, fetchRoster, requestPage, isCurrent = () => true }) {
    const duration = range === '1h' ? 3600000 : days * 86400000;
    const bounds = { since: until - duration, prevSince: until - 2 * duration, until, days, provider };
    const roster = await fetchRoster();
    if (!roster?.ok || !Array.isArray(roster.nodes)) throw new Error('Account node inventory is unavailable.');
    const contributions = [];
    // Relay roster is account-scoped but is not an authoritative offline
    // account inventory. Never claim nodes absent from that roster are covered.
    contributions.rosterComplete = false;
    const nodes = new Map();
    for (const node of roster.nodes) {
      const nodeId = node.stableNodeId || node.localNodeId || node.nodeId || node.node_id;
      if (nodeId) nodes.set(nodeId, { ...node, nodeId });
    }
    // Sequential node/page reads bound concurrent worker/relay pressure.
    for (const node of nodes.values()) {
      if (!isCurrent()) throw new Error('Usage scope changed.');
      const contribution = { nodeId: node.nodeId, nodeLabel: node.nodeLabel || node.nodeName || 'Node', pages: [], status: 'available' };
      contributions.push(contribution);
      if (node.online === false) { contribution.status = 'offline'; continue; }
      if (node.syncState?.stale === true || node.nodeSyncStatus?.stale === true) {
        contribution.status = 'stale'; continue;
      }
      try {
        let after = 0;
        for (let index = 0; index < MAX_PAGES; index += 1) {
          const page = await requestPage(node, { days, range, provider, until, after });
          if (!isCurrent()) throw new Error('Usage scope changed.');
          if (!page?.ok || page.provenance !== 'native-ledger-v1'
            || page.period?.until !== until || page.period?.since !== bounds.since
            || page.period?.prevSince !== bounds.prevSince || page.provider !== provider) {
            throw new Error('Node usage coverage is unavailable.');
          }
          contribution.pages.push(page);
          if (!page.more) break;
          if (!Number.isSafeInteger(page.next) || page.next <= after) throw new Error('Invalid usage cursor.');
          after = page.next;
          if (index === MAX_PAGES - 1) contribution.status = 'limited';
        }
      } catch (error) {
        // Retain already-read native records and visibly report partial coverage.
        contribution.status = contribution.pages.length ? 'partial' : 'unavailable';
      }
    }
    if (!isCurrent()) throw new Error('Usage scope changed.');
    return aggregate(contributions, bounds);
  }
  global.OrbitApiUsageNodes = Object.freeze({ load, aggregate });
}(typeof window !== 'undefined' ? window : globalThis));

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { completionListEntry } from '../src/completion-list-response.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

function sourceFunction(source, name, nextMarker) {
  const asyncStart = source.indexOf(`async function ${name}`);
  const start = asyncStart !== -1 ? asyncStart : source.indexOf(`function ${name}`);
  const end = source.indexOf(nextMarker, start);
  assert.notEqual(start, -1, `${name} must exist`);
  assert.notEqual(end, -1, `${name} end marker must exist`);
  return Function(`${source.slice(start, end)}; return ${name};`)();
}

function projectionViewEntriesFunction(overrides = {}) {
  const start = serverSource.indexOf('async function _projectionViewEntriesFromPayload');
  const end = serverSource.indexOf('\n  // Back-compat wrapper:', start);
  assert.notEqual(start, -1, 'projection view function must exist');
  assert.notEqual(end, -1, 'projection view function end marker must exist');
  const factory = Function(
    'join',
    'getCompletionArchiveNotesMapAsync',
    'getCompletionArchivePath',
    'resolveCompletionSummary',
    'isBoilerplateNotes',
    'toViewEntry',
    '_filterSuppressedCompletionEntries',
    '_filterDismissedCompletionEntries',
    `${serverSource.slice(start, end)}; return _projectionViewEntriesFromPayload;`,
  );
  return factory(
    overrides.join || ((...parts) => parts.join('/')),
    overrides.getCompletionArchiveNotesMapAsync || (async () => new Map()),
    overrides.getCompletionArchivePath || (() => 'COMPLETION_LOG.archive.md'),
    overrides.resolveCompletionSummary || (({ entry }) => entry.notes),
    overrides.isBoilerplateNotes || (() => false),
    overrides.toViewEntry || ((entry) => ({ ...entry, number: String(entry.number).replace(/^#/, '').trim().toLowerCase() })),
    overrides._filterSuppressedCompletionEntries || ((_slug, entries) => entries),
    overrides._filterDismissedCompletionEntries || ((_slug, entries) => entries),
  );
}

const safeFetchForTest = sourceFunction(dashboard, 'safeFetch', 'var _pwSidebarBadgeRenderDepth');
const completionListFailureForTest = sourceFunction(dashboard, '_completionListFailure', 'function _pdRetryDetachedTab');

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    port,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('#5935 list projection retains collapsed consumers and removes expanded evidence', () => {
  const full = {
    number: '5935',
    description: 'Payload trim',
    treeDebt: {
      detected: 2,
      truncated: true,
      treeDebtStatus: 'observed',
      artifact: 'tree-debt.json',
      entries: [{ path: 'src/a.js' }, { path: 'src/b.js' }],
    },
    terminalReason: {
      state: 'COMMITTED_LOCAL_UNPUSHED',
      headline: 'Committed locally',
      provisional: false,
      noCommit: false,
      claimIntegrity: 'mismatch',
      claimedNotModified: ['README.md'],
      resolvedForCommit: 'abc1234',
      sessionDiagnostics: { headline: 'detail only' },
      evidence: {
        canonicalVerdict: { terminalState: 'SHIPPED', publishState: 'PUSHED' },
        commit: 'abc1234',
        shortHash: 'abc1234',
        upstreamRef: 'origin/main',
        fileCount: 1,
        previousReason: { state: 'FAILED' },
        publish: { remote: 'origin' },
        sessionDiagnostics: { headline: 'duplicate detail only' },
      },
    },
    checks: {
      semantic_diff: {
        source: 'semantic_diff', status: 'findings', outcome: 'flagged',
        findingCount: 1, severity: 'high', summary: 'One finding',
        createdAt: 'detail-only',
      },
      presence_check: {
        source: 'presence_check', status: 'clean', outcome: 'clean',
        findingCount: 0, severity: null, summary: '',
        createdAt: 'detail-only',
      },
      highFindings: 1,
      mediumFindings: 4,
      totalFindings: 5,
      worstSeverity: 'high',
      clean: false,
    },
  };

  const list = completionListEntry(full);
  assert.deepEqual(list.treeDebt, {
    detected: 2,
    truncated: true,
    treeDebtStatus: 'observed',
    artifact: 'tree-debt.json',
  });
  assert.equal(list.terminalReason.state, 'COMMITTED_LOCAL_UNPUSHED');
  assert.equal(list.terminalReason.headline, 'Committed locally');
  assert.equal(list.terminalReason.evidence.commit, 'abc1234');
  assert.deepEqual(list.terminalReason.evidence.canonicalVerdict, full.terminalReason.evidence.canonicalVerdict);
  assert.equal(list.terminalReason.evidence.upstream, 'origin/main');
  assert.equal('sessionDiagnostics' in list.terminalReason, false);
  assert.equal('previousReason' in list.terminalReason.evidence, false);
  assert.equal('publish' in list.terminalReason.evidence, false);
  assert.equal('sessionDiagnostics' in list.terminalReason.evidence, false);
  assert.equal('entries' in list.treeDebt, false);
  assert.equal('createdAt' in list.checks.semantic_diff, false);
  assert.equal('totalFindings' in list.checks, false);
  assert.equal('summary' in list.checks.semantic_diff, false);
  assert.equal(list.checks.semantic_diff.findingCount, 1);
  assert.equal(full.treeDebt.entries.length, 2, 'the detail source must not be mutated');
});

test('#5935 existing number query remains the full-detail path and expansion caches it', () => {
  const route = serverSource.slice(
    serverSource.indexOf("app.get('/completions/:project'"),
    serverSource.indexOf("app.post('/completions/:project/refresh'"),
  );
  assert.match(route, /if \(number == null\) entries = entries\.map\(completionListEntry\)/);
  assert.match(route, /if \(number != null\)/);
  assert.match(route, /_projectionViewEntriesFromPayload\(slug, _projForRead, _projPayload, projectionNumberHint\)/);
  assert.match(dashboard, /_completionEntryDetails\.has\(key\)/);
  assert.match(dashboard, /\/completions\/\$\{encodeURIComponent\(slug\)\}\?number=/);
  assert.match(dashboard, /Could not load completion details:/);
  assert.match(dashboard, /Observed uncommitted files/);
  assert.match(dashboard, /\$\{treeDebt\.detected\} uncommitted files were detected/);
  assert.match(dashboard, /if \(tr\.headline\)/);
});

test('#7103 detail projection narrows before view work without bypassing suppression or fallback', async () => {
  const seenBySuppression = [];
  const seenByOverlay = [];
  const projection = projectionViewEntriesFunction({
    resolveCompletionSummary: ({ entry }) => {
      seenByOverlay.push(entry.number);
      return entry.notes;
    },
    _filterSuppressedCompletionEntries: (_slug, entries) => {
      seenBySuppression.push(entries.map((entry) => entry.number));
      return entries.filter((entry) => entry.number !== '6519');
    },
  });
  const project = { path: 'orbit' };
  const payload = {
    entries: [
      { number: '#7085', description: 'requested', notes: 'detail' },
      { number: '7086', description: 'other', notes: 'other detail' },
      { number: '6519', description: 'suppressed', notes: 'hidden detail' },
    ],
  };

  const full = await projection('orbit', project, payload);
  const narrowed = await projection('orbit', project, payload, '7085');
  assert.deepEqual(narrowed, full.filter((entry) => entry.number === '7085'));
  assert.deepEqual(seenByOverlay.slice(-1), ['#7085'], 'tolerated # prefix must take the narrowed path');

  const suppressed = await projection('orbit', project, payload, '6519');
  assert.deepEqual(suppressed, [], 'suppression must still apply to a narrowed detail entry');
  assert.deepEqual(seenBySuppression.at(-1), ['6519']);

  const fallbackPayload = {
    entries: [
      { number: 'prompt 7085', description: 'format only the view normalizes', notes: 'detail' },
      { number: '7086', description: 'other', notes: 'other detail' },
    ],
  };
  const fallbackProjection = projectionViewEntriesFunction({
    toViewEntry: (entry) => ({ ...entry, number: String(entry.number).replace(/^prompt /, '') }),
  });
  const fallback = await fallbackProjection('orbit', project, fallbackPayload, '7085');
  assert.deepEqual(fallback.filter((entry) => entry.number === '7085'), [{
    number: '7085', description: 'format only the view normalizes', notes: 'detail',
  }], 'a prefilter miss must fall back to the full build rather than return an empty detail result');
});

test('#5935 safeFetch distinguishes timeout, unreachable, and HTTP failure', async () => {
  const fixture = await listen((req, res) => {
    if (req.url === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      }, 80);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"missing project"}');
  });
  try {
    const timedOut = await safeFetchForTest(`http://127.0.0.1:${fixture.port}/slow`, 10, { returnResponse: true });
    assert.equal(timedOut.errorType, 'timeout');

    const missing = await safeFetchForTest(`http://127.0.0.1:${fixture.port}/missing`, 1000, { returnResponse: true });
    assert.equal(missing.errorType, 'http');
    assert.equal(missing.status, 404);

    const closedPort = fixture.port;
    await fixture.close();
    const unreachable = await safeFetchForTest(`http://127.0.0.1:${closedPort}/`, 1000, { returnResponse: true });
    assert.equal(unreachable.errorType, 'unreachable');
    assert.equal(unreachable.status, 0);
  } finally {
    await fixture.close().catch(() => {});
  }
});

test('#5935 failure copy is truthful, 404 is permanent, and retries back off without overlap', () => {
  assert.match(completionListFailureForTest({ errorType: 'timeout' }, 'orbit', 20000).message, /timed out.*20 seconds/);
  assert.match(completionListFailureForTest({ errorType: 'unreachable' }, 'orbit', 40000).message, /server is unreachable.*40 seconds/);
  const missing = completionListFailureForTest({ errorType: 'http', status: 404 }, 'missing', 0);
  assert.equal(missing.permanent, true);
  assert.match(missing.message, /HTTP 404.*Automatic retries stopped/);

  const refresh = dashboard.slice(
    dashboard.indexOf('async function loadPdCompletionsContent'),
    dashboard.indexOf('async function requestArchiveGrooming'),
  );
  assert.match(refresh, /_pdCompletionsRequestsInFlight\.has\(winId\)/);
  assert.match(refresh, /_pdCompletionsRequestsInFlight\.add\(winId\)/);
  assert.match(refresh, /finally \{ _pdCompletionsRequestsInFlight\.delete\(winId\)/);
  assert.match(refresh, /health\.permanent = true/);
  assert.match(refresh, /if \(_pdDetachedPollHealth\.get\(pollKey\)\?\.permanent === true\)/);
  assert.match(refresh, /_pdDetachedPollCurrentDelay\(pollKey, 10000\)/);
  assert.doesNotMatch(refresh, /Server busy [—-] retrying/);
});

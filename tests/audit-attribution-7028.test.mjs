import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AUDIT_ATTRIBUTION_COMMENT_RE,
  formatAuditAttributionComment,
  prependAuditAttribution,
  stripLeadingAuditAttributionComment,
} from '../src/audit-attribution.js';
import { stripReviewAuditAttribution } from '../src/prompt-review-revision.js';
import { buildQueueAllPayload } from '../src/queue-all-builder.js';

function launchpadDescription(content, id, metadata = '{}') {
  const payload = buildQueueAllPayload({
    dbReader: {
      readSnapshot: () => ({
        rows: [{
          id,
          project: 'orbit',
          content,
          metadata,
          status: 'pending_review',
          prompt_number: String(id),
          expected_outcome: 'commit',
          created_at: '2026-09-02T00:00:00.000Z',
        }],
        total: 1,
      }),
    },
    params: { activeOnly: true, showAll: false, days: 1, tab: 'active', limit: 100 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
    nowMs: Date.parse('2026-09-02T01:00:00.000Z'),
  });
  return JSON.parse(payload.body).items[0].description;
}

test('numeric audit acceptance keeps the ASCII marker in content and the real title in Launchpad', () => {
  const prompt = '[Orbit] Prompt #7028 — Numeric audit title\ncomplexity: medium';
  const queuedContent = prependAuditAttribution(prompt, 7028);

  assert.equal(queuedContent.split('\n')[0], '<!-- from Audit #7028 -->');
  assert.equal(AUDIT_ATTRIBUTION_COMMENT_RE.test(queuedContent.split('\n')[0]), true);
  assert.equal(launchpadDescription(queuedContent, 7028), 'Numeric audit title');
});

test('slug audit acceptance keeps the ASCII marker in content and the real title in Launchpad', () => {
  const prompt = '[Orbit] Prompt #7028 — Slug audit title\ncomplexity: medium';
  const queuedContent = prependAuditAttribution(prompt, 'reference-delta-never-accepted');

  assert.equal(queuedContent.split('\n')[0], '<!-- from Audit #reference-delta-never-accepted -->');
  assert.equal(AUDIT_ATTRIBUTION_COMMENT_RE.test(queuedContent.split('\n')[0]), true);
  assert.equal(launchpadDescription(queuedContent, 11376), 'Slug audit title');
});

test('new attribution marker is ASCII-only and matches the shared pattern', () => {
  const marker = formatAuditAttributionComment('reference-delta-never-accepted');

  assert.equal(/[^\x00-\x7F]/.test(marker), false);
  assert.equal(AUDIT_ATTRIBUTION_COMMENT_RE.test(marker), true);
  assert.throws(() => formatAuditAttributionComment('not-ascii-\u00e9'));
});

test('legacy left-arrow and mojibake attribution comments still strip', () => {
  const legacyMarkers = [
    '<!-- \u2190 from Audit #7028 -->',
    '<!-- \u00e2\u2020\u00a9 from Audit #reference-delta-never-accepted -->',
  ];

  for (const marker of legacyMarkers) {
    assert.equal(stripLeadingAuditAttributionComment(`${marker}\nActual title`).content, 'Actual title');
    assert.equal(stripReviewAuditAttribution(`${marker}\nActual title`).content, 'Actual title');
  }
});

test('re-accepting content with any existing attribution marker does not stack another marker', () => {
  const legacyContent = '<!-- \u00e2\u2020\u00a9 from Audit #7028 -->\nActual title';
  assert.equal(prependAuditAttribution(legacyContent, 'reference-delta-never-accepted'), legacyContent);
});

test('a legacy stored metadata title is repaired in the Launchpad projection without changing content', () => {
  const content = '[Orbit] Prompt #6944 — Existing row real title\ncomplexity: medium';
  const metadata = JSON.stringify({ title: '<!-- \u00e2\u2020\u00a9 from Audit #reference-delta-never-accepted -->' });

  assert.equal(launchpadDescription(content, 11376, metadata), 'Existing row real title');
  assert.equal(content, '[Orbit] Prompt #6944 — Existing row real title\ncomplexity: medium');
});

// Orbit demo mode — Security mode fixtures + scenes. Owner: features workstream.
//
// Answers every /api/security/* route security-mode.js calls (read at the lines noted in the report),
// keeps a small mutable store so the audit / fix / plan flows really progress, and registers scenes:
//   security, security-audit, security-finding, security-fix-preview, security-fix, security-plan, security-trends,
//   security-plan-careful, security-plan-step, security-vault, security-trends-chart
// Synthetic only: findings are fictional and describe secrets in words ("value redacted"); nothing here
// looks like a credential. Fix/verify/audit progress is time-driven and read back through the polling the
// dashboard already does (loadRun 1.6 s, scheduleFixPoll 1.6 s, schedulePlanPoll 1.6 s).
(() => {
  const demo = window.__demo;
  if (!demo || demo.__securityLoaded) return;
  demo.__securityLoaded = true;
  const S = demo.state;
  const U = S.util || {};
  const fx = demo.fixtures;
  const params = new URLSearchParams(location.search);
  const sleep = U.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const SPEED = Math.max(0.25, Math.min(8, Number(params.get('fixspeed')) || 1));

  const MIN = 60000;
  const HOUR = 3600000;
  const DAY = 86400000;
  const T0 = Date.now();
  const iso = (msAgo) => new Date(T0 - msAgo).toISOString();
  const nowIso = () => new Date().toISOString();
  const hex8 = (seed) => (U.hex ? U.hex(seed, 8) : String(seed).split('').reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7).toString(16).padStart(8, '0'));
  const clone = (v) => JSON.parse(JSON.stringify(v));

  const castProjects = (S.cast && S.cast.projects ? S.cast.projects : [
    { slug: 'acme-web', project: 'Acme Web' }, { slug: 'acme-api', project: 'Acme API' }, { slug: 'pocket-notes', project: 'Pocket Notes' },
  ]).map((p) => ({ slug: p.slug, name: p.project }));
  const SLUGS = castProjects.map((p) => p.slug);
  const BASELINE = 'bl_5c2e91d4';

  const ASVS_URL = 'https://raw.githubusercontent.com/OWASP/ASVS/v5.0.0/5.0/docs_en/OWASP_Application_Security_Verification_Standard_5.0.0_en.csv';
  const CONTROLS = {
    'V13.3.1': { chapter: 'Configuration', section: 'Secret Management', title: 'Secrets are managed outside source and build artifacts', manualEvidence: 'Verify the secret store, access controls, destruction process, and build outputs. A source finding cannot verify vault configuration or historical artifact exposure.' },
    'V13.3.4': { chapter: 'Configuration', section: 'Secret Management', title: 'Secrets expire and are rotated on a documented schedule', manualEvidence: 'Review the documented rotation schedule and provider rotation or revocation record for this credential. Code removal does not prove that the old credential was revoked.' },
    'V15.2.1': { chapter: 'Secure Coding and Architecture', section: 'Security Architecture and Dependencies', title: 'Components meet documented vulnerability remediation timeframes', manualEvidence: 'Compare the advisory, affected version, and the project remediation policy or deadline. A dependency audit result does not establish the policy timeframe or its fulfilment.' },
    'V1.3.1': { chapter: 'Encoding and Sanitization', section: 'Sanitization', title: 'Untrusted HTML is sanitized', manualEvidence: 'Review every untrusted HTML path and the sanitizer configuration, then run context-specific rendering tests. A pattern match alone cannot establish that sanitization is complete.' },
    'V1.3.2': { chapter: 'Encoding and Sanitization', section: 'Sanitization', title: 'Dynamic code execution is avoided or safely constrained', manualEvidence: 'Review all dynamic execution paths and prove that untrusted input cannot reach them. A finding identifies a syntactic use and does not establish exploitability or a safe alternative.' },
  };
  const controlRef = (id) => ({ id: `v5.0.0-${id.slice(1)}`, controlId: id, url: ASVS_URL, status: 'unassessed', ...CONTROLS[id] });
  const checklistFor = (ids) => ({
    standard: 'OWASP Application Security Verification Standard', version: '5.0.0', source: ASVS_URL, status: 'unassessed',
    references: ids.map(controlRef),
    note: ids.length ? 'Reference mapping only. No control is marked passed; manual evidence is required.' : 'No deterministic ASVS mapping is registered for this rule. Manual review is required where applicable.',
  });

  // ── findings ───────────────────────────────────────────────────────────
  const REC = [];
  function add(o) {
    const rec = Object.assign({
      domain: 'security', scanner: 'sast', state: 'open', triage: null, suppressionEligible: false, rotationRequired: false, rotationConfirmed: false,
      recurrenceCount: 0, details: null, checklistIds: [], baselineId: BASELINE, history: [], resolvedAt: null,
    }, o);
    rec.container = rec.project;
    rec.history = rec.history.length ? rec.history : [{ from: 'detected', to: 'open', createdAt: iso(rec.firstSeenMs), actor: 'system:scan', reason: 'First seen in an audit' }];
    REC.push(rec);
    return rec;
  }

  const TOKEN_FLAW = {
    ruleId: 'dependency.login-token', type: 'cve', scanner: 'dependencies', severity: 'important', path: 'package-lock.json', checklistIds: ['V15.2.1'],
    title: 'Login-token library with a known flaw (tokenwright 3.2.1)',
    impact: 'Expired or tampered login tokens can be accepted when the clock-skew option is left unset. The flaw is fixed in 3.4.0.',
    remediation: {
      title: 'Update tokenwright to 3.4.0', ecosystem: 'npm', fixAvailable: { name: 'tokenwright', version: '3.4.0' },
      description: 'A patch release fixes the flaw with no API changes. Orbit updates package.json and the lockfile together, then re-checks the advisory.',
      steps: ['Review the advisory and compatibility of the proposed dependency version.', 'Update the manifest and lockfile together in an isolated checkout.', 'Run the relevant tests, then re-check this dependency.'],
    },
  };
  const ADMIN_GAP = {
    ruleId: 'auth.internal-admin', type: 'code', scanner: 'sast', severity: 'important', checklistIds: [],
    impact: 'Any request that reaches the private network can open refund and customer-export tools without signing in. One misrouted proxy rule would expose them to the internet.',
    remediation: {
      title: 'Require a signed-in operator on every admin route',
      description: 'Add the existing session check in front of the admin routes and keep the network rule as a second layer, not the only one.',
      steps: ['Trace the affected input and existing security control.', 'Make the smallest scoped change that preserves intended access.', 'Add a regression check for both denied and permitted behavior, then re-scan.'],
    },
  };

  const F1 = add({
    id: 'fnd_a41c07e2', project: 'acme-api', type: 'secret', ruleId: 'secret.hardcoded-credential', scanner: 'secrets', severity: 'urgent',
    title: 'Payment webhook signing key is saved in source',
    impact: 'Anyone who can read this repository can forge payment-confirmation webhooks and mark orders as paid. The same value appears in 3 earlier commits.',
    path: 'src/config/payments.ts', firstSeenMs: 2 * DAY + 4 * HOUR, rotationRequired: true, checklistIds: ['V13.3.1', 'V13.3.4'],
    occurrences: [{ path: 'src/config/payments.ts', line: 14, evidence: 'webhookSigningKey: "<redacted: 32 characters>",' }],
    details: { commitCount: 3 },
    remediation: {
      title: 'Move the key out of source, then rotate it',
      description: 'Orbit reads the key from the environment at startup. Only you can revoke the old key with your payment provider, so the copy in git history stops working.',
      steps: ['Replace the literal with a startup read from the environment.', 'You revoke or rotate the exposed credential with its provider.', 'Re-scan the affected file; rotation confirmation is recorded separately.'],
    },
  });
  const F2 = add({ ...TOKEN_FLAW, id: 'fnd_3d9b5e10', project: 'acme-api', firstSeenMs: 11 * DAY, occurrences: [{ path: 'package-lock.json', line: 8841, evidence: 'tokenwright 3.2.1 (locked) · advisory fixed in 3.4.0' }] });
  const F3 = add({ ...ADMIN_GAP, id: 'fnd_77e0c2aa', project: 'acme-api', path: 'src/routes/internal/admin.ts', title: 'Internal admin routes trust the network instead of checking who is calling', firstSeenMs: 19 * DAY,
    occurrences: [{ path: 'src/routes/internal/admin.ts', line: 22, evidence: 'router.use("/internal/admin", allowPrivateNetwork, adminRoutes);' }] });
  const F4 = add({
    id: 'fnd_c19a8f46', project: 'acme-api', type: 'cve', ruleId: 'dependency.datefold-regex', scanner: 'dependencies', severity: 'smaller', checklistIds: ['V15.2.1'],
    title: 'Date-parsing library can be slowed by crafted input (datefold 1.9.0)', impact: 'A very long date string can keep a worker busy for several seconds. Low risk while the API sits behind rate limits.',
    path: 'package-lock.json', firstSeenMs: 6 * DAY, occurrences: [{ path: 'package-lock.json', line: 5120, evidence: 'datefold 1.9.0 (locked) · fixed in 1.9.4' }],
    remediation: { title: 'Update datefold to 1.9.4', ecosystem: 'npm', fixAvailable: { name: 'datefold', version: '1.9.4' }, description: 'A patch release removes the slow pattern. Orbit updates the manifest and lockfile together.',
      steps: ['Review the advisory and compatibility of the proposed dependency version.', 'Update the manifest and lockfile together in an isolated checkout.', 'Run the relevant tests, then re-check this dependency.'] },
  });
  const F6 = add({ ...ADMIN_GAP, id: 'fnd_e8f31b05', project: 'acme-web', path: 'app/internal/admin/page.tsx', title: 'Internal admin page trusts the network instead of checking who is calling', firstSeenMs: 19 * DAY,
    occurrences: [{ path: 'app/internal/admin/page.tsx', line: 9, evidence: 'if (!isPrivateNetwork(request)) return notFound();' }] });
  const F7 = add({
    id: 'fnd_0b6c4d73', project: 'acme-web', type: 'code', ruleId: 'orbit.security.innerhtml', scanner: 'sast', severity: 'important', checklistIds: ['V1.3.1'],
    title: 'Customer review text is written straight into the page', impact: 'A review containing script tags would run in other shoppers\' browsers. Reviews are written by anyone with an account.',
    path: 'components/ReviewBody.tsx', firstSeenMs: 4 * DAY, occurrences: [{ path: 'components/ReviewBody.tsx', line: 42, evidence: '<div dangerouslySetInnerHTML={{ __html: review.body }} />' }],
    remediation: { title: 'Render the review as text', description: 'Show the text through the framework\'s normal escaping. Orbit proposes a one-line change and keeps the existing styling.',
      fixDescription: 'Render the review body as plain text instead of HTML, so a review can never run script in another shopper\'s browser. One file, one line.',
      fixSteps: ['Replace the raw HTML write with a normal text render in ReviewBody.', 'Check that review paragraphs and line breaks still display the same way.', 'Run the component tests, then re-scan the affected file.'],
      steps: ['Trace the affected input and existing security control.', 'Make the smallest scoped change that preserves intended access.', 'Add a regression check for both denied and permitted behavior, then re-scan.'] },
  });
  F7.rank = 1; // the dashboard shows the first open finding per project: lead with the review-text one for Acme Web
  const F5 = add({ ...TOKEN_FLAW, id: 'fnd_52bd7a98', project: 'acme-web', firstSeenMs: 11 * DAY + HOUR, occurrences: [{ path: 'package-lock.json', line: 12604, evidence: 'tokenwright 3.2.1 (locked) · advisory fixed in 3.4.0' }] });
  const F8 = add({
    id: 'fnd_9a2f15c8', project: 'acme-web', type: 'code', ruleId: 'orbit.security.eval', scanner: 'sast', severity: 'smaller', checklistIds: ['V1.3.2'],
    title: 'Build helper runs generated text as code', impact: 'Only build-time input reaches it today, so the practical risk is low, but the pattern is easy to misuse later.',
    path: 'scripts/build-banner.js', firstSeenMs: 24 * DAY, occurrences: [{ path: 'scripts/build-banner.js', line: 18, evidence: 'eval(bannerTemplate);' }],
    remediation: { title: 'Build the banner without evaluating text', description: 'Use a plain template function instead of evaluating a string.',
      steps: ['Trace the affected input and existing security control.', 'Make the smallest scoped change that preserves intended access.', 'Add a regression check for both denied and permitted behavior, then re-scan.'] },
  });
  const F9 = add({
    id: 'fnd_4e7d0a61', project: 'acme-web', type: 'code', ruleId: 'orbit.security.console-sensitive', scanner: 'sast', severity: 'smaller',
    title: 'Debug log prints a session identifier', impact: 'Session identifiers written to browser and server logs can be copied by anyone who can read them.',
    path: 'lib/analytics.ts', firstSeenMs: 3 * DAY, occurrences: [{ path: 'lib/analytics.ts', line: 27, evidence: 'console.log("session", session.id);' }],
    remediation: { title: 'Remove the diagnostic line', description: 'A standalone diagnostic that prints a credential-like value can be removed without changing behavior.', supportedTransform: 'remove-sensitive-console', mechanical: true, risk: 'low',
      steps: ['Remove the diagnostic statement.', 'Run focused regression checks, then re-scan the affected file.'] },
  });
  const F10 = add({ ...TOKEN_FLAW, id: 'fnd_b05e29f7', project: 'pocket-notes', firstSeenMs: 11 * DAY + 2 * HOUR, occurrences: [{ path: 'package-lock.json', line: 7312, evidence: 'tokenwright 3.2.1 (locked) · advisory fixed in 3.4.0' }] });
  const F11 = add({
    id: 'fnd_d6a8e314', project: 'pocket-notes', type: 'code', ruleId: 'orbit.security.shared-export', scanner: 'sast', severity: 'smaller',
    title: 'Exported notes are saved where other apps can read them', impact: 'Notes exported for sharing land in a public folder on the device, so any installed app with storage access can read them.',
    path: 'src/export/share.ts', firstSeenMs: 8 * DAY, occurrences: [{ path: 'src/export/share.ts', line: 63, evidence: 'const target = Paths.publicDocuments + "/notes-export.json";' }],
    remediation: { title: 'Export into the app\'s private folder', description: 'Write the file to the app-private directory and hand it to the share sheet from there.',
      steps: ['Trace the affected input and existing security control.', 'Make the smallest scoped change that preserves intended access.', 'Add a regression check for both denied and permitted behavior, then re-scan.'] },
  });
  const F12 = add({
    id: 'fnd_1f4c9b82', project: 'acme-web', type: 'cve', ruleId: 'dependency.datefold-regex', scanner: 'dependencies', severity: 'smaller', checklistIds: ['V15.2.1'],
    title: 'Date-parsing library can be slowed by crafted input (datefold 1.9.0)', impact: 'A very long date string can keep a server component busy for several seconds. Low risk while pages are cached.',
    path: 'package-lock.json', firstSeenMs: 6 * DAY, occurrences: [{ path: 'package-lock.json', line: 9877, evidence: 'datefold 1.9.0 (locked) · fixed in 1.9.4' }],
    remediation: { title: 'Update datefold to 1.9.4', ecosystem: 'npm', fixAvailable: { name: 'datefold', version: '1.9.4' }, description: 'A patch release removes the slow pattern. Orbit updates the manifest and lockfile together.',
      steps: ['Review the advisory and compatibility of the proposed dependency version.', 'Update the manifest and lockfile together in an isolated checkout.', 'Run the relevant tests, then re-check this dependency.'] },
  });

  // resolved in earlier weeks (the "improving" story) — verified by a fresh scan
  const resolved = (o, daysAgo) => {
    const rec = add({ state: 'verified-resolved', rotationConfirmed: true, ...o });
    rec.resolvedAt = iso(daysAgo * DAY);
    rec.history.push({ from: 'open', to: 'verified-resolved', createdAt: rec.resolvedAt, actor: 'operator', reason: 'Fix approved and confirmed by a fresh scan' });
    return rec;
  };
  resolved({ id: 'fnd_f2c70d19', project: 'acme-api', type: 'secret', ruleId: 'secret.hardcoded-credential', scanner: 'secrets', severity: 'urgent', title: 'Test database password saved in docker-compose.yml',
    impact: 'The password also matched a staging database. Anyone with repository access could connect.', path: 'docker-compose.yml', firstSeenMs: 21 * DAY, rotationRequired: true, checklistIds: ['V13.3.1', 'V13.3.4'],
    occurrences: [{ path: 'docker-compose.yml', line: 11, evidence: 'database password set to a literal value (redacted)' }], remediation: { title: 'Read it from the environment', description: 'Moved to an env file that is not committed.', steps: [] } }, 9);
  resolved({ id: 'fnd_8c35a6e0', project: 'acme-web', type: 'cve', ruleId: 'dependency.pixelmint', scanner: 'dependencies', severity: 'important', title: 'Image resizing library with a known flaw (pixelmint 0.8.2)',
    impact: 'Specially crafted images could crash the image route.', path: 'package-lock.json', firstSeenMs: 18 * DAY, checklistIds: ['V15.2.1'],
    occurrences: [{ path: 'package-lock.json', line: 10222, evidence: 'pixelmint 0.8.2 (locked) · fixed in 0.9.1' }], remediation: { title: 'Update pixelmint to 0.9.1', description: 'Updated.', steps: [] } }, 5);
  resolved({ id: 'fnd_6b19e4d2', project: 'pocket-notes', type: 'code', ruleId: 'orbit.security.sql-concat', scanner: 'sast', severity: 'important', title: 'Note search builds its query by joining strings',
    impact: 'A crafted search term could read other notes from the local database.', path: 'src/search/query.ts', firstSeenMs: 30 * DAY,
    occurrences: [{ path: 'src/search/query.ts', line: 31, evidence: 'db.exec("SELECT * FROM notes WHERE title LIKE \'%" + term + "%\'");' }], remediation: { title: 'Use a parameterised query', description: 'Fixed.', steps: [] } }, 12);
  resolved({ id: 'fnd_93d7b0c5', project: 'acme-api', type: 'code', ruleId: 'orbit.security.webhook-signature', scanner: 'sast', severity: 'important', title: 'Webhook handler skips the signature check on retries',
    impact: 'A replayed retry request was accepted without verification.', path: 'src/webhooks/handler.ts', firstSeenMs: 27 * DAY,
    occurrences: [{ path: 'src/webhooks/handler.ts', line: 57, evidence: 'if (req.headers["x-retry"]) return next();' }], remediation: { title: 'Verify every delivery', description: 'Fixed.', steps: [] } }, 16);

  // set aside
  const S1 = add({
    id: 'fnd_2a8e6f41', project: 'pocket-notes', type: 'secret', ruleId: 'secret.hardcoded-credential', scanner: 'secrets', severity: 'smaller', suppressionEligible: true, checklistIds: ['V13.3.1', 'V13.3.4'],
    title: 'Example API key in a documentation fixture', impact: 'The value sits in a sample response used by the docs site.', path: 'docs/fixtures/api-example.json', firstSeenMs: 15 * DAY,
    occurrences: [{ path: 'docs/fixtures/api-example.json', line: 4, evidence: '"apiKey": "<redacted: sample value>"' }],
    remediation: { title: 'Confirm it is a placeholder', description: 'No live credential is involved.', steps: [] },
    triage: { kind: 'not_problem', reason: 'Documentation placeholder, not a live credential.', actor: 'operator', createdAt: iso(3 * DAY),
      patternSuppression: { id: 'pol_27c1', enabled: true, project: 'pocket-notes', path: 'docs/fixtures/api-example.json', ruleId: 'secret.hardcoded-credential', actor: 'operator', createdAt: iso(3 * DAY) } },
  });
  const S2 = add({
    id: 'fnd_5d1b93e8', project: 'acme-api', type: 'code', ruleId: 'orbit.security.verbose-errors', scanner: 'sast', severity: 'smaller',
    title: 'Detailed error messages are returned to API clients', impact: 'Stack details can help an attacker learn how the service is built.', path: 'src/middleware/errors.ts', firstSeenMs: 40 * DAY,
    occurrences: [{ path: 'src/middleware/errors.ts', line: 18, evidence: 'res.status(500).json({ error: err.message, stack: err.stack });' }],
    remediation: { title: 'Return a generic error', description: 'Log details server-side and return a short message.', steps: [] },
    triage: { kind: 'risk_accepted', reason: 'Internal clients only until the gateway rewrite in Q4. Revisit then.', actor: 'operator', createdAt: iso(9 * DAY) },
  });
  const S3 = add({
    id: 'fnd_e3c05a77', project: 'acme-web', type: 'code', ruleId: 'orbit.security.weak-password-rule', scanner: 'sast', severity: 'smaller',
    title: 'Legacy sign-up form accepts 6-character passwords', impact: 'Short passwords are easier to guess. The newer sign-up flow already requires 12.', path: 'app/legacy/signup/form.tsx', firstSeenMs: 33 * DAY,
    occurrences: [{ path: 'app/legacy/signup/form.tsx', line: 51, evidence: 'minLength={6}' }],
    remediation: { title: 'Raise the minimum length', description: 'Match the new sign-up flow.', steps: [] },
    triage: { kind: 'deferred', reason: 'The legacy form is removed in the October release.', actor: 'operator', createdAt: iso(2 * DAY), returnAt: new Date(T0 + 12 * DAY).toISOString() },
  });

  // cost & automation findings (a separate group on the dashboard)
  const C1 = add({
    id: 'fnd_c0a417d9', project: 'acme-web', domain: 'cost', type: 'code', ruleId: 'cost.workflow.policy', scanner: 'cost', severity: 'important',
    title: 'Workflow runs automatically on every push', impact: 'Every push to any branch starts a paid preview build, even for documentation edits.',
    path: '.github/workflows/preview-deploy.yml', firstSeenMs: 5 * DAY, details: { value: ['push'], commit: '7be41d9c0' }, occurrences: [],
    remediation: { title: 'Run it manually or on pull requests', description: 'Change the trigger so builds start only when asked.', steps: [] },
  });
  const C2 = add({
    id: 'fnd_87f2b6a3', project: 'acme-api', domain: 'cost', type: 'code', ruleId: 'cost.workflow.schedule', scanner: 'cost', severity: 'smaller',
    title: 'Scheduled workflow runs every 10 minutes', impact: 'About 144 runs a day on a metered runner pool.', path: '.github/workflows/sync-catalog.yml', firstSeenMs: 13 * DAY,
    details: { commit: 'e2a90b4f1' }, occurrences: [], remediation: { title: 'Run it hourly', description: 'Hourly is enough for the catalog.', steps: [] },
  });

  // A configured Vault value matched in source (scanner `vault`, src/security/scanners.js scanSecrets): title, impact,
  // evidence and remediation as the scanner writes them (the remediation has no title, so the finding page shows its
  // own "Choose a next step"). Added on demand by the security-vault scene or ?vault=1, so every other scene keeps the
  // counts it was filmed with.
  const VAULT_ID = 'fnd_6f0d2c91';
  function addVaultFinding() {
    if (REC.some((r) => r.id === VAULT_ID)) return;
    const rec = add({
      id: VAULT_ID, project: 'acme-web', type: 'secret', ruleId: 'known-secret', scanner: 'vault', severity: 'urgent', checklistIds: ['V13.3.1', 'V13.3.4'],
      title: 'Known credential appears in source code', impact: 'Anyone who can read this code may be able to use the credential.',
      path: 'scripts/deploy-preview.ts', firstSeenMs: 40 * MIN, rotationRequired: true,
      occurrences: [{ path: 'scripts/deploy-preview.ts', line: 12, evidence: '[redacted Vault secret]' }],
      remediation: { summary: 'Revoke or rotate the configured credential and remove the committed copy.', steps: ['Revoke or rotate this credential with its provider.', 'Remove the configured credential from the repository and history.'], requiresRotation: true },
    });
    rec.rank = 0;
  }
  if (params.get('vault') === '1') addVaultFinding();

  const byId = (id) => REC.find((r) => r.id === id) || null;

  function dto(r) {
    const first = Date.parse(iso(r.firstSeenMs));
    const resolvedState = r.state === 'verified-resolved';
    const state = r.type === 'secret' && resolvedState && r.rotationRequired !== false && !r.rotationConfirmed ? 'marked-resolved' : r.state;
    const end = r.resolvedAt ? Date.parse(r.resolvedAt) : Date.now();
    return {
      id: r.id, project: r.project, domain: r.domain, type: r.type, ruleId: r.ruleId, scanner: r.scanner, title: r.title, impact: r.impact, severity: r.severity,
      path: r.path, container: r.container, occurrences: r.occurrences || [], suppressionEligible: r.suppressionEligible === true, state,
      codeVerified: resolvedState, triage: r.triage && r.triage.kind !== 'restored' ? r.triage : null, rotationRequired: r.rotationRequired !== false && r.type === 'secret', rotationConfirmed: !!r.rotationConfirmed,
      history: r.history, recurrenceCount: r.recurrenceCount, remediation: r.remediation, details: r.details,
      checklist: r.domain === 'security' ? checklistFor(r.checklistIds) : null, baselineId: r.baselineId,
      firstSeenAt: iso(r.firstSeenMs), lastSeenAt: iso(3 * HOUR), openSince: resolvedState ? null : iso(r.firstSeenMs),
      dwellMs: Math.max(0, end - first), ageMs: Math.max(0, Date.now() - first),
    };
  }
  const OPEN = new Set(['open', 'regressed', 'marked-resolved']);
  const publicOpen = (r) => !r.triage && (OPEN.has(r.state) || (r.type === 'secret' && r.state === 'verified-resolved' && !r.rotationConfirmed));
  const securityRecs = () => REC.filter((r) => r.domain === 'security');

  // ── store ──────────────────────────────────────────────────────────────
  const COVER = (project, extra = {}) => ([
    { project, scanner: 'secrets', path: '.', status: 'scanned', label: 'Saved-secret patterns', reason: 'Working tree checked locally; values are never stored.' },
    { project, scanner: 'dependencies', path: 'package-lock.json', status: 'scanned', label: 'Dependency audit', reason: 'Exact locked versions checked against advisories.', metadata: { engine: 'osv', checked: extra.checked || 1100, unresolved: 0, unanswered: 0 } },
    { project, scanner: 'sast', path: '.', status: 'scanned', label: 'Semgrep rules', reason: 'Bundled conservative rules; they do not find every instance of these problem classes.' },
  ]);
  const FULL_COVERAGE = [
    ...COVER('acme-web', { checked: 1342 }), ...COVER('acme-api', { checked: 987 }), ...COVER('pocket-notes', { checked: 1181 }),
    { project: 'pocket-notes', scanner: 'config', path: '.', label: 'Python requirements', status: 'not_applicable', reason: 'No requirements file in this project.' },
  ];
  const sec = S.security = S.security || {};
  sec.runs = [];
  sec.active = {};
  sec.fixes = {};
  sec.plans = {};
  sec.notifications = [];
  sec.seq = 0;
  sec.settings = {
    preferences: { haltOnSecretIntroduction: true, haltOnCostAutomationIntroduction: false },
    schedules: [{ id: 'sch_41ce', baseline_id: BASELINE, enabled: true, cadence: 'weekly', scope: { projectIds: SLUGS, profile: 'standard' }, next_run_at: new Date(T0 + 4 * DAY).toISOString() }],
    costPolicy: { 'acme-web': { automationPolicy: 'manual-only', thresholds: {} }, 'acme-api': { automationPolicy: 'automatic', thresholds: {} }, 'pocket-notes': { automationPolicy: 'automatic', thresholds: {} } },
    costWatch: Object.fromEntries(SLUGS.map((s) => [s, { providers: { vercel: { enabled: s === 'acme-web' }, neon: { enabled: s === 'acme-api' }, github: { enabled: false } }, credentialLabels: s === 'acme-web' ? { vercel: 'Team access token' } : s === 'acme-api' ? { neon: 'Read-only API key' } : {}, neonEndpointPolicies: {} }])),
  };

  // trend points oldest → newest (one weekly series, improving)
  const TREND = [21, 20, 18, 17, 16, 15, 13, 12];
  const RUN_SUMMARIES = [
    '12 open findings across 3 projects. 1 resolved since the previous audit, none new.',
    '13 open findings. 2 resolved since the previous audit, 1 new in acme-api.',
    '15 open findings. 1 resolved since the previous audit.',
    '16 open findings. 1 resolved since the previous audit.',
    '17 open findings. 1 resolved since the previous audit.',
    '18 open findings. 2 resolved since the previous audit.',
    '20 open findings. 1 resolved since the previous audit.',
    '21 open findings. First audit of all three projects.',
  ];
  for (let i = 0; i < 8; i += 1) {
    const age = 3 * HOUR + i * 7 * DAY;
    sec.runs.push({
      id: `run_${hex8('run' + i).slice(0, 6)}`, status: 'completed', kind: 'full', scope: { projectIds: SLUGS, profile: 'standard', depth: 'working-tree' }, baselineId: BASELINE,
      findingId: null, createdAt: iso(age + 4 * MIN), finishedAt: iso(age), projects: SLUGS.slice(), projectResults: SLUGS.map((project) => ({ project, status: 'completed' })),
      coverage: FULL_COVERAGE, costCoverage: [], progress: null, error: null, summary: RUN_SUMMARIES[i], _ageMs: age,
    });
  }

  const publicRun = (run) => { const { _ageMs, _targetId, _start, _dur, ...rest } = run; return rest; };

  function runFindings(run) {
    if (run._targetId) { const r = byId(run._targetId); return r ? [dto(r)] : []; }
    const at = T0 - (run._ageMs != null ? run._ageMs : 0);
    const scoped = new Set(run.projects);
    return securityRecs().filter((r) => scoped.has(r.project)).filter((r) => {
      if (run._ageMs == null || run._ageMs <= 4 * HOUR) return publicOpen(r) && !r.triage;
      const first = T0 - r.firstSeenMs;
      const resolvedAt = r.resolvedAt ? Date.parse(r.resolvedAt) : null;
      return first <= at && (!resolvedAt || resolvedAt > at) && !r.triage;
    }).map(dto);
  }

  function runView(run) {
    const active = sec.active[run.id];
    if (active) {
      const frac = (Date.now() - active.start) / active.dur;
      if (frac < 1) {
        const total = Math.max(1, run.projects.length);
        const done = Math.min(total - 1, Math.floor(frac * total));
        return { run: { ...publicRun(run), status: 'running', finishedAt: null, progress: { done, total, project: run.projects[Math.min(done, total - 1)], scanner: 'secrets' } }, findings: [], coverage: [], costFindings: [], costCoverage: [] };
      }
      finishActive(run);
    }
    const findings = runFindings(run);
    const coverage = run._targetId ? targetCoverage(byId(run._targetId)) : run.coverage;
    return { run: publicRun(run), findings, costFindings: [], coverage, costCoverage: [] };
  }
  function targetCoverage(r) {
    if (!r) return [];
    const scanner = r.type === 'cve' ? 'dependencies' : r.type === 'secret' ? 'secrets' : 'sast';
    return [{ project: r.project, scanner, path: r.path, status: 'scanned', label: scanner === 'dependencies' ? 'Dependency audit' : scanner === 'secrets' ? 'Saved-secret patterns' : 'Semgrep rules', reason: 'Re-checked this finding against the current source.',
      ...(scanner === 'dependencies' ? { metadata: { engine: 'osv', checked: 1342, unresolved: 0, unanswered: 0 } } : {}) }];
  }
  function finishActive(run) {
    const a = sec.active[run.id];
    if (!a) return;
    delete sec.active[run.id];
    run.status = 'completed';
    run.finishedAt = nowIso();
    run.progress = null;
    if (!run._targetId) {
      const open = runFindings({ ...run, _ageMs: 0 });
      const urgent = open.filter((f) => f.severity === 'urgent').length;
      run.summary = `${open.length} open findings in ${run.projects.length} project${run.projects.length === 1 ? '' : 's'}${urgent ? ` (${urgent} urgent)` : ''}. Compared with the previous audit: none new.`;
      run.coverage = FULL_COVERAGE.filter((c) => run.projects.includes(c.project));
      emitNote({ type: 'info', message: `Security audit finished: ${open.length} open findings across ${run.projects.length} project${run.projects.length === 1 ? '' : 's'}.`, runId: run.id });
    }
    demo.sse.emit({ type: 'security-updated', runId: run.id, status: 'completed' });
  }

  function emitNote({ type = 'info', message, runId = null, findingId = null, project = null }) {
    const sequence = ++sec.seq;
    sec.notifications.push({ id: `security-${sequence}`, sequence, type, message, timestamp: nowIso(), category: 'security', dedupeKey: `security:demo:${sequence}`, meta: { kind: 'security', runId, findingId, project } });
  }

  // ── fixes ──────────────────────────────────────────────────────────────
  const PKG_BEFORE = (project, name, ver) => `{\n  "name": "${project}",\n  "scripts": { "build": "next build", "test": "vitest run" },\n  "dependencies": {\n    "next": "^15.2.4",\n    "react": "^19.0.0",\n    "${name}": "^${ver}"\n  }\n}`;
  function previewParts(r) {
    if (r.id === F1.id) return {
      kind: 'supported-replacement', files: ['src/config/payments.ts'],
      before: '// src/config/payments.ts\nexport const paymentsConfig = {\n  provider: "acme-pay",\n  webhookSigningKey: "<redacted: 32 characters>",\n  retryLimit: 5,\n};',
      after: '// src/config/payments.ts\nimport { requireEnv } from "../lib/env";\n\nexport const paymentsConfig = {\n  provider: "acme-pay",\n  webhookSigningKey: requireEnv("PAYMENT_WEBHOOK_SIGNING_KEY"),\n  retryLimit: 5,\n};',
      failure: 'Stop if the key is read anywhere other than startup, or if any file outside the approved scope needs to change.',
    };
    if (r.type === 'cve' && r.remediation && r.remediation.fixAvailable) {
      const { name, version } = r.remediation.fixAvailable;
      const oldVer = name === 'tokenwright' ? '3.2.1' : '1.9.0';
      return { kind: 'dependency-change', files: [r.path, r.path.replace('package-lock.json', 'package.json')], before: PKG_BEFORE(r.project, name, oldVer), after: PKG_BEFORE(r.project, name, version), failure: 'Stop on changed source, unexpected dependency changes, or failing tests.' };
    }
    if (r.ruleId === 'orbit.security.innerhtml') return {
      kind: 'supported-replacement', files: [r.path], before: '// components/ReviewBody.tsx\nexport function ReviewBody({ review }: Props) {\n  return <div dangerouslySetInnerHTML={{ __html: review.body }} />;\n}',
      after: '// components/ReviewBody.tsx\nexport function ReviewBody({ review }: Props) {\n  return <div className="review-body">{review.body}</div>;\n}', failure: 'Stop if rendering changes for reviews that contain formatting the shop relies on.',
    };
    if (r.ruleId === 'orbit.security.console-sensitive') return {
      kind: 'supported-replacement', files: [r.path], before: '// lib/analytics.ts\nexport function trackPageView(session: Session) {\n  console.log("session", session.id);\n  send("page_view", { path: location.pathname });\n}',
      after: '', failure: 'Stop if the statement is not a standalone diagnostic.',
    };
    if (r.ruleId === 'orbit.security.eval') return {
      kind: 'supported-replacement', files: [r.path], before: '// scripts/build-banner.js\nconst bannerTemplate = readTemplate("banner.txt");\neval(bannerTemplate);',
      after: '// scripts/build-banner.js\nconst bannerTemplate = readTemplate("banner.txt");\nprocess.stdout.write(renderBanner(bannerTemplate, { version }));', failure: 'Stop if the template needs more than plain substitution.',
    };
    return { kind: 'scoped-task', files: [r.path], before: `// ${r.path}\n${(r.occurrences && r.occurrences[0] && r.occurrences[0].evidence) || ''}`, after: null,
      failure: 'Stop if the change would broaden access, weaken validation, or require files outside this scope.' };
  }

  function createFix(r, baselineId) {
    const existing = Object.values(sec.fixes).find((f) => f.findingId === r.id && !['confirmed', 'rotation_needed', 'failed'].includes(f._status));
    if (existing) return existing;
    const p = previewParts(r);
    const id = `fix_${hex8('fix' + r.id + Object.keys(sec.fixes).length)}`;
    const type = r.type;
    const steps = r.remediation && r.remediation.fixSteps ? r.remediation.fixSteps : r.type === 'secret'
      ? ['Replace the literal with a startup read from the environment.', 'Keep the existing behavior and run focused regression checks.', 'You revoke or rotate the exposed credential with its provider.', 'Re-scan the affected file; rotation confirmation is recorded separately.']
      : r.type === 'cve'
        ? ['Review the advisory and compatibility of the proposed dependency version.', 'Update the manifest and lockfile together in an isolated checkout.', 'Run the relevant tests, then re-check this dependency against current advisories.']
        : ['Trace the affected input and existing security control.', 'Make the smallest scoped change that preserves intended access.', 'Add a regression check for both denied and permitted behavior, then re-scan.'];
    const description = r.type === 'secret' ? 'Remove the saved secret from current code. Only you can revoke or rotate it; this code change does not revoke the credential.'
      : r.type === 'cve' ? 'Update the affected dependency after checking compatibility; run the project tests.'
        : p.after === '' ? 'Remove one credential-like value from a standalone console diagnostic. Review the bounded change before approval.'
          : p.kind === 'supported-replacement' && r.remediation && r.remediation.fixDescription ? r.remediation.fixDescription
            : 'Ask the coding runner to implement this reviewed task within the listed files and verify the behavior.';
    const fix = {
      id, findingId: r.id, baselineId: baselineId || BASELINE, project: r.project, type, title: r.remediation && r.remediation.title ? r.remediation.title : r.title, description, steps,
      reviewEvidence: { impact: r.impact, scanner: r.scanner, ruleId: r.ruleId, path: r.path, lines: (r.occurrences || []).map((o) => o.line), locations: (r.occurrences || []).map((o) => ({ path: o.path, line: o.line })) },
      expectedFiles: p.files, previewKind: p.kind, preview: { before: p.before, after: p.after }, baseCommit: hex8('base' + r.id) + '1c2d3e', requiresRotation: r.type === 'secret', status: 'preview',
      createdAt: nowIso(), recurrenceCount: 0, qaStressTestRequired: false, failureCondition: p.failure, previewHash: `pv-${hex8('hash' + id)}`,
      effort: p.kind === 'dependency-change' ? 'One scoped step · about 4 minutes' : 'One scoped step · about 6 minutes', _status: 'preview', _approvedAt: null, _timers: [],
    };
    sec.fixes[id] = fix;
    return fix;
  }
  const FIX_STAGES = [[0, 'approved'], [1000, 'queued'], [2200, 'running'], [4600, 'shipping'], [5800, 'verifying']];
  const FIX_DONE_MS = 7200;
  function fixStatus(fix) {
    if (!fix._approvedAt) return fix._status;
    const t = (Date.now() - fix._approvedAt) * SPEED / (fix._slow || 1);
    if (t >= FIX_DONE_MS) return fix.requiresRotation ? 'rotation_needed' : 'confirmed';
    let s = 'approved';
    for (const [at, name] of FIX_STAGES) if (t >= at) s = name;
    return s;
  }
  function publicFix(fix) {
    const status = fixStatus(fix);
    if (['confirmed', 'rotation_needed'].includes(status) && !fix._settled) settleFix(fix, status);
    const { _status, _approvedAt, _timers, _settled, _slow, ...rest } = fix;
    return { ...clone(rest), status };
  }
  function settleFix(fix, status) {
    fix._settled = true;
    const r = byId(fix.findingId);
    if (r && r.state !== 'verified-resolved') {
      r.state = 'verified-resolved';
      r.resolvedAt = nowIso();
      r.history.push({ from: 'open', to: 'verified-resolved', createdAt: nowIso(), actor: 'operator', reason: status === 'rotation_needed' ? 'Code fixed; rotation still needed' : 'Fix approved and confirmed by a fresh scan' });
      emitNote({ type: 'success', message: status === 'rotation_needed' ? `Code fix verified in ${r.project}. Rotate the exposed credential with its provider to finish.` : `Fix confirmed in ${r.project}: ${r.title.replace(/ \(.*$/, '')} no longer appears in a fresh scan.`, findingId: r.id, project: r.project });
      demo.sse.emit({ type: 'security-updated', findingId: r.id, fixId: fix.id, project: r.project });
    }
  }
  function approveFix(fix, previewHash) {
    if (previewHash !== fix.previewHash) return { __status: 409, __body: { error: 'Review the current preview before approving.', code: 'preview_mismatch' } };
    if (!fix._approvedAt) {
      fix._approvedAt = Date.now();
      fix._slow = sec.stageSlow || 1;
      fix._timers.push(setTimeout(() => { try { publicFix(fix); } catch { /* settle is best effort */ } }, FIX_DONE_MS * fix._slow / SPEED + 80));
      demo.sse.emit({ type: 'security-updated', findingId: fix.findingId, fixId: fix.id, project: fix.project });
    }
    return null;
  }

  // ── plans ──────────────────────────────────────────────────────────────
  function createPlan(runId) {
    const run = sec.runs.find((r) => r.id === runId) || sec.runs[0];
    const selected = runFindings({ ...run, _ageMs: run._ageMs }).filter((f) => !f.triage && OPEN.has(f.state));
    const specs = [
      { type: 'secret', label: 'First — remove saved credentials', why: 'Credential exposure needs code changes and a separate rotation action.', select: (f) => f.type === 'secret' },
      { type: 'cve', label: 'Then — update affected dependencies', why: 'Dependency updates can remove shared problems before careful code changes.', select: (f) => f.type === 'cve' },
      { type: 'code', label: 'Then — careful changes, one at a time', why: 'Authentication, validation, and configuration changes need scoped tests.', select: (f) => f.type === 'code' && f.remediation && f.remediation.mechanical !== true },
      { type: 'cleanup', label: 'Last — quick cleanups', why: 'These mechanical, low-risk diagnostics can be reviewed together by project and rule while each change remains separately approved.', select: (f) => f.type === 'code' && f.remediation && f.remediation.mechanical === true },
    ];
    let n = 0;
    const phases = specs.map((s) => ({ label: s.label, why: s.why, steps: selected.filter(s.select).map((f) => ({ n: ++n, title: f.title, who: s.type === 'secret' ? 'Orbit + you' : 'Orbit', kind: s.type, findings: [f.id], note: `${f.project} · ${f.path}`, failure: 'Stop if the approved scope changes or tests fail.', requiresRotation: s.type === 'secret', status: 'pending' })) })).filter((p) => p.steps.length);
    for (const phase of phases) {
      for (const step of phase.steps.filter((x) => x.kind === 'cve')) {
        const f = byId(step.findings[0]);
        const related = selected.filter((x) => x.type === 'cve' && x.ruleId === f.ruleId);
        step.relatedProjects = [...new Set(related.map((x) => x.project))].sort();
        if (step.relatedProjects.length > 1) step.note += ` · Shared dependency issue in ${step.relatedProjects.length} projects; each project has a separate approved fix.`;
      }
      if (phase.steps.some((x) => x.kind === 'cve')) phase.steps.sort((a, b) => String(byId(a.findings[0]).ruleId).localeCompare(String(byId(b.findings[0]).ruleId)) || String(byId(a.findings[0]).project).localeCompare(String(byId(b.findings[0]).project)));
    }
    n = 0; for (const phase of phases) for (const step of phase.steps) step.n = ++n;
    const id = `plan_${hex8('plan' + Object.keys(sec.plans).length)}`;
    // The dashboard only offers Start/Pause on a plan that is already a campaign (renderPlan shows the action row for
    // status 'campaign'), so the demo creates plans in that state, with the rotation hand-off steps already expanded.
    const plan = { id, runId: run.id, baselineId: BASELINE, status: 'campaign', createdAt: nowIso(), summary: '', phases };
    expandRotation(plan);
    const total = plan.phases.reduce((sum, p) => sum + p.steps.length, 0);
    plan.summary = `${total} individually reviewed steps. 0 coverage gaps remain; this plan only covers reported findings.`;
    sec.plans[id] = plan;
    return plan;
  }
  function expandRotation(plan) {
    let next = 0;
    const phases = plan.phases.map((phase) => ({ ...phase, steps: phase.steps.flatMap((step) => {
      next = Math.max(next, Number(step.n) || 0);
      if (!step.requiresRotation || step.kind === 'rotation' || step.userAction === 'confirm-rotation') return [step];
      const code = { ...step, kind: 'secret-code', userAction: 'approve-code' };
      const rotation = { n: 0, kind: 'rotation', userAction: 'confirm-rotation', who: 'Only you', title: `Rotate the credential for ${step.title}`, findings: [...step.findings], dependsOnStep: true, note: 'Code removal is separate. Confirm revocation or rotation with the provider after verification.', failure: 'This step remains open until the old credential is revoked or rotated.', requiresRotation: true, status: 'pending' };
      return [code, rotation];
    }) }));
    next = 0; let prev = null;
    for (const phase of phases) for (const step of phase.steps) {
      step.n = ++next;
      if (step.kind === 'rotation' && step.dependsOnStep) { step.dependsOn = prev ? prev.n : null; delete step.dependsOnStep; } else if (prev && !step.dependsOn) step.dependsOn = prev.n;
      prev = step;
    }
    plan.phases = phases;
  }
  function planDto(plan) {
    const phases = plan.phases.map((phase) => ({ ...phase, steps: phase.steps.map((step) => {
      const target = byId((step.findings || [])[0]);
      if (step.kind === 'rotation' || step.userAction === 'confirm-rotation') {
        const verified = target && target.state === 'verified-resolved';
        const status = target && target.rotationConfirmed && verified ? 'confirmed' : verified ? 'rotation_needed' : 'pending';
        return { ...step, status, findingId: step.findings[0], fixId: null, who: 'Only you', userAction: 'confirm-rotation' };
      }
      const fix = step.fixId ? sec.fixes[step.fixId] : null;
      const fs = fix ? fixStatus(fix) : null;
      if (fix && ['confirmed', 'rotation_needed'].includes(fs) && !fix._settled) settleFix(fix, fs);
      const codeStep = step.kind === 'secret-code' || step.userAction === 'approve-code';
      let status = step.status || 'pending';
      if (fs) status = ['confirmed'].includes(fs) ? 'confirmed' : fs === 'rotation_needed' ? (codeStep ? 'confirmed' : 'rotation_needed') : fs;
      if (target && target.state === 'verified-resolved' && (codeStep || target.type !== 'secret' || target.rotationConfirmed)) status = 'confirmed';
      return { ...step, status, findingId: step.findings[0], fixId: step.fixId || undefined };
    }) }));
    const allDone = phases.length && phases.every((p) => p.steps.every((s) => s.status === 'confirmed'));
    return { id: plan.id, createdAt: plan.createdAt, runId: plan.runId, baselineId: plan.baselineId, status: allDone ? 'completed' : plan.status, summary: plan.summary, phases, steps: phases.flatMap((p) => p.steps), title: `Fix plan · ${phases.flatMap((p) => p.steps).length} steps` };
  }
  function stepResult(plan, n) {
    const dto0 = planDto(plan);
    const step = dto0.steps.find((s) => Number(s.n) === Number(n));
    if (!step) return null;
    const raw = plan.phases.flatMap((p) => p.steps).find((s) => Number(s.n) === Number(n));
    const out = { plan: dto0, step: { ...step, fixId: raw.fixId || null } };
    if (step.findingId && step.kind !== 'rotation') out.fix = raw.fixId ? publicFix(sec.fixes[raw.fixId]) : null;
    else if (step.findingId) out.finding = dto(byId(step.findingId));
    return out;
  }
  function exportPlan(plan) {
    const d = planDto(plan);
    const lines = ['# Orbit Security Fix Plan', '', d.summary, '', '## Coverage', ''];
    for (const c of FULL_COVERAGE) lines.push(`- ${c.project} / ${c.path}: ${c.scanner} — ${c.status}${c.reason ? ` (${c.reason})` : ''}`);
    lines.push('', '## ASVS evidence', '', 'Reference catalog: OWASP ASVS 5.0.0. These are unassessed references; this export does not score controls or claim certification.');
    for (const phase of d.phases) {
      lines.push('', `## ${phase.label}`, '', phase.why, '');
      for (const step of phase.steps) {
        const f = byId(step.findingId);
        lines.push(`### ${step.n}. ${step.title}`, '', `Who: ${step.who}. State: ${step.status}.`, `${f.project} / ${f.path}`, f.impact, '', `If it goes wrong: ${step.failure}`, '');
        for (const o of f.occurrences) lines.push(`- ${o.path}:${o.line} — ${o.evidence}`);
        if (f.type === 'secret') lines.push('', 'You must revoke or rotate the exposed credential with its provider. Code removal alone does not revoke it.');
      }
    }
    lines.push('', '_No score or grade is implied. Absence of a finding is not a guarantee._');
    return lines.join('\n');
  }

  // ── dashboard ──────────────────────────────────────────────────────────
  const readiness = () => ({
    deterministic: true,
    tools: [
      { tool: 'semgrep', status: 'ready', uiState: 'installed', version: '1.96.0', pinnedVersion: '1.96.0', managed: true, source: 'managed' },
      { tool: 'pip-audit', status: 'ready', uiState: 'installed', version: '2.8.0', pinnedVersion: '2.8.0', managed: true, source: 'managed' },
    ],
    deep: { available: true, configured: true }, deepFallback: { available: true, configured: true, model: 'claude-sonnet-5-5' },
  });
  const costWatchResults = () => [
    { project: 'acme-web', provider: 'vercel', status: 'checked', checkedAt: iso(5 * HOUR), stale: false, findings: [{ severity: 'smaller', summary: 'Preview deployments: 31 in the last 24 hours, inside the usual range for acme-web.', stale: false, lastConfirmedAt: iso(5 * HOUR) }] },
    { project: 'acme-api', provider: 'neon', status: 'checked', checkedAt: iso(5 * HOUR), stale: false, findings: [{ severity: 'important', summary: 'One database endpoint stayed active for 36 hours with no queries. Auto-suspend is expected for it.', stale: false, lastConfirmedAt: iso(5 * HOUR) }],
      resources: [{ endpointId: 'ep-meadow-0417', branchName: 'staging', shouldAutoSuspend: true }] },
  ];
  function dashboard() {
    const recs = securityRecs();
    const open = recs.filter((r) => publicOpen(r));
    const costRecs = REC.filter((r) => r.domain === 'cost');
    const openCost = costRecs.filter((r) => !r.triage && OPEN.has(r.state));
    const order = { urgent: 0, important: 1, smaller: 2 };
    const sorted = recs.slice().sort((a, b) => order[a.severity] - order[b.severity] || (a.rank || 5) - (b.rank || 5));
    const count = (list, s) => list.filter((r) => r.severity === s).length;
    return {
      projects: castProjects, findings: sorted.map(dto), runs: sec.runs.slice(0, 30).map(publicRun), plans: Object.values(sec.plans).map((p) => ({ id: p.id, title: `Fix plan · ${p.phases.flatMap((x) => x.steps).length} steps`, status: planDto(p).status, createdAt: p.createdAt })),
      schedules: sec.settings.schedules, preferences: sec.settings.preferences, readiness: readiness(),
      summary: { urgent: count(open, 'urgent'), important: count(open, 'important'), smaller: count(open, 'smaller') },
      costAutomation: { findings: costRecs.map(dto), summary: { urgent: count(openCost, 'urgent'), important: count(openCost, 'important'), smaller: count(openCost, 'smaller') }, settings: sec.settings.costPolicy },
      costWatch: { results: costWatchResults(), settings: sec.settings.costWatch },
      spend: { available: true, calls: 214, usd: 3.87, unknownCosts: 0, since: iso(12 * DAY) },
      coverage: FULL_COVERAGE, activeRun: null,
    };
  }
  function trends() {
    const labelFor = (i) => new Date(T0 - 3 * HOUR - (7 - i) * 7 * DAY).toLocaleDateString([], { month: 'short', day: 'numeric' });
    const open = securityRecs().filter((r) => publicOpen(r)).length;
    const values = TREND.slice(0, -1).concat([open]);
    const points = values.map((value, i) => ({ baseline_id: BASELINE, run_id: `run_${i}`, project_id: 'all', comparable: 1, label: labelFor(i), open_count: value, unresolved: value, created_at: iso(3 * HOUR + (7 - i) * 7 * DAY), coverage: [] }));
    return {
      series: [{ baselineId: BASELINE, points, seams: [], scope: { projectIds: SLUGS, profile: 'standard', depth: 'working-tree' }, metrics: { unresolved: open, medianDwellMs: 9.5 * DAY, regressions: 0 } }],
      repeats: [
        { fleetId: 'fleet_login_token', type: 'cve', ruleId: 'dependency.login-token', projectCount: 3, projects: ['acme-web', 'acme-api', 'pocket-notes'] },
        { fleetId: 'fleet_internal_admin', type: 'code', ruleId: 'auth.internal-admin', projectCount: 2, projects: ['acme-web', 'acme-api'] },
      ],
    };
  }
  function checklist(project) {
    const rows = [
      ['V1.3.1', 'unassessed'], ['V1.3.2', 'unassessed'], ['V13.3.1', 'evidence-recorded'], ['V13.3.4', 'needs-work'], ['V15.2.1', 'evidence-recorded'],
    ].map(([id, status], i) => {
      const c = CONTROLS[id];
      const evidence = status === 'evidence-recorded' ? (id === 'V13.3.1' ? 'Secrets live in the hosting provider\'s encrypted store; source and build output reviewed on the last audit.' : 'Dependency updates follow the weekly review; the tokenwright update is scheduled.')
        : status === 'needs-work' ? 'No documented rotation schedule yet. Payment key rotation to be added to the runbook.' : '';
      return { controlId: id, title: c.title, chapter: c.chapter, section: c.section, level: 1, description: c.manualEvidence, version: 1 + (i % 2),
        assessment: { status, evidence, version: 1 + (i % 2), updatedAt: status === 'unassessed' ? null : iso((2 + i) * DAY), actor: status === 'unassessed' ? null : 'operator' } };
    });
    return { standard: 'OWASP Application Security Verification Standard', version: '5.0.0', source: ASVS_URL, level: 1, project, rows, note: 'This checklist records your review evidence. Automated findings do not pass controls, and recorded evidence is not a certification.' };
  }

  // ── fixtures + routes ──────────────────────────────────────────────────
  fx['GET /api/security/dashboard'] = () => dashboard();
  fx['GET /api/security/readiness'] = () => readiness();
  fx['GET /api/security/tools'] = () => ({ tools: readiness().tools });
  fx['GET /api/security/trends'] = () => trends();
  fx['GET /api/security/cost-watch'] = () => ({ results: costWatchResults() });
  fx['GET /api/security/notifications'] = (ctx) => {
    const after = Number(ctx.url && ctx.url.searchParams.get('after')) || 0;
    return { notifications: sec.notifications.filter((n) => n.sequence > after) };
  };
  fx['GET /api/security/checklist'] = (ctx) => checklist(ctx.url ? ctx.url.searchParams.get('project') : null);
  demo.route('POST', /^\/api\/security\/checklist\/assessments$/, (ctx) => ({ assessment: { status: ctx.body && ctx.body.status, evidence: ctx.body && ctx.body.evidence, version: 2, actor: 'operator', updatedAt: nowIso() } }));

  demo.route('GET', /^\/api\/security\/runs\/([^/]+)$/, (ctx) => {
    const run = sec.runs.find((r) => r.id === ctx.match[1]);
    return run ? runView(run) : { __status: 404, __body: { error: 'Audit not found.', code: 'not_found' } };
  });
  demo.route('POST', /^\/api\/security\/runs$/, (ctx) => {
    const b = ctx.body || {};
    const projects = Array.isArray(b.projects) && b.projects.length ? b.projects.filter((p) => SLUGS.includes(p)) : SLUGS.slice();
    const run = { id: `run_${hex8('run-new' + sec.runs.length + Date.now()).slice(0, 6)}`, status: 'running', kind: 'full', scope: { projectIds: projects, profile: b.profile || 'standard', depth: 'working-tree' }, baselineId: BASELINE, findingId: null,
      createdAt: nowIso(), finishedAt: null, projects, projectResults: projects.map((project) => ({ project, status: 'running' })), coverage: [], costCoverage: [], progress: { done: 0, total: projects.length, project: projects[0], scanner: 'secrets' }, error: null, summary: '', _ageMs: 0 };
    sec.runs.unshift(run);
    sec.active[run.id] = { start: Date.now(), dur: 6500 };
    return { run: publicRun(run) };
  });
  demo.route('POST', /^\/api\/security\/runs\/([^/]+)\/cancel$/, (ctx) => {
    const run = sec.runs.find((r) => r.id === ctx.match[1]);
    if (run && sec.active[run.id]) { delete sec.active[run.id]; run.status = 'cancelled'; run.finishedAt = nowIso(); run.progress = null; }
    return { run: run ? publicRun(run) : null };
  });

  demo.route('GET', /^\/api\/security\/findings\/([^/]+)$/, (ctx) => {
    const r = byId(ctx.match[1]);
    return r ? { finding: dto(r) } : { __status: 404, __body: { error: 'Finding not found.', code: 'not_found' } };
  });
  demo.route('POST', /^\/api\/security\/findings\/([^/]+)\/triage$/, (ctx) => {
    const r = byId(ctx.match[1]); const b = ctx.body || {};
    if (!r) return { __status: 404, __body: { error: 'Finding not found.', code: 'not_found' } };
    r.triage = { kind: b.kind, reason: b.reason, actor: 'operator', createdAt: nowIso(), ...(b.returnAt ? { returnAt: b.returnAt } : {}),
      ...(b.suppressPattern ? { patternSuppression: { id: `pol_${hex8('pol' + r.id).slice(0, 4)}`, enabled: true, project: r.project, path: r.path, ruleId: r.ruleId, actor: 'operator', createdAt: nowIso() } } : {}) };
    demo.sse.emit({ type: 'security-updated', findingId: r.id });
    return { finding: dto(r) };
  });
  demo.route('POST', /^\/api\/security\/findings\/([^/]+)\/suppression\/disable$/, (ctx) => {
    const r = byId(ctx.match[1]);
    if (r && r.triage && r.triage.patternSuppression) r.triage = { ...r.triage, patternSuppression: { ...r.triage.patternSuppression, enabled: false } };
    return { finding: r ? dto(r) : null };
  });
  demo.route('POST', /^\/api\/security\/findings\/([^/]+)\/restore$/, (ctx) => {
    const r = byId(ctx.match[1]);
    if (r) r.triage = null;
    demo.sse.emit({ type: 'security-updated', findingId: ctx.match[1] });
    return { finding: r ? dto(r) : null };
  });
  demo.route('POST', /^\/api\/security\/findings\/([^/]+)\/mark-fixed$/, (ctx) => {
    const r = byId(ctx.match[1]);
    if (r) { r.state = 'marked-resolved'; r.history.push({ from: 'open', to: 'marked-resolved', createdAt: nowIso(), actor: 'operator', reason: 'Marked fixed by the operator' }); }
    return { finding: r ? dto(r) : null };
  });
  demo.route('POST', /^\/api\/security\/findings\/([^/]+)\/rotation$/, (ctx) => {
    const r = byId(ctx.match[1]);
    if (r) { r.rotationConfirmed = true; r.history.push({ from: 'marked-resolved', to: 'verified-resolved', createdAt: nowIso(), actor: 'operator', reason: 'Rotation confirmed with the provider' }); emitNote({ type: 'success', message: `Rotation confirmed for ${r.project}. The finding is fully resolved.`, findingId: r.id, project: r.project }); demo.sse.emit({ type: 'security-updated', findingId: r.id }); }
    return { finding: r ? dto(r) : null };
  });
  demo.route('POST', /^\/api\/security\/findings\/([^/]+)\/verify$/, (ctx) => {
    const r = byId(ctx.match[1]);
    const run = { id: `run_${hex8('verify' + ctx.match[1] + Date.now()).slice(0, 6)}`, status: 'running', kind: 'targeted', scope: { projectIds: [r ? r.project : SLUGS[0]], profile: 'standard' }, baselineId: BASELINE, findingId: ctx.match[1],
      createdAt: nowIso(), finishedAt: null, projects: [r ? r.project : SLUGS[0]], projectResults: [], coverage: [], costCoverage: [], progress: { done: 0, total: 1, project: r ? r.project : SLUGS[0], scanner: 'dependencies' }, error: null, summary: 'Re-checked one finding.', _targetId: ctx.match[1], _ageMs: 0 };
    sec.runs.unshift(run);
    sec.active[run.id] = { start: Date.now(), dur: 3200 };
    return { run: publicRun(run) };
  });
  demo.route('POST', /^\/api\/security\/findings\/([^/]+)\/fix-preview$/, (ctx) => {
    const r = byId(ctx.match[1]);
    if (!r) return { __status: 404, __body: { error: 'Finding not found.', code: 'not_found' } };
    if (r.triage) return { __status: 409, __body: { error: 'Put this finding back before planning a fix.', code: 'finding_set_aside' } };
    return { fix: publicFix(createFix(r)) };
  });
  demo.route('GET', /^\/api\/security\/fixes\/([^/]+)$/, (ctx) => {
    const fix = sec.fixes[ctx.match[1]];
    return fix ? { fix: publicFix(fix) } : { __status: 404, __body: { error: 'Fix not found.', code: 'not_found' } };
  });
  demo.route('POST', /^\/api\/security\/fixes\/([^/]+)\/approve$/, (ctx) => {
    const fix = sec.fixes[ctx.match[1]];
    if (!fix) return { __status: 404, __body: { error: 'Fix not found.', code: 'not_found' } };
    const refused = approveFix(fix, ctx.body && ctx.body.previewHash);
    return refused || { fix: publicFix(fix) };
  });

  demo.route('POST', /^\/api\/security\/plans$/, (ctx) => ({ plan: planDto(createPlan(ctx.body && ctx.body.runId)) }));
  demo.route('GET', /^\/api\/security\/plans\/([^/]+)$/, (ctx) => {
    const p = sec.plans[ctx.match[1]];
    return p ? { plan: planDto(p) } : { __status: 404, __body: { error: 'Fix plan not found.', code: 'not_found' } };
  });
  demo.route('POST', /^\/api\/security\/plans\/([^/]+)\/start$/, (ctx) => {
    const p = sec.plans[ctx.match[1]];
    if (!p) return { __status: 404, __body: { error: 'Fix plan not found.', code: 'not_found' } };
    if (p.status !== 'campaign') { expandRotation(p); p.status = 'campaign'; }
    return { plan: planDto(p) };
  });
  demo.route('POST', /^\/api\/security\/plans\/([^/]+)\/pause$/, (ctx) => {
    const p = sec.plans[ctx.match[1]];
    if (p) p.status = 'paused';
    return { plan: p ? planDto(p) : null };
  });
  demo.route('GET', /^\/api\/security\/plans\/([^/]+)\/export$/, (ctx) => {
    const p = sec.plans[ctx.match[1]];
    return p ? exportPlan(p) : { __status: 404, __body: { error: 'Fix plan not found.' } };
  });
  demo.route('GET', /^\/api\/security\/plans\/([^/]+)\/steps\/(\d+)$/, (ctx) => {
    const p = sec.plans[ctx.match[1]];
    const out = p && stepResult(p, ctx.match[2]);
    return out || { __status: 404, __body: { error: 'Campaign step not found.', code: 'not_found' } };
  });
  demo.route('POST', /^\/api\/security\/plans\/([^/]+)\/steps\/(\d+)\/preview$/, (ctx) => {
    const p = sec.plans[ctx.match[1]];
    if (!p) return { __status: 404, __body: { error: 'Fix plan not found.', code: 'not_found' } };
    if (p.status !== 'campaign') return { __status: 409, __body: { error: 'Start the campaign before previewing a campaign step.', code: 'campaign_not_active' } };
    const raw = p.phases.flatMap((x) => x.steps).find((s) => Number(s.n) === Number(ctx.match[2]));
    if (!raw) return { __status: 404, __body: { error: 'Campaign step not found.', code: 'not_found' } };
    if (raw.kind === 'rotation') return { ...stepResult(p, raw.n), action: 'confirm-rotation' };
    const fix = createFix(byId(raw.findings[0]), p.baselineId);
    raw.fixId = fix.id;
    return { ...stepResult(p, raw.n), fix: publicFix(fix) };
  });
  demo.route('POST', /^\/api\/security\/plans\/([^/]+)\/steps\/(\d+)\/approve$/, (ctx) => {
    const p = sec.plans[ctx.match[1]];
    const raw = p && p.phases.flatMap((x) => x.steps).find((s) => Number(s.n) === Number(ctx.match[2]));
    if (!raw || !raw.fixId) return { __status: 409, __body: { error: 'Preview this campaign step before approving it.', code: 'preview_required' } };
    if (raw.dependsOn) {
      const dep = planDto(p).steps.find((s) => Number(s.n) === Number(raw.dependsOn));
      if (!dep || dep.status !== 'confirmed') return { __status: 409, __body: { error: 'Finish the preceding campaign step before approving this one.', code: 'campaign_dependency_pending' } };
    }
    const refused = approveFix(sec.fixes[raw.fixId], ctx.body && ctx.body.previewHash);
    return refused || stepResult(p, raw.n);
  });
  demo.route('POST', /^\/api\/security\/plans\/([^/]+)\/steps\/(\d+)\/verify$/, (ctx) => {
    const p = sec.plans[ctx.match[1]];
    return (p && stepResult(p, ctx.match[2])) || { __status: 404, __body: { error: 'Campaign step not found.' } };
  });
  demo.route('POST', /^\/api\/security\/plans\/([^/]+)\/steps\/(\d+)\/rotation$/, (ctx) => {
    const p = sec.plans[ctx.match[1]];
    const raw = p && p.phases.flatMap((x) => x.steps).find((s) => Number(s.n) === Number(ctx.match[2]));
    const r = raw && byId(raw.findings[0]);
    if (!r) return { __status: 404, __body: { error: 'Campaign step not found.' } };
    if (r.state !== 'verified-resolved') return { __status: 409, __body: { error: 'Verify the code change before confirming credential rotation.', code: 'rotation_before_verification' } };
    r.rotationConfirmed = true;
    return { ...stepResult(p, raw.n), finding: dto(r), run: null };
  });

  demo.route('PATCH', /^\/api\/security\/preferences$/, (ctx) => { sec.settings.preferences = { ...sec.settings.preferences, ...(ctx.body || {}) }; return { preferences: sec.settings.preferences }; });
  demo.route('PATCH', /^\/api\/security\/projects\/([^/]+)\/cost-policy$/, (ctx) => { sec.settings.costPolicy[ctx.match[1]] = { ...sec.settings.costPolicy[ctx.match[1]], ...(ctx.body || {}) }; return { costPolicy: sec.settings.costPolicy[ctx.match[1]] }; });
  demo.route('PATCH', /^\/api\/security\/projects\/([^/]+)\/cost-watch$/, (ctx) => { const cur = sec.settings.costWatch[ctx.match[1]] || {}; sec.settings.costWatch[ctx.match[1]] = { ...cur, ...(ctx.body || {}) }; return { settings: sec.settings.costWatch[ctx.match[1]] }; });
  demo.route('POST', /^\/api\/security\/cost-watch\/check$/, () => ({ results: costWatchResults() }));
  demo.route('POST', /^\/api\/security\/schedules$/, (ctx) => { const s = { id: `sch_${hex8('sch' + sec.settings.schedules.length).slice(0, 4)}`, baseline_id: BASELINE, enabled: !(ctx.body && ctx.body.enabled === false), cadence: 'weekly', scope: { projectIds: (ctx.body && ctx.body.projects) || SLUGS, profile: 'standard' }, next_run_at: new Date(Date.now() + 7 * DAY).toISOString() }; sec.settings.schedules.unshift(s); return { schedule: s }; });
  demo.route('PATCH', /^\/api\/security\/schedules\/([^/]+)$/, (ctx) => { const s = sec.settings.schedules.find((x) => String(x.id) === ctx.match[1]); if (s) s.enabled = !!(ctx.body && ctx.body.enabled); return { schedule: s || null }; });
  demo.route('POST', /^\/api\/security\/tools\/([^/]+)\/(install|update)$/, (ctx) => ({ tool: readiness().tools.find((t) => t.tool === ctx.match[1]) || null }));
  demo.route('DELETE', /^\/api\/security\/tools\/([^/]+)$/, (ctx) => ({ tool: readiness().tools.find((t) => t.tool === ctx.match[1]) || null }));

  // ── scene helpers ──────────────────────────────────────────────────────
  const wait = async (fn, timeout = 8000, step = 80) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { try { const v = fn(); if (v) return v; } catch { /* keep waiting */ } await sleep(step); }
    return null;
  };
  const shell = () => document.getElementById('security-mode-shell');
  const q = (sel) => (shell() ? shell().querySelector(sel) : null);
  const act = (action, extra = '') => q(`[data-security-action="${action}"]${extra}`);
  async function clickAction(action, extra = '', timeout = 8000) {
    const el = await wait(() => act(action, extra), timeout);
    if (!el) throw new Error(`security scene: no [data-security-action="${action}"]${extra}`);
    el.click();
    return el;
  }
  const view = () => (shell() ? shell().dataset.securityView : null);
  const waitView = (v, timeout = 8000) => wait(() => view() === v && q('h1, .security-dominant-grid'), timeout);
  // Security and Benchmark buttons only exist in Advanced display mode; switching modes while a mode panel is open
  // would close it (applyUiMode('basic') exits them), so settle the display mode first.
  async function ensureAdvancedMode() {
    try {
      if (document.body && document.body.dataset.uiMode !== 'advanced' && typeof window.setUiMode === 'function') { window.setUiMode('advanced'); await sleep(450); }
    } catch { /* cosmetic */ }
  }
  async function enterSecurity() {
    const d = demo.ui;
    if (d && d.reset) { try { await d.reset(); } catch { /* best effort */ } }
    await ensureAdvancedMode();
    if (view() == null || !window._securityModeActive) {
      const btn = await wait(() => document.getElementById('coord-mode-btn-security'), 10000);
      if (btn) btn.click(); else if (typeof window.enterSecurityMode === 'function') window.enterSecurityMode();
    }
    await wait(() => q('.security-dominant-grid') && q('.security-project-line'), 10000);
    await sleep(350);
  }
  async function toDashboard() {
    await enterSecurity();
    if (view() !== 'dashboard') { await clickAction('dashboard'); await wait(() => q('.security-dominant-grid')); }
    await sleep(200);
  }
  async function openFinding(id) {
    await clickAction('finding', `[data-security-id="${id}"]`);
    await wait(() => view() === 'finding' && q('.security-reference-detail'));
    await sleep(400);
  }
  const scrollTopShell = () => { const s = shell(); if (s) { s.scrollTop = 0; if (s.parentElement) s.parentElement.scrollTop = 0; } };

  const scenes = demo.scenes;
  scenes.security = { title: 'Security - where every project stands, findings across the cast', async run() {
    await toDashboard();
    scrollTopShell();
  } };
  scenes['security-finding'] = { title: 'Security - one finding with its evidence and next steps', async run() {
    await toDashboard();
    await openFinding(F1.id);
    scrollTopShell();
  } };
  scenes['security-audit'] = { title: 'Security - run an audit across all three projects', async run() {
    await toDashboard();
    await clickAction('new-run');
    await wait(() => q('[data-security-form="run"]'));
    await sleep(500);
    for (const input of shell().querySelectorAll('input[name="security-project"]')) { if (!input.checked) { input.checked = true; input.dispatchEvent(new Event('change', { bubbles: true })); await sleep(180); } }
    await sleep(300);
    shell().querySelector('[data-security-form="run"] button[type="submit"]').click();
    await wait(() => view() === 'confirm');
    await sleep(700);
    await clickAction('confirm-run');
    await wait(() => view() === 'running' && q('.security-progress'));
    await wait(() => view() === 'results' && q('.security-hero-finding'), 20000);
    await sleep(500);
    scrollTopShell();
  } };
  async function toFixPreview() {
    await toDashboard();
    await openFinding(F7.id);
    await clickAction('fix-preview');
    await wait(() => view() === 'fix' && q('.security-change-card'));
    await sleep(700);
  }
  scenes['security-fix-preview'] = { title: 'Security - the exact change Orbit will make, before you approve', async run() {
    await toFixPreview();
    scrollTopShell();
  } };
  scenes['security-fix'] = { title: 'Security - finding, fix preview, approve, confirmed fixed', async run() {
    await toFixPreview();
    await clickAction('approve-fix');
    await wait(() => q('.security-fix-gate'));
    await sleep(900);
    await clickAction('confirm-approve-fix');
    await wait(() => q('.security-confirmed-payoff'), 25000);
    await sleep(500);
    scrollTopShell();
  } };
  scenes['security-plan'] = { title: 'Security - a triaged fix plan, ordered and reviewed step by step', async run() {
    await toDashboard();
    await clickAction('recent-run', '', 8000);
    await wait(() => view() === 'results' && q('.security-hero-finding'), 8000);
    await sleep(500);
    await clickAction('create-plan');
    await wait(() => view() === 'plan' && q('.security-campaign-progress'));
    await sleep(900);
    scrollTopShell();
  } };
  scenes['security-trends'] = { title: 'Security - trends across projects, repeats and the improving line', async run() {
    await toDashboard();
    await clickAction('trends');
    await wait(() => view() === 'trends' && q('.security-trends-card svg'));
    await sleep(500);
    scrollTopShell();
  } };
  // ── variants for the explainer video ───────────────────────────────────
  const smoothInto = (el, block = 'start') => { if (el && el.scrollIntoView) el.scrollIntoView({ block, behavior: 'smooth' }); };
  async function toPlan() {
    await toDashboard();
    await clickAction('recent-run', '', 8000);
    await wait(() => view() === 'results' && q('.security-hero-finding'), 8000);
    await sleep(500);
    await clickAction('create-plan');
    await wait(() => view() === 'plan' && q('.security-campaign-progress'));
    await sleep(900);
    scrollTopShell();
  }
  scenes['security-plan-careful'] = { title: 'Security - the fix plan scrolled to "Then — careful changes, one at a time"', async run() {
    await toPlan();
    await sleep(1400);
    const h2 = await wait(() => [...shell().querySelectorAll('.security-plan-phase h2')].find((h) => /careful changes/i.test(h.textContent)), 4000);
    smoothInto(h2 && h2.closest('.security-plan-phase'));
    await sleep(1200);
  } };
  // The stage after approval, where the real UI shows it as visible text: the fix plan's step list reads
  // "In progress", then "Checking the change", then "Confirmed fixed" (security-mode.js renderPlan: stepLabel and
  // "The server is updating this step; no completion is assumed here."), and "1 of 13 done". The standalone fix page
  // keeps that status screen-reader only. The plan view hides its step controls (security-mode.css: .security-plan-steps
  // details / > div > button { display: none }), so the step is previewed and approved through the plan-step API, the
  // path orbit_security_plan_step_preview / orbit_security_plan_step_approve take; the page only polls (1.6 s).
  scenes['security-plan-step'] = { title: 'Security - one plan step approved, then In progress, Checking the change, Confirmed fixed', async run() {
    sec.stageSlow = Math.max(1, Number(params.get('stageslow')) || 2.2);
    try {
      await toPlan();
      await sleep(1500);
      const plan = Object.values(sec.plans).pop();
      if (!plan) throw new Error('no plan');
      const base = `/api/security/plans/${plan.id}/steps/1`;
      const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }).then((r) => r.json());
      const prepared = await post(`${base}/preview`);
      const hash = prepared && prepared.fix && prepared.fix.previewHash;
      await post(`${base}/approve`, { previewHash: hash });
      const stepLabel = () => { const b = shell().querySelector('.security-plan-phase .security-plan-steps > div small'); return b ? b.textContent : ''; };
      await wait(() => /In progress/.test(stepLabel()), 6000);
      await wait(() => /Checking the change/.test(stepLabel()), 20000);
      await wait(() => /Confirmed fixed/.test(stepLabel()), 20000);
      await sleep(800);
    } finally { sec.stageSlow = 1; }
  } };
  scenes['security-vault'] = { title: 'Security - a configured Vault value found in source: "Known credential appears in source code"', async run() {
    addVaultFinding();
    await toDashboard();
    await openFinding(VAULT_ID);
    scrollTopShell();
  } };
  scenes['security-trends-chart'] = { title: 'Security - trends scrolled to the "Are we improving?" chart', async run() {
    await toDashboard();
    await clickAction('trends');
    await wait(() => view() === 'trends' && q('.security-trends-card svg'));
    await sleep(1200);
    smoothInto(q('.security-trends-card'));
    await sleep(1200);
  } };
  // A scene that cannot find a control must leave the page usable instead of throwing into the capture tooling.
  for (const name of ['security', 'security-finding', 'security-audit', 'security-fix-preview', 'security-fix', 'security-plan', 'security-trends', 'security-plan-careful', 'security-plan-step', 'security-vault', 'security-trends-chart']) {
    const scene = scenes[name];
    const original = scene.run;
    scene.run = async function guardedSceneRun() {
      try { await original.call(scene); } catch (e) { console.warn('[demo] security scene stopped early:', name, e && e.message); }
    };
  }
})();

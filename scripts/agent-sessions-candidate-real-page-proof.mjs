// Orbit — Agent Sessions candidate real-page proof.
//
// This is deliberately a CDP driver for an already-rendered Apollo page. It does not
// call candidate routes itself: every state change below is made by clicking shipped
// controls or filling their shipped inputs, and every assertion includes viewport
// geometry so a hidden or detached control cannot count as evidence.
//
// Usage:
//   node scripts/agent-sessions-candidate-real-page-proof.mjs --session-id=<id>
//   node scripts/agent-sessions-candidate-real-page-proof.mjs --help
//
// The session must be a real Claude Code session that was launched from the rendered
// Agent Sessions page in a scratch folder. Restart Orbit after this driver prepares
// the first candidate, then invoke it again with --phase=after-restart. The report is
// fail-closed: no PASS is emitted unless the matching rendered control was observed
// inside the viewport of a page whose URL contains #apollo.

import CDP from 'chrome-remote-interface';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_REPORT = resolve(repoRoot, 'context', 'audits', 'agent-sessions-candidate-real-page-proof.json');
const CANDIDATE_BYTES = 'Candidate proof: edit and approve these exact bytes.';
const EDITED_BYTES = 'Candidate proof: edited exact bytes for single dispatch.';

function usage() {
  console.log('Usage: node scripts/agent-sessions-candidate-real-page-proof.mjs --session-id=<id> --destination-project=<slug> [--phase=prepare|discard|after-restart] [--report=<path>]');
}

function parseArgs(argv) {
  const result = { phase: 'prepare', report: DEFAULT_REPORT, sessionId: null, destinationProject: null, help: false };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') result.help = true;
    else if (arg.startsWith('--session-id=')) result.sessionId = arg.slice('--session-id='.length);
    else if (arg.startsWith('--phase=')) result.phase = arg.slice('--phase='.length);
    else if (arg.startsWith('--destination-project=')) result.destinationProject = arg.slice('--destination-project='.length);
    else if (arg.startsWith('--report=')) result.report = resolve(arg.slice('--report='.length));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!['prepare', 'discard', 'after-restart'].includes(result.phase)) throw new Error('--phase must be prepare, discard or after-restart');
  return result;
}

async function pageTarget() {
  const failures = [];
  for (const port of [9222, 9223, 9224, 9225, 9226]) {
    try {
      const targets = await CDP.List({ host: 'localhost', port });
      const target = targets.find((entry) => entry.type === 'page' && entry.url.includes('#apollo'));
      if (target) return { port, target };
      failures.push(`${port}: no page URL containing #apollo`);
    } catch (error) {
      failures.push(`${port}: ${String(error?.message || error)}`);
    }
  }
  throw new Error(`No rendered Apollo page was reachable (${failures.join('; ')})`);
}

async function evaluate(client, expression) {
  const result = await client.Runtime.evaluate({ expression, returnByValue: true, awaitPromise: true, timeout: 30_000 });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'CDP evaluation failed');
  return result.result.value;
}

function inPage(expression) {
  return `(() => { ${expression} })()`;
}

async function observeViewport(client, label, selector) {
  const observed = await evaluate(client, inPage(`
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return { present: false, selector: ${JSON.stringify(selector)} };
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    const inside = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0
      && rect.top < innerHeight && rect.left < innerWidth && style.visibility !== 'hidden'
      && style.display !== 'none';
    return { present: true, inside, text: node.textContent.trim(), rect: { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }, viewport: { width: innerWidth, height: innerHeight } };
  `));
  return { name: label, ok: Boolean(observed?.present && observed?.inside), observed };
}

async function settleInViewport(client, label, selector, maxWaitMs) {
  const startedAt = Date.now();
  let last = null;
  while (Date.now() - startedAt <= maxWaitMs) {
    last = await observeViewport(client, label, selector);
    if (last.ok) {
      const stillTransforming = await evaluate(client, inPage(`
        const node = document.querySelector(${JSON.stringify(selector)});
        const t = node ? getComputedStyle(node).transform : 'none';
        return t !== 'none' && t !== 'matrix(1, 0, 0, 1, 0, 0)';
      `));
      if (!stillTransforming) { last.observed.settledAfterMs = Date.now() - startedAt; return last; }
    }
    await new Promise((done) => setTimeout(done, 50));
  }
  return last;
}

async function ensureHandoffButton(client, label) {
  // The rail's open flag can be stale across Sessions; what matters is whether the
  // shipped "Hand off to the Pipeline" control is actually visible. Toggle the rail
  // through its own button until it is (bounded).
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const visible = await evaluate(client, inPage(`
      const b = [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === 'Hand off to the Pipeline');
      if (!b) return false; const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left < innerWidth && r.top < innerHeight;
    `));
    if (visible) return { name: label, ok: true, observed: { visible: true, toggles: attempt } };
    await clickAria(client, `${label} (toggle ${attempt + 1})`, 'Artifacts panel');
    await new Promise((done) => setTimeout(done, 400));
  }
  return { name: label, ok: false, observed: { visible: false } };
}

async function clickText(client, label, text) {
  // Shipped views render their controls after an async fetch; poll (bounded 3s)
  // for the exact button text before declaring it absent.
  let observed = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    observed = await clickTextOnce(client, text);
    if (observed?.present) break;
    await new Promise((done) => setTimeout(done, 250));
  }
  if (!observed?.present) {
    // Diagnostic only: what the page actually offered when the expected control was absent.
    observed.panel = await evaluate(client, inPage(`
      const p = document.querySelector('#apollo-agent-session-panel');
      const st = window._apolloAgentSessionState || {};
      return {
        panelButtons: p ? [...p.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().width > 0).map((b) => b.textContent.trim().replace(/\s+/g, ' ').slice(0, 40)) : null,
        panelText: p ? (p.innerText || '').replace(/\s+/g, ' ').slice(0, 300) : null,
        state: { sessionId: st.sessionId, artifactsOpen: st.artifactsOpen, ended: st.ended, inputMode: st.inputMode, view: st.view || st.mode || null, candidate: st.candidate ? st.candidate.state : null },
      };
    `));
  }
  return { name: label, ok: Boolean(observed?.clicked), observed };
}

async function clickTextOnce(client, text) {
  return evaluate(client, inPage(`
    const wanted = ${JSON.stringify(text)};
    const node = [...document.querySelectorAll('button')].find((button) => button.textContent.trim() === wanted);
    if (!node) return { present: false };
    node.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = node.getBoundingClientRect();
    const inside = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
    if (!inside || node.disabled) return { present: true, inside, disabled: node.disabled, text: node.textContent.trim() };
    node.click();
    return { present: true, inside, clicked: true, text: node.textContent.trim(), rect: { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) } };
  `));
}

async function clickAria(client, label, ariaLabel) {
  const observed = await evaluate(client, inPage(`
    const node = document.querySelector('button[aria-label=' + JSON.stringify(${JSON.stringify(ariaLabel)}) + ']');
    if (!node) return { present: false };
    node.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = node.getBoundingClientRect();
    const inside = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
    if (!inside || node.disabled) return { present: true, inside, disabled: node.disabled };
    node.click();
    return { present: true, inside, clicked: true, ariaLabel: node.getAttribute('aria-label') };
  `));
  return { name: label, ok: Boolean(observed?.clicked), observed };
}

async function fill(client, selector, value) {
  return evaluate(client, inPage(`
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return { present: false };
    node.focus(); node.value = ${JSON.stringify(value)};
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
    const rect = node.getBoundingClientRect();
    return { present: true, inside: rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth, value: node.value };
  `));
}

async function run(options) {
  const report = { proof: 'agent-sessions-candidate-real-page', phase: options.phase, sessionId: options.sessionId, checks: [], realPage: false };
  let client;
  try {
    const { port, target } = await pageTarget();
    report.port = port;
    report.url = target.url;
    report.realPage = true;
    client = await CDP({ target, host: 'localhost', port });
    report.checks.push(await clickAria(client, 'Open Agent Session is pressed in the rendered Apollo page', 'Open Agent Session'));
    // The panel slides in with `transition: transform 0.15s`. The first run of this
    // driver (2026-09-08, audit-045) measured it 150ms after the click while it was
    // still translated 1199px to the right and recorded a false "off-viewport" FAIL.
    // Wait for the transform to settle (bounded) before treating geometry as evidence.
    report.checks.push(await settleInViewport(client, 'Apollo Agent Sessions panel is rendered in the viewport', '#apollo-agent-session-panel', 2_000));
    if (!report.checks.at(-1).ok) throw new Error('Agent Sessions panel is not visibly rendered');

    // The session ID has to be the page-selected real Session. Requiring this exact
    // page state prevents a route call or a fixture-generated ID from becoming proof.
    let selected = await evaluate(client, inPage(`return window._apolloAgentSessionState?.sessionId || null;`));
    // Opening the panel lands on its sessions home; the handoff view renders only
    // inside an opened Session, so reopen ours from its sidebar row whenever the
    // panel is on home or holds a different Session.
    const onHome = await evaluate(client, inPage(`return (window._apolloAgentSessionState?.view || null) === 'home';`));
    if (selected !== options.sessionId || onHome) {
      // After a restart the page starts with no Session selected. Reopen the
      // requested one through its own sidebar row, the same control the operator
      // presses; a route call would not be page evidence.
      const opened = await evaluate(client, inPage(`
        const wanted = ${JSON.stringify(options.sessionId)};
        const node = [...document.querySelectorAll('[onclick*="_apolloAgentSessionOpenExisting"]')].find((el) => el.getAttribute('onclick').includes(wanted));
        if (!node) return { present: false };
        node.scrollIntoView({ block: 'center' });
        const rect = node.getBoundingClientRect();
        const inside = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
        if (!inside) return { present: true, inside };
        node.click();
        return { present: true, inside, clicked: true, rect: { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) } };
      `));
      report.checks.push({ name: 'the requested Session is reopened from its sidebar row after restart', ok: Boolean(opened?.clicked), observed: opened });
      await new Promise((done) => setTimeout(done, 1500));
      selected = await evaluate(client, inPage(`return window._apolloAgentSessionState?.sessionId || null;`));
    }
    report.checks.push({ name: 'the rendered page owns the requested real session', ok: selected === options.sessionId, observed: { selected, requested: options.sessionId } });
    if (selected !== options.sessionId) throw new Error('The requested Session is not selected in the rendered page');

    if (options.phase === 'prepare') {
      if (!options.destinationProject) throw new Error('--destination-project is required for the prepare phase');
      // The shipped flow (#7052 artifacts rail): the Pipeline handoff lives on the
      // provenance card inside the Artifacts rail, and "Prepare for the Pipeline" is
      // rendered by the handoff view only while no candidate exists. The first
      // version of this driver looked for that button on the bare panel and
      // recorded a false "present:false" FAIL (audit-045, 2026-09-08).
      report.checks.push(await ensureHandoffButton(client, "Artifacts rail shows Hand off to the Pipeline"));
      report.checks.push(await clickText(client, 'Hand off to the Pipeline is pressed in the viewport', 'Hand off to the Pipeline'));
      // The handoff view fetches the candidate list before it renders its controls.
      await new Promise((done) => setTimeout(done, 1500));
      report.checks.push(await clickText(client, 'Prepare for the Pipeline is pressed in the viewport', 'Prepare for the Pipeline'));
      await new Promise((done) => setTimeout(done, 250));
      report.checks.push({ name: 'candidate content input is inside the viewport', ok: Boolean((await fill(client, '#apollo-as-candidate-content', CANDIDATE_BYTES))?.inside) });
      report.checks.push({ name: 'destination project input is inside the viewport', ok: Boolean((await fill(client, '#apollo-as-candidate-project', options.destinationProject))?.inside) });
      report.checks.push(await clickText(client, 'Prepare candidate is pressed in the viewport', 'Prepare candidate'));
      await new Promise((done) => setTimeout(done, 1500));
      report.checks.push(await observeViewport(client, 'prepared candidate state is rendered in the viewport', '.apollo-as-candidate-expiry'));
      report.restartRequired = true;
      report.instructions = 'Restart Orbit completely, reopen the same Session in #apollo, then rerun with --phase=after-restart.';
    } else if (options.phase === 'discard') {
      // "discard one; prepare another": a draft candidate is discarded through the
      // page's own Discard control and the handoff view must offer to prepare again.
      // NOTE: Discard opens a native confirm(); Electron blocks the renderer until a
      // human answers it, so this phase needs the operator to click OK.
      report.checks.push(await ensureHandoffButton(client, "Artifacts rail shows Hand off to the Pipeline before Discard"));
      report.checks.push(await clickText(client, 'Hand off to the Pipeline is pressed before Discard', 'Hand off to the Pipeline'));
      await new Promise((done) => setTimeout(done, 1200));
      report.checks.push(await observeViewport(client, 'a candidate is rendered before Discard', '.apollo-as-candidate-expiry'));
      report.checks.push(await clickText(client, 'Discard is pressed in the viewport', 'Discard'));
      await new Promise((done) => setTimeout(done, 1200));
      const gone = await observeViewport(client, 'candidate is no longer rendered after Discard', '.apollo-as-candidate-expiry');
      report.checks.push({ name: gone.name, ok: !gone.observed?.present, observed: gone.observed });
      report.checks.push(await observeViewport(client, 'Prepare for the Pipeline is offered again after Discard', 'button.apollo-as-button.primary'));
    } else {
      report.checks.push(await ensureHandoffButton(client, "Artifacts rail shows Hand off to the Pipeline after restart"));
      report.checks.push(await clickText(client, 'Hand off to the Pipeline is pressed after restart', 'Hand off to the Pipeline'));
      await new Promise((done) => setTimeout(done, 1200));
      report.checks.push(await observeViewport(client, 'candidate rediscovery is rendered after restart', '.apollo-as-candidate-expiry'));
      report.checks.push(await clickText(client, 'Edit is pressed in the viewport', 'Edit'));
      await new Promise((done) => setTimeout(done, 300));
      const edited = await fill(client, '#apollo-as-candidate-content', EDITED_BYTES);
      report.checks.push({ name: 'edited exact bytes are visible in the viewport', ok: Boolean(edited?.inside && edited?.value === EDITED_BYTES), observed: edited });
      report.checks.push(await clickText(client, 'Save and review again is pressed in the viewport', 'Save and review again'));
      await new Promise((done) => setTimeout(done, 1200));
      const preview = await observeViewport(client, 'approval preview shows the edited exact bytes in the viewport', '.apollo-as-candidate-preview');
      preview.ok = preview.ok && String(preview.observed?.text || '').includes(EDITED_BYTES);
      report.checks.push(preview);
      report.checks.push(await clickText(client, 'Approve once is pressed in the viewport', 'Approve once'));
      await new Promise((done) => setTimeout(done, 1200));
      report.checks.push(await clickText(client, 'Send to the Pipeline is pressed in the viewport', 'Send to the Pipeline'));
      await new Promise((done) => setTimeout(done, 2500));
      report.checks.push(await observeViewport(client, 'Pipeline ownership receipt is rendered in the viewport', '.apollo-as-pipeline-receipt'));
      report.checks.push(await clickText(client, 'Resolve this is pressed in the viewport', 'Resolve this'));
      await new Promise((done) => setTimeout(done, 1200));
      report.candidateAfterResolve = await evaluate(client, inPage(`return _apolloAgentSessionState.candidate ? { id: _apolloAgentSessionState.candidate.candidateId, state: _apolloAgentSessionState.candidate.state, pipelineRowId: _apolloAgentSessionState.candidate.pipelineRowId } : null;`));
      report.notes = 'The operator must separately inspect the queue for exactly one row whose content bytes equal the edited preview, and exercise discard, expiry, resolve, and deletion-blocked flows before this evidence can change the recorded axis.';
    }
  } catch (error) {
    report.error = String(error?.message || error);
  } finally {
    report.passed = !report.error && report.checks.length > 0 && report.checks.every((check) => check.ok);
    mkdirSync(dirname(options.report), { recursive: true });
    writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`);
    if (client) await client.close();
  }
  console.log(JSON.stringify({ passed: report.passed, report: options.report, error: report.error || null }));
  process.exitCode = report.passed ? 0 : 1;
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
  if (options.help) { usage(); process.exit(0); }
  if (!options.sessionId) throw new Error('--session-id is required');
} catch (error) {
  console.error(String(error?.message || error));
  usage();
  process.exit(1);
}

await run(options);

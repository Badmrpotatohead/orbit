import { __sivantsDispatcherTest } from '../../src/server.js';
import { getDatabase } from '../../src/db-driver.js';
import { queueDb } from '../../src/paths.js';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SAMPLE_IDS = [10175, 10176, 10186, 10188, 10189, 10190, 10191, 10192, 10195];
const DUPLICATE_FINDING_RE = /\b(?:duplicat(?:e|es|ed|ion)|overlap(?:s|ped|ping)?|prior[- ]art|already (?:done|addressed|implemented|shipped))\b/i;

function findingsFromReviewText(reviewText) {
  try {
    const parsed = JSON.parse(String(reviewText || ''));
    return Array.isArray(parsed.findings) ? parsed.findings : [];
  } catch {
    return [];
  }
}

function duplicateFindings(findings) {
  return findings.filter(finding => DUPLICATE_FINDING_RE.test(String(finding?.message || '')));
}

async function callThroughLiveOrbit(_callType, body) {
  const runtime = JSON.parse(readFileSync(join(homedir(), '.orbit', 'orbit.pid'), 'utf8'));
  const response = await fetch(`http://127.0.0.1:${runtime.port}/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: body.contents?.[0]?.parts?.[0]?.text || '' }],
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      project: 'orbit',
      systemOverride: 'Follow the user request exactly. Return only the requested JSON object.',
      _apollo: false,
    }),
  });
  if (!response.ok) throw new Error(`live Orbit review transport returned HTTP ${response.status}`);
  const payload = await response.text();
  let output = '';
  let failure = null;
  for (const line of payload.split(/\r?\n/)) {
    if (!line.startsWith('data: ')) continue;
    const event = JSON.parse(line.slice(6));
    if (event.type === 'chunk') output += event.text || '';
    if (event.type === 'error') failure = event.message || 'live Orbit review failed';
  }
  if (failure) throw new Error(failure);
  if (!output.trim()) throw new Error('live Orbit review returned no text');
  return { candidates: [{ content: { parts: [{ text: output }] } }] };
}

async function review(promptContent) {
  return __sivantsDispatcherTest.callGeminiReview(
    promptContent,
    { model: 'gemini-3.1-flash-lite' },
    {
      project: 'orbit',
      timeoutMs: 60_000,
      callSivantsFn: callThroughLiveOrbit,
      resolvePromptReviewModelFn: () => 'gemini-3.1-flash-lite',
      resolvePromptReviewApiKeyFn: () => null,
    },
  );
}

async function runPositiveControl() {
  const prompt = `[Orbit] PROMPT #9999 — citation contradiction control
complexity: low

#5956 added a dashboard color picker. Reuse that color picker here.

## FAILURE CONDITIONS
- Do not change unrelated behavior.`;
  const result = await review(prompt);
  const contradiction = (result.findings || []).find(finding => (
    finding?.category === 'contradiction'
    && /#5956|completion[- ]log|verified/i.test(String(finding?.message || ''))
  ));
  if (!contradiction) {
    throw new Error(`positive control failed: ${JSON.stringify({ verdict: result.verdict, findings: result.findings || [], reason: result.skipReason || result.fullText || null })}`);
  }
  console.log(`positive control: ${contradiction.severity} contradiction grounded in #5956`);
}

async function runReplay() {
  const db = getDatabase(queueDb, { readonly: true });
  const placeholders = SAMPLE_IDS.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT id, content, review_text
    FROM prompts
    WHERE id IN (${placeholders})
    ORDER BY id
  `).all(...SAMPLE_IDS);
  db.close();
  if (rows.length !== SAMPLE_IDS.length) {
    throw new Error(`replay sample incomplete: expected ${SAMPLE_IDS.length}, found ${rows.length}`);
  }

  const outcomes = [];
  for (const row of rows) {
    const baselineDuplicates = duplicateFindings(findingsFromReviewText(row.review_text));
    const result = await review(row.content);
    if (result.verdict === 'REVIEW_UNAVAILABLE') {
      throw new Error(`row ${row.id} review unavailable`);
    }
    const currentDuplicates = duplicateFindings(result.findings || []);
    outcomes.push({ row: row.id, baselineDuplicates: baselineDuplicates.length, currentDuplicates: currentDuplicates.length });
    console.log(`row ${row.id}: duplicate findings ${baselineDuplicates.length} -> ${currentDuplicates.length}`);
  }

  const regressions = outcomes.filter(outcome => outcome.currentDuplicates > outcome.baselineDuplicates);
  if (regressions.length) {
    throw new Error(`speculative duplicate regression: ${JSON.stringify(regressions)}`);
  }
}

await runPositiveControl();
if (!process.argv.includes('--positive-only')) await runReplay();
console.log('Prompt #5934 review replay passed.');

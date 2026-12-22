import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { _buildProjectRuleContent, buildExecutionRuleContent } from '../src/project-rule-files.js';
import { ORBIT_RULE_CONTRACT_VERSION, PROJECT_WIKI_SECTION } from '../src/project-rule-file-contract.js';
import { FINDINGS_CAPTURE_INSTRUCTION } from '../src/prompt-preamble.js';

function fixture(t) {
  const projectPath = mkdtempSync(join(tmpdir(), 'orbit-wiki-section-'));
  t.after(() => rmSync(projectPath, { recursive: true, force: true }));
  mkdirSync(join(projectPath, 'context'));
  return { projectPath, projectConfig: { path: projectPath, context_dir: 'context', display_name: 'Fixture' }, slug: 'wiki-section-fixture' };
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

test('#7238 added the PROJECT WIKI section; #7610 bumped the contract to v5', () => {
  // v4 = #7238 (PROJECT WIKI section). v5 = #7610 (GEMINI.md joins the written
  // set, and every generated file states that a prompt's run contract overrides
  // user-level rules).
  assert.equal(ORBIT_RULE_CONTRACT_VERSION, 5);
});

test('the interactive contract (AGENTS.md/CLAUDE.md) carries exactly one PROJECT WIKI section', (t) => {
  const f = fixture(t);
  const content = _buildProjectRuleContent(f.projectConfig, f.projectPath, f.slug);
  assert.equal(countOccurrences(content, '## PROJECT WIKI'), 1);
  assert.match(content, /orbit_findings_search/);
  assert.match(content, /orbit_findings_add/);
});

test('the queued execution contract (ORBIT.md) also carries exactly one PROJECT WIKI section', (t) => {
  const f = fixture(t);
  const content = buildExecutionRuleContent(f.projectConfig, f.projectPath, f.slug);
  assert.equal(countOccurrences(content, '## PROJECT WIKI'), 1);
});

test('the section stays under the 120-word budget and never restates the queued-prompt capture instruction', () => {
  const wordCount = PROJECT_WIKI_SECTION.replace(/^## PROJECT WIKI\n/, '').trim().split(/\s+/).length;
  assert.ok(wordCount <= 120, `PROJECT_WIKI_SECTION is ${wordCount} words`);
  assert.match(PROJECT_WIKI_SECTION, /After any empty search.*findings: added <ids>.*findings: nothing new.*add is optional/);
  assert.match(FINDINGS_CAPTURE_INSTRUCTION, /After any empty search.*findings: added <ids>.*findings: nothing new.*add is optional/);
  assert.ok(PROJECT_WIKI_SECTION.length <= 600, `PROJECT_WIKI_SECTION is ${PROJECT_WIKI_SECTION.length} characters`);
  assert.ok(FINDINGS_CAPTURE_INSTRUCTION.length <= 520, `FINDINGS_CAPTURE_INSTRUCTION is ${FINDINGS_CAPTURE_INSTRUCTION.length} characters`);
  assert.ok(!PROJECT_WIKI_SECTION.includes('## AGENT WIKI FINDINGS'));
  assert.notEqual(PROJECT_WIKI_SECTION.trim(), FINDINGS_CAPTURE_INSTRUCTION.trim());
});

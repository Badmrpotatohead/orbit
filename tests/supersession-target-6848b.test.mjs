import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import Database from 'better-sqlite3';
import { resolveSupersessionTarget } from '../src/supersession-target.js';

function fixtureDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      authoritative_prompt_number TEXT,
      status TEXT,
      verdict TEXT
    );
    INSERT INTO prompts VALUES (11241, 'orbit', '6818', '6818', 'failed', 'failed');
    INSERT INTO prompts VALUES (11275, 'orbit', '6838', '6838', 'completed', 'shipped');
    INSERT INTO prompts VALUES (11276, 'other', '6838', '6838', 'completed', 'shipped');
  `);
  return db;
}

test('supersession target accepts a queue row id or project-scoped prompt number', () => {
  const db = fixtureDb();
  try {
    const source = db.prepare('SELECT * FROM prompts WHERE id = 11241').get();
    assert.equal(resolveSupersessionTarget(db, source, 'q11275').row.id, 11275);
    assert.equal(resolveSupersessionTarget(db, source, '#6838').row.id, 11275);
    assert.equal(resolveSupersessionTarget(db, source, '6838').row.id, 11275);
  } finally {
    db.close();
  }
});

test('bare ambiguous identifiers require an explicit q-prefixed row id', () => {
  const db = fixtureDb();
  try {
    db.prepare("INSERT INTO prompts VALUES (6838, 'orbit', '7000', '7000', 'completed', 'shipped')").run();
    const source = db.prepare('SELECT * FROM prompts WHERE id = 11241').get();
    const result = resolveSupersessionTarget(db, source, '6838');
    assert.equal(result.ok, false);
    assert.equal(result.status, 409);
    assert.match(result.error, /q-prefixed row ID/);
  } finally {
    db.close();
  }
});

test('supersede dialogs ask for either visible identifier and no typed incantation', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const dashboardDialog = dashboard.slice(
    dashboard.indexOf('function pdQueueMarkSuperseded'),
    dashboard.indexOf('function pdQueueRepointDependency'),
  );
  const pipelineDialog = pipeline.slice(
    pipeline.indexOf('function rpResolvePartialAsSuperseded'),
    pipeline.indexOf('async function rpPipelineRetryFailedPrompt'),
  );
  for (const source of [dashboardDialog, pipelineDialog]) {
    assert.match(source, /Superseding queue row or prompt number/i);
    assert.doesNotMatch(source, /SUPERSEDE q\$\{/);
    assert.doesNotMatch(source, /confirmText/);
  }
});

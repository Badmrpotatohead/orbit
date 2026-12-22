const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const db = new DatabaseSync(require('node:path').join(require('node:os').homedir(), '.orbit', 'queue.db'));
const projectSlug = 'imagestudio';
const projectPath = 'C:/Sivants Projects/Image Studio';

const rows = db.prepare(`
  SELECT id, prompt_number, status, content, metadata, completed_at
  FROM prompts
  WHERE project = ?
  AND CAST(prompt_number AS INTEGER) BETWEEN 237 AND 242
  ORDER BY prompt_number ASC
`).all(projectSlug);

const results = rows.map(row => {
  const resultPath = path.join(projectPath, '.orbit', 'runs', `${row.id}.result.json`);
  let resultData = null;
  if (fs.existsSync(resultPath)) {
    resultData = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  }
  return {
    id: row.id,
    prompt_number: row.prompt_number,
    status: row.status,
    completed_at: row.completed_at,
    commit: resultData?.commit?.hash || resultData?.commitConfirmedHash || 'none',
    has_result: !!resultData
  };
});

console.log(JSON.stringify(results, null, 2));

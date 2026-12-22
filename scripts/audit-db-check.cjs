const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(require('node:path').join(require('node:os').homedir(), '.orbit', 'queue.db'));

const row = db.prepare("SELECT prompt_number, status, metadata FROM prompts WHERE project = 'orbit' AND prompt_number = '3282'").get();
console.log(JSON.stringify(row, null, 2));
if (row) console.log(JSON.stringify(JSON.parse(row.metadata), null, 2));

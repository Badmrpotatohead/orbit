import { getDatabase } from '../../src/db-driver.js';
import {
  assignPromptNumberWithDb,
  ensurePromptNumberAssignmentSchema,
  reseatPromptNumberAuthorityWithDb,
} from '../../src/prompt-number-block-leases.js';

const [dbPath, mode] = process.argv.slice(2);
const primary = '11111111-1111-4111-8111-111111111111';
const db = getDatabase(dbPath);
ensurePromptNumberAssignmentSchema(db);

let assignment;
if (mode === 'first') {
  assignPromptNumberWithDb(db, {
    project: 'restart', sourceNodeId: primary, authorityNodeId: primary,
    requestKey: 'restart-old-high', minimumNumber: 900,
  });
  reseatPromptNumberAuthorityWithDb(db, {
    project: 'restart', newNumber: 120, actor: 'restart-test', reason: 'wrong-high repair',
    previousConfigNumber: 900,
  });
  assignment = assignPromptNumberWithDb(db, {
    project: 'restart', sourceNodeId: primary, authorityNodeId: primary,
    requestKey: 'restart-first', minimumNumber: 999,
  });
} else if (mode === 'second') {
  assignment = assignPromptNumberWithDb(db, {
    project: 'restart', sourceNodeId: primary, authorityNodeId: primary,
    requestKey: 'restart-second', minimumNumber: 999,
  });
} else {
  throw new Error(`Unknown restart fixture mode: ${mode}`);
}

db.close();
process.stdout.write(JSON.stringify({ canonicalNumber: assignment.canonicalNumber }));

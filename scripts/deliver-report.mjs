import fs from 'node:fs';
import { publishRunReport, MAX_RUN_REPORT_BYTES, checkRunReportForDelivery } from '../src/run-report-file.js';

const path = process.argv[2];
const fromFlag = process.argv[3];
const reportPath = process.argv[4];

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

if (!path || fromFlag !== '--from' || !reportPath || process.argv.length !== 5) {
  fail('Usage: node deliver-report.mjs <attempt.report.md> --from <report-file>');
} else {
  try {
    const identity = JSON.parse(fs.readFileSync(`${path}.identity.json`, 'utf8'));
    const text = fs.readFileSync(reportPath, 'utf8');
    if (!text.trim()) throw new Error('Report file is empty');
    if (Buffer.byteLength(text, 'utf8') > MAX_RUN_REPORT_BYTES) throw new Error('Report exceeds PTY report limit');
    // Refuse here, where the agent sees it, anything the server intake would
    // refuse silently after publication.
    const check = checkRunReportForDelivery(text);
    if (!check.ok) throw new Error(check.message);
    publishRunReport(path, text, identity);
    console.log(`ORBIT REPORT DELIVERED q${identity.queueRowId} attempt ${identity.launchAttemptId}`);
  } catch (error) {
    fail(error.message);
  }
}

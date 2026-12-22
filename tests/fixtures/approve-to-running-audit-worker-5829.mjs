import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

let prompt = process.argv[2] || '';
if (!prompt) for await (const chunk of process.stdin) prompt += chunk;

const number = prompt.match(/#(\d+[a-z]?)/i)?.[1] || 'unknown';
const durationMs = Math.max(25, Number(prompt.match(/^AUDIT_DURATION_MS:\s*(\d+)/mi)?.[1] || 900));
const ledgerDir = path.join(process.cwd(), '.orbit');
const ledgerPath = path.join(ledgerDir, 'approve-to-running-workers.jsonl');
await mkdir(ledgerDir, { recursive: true });
const record = (phase) => appendFile(ledgerPath, `${JSON.stringify({
  phase,
  number,
  pid: process.pid,
})}\n`);

await record('started');
process.stdout.write(`audit worker #${number} started\n`);
await new Promise(resolve => setTimeout(resolve, durationMs));
await record('finished');
process.stdout.write(`<completion_report>
STATUS: Partial
COMMIT: none
SUMMARY: isolated approve-to-running audit worker
FILES: none
NOTES: disposable fixture; no product work performed
</completion_report>\n`);


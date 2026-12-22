import { readFile, stat } from 'node:fs/promises';
import { verifySecurityEvidence,EVIDENCE_MAX_BYTES } from '../src/security/evidence-format.js';
try {
  if(process.argv.length!==3)throw new Error('Usage: node scripts/verify-security-evidence.mjs <file>');
  if((await stat(process.argv[2])).size>EVIDENCE_MAX_BYTES)throw new Error('File exceeds the complete evidence size policy.');
  console.log(JSON.stringify(verifySecurityEvidence(await readFile(process.argv[2],'utf8')),null,2));
} catch {
  console.error(JSON.stringify({packageIntegrity:'not verified',declaredExportCompleteness:'not verified',scanCoverage:'not assessed',authenticity:'not authenticated; unsigned package',error:'Security evidence verification failed: unreadable, unsupported or inconsistent package.'}));
  process.exitCode=1;
}

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { runVerification } from './benchmark-verify.js';
import { RAW_RESPONSE_FILENAME } from './benchmark-executor.js';
import { listBenchmarkJobResponses, recordBenchmarkRunRescore } from './benchmark-response-store.js';

/** Re-run a scorer using archived bytes only. It never calls a model provider. */
export async function rescoreBenchmarkJob({ db, jobId, verificationCmd, scorerId, runVerificationFn = runVerification } = {}) {
  if (!String(verificationCmd || '').trim()) throw new Error('verificationCmd is required for a re-score');
  if (!String(scorerId || '').trim()) throw new Error('scorerId is required for a re-score');
  const results = [];
  for (const item of listBenchmarkJobResponses(db, jobId, { includeContent: true })) {
    const response = item.response;
    if (!response || !response.rescorable) { results.push({ runId: item.runId, skipped: true, reason: response ? 'stored_response_truncated' : 'stored_response_unavailable' }); continue; }
    const bytes = Buffer.from(response.content, 'utf8');
    if (bytes.length !== response.byteLength || createHash('sha256').update(bytes).digest('hex') !== response.sha256) { results.push({ runId: item.runId, skipped: true, reason: 'stored_response_hash_mismatch' }); continue; }
    const dir = await mkdtemp(join(tmpdir(), 'orbit-benchmark-rescore-'));
    try {
      await writeFile(join(dir, RAW_RESPONSE_FILENAME), bytes, { mode: 0o600 });
      const verification = await runVerificationFn(dir, verificationCmd, { runId: item.runId });
      const result = { ran: verification.ran, passed: verification.passed, exitCode: verification.exitCode, timedOut: verification.timedOut, durationMs: verification.durationMs, stdoutPreview: String(verification.stdout || '').slice(0, 500), stderrPreview: String(verification.stderr || '').slice(0, 500), error: verification.error || null, ...(verification.gradedScore !== undefined ? { gradedScore: verification.gradedScore } : {}) };
      results.push({ runId: item.runId, rescoreId: recordBenchmarkRunRescore(db, { jobId, runId: item.runId, scorerId, verificationCmd, result }), result });
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  return { jobId, scorerId, verificationCmd, providerCalls: 0, results };
}

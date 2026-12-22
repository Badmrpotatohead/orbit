import { appendFileSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync } from 'node:fs';

// Use a temp dir to avoid touching ~/.orbit
const dir = join(tmpdir(), `orbit-log-rotation-test-${Date.now()}`);
mkdirSync(dir, { recursive: true });
const testLog = join(dir, 'orbit.log');
const LOG_MAX_BYTES = 1024; // 1KB for testing

function pruneOldLogs(logPath, keep = 3) {
  const d = dirname(logPath);
  const baseName = basename(logPath);
  const pattern = new RegExp(`^${baseName.replace(/\./g, '\\.')}\\.\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d+Z\\.old$`);
  const old = readdirSync(d).filter(f => pattern.test(f)).sort();
  const toDelete = old.slice(0, Math.max(0, old.length - keep));
  for (const f of toDelete) {
    try { unlinkSync(join(d, f)); } catch { /* non-fatal */ }
  }
}

function writeLineUntilRotation() {
  let rotated = false;
  for (let i = 0; i < 200; i++) {
    try {
      const { size } = statSync(testLog);
      if (size >= LOG_MAX_BYTES) {
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        renameSync(testLog, `${testLog}.${ts}.old`);
        pruneOldLogs(testLog, 3);
        rotated = true;
      }
    } catch { /* file may not exist yet */ }
    appendFileSync(testLog, `test line ${i} — padding padding padding padding padding\n`, 'utf8');
    if (rotated) return true;
  }
  return false;
}

let rotationCount = 0;
for (let r = 0; r < 4; r++) {
  const rotated = writeLineUntilRotation();
  if (rotated) {
    rotationCount++;
    const oldFiles = readdirSync(dir).filter(f => f.endsWith('.old')).sort();
    console.log(`Rotation ${rotationCount}: ${oldFiles.length} .old files`);
  }
}

const finalOldFiles = readdirSync(dir).filter(f => f.endsWith('.old')).sort();
console.log('\nFinal .old files:', finalOldFiles.length, '(expected ≤3)');
finalOldFiles.forEach(f => console.log(' ', f));

// Verify regex doesn't match the active log file
const activeLog = basename(testLog);
const pattern = new RegExp(`^${activeLog.replace(/\./g, '\\.')}\\.\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d+Z\\.old$`);
const activeMatchesBadly = pattern.test(activeLog);
console.log('\nActive log matches .old pattern (must be false):', activeMatchesBadly);

if (rotationCount >= 4 && finalOldFiles.length <= 3 && !activeMatchesBadly) {
  console.log('\n✅ PASS: Rotation works, retention capped at 3, active log not matched');
} else {
  console.log('\n❌ FAIL');
  process.exit(1);
}

// Cleanup
rmSync(dir, { recursive: true, force: true });

const fs = require('fs/promises');
const path = require('path');
const os = require('os');

(async () => {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }

    const stdin = Buffer.concat(chunks).toString('utf8');
    const capturePath = path.join(os.homedir(), '.orbit', 'agy-telemetry-capture.jsonl');
    const captureDir = path.dirname(capturePath);

    await fs.mkdir(captureDir, { recursive: true });
    await fs.appendFile(
      capturePath,
      `${JSON.stringify({
        ts: new Date().toISOString(),
        source: 'gemini-hook',
        stdin,
        argv: process.argv.slice(2),
        env: {
          GEMINI_SESSION_ID: process.env.GEMINI_SESSION_ID,
          GEMINI_PROJECT_DIR: process.env.GEMINI_PROJECT_DIR,
          GEMINI_CWD: process.env.GEMINI_CWD,
        },
      })}\n`,
      'utf8',
    );

    process.stdout.write('{}');
  } catch (error) {
    try {
      process.stderr.write(
        `[agy-statusline-probe] ${error instanceof Error ? error.stack || error.message : String(error)}\n`,
      );
    } catch {
      // Never let probe diagnostics escape stdout or throw.
    }
  }
})();

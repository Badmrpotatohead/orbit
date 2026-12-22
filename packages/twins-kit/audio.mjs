import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Pass the project's ffmpeg-static binary to match its recording worker.
export function makeToneWebm(seconds = 40, { ffmpeg = 'ffmpeg' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twins-audio-'));
  const out = path.join(dir, 'tone.webm');
  try {
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
      'sine=frequency=440:duration=' + seconds, '-c:a', 'libopus', '-b:a', '48k', '-y', out], { windowsHide: true });
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

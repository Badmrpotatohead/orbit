// Run only when browser capture is permitted. Produces the actual landing-scene
// footage; existing queue footage must never be relabelled as this capture.
import { spawnSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const frames = '.orbit/tmp/demo-landing-frames';
function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited ${result.status}`);
}
run('ffmpeg', ['-version']);
run(process.execPath, ['scripts/demo-capture.mjs', '--bundle', 'dist-demo', '--scenes', 'landing',
  '--frames', '450', '--interval', String(1000 / 30), '--width', '1920', '--height', '1080', '--ui', 'basic',
  '--autoplay', '0', '--scene-wait', '0', '--ready', 'window.__demo?.state.ready && window.__demo?.state.sceneApplied === "landing"', '--play-on-capture', '--out', frames]);
mkdirSync(resolve(root, 'landing/public/video'), { recursive: true });
mkdirSync(resolve(root, 'landing/public/images/screens'), { recursive: true });
const input = `${frames}/landing/%04d.png`;
run('ffmpeg', ['-y', '-framerate', '30', '-i', input, '-an', '-c:v', 'libx264', '-crf', '23',
  '-pix_fmt', 'yuv420p', '-movflags', '+faststart', 'landing/public/video/demo-landing.mp4']);
run('ffmpeg', ['-y', '-framerate', '30', '-i', input, '-an', '-c:v', 'libvpx-vp9', '-crf', '32',
  '-b:v', '0', '-pix_fmt', 'yuv420p', 'landing/public/video/demo-landing.webm']);
for (const extension of ['mp4', 'webm']) {
  if (statSync(resolve(root, `landing/public/video/demo-landing.${extension}`)).size >= 4_000_000) {
    throw new Error(`demo-landing.${extension} exceeds the 4 MB limit; lower the encoder bitrate before publishing`);
  }
}
// At three seconds #144 has been approved into Launchpad (1.5s) and has not
// started running yet (6.5s). Review this frame before publishing the capture.
await require('sharp')(resolve(root, frames, 'landing/0091.png')).webp({ quality: 86 }).toFile(resolve(root, 'landing/public/images/screens/demo-landing.webp'));
console.log('Landing capture encoded: 15 seconds at 30 fps, H.264 + VP9 + Launchpad WebP poster.');

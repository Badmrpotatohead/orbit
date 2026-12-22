#!/usr/bin/env node
// Offline preparation only: no network, GitHub CLI, tags, uploads or publication.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const args = process.argv.slice(2);
if (args.some(arg => arg !== '--dry-run') || args.length > 1) {
  console.error('Usage: node scripts/public-repo-release-notes.mjs [--dry-run]');
  process.exitCode = 1;
} else {
  const release = JSON.parse(await readFile(new URL('landing/src/content/latest-release.json', root), 'utf8'));
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(release.version)
      || release.tag !== `v${release.version}`) {
    throw new Error('Release snapshot must contain a safe version and matching tag.');
  }
  // Match the visitor-facing area labels in landing/src/lib/releases.ts.
  // Never copy raw commit-generated release bodies or the private/source URL.
  const publicAreas = ['Mobile', 'Builds & Releases', 'Pipeline & Queue', 'Onboarding', 'Apollo', 'Security', 'Dispatch', 'Fixes'];
  const areas = [...new Set((Array.isArray(release.areas) ? release.areas : [])
    .filter(area => publicAreas.includes(area)))].slice(0, 5);
  const summary = release.maintenance
    ? 'This is a maintenance release; the public release feed lists no user-facing changes.'
    : areas.length
      ? `Product areas in this release: ${areas.join(', ')}.`
      : 'The public release feed does not include a change summary for this version.';
  const count = Number.isSafeInteger(release.changes) && release.changes >= 0
    ? `\nThe public release feed reports ${release.changes} change${release.changes === 1 ? '' : 's'}.\n`
    : '';
  const markdown = `# Orbit ${release.version}\n\n${summary}\n${count}
## Download\n
[Download Orbit from the official site](https://www.orbitdev.app/install). The install page offers the latest supported installers; it is not a pinned download for this version.\n
Orbit is free during alpha. Sign up to receive an invite code by email right away.\n
The desktop app supports Windows 10+ and Apple Silicon Macs. Ubuntu 22.04 and 24.04 projects run through the Orbit Linux helper, with the Orbit window on Windows.\n
This release contains notes only. No installer binaries are attached.\n
## More information\n
- [Changelog](https://www.orbitdev.app/changelog)\n- [Documentation](https://www.orbitdev.app/docs/)\n- [License](https://www.orbitdev.app/license): BSL 1.1; each version becomes Apache 2.0 after four years. Orbit is source-available. Source code is not published in this repository.\n`;
  const directory = new URL('public-repo/releases/', root);
  await mkdir(directory, { recursive: true });
  const destination = new URL(`${release.tag}.md`, directory);
  await writeFile(destination, markdown, 'utf8');
  console.log(`Dry run: wrote ${fileURLToPath(destination)}. Nothing published.`);
}

// Preserve the old value exactly so customized project preambles never migrate.
export const LEGACY_WINDOWS_AGENT_PREAMBLE = 'Shell: Windows PowerShell. Timestamp: Get-Date -Format "hh:mm tt \'ET -\' ddd, MMM dd, yyyy". NEVER use bash date syntax — exits with code 1. Always use absolute paths. Project path: {projectPath}';

export function defaultAgentPreamble(platform = process.platform) {
  if (platform === 'win32') return LEGACY_WINDOWS_AGENT_PREAMBLE;
  return 'Shell: zsh/bash. Timestamp: TZ=America/New_York date "+%I:%M %p ET - %a, %b %d, %Y". Always use absolute paths. Project path: {projectPath}';
}

export function migratePlatformAgentPreambles(config, { platform = process.platform, log = () => {} } = {}) {
  if (platform === 'win32') return false;
  let changed = false;
  for (const [slug, project] of Object.entries(config.projects || {})) {
    if (project?.agentPreamble !== LEGACY_WINDOWS_AGENT_PREAMBLE) continue;
    project.agentPreamble = defaultAgentPreamble(platform);
    log(`[config] Project "${slug}" agentPreamble migrated to ${platform} default`);
    changed = true;
  }
  return changed;
}


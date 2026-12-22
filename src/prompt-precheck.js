// ============================================================
// Orbit - Prompt Pre-check Heuristics
// ============================================================
// Fast, synchronous advisory checks for queued prompts. These warnings are
// informational only and must never block queue submission or approval.

const INSTALL_COMMANDS = [
  'npx',
  'npm install',
  'pip install',
  'astro init',
  'create-next-app',
  'yarn add',
  'pnpm add',
];

const NEEDS_INPUT_TRIGGERS = [
  'NEEDS_INPUT',
  'stop and confirm',
  'await confirmation',
  'pause for review',
  'list all major steps',
  'confirm nothing was missed',
];

function _warning(type, label, explanation, extra = {}) {
  return { type, label, explanation, ...extra };
}

function _detectWideFileScope(body) {
  const text = String(body || '');
  const files = new Set();
  const pathLike = /(?:^|[\s`'"(<\[])([A-Za-z0-9_.@~/-]*(?:src\/[A-Za-z0-9_.@~/-]+|[A-Za-z0-9_.@~/-]+\.(?:ts|tsx|js|jsx|astro|css)))(?=$|[\s`'",)>\]:;])/gi;
  let match;
  while ((match = pathLike.exec(text)) !== null) {
    const value = String(match[1] || '')
      .replace(/^[./]+/, '')
      .replace(/[.,;:]+$/, '');
    if (!value) continue;
    if (value.includes('src/') || /\.(?:ts|tsx|js|jsx|astro|css)$/i.test(value)) {
      files.add(value);
    }
  }
  return files;
}

export function analyzePromptPrecheckWarnings(content) {
  const body = String(content || '');
  if (!body.trim()) return [];

  const warnings = [];
  const estimatedTokens = Math.ceil(body.length / 4);
  if (estimatedTokens > 3000) {
    warnings.push(_warning(
      'large_prompt',
      'Large prompt - consider splitting',
      `Estimated at about ${estimatedTokens.toLocaleString()} tokens using characters / 4. Large prompts are more likely to exceed one execution context window.`,
      { estimatedTokens },
    ));
  }

  const installCommand = INSTALL_COMMANDS.find(command => {
    const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    return new RegExp(`(^|[^\\w-])${escaped}([^\\w-]|$)`, 'i').test(body);
  });
  if (installCommand) {
    warnings.push(_warning(
      'install_command',
      'Contains install command - may stall in headless session',
      `Detected "${installCommand}". Package installs or scaffolding commands can become interactive or long-running in headless queue sessions.`,
      { command: installCommand },
    ));
  }

  const stepMatches = body.match(/###\s*Step\b/gi) || [];
  const hasMultiPartMarker = /\bPART\s+1\b/i.test(body)
    || /\bPART\s+2\b/i.test(body)
    || /##\s+Part\b/i.test(body)
    || (/###\s*Step\s*0\b/i.test(body) && stepMatches.length >= 2);
  if (hasMultiPartMarker) {
    warnings.push(_warning(
      'multi_part',
      'Multi-part prompt - high ghost ship risk',
      'Detected explicit part or multi-step phase markers. Multi-phase prompts are more likely to skip later sections or exceed the runner context.',
    ));
  }

  const filePaths = _detectWideFileScope(body);
  if (filePaths.size > 8) {
    warnings.push(_warning(
      'wide_file_scope',
      `Wide file scope (${filePaths.size} files) - high context risk`,
      `Detected ${filePaths.size} distinct path-like file references. Wide file scope increases context load and missed-edit risk.`,
      { fileCount: filePaths.size },
    ));
  }

  const upperBody = body.toUpperCase();
  const needsInputTrigger = NEEDS_INPUT_TRIGGERS.find(trigger => {
    if (trigger === 'NEEDS_INPUT') return upperBody.includes('NEEDS_INPUT');
    return body.toLowerCase().includes(trigger.toLowerCase());
  });
  if (needsInputTrigger) {
    warnings.push(_warning(
      'needs_input_trigger',
      '⚠️ Agent will pause for input - watch CLI tab',
      `Detected "${needsInputTrigger}". This prompt appears to instruct the agent to pause for user input during execution.`,
      { trigger: needsInputTrigger },
    ));
  }

  return warnings;
}

export function withPromptPrecheckMetadata(content, metadata = null) {
  const warnings = analyzePromptPrecheckWarnings(content);
  if (warnings.length === 0) return metadata;
  const hasTrigger = warnings.some(w => w.type === 'wide_file_scope' || w.type === 'multi_part');

  const m = String(content || '').match(/^complexity:\s*(low|medium|high)\s*$/im);
  const complexity = m ? m[1].toLowerCase() : null;

  const isLow = complexity === 'low';
  const isUnset = complexity === null;
  const isShortOrSimple = String(content || '').length < 2000;

  const bypassReviewAck = isLow || (isUnset && isShortOrSimple);
  const shouldSetReviewAck = hasTrigger && !bypassReviewAck;

  return {
    ...(metadata || {}),
    promptPrecheckWarnings: warnings,
    ...(shouldSetReviewAck ? { requiresReviewAck: true } : {}),
  };
}

import type { PromptCommitDisplay as PromptCommitDisplayModel } from '../../services/api';

export function PromptCommitDisplay({ display, compact = false, short = false }: { display?: PromptCommitDisplayModel | null; compact?: boolean; short?: boolean }) {
  if (!display?.visible) return null;
  const showProvenance = display.provenance
    && (display.provenance.differsFromVerified || display.state === 'unverified');
  return (
    <span className="font-mono" data-prompt-commit-display>
      <span>{short && display.hash ? display.hash.slice(0, 7) : display.label}</span>
      {showProvenance && (
        <span className={compact ? '' : 'block text-[10px] opacity-65'}>
          {compact ? ' · ' : ''}Pre-integration commit {display.provenance?.hash}
        </span>
      )}
    </span>
  );
}

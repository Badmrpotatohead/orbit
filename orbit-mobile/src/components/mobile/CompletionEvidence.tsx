import type { CompletionEntry } from '../../services/api';

interface CompletionEvidenceProps {
  entry: CompletionEntry;
}

export function CompletionEvidence({ entry }: CompletionEvidenceProps) {
  const report = entry.agentReport;
  const source = entry.summarySource || 'none';
  const provenance = source === 'agent' ? 'Agent' : source === 'git-derived' ? 'Git-derived' : 'No report';
  const rawAutoTriage = entry.terminalReason?.evidence?.autoTriage;
  const autoTriage = rawAutoTriage && typeof rawAutoTriage === 'object' && !Array.isArray(rawAutoTriage)
    ? rawAutoTriage as {
        history?: Array<{ tier?: number; decision?: string; reason?: string | null }>;
      }
    : null;

  return (
    <div className="space-y-3 border-t border-orbit-border pt-3" data-summary-source={source}>
      <section aria-label="Agent's report">
        <div className="mb-1.5 flex items-center gap-2">
          <h4 className="text-[10px] font-semibold uppercase tracking-[0.16em] text-orbit-muted">Agent's report</h4>
          <span className="rounded-full border border-orbit-border bg-orbit-bg/50 px-2 py-0.5 text-[9px] font-semibold text-orbit-muted">
            {provenance}
          </span>
        </div>
        {report?.summary || report?.notes ? (
          <div className="space-y-1 text-xs leading-relaxed text-orbit-text">
            {report.summary && <p className="whitespace-pre-wrap"><strong>SUMMARY:</strong> {report.summary}</p>}
            {report.notes && <p className="whitespace-pre-wrap"><strong>NOTES:</strong> {report.notes}</p>}
          </div>
        ) : (
          <p className="text-xs leading-relaxed text-orbit-muted">No structured agent report was captured.</p>
        )}
      </section>
      <section aria-label="Why this verdict">
        <h4 className="mb-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-orbit-muted">Why this verdict</h4>
        <p className="text-xs leading-relaxed text-orbit-muted">
          {entry.verdictReason || 'The stored terminal evidence determined this verdict.'}
        </p>
      </section>
      {(autoTriage?.history?.length || 0) > 0 && (
        <section aria-label="Auto-triage history" data-orbit-resolved-triage-history>
          <h4 className="mb-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-orbit-muted">Auto-triage history</h4>
          <div className="space-y-1 text-xs leading-relaxed text-orbit-muted">
            {autoTriage!.history!.map((event, index) => (
              <p key={`${index}-${event.tier}-${event.decision}`}>
                Tier {event.tier}: {String(event.decision || '').replace(/_/g, ' ')}
                {event.reason ? ` — ${event.reason}` : ''}
              </p>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

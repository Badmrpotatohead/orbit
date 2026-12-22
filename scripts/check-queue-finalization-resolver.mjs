import { resolveQueueFinalizationEvidence } from '../src/queue-finalization.js';
import { buildProjection, toViewEntry } from '../src/completion-projection.js';

const shapes = [
  {
    name: 'q8302',
    row: {
      id: 8302,
      project: 'orbit',
      prompt_number: '4643',
      status: 'completed',
      content: '[Orbit] Prompt #4643 - Audit',
      expected_outcome: 'none',
      terminal_reason: JSON.stringify({ state: 'COMPLETED_UNVERIFIED', headline: 'Audit artifact recovered' }),
    },
    evidenceSource: 'saved-result-file',
  },
  {
    name: 'q8303',
    row: {
      id: 8303,
      project: 'orbit',
      prompt_number: '4644',
      status: 'running',
      content: '[Orbit] Prompt #4644 - Audit',
      expected_outcome: 'none',
      terminal_reason: JSON.stringify({ state: 'COMPLETED_UNVERIFIED', headline: 'Terminal report received' }),
    },
    projectionStatus: 'completed',
    status: 'completed',
    liveProcess: { alive: true, pid: 1234 },
    evidenceSource: 'completion-report',
  },
  {
    name: 'q8304',
    row: {
      id: 8304,
      project: 'orbit',
      prompt_number: '4645',
      status: 'launch_failed',
      content: '[Orbit] Prompt #4645 - Audit',
      launch_state: 'no_first_turn',
    },
    projectionStatus: 'failed',
    rawEvidence: { noFirstTurn: true },
    evidenceSource: 'launch',
  },
  {
    name: 'q8288',
    row: {
      id: 8288,
      project: 'orbit',
      prompt_number: '4633',
      status: 'running',
      content: '[Orbit] Prompt #4633 - Worker',
      expected_outcome: 'none',
      terminal_reason: JSON.stringify({ state: 'COMPLETED_UNVERIFIED', headline: 'Terminal evidence exists' }),
    },
    projectionStatus: 'completed',
    status: 'completed',
    evidenceSource: 'saved-result-file',
  },
];

for (const shape of shapes) {
  const resolver = resolveQueueFinalizationEvidence({
    row: shape.row,
    status: shape.status || shape.row.status,
    evidenceSource: shape.evidenceSource,
    liveProcess: shape.liveProcess || null,
    rawEvidence: shape.rawEvidence || {},
  });
  const projectionRow = { ...shape.row, status: shape.projectionStatus || shape.row.status };
  const projection = buildProjection({ commits: [], promptRows: [projectionRow], slug: 'orbit' })[0] || null;
  const history = projection ? toViewEntry(projection) : null;
  const queueAll = {
    queueRowId: shape.row.id,
    status: resolver.displayStatus,
    finalState: resolver.finalState,
    terminalReason: resolver.terminalReason?.state || null,
    note: resolver.note,
  };
  const ledger = {
    queueRowId: shape.row.id,
    final_status: resolver.displayStatus,
    finalState: resolver.finalState,
    status_reasons: {
      finalization: {
        finalState: resolver.finalState,
        displayStatus: resolver.displayStatus,
      },
    },
  };

  console.log(JSON.stringify({
    name: shape.name,
    resolver: {
      finalState: resolver.finalState,
      displayStatus: resolver.displayStatus,
      retryable: resolver.retryable,
      note: resolver.note,
    },
    projection: projection ? {
      finalState: projection.finalState,
      status: projection.status,
      terminalReason: projection.terminalReason?.state || null,
    } : null,
    history: history ? {
      finalState: history.finalState,
      status: history.status,
      terminalReason: history.terminalReason?.state || null,
    } : null,
    queueAll,
    ledger,
  }, null, 2));
}

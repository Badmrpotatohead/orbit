import type { QueueEntry } from '../../services/api';

export const PIPELINE_SECTION_ORDER: readonly string[];
export function pipelineSectionFor(entry: QueueEntry): string;
export function sortPipelineEntries(entries: QueueEntry[]): QueueEntry[];

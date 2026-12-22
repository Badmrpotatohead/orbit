export interface QueueSnapshotLike<T> {
  entries: T[];
  dataVersion: number;
}

export interface QueueSnapshotPublishResult {
  applied: boolean;
  stale: boolean;
  dataVersion: number;
}

export function publishQueueSnapshot<T>(
  snapshot: QueueSnapshotLike<T>,
  minimumVersion: number,
  applySnapshot: (entries: T[]) => void,
  loadEnrichment: (entries: T[]) => void | Promise<void>,
): QueueSnapshotPublishResult;

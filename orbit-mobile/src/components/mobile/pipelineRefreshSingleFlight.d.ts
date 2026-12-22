export interface PipelineRefreshOptions {
  manual?: boolean;
  fresh?: boolean;
  trailing?: boolean;
}

export interface PipelineRefreshSingleFlight {
  refresh(options?: PipelineRefreshOptions): Promise<boolean>;
  isInFlight(): boolean;
}

export function createPipelineRefreshSingleFlight(
  runRequest: (options: PipelineRefreshOptions) => boolean | Promise<boolean>,
): PipelineRefreshSingleFlight;

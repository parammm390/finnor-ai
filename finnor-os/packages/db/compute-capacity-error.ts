export class ComputeCapacityUnavailableError extends Error {
  readonly retryAfterMs: number;
  constructor(readonly resourceKey: string, retryAfterMs = 5_000) {
    super(`Shared compute capacity is unavailable for ${resourceKey}`);
    this.name = "ComputeCapacityUnavailableError";
    this.retryAfterMs = retryAfterMs;
  }
}

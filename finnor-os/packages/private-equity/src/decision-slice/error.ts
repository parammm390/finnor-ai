export class DecisionSliceError extends Error {
  constructor(readonly code:'INVALID_REQUEST'|'UNAVAILABLE'|'STALE_INPUT'|'LIMIT_EXCEEDED'|'CONFLICT'|'CANCELLED'|'CHECK_FAILED'|'CONFIGURATION_REQUIRED',
    readonly message:string) { super(message);this.name='DecisionSliceError'; }
}

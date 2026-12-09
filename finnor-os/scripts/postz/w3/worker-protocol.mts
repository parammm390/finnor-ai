/** Verification-process bounds, not additional product or episode resources. */
export const NATIVE_WORKER_LIMITS = Object.freeze({
  maximumTicks: 96,
  processMilliseconds: 60_000,
  batchMilliseconds: 20_000,
});

export const nativeWorkerControl = "finnor.w3.native-worker-control.v1";
export const nativeWorkerObservation = "finnor.w3.worker-observation.v1";

export type NativeWorkerCommand = {
  schema: typeof nativeWorkerControl;
  action: "tick";
  revision: number;
  maximumTicks: number;
  serviceClock: string | null;
};

export function validTickCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value)
    && value >= 1 && value <= NATIVE_WORKER_LIMITS.maximumTicks;
}

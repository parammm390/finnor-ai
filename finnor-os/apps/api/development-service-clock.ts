export const serviceClockSchema = "finnor.w3.disposable-service-clock.v1";

export type ServiceClockAdvance = { schema: typeof serviceClockSchema; revision: number; at: string };
export type ServiceClockReceipt = ServiceClockAdvance & { pid: number };

export function isServiceClockTime(at: unknown): at is string {
  return typeof at === "string" && Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at;
}

export function installServiceClockControl(isIdle: () => boolean): void {
  if (!process.send || !process.connected || process.env.NODE_ENV !== "test"
      || process.env.FINNOR_ENVIRONMENT !== "staging" || process.env.FINNOR_W3_PROFILE !== "ordinary_disposable"
      || process.env.AUTH_DEV_BYPASS !== "0") throw Error("W3_SERVICE_CLOCK_DISPOSABLE_PIPE_REQUIRED");

  let revision = 0;
  process.on("message", (message: unknown) => {
    if (!message || typeof message !== "object" || Object.keys(message).length !== 3)
      throw Error("W3_SERVICE_CLOCK_UPDATE_INVALID");
    const update = message as Partial<ServiceClockAdvance>;
    if (update.schema !== serviceClockSchema || update.revision !== revision + 1 || !isServiceClockTime(update.at))
      throw Error("W3_SERVICE_CLOCK_UPDATE_INVALID");
    // A request must never finish using a different service clock from the
    // one at entry. Auth, consent and leases continue to read wall time.
    if (!isIdle()) throw Error("W3_SERVICE_CLOCK_REQUIRES_IDLE_API");
    process.env.FINNOR_W3_CONTROLLED_NOW = update.at;
    revision = update.revision;
    const receipt: ServiceClockReceipt = { schema: serviceClockSchema, at: update.at, revision, pid: process.pid };
    process.send!(receipt, error => { if (error) throw error; });
  });
  process.once("disconnect", () => process.exit(1));
}

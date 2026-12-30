import { createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { canonicalJson, sha256 } from "../../../planning/src/canonical";
import { ExperimentRational as R } from "../../../epistemic-runtime/src/experiment-numerics";
import type { InspectionRoute, MissionFrontier } from "../compute-admission";

// Source statements only. Nothing here can supply currentRights, an allocation,
// expected gain, a selected route, a grant, executable content or a callback URL.
const key = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,119}$/);
const unit = z.string().regex(/^[A-Z]{3}$/);
const count = z.number().int().nonnegative();
const positive = count.positive();
const amount = z.string().max(32).regex(/^\d+(?:\.\d{1,12})?$/);
const keys = z.array(key).max(128).refine(list => new Set(list).size === list.length);
const elapsed = z.strictObject({
  queue: count, coldStart: count, reconstruction: count, switching: count, run: count,
  retry: count, verification: count, review: count,
});
const costs = z.strictObject({ fee: amount, delay: amount, displacement: amount, verification: amount });
const measurement = z.strictObject({
  id: key, evidenceKey: key, displaced: key.optional(), elapsedMs: elapsed, costs,
  kind: z.enum(["query","solver","exact_read","stronger_model","rival_hypothesis","buyer_test","wait"]),
  outcomes: z.array(z.strictObject({ id: key, probability: amount.nullable(), facts: keys })).min(1).max(32),
  demand: z.strictObject({ capability: key, inputTokens: positive, outputTokens: positive }).optional(),
});
export const Scope = z.strictObject({
  tenantId: z.uuid(), principalId: z.uuid(), workId: z.uuid(), workInputId: z.uuid(), objectiveLoopId: z.uuid(),
  companyId: z.uuid(), reportingEntityId: z.string().min(1).max(512), revision: positive, generation: positive,
  policyEpoch: positive, sourceDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
export const Assessment = z.strictObject({
  schema: z.literal("centropy.compute.assessment.v1"), scope: Scope, issuedAt: positive, expiresAt: positive, unit,
  purpose: z.literal("mission_investigation"), observedKeys: keys, knownFacts: keys,
  capacity: z.array(z.strictObject({
    period: key, available: count, backup: z.strictObject({ slots: positive, fee: amount }).optional(),
  })).min(1).max(16),
  opportunities: z.array(z.strictObject({ id: key, choices: z.array(z.strictObject({
    id: key, period: key, slots: positive, contribution: amount, requires: keys.optional(), excludes: keys.optional(),
    validUntil: positive.optional(),
  })).min(1).max(16) })).min(1).max(64),
  // A corrupt individual prediction cannot suppress unrelated measurements.
  measurements: z.array(z.unknown()).min(1).max(32),
});
const model = z.strictObject({
  provider: key, model: key, capabilities: keys, maxInput: positive, maxOutput: positive,
  // Upper-bound price in micro-USD per million tokens. Explicitly include
  // reasoning, cache writes and any minimum fee in the quoted bounds.
  inputRate: count, outputRate: count, fixedMicros: count, readyUntil: positive,
});
export const Pricebook = z.strictObject({
  schema: z.literal("centropy.compute.prices.v1"), validFrom: positive, expiresAt: positive,
  revision: key, models: z.array(model).max(64),
});
type Prices = z.infer<typeof Pricebook>;
export type AssessmentInput = z.infer<typeof Assessment>;
type Demand = NonNullable<z.infer<typeof measurement>["demand"]>;
export type ModelOption = Pick<z.infer<typeof model>, "provider" | "model" | "readyUntil"> & Demand & {
  upperMicros: number; routeId: string;
};
const Envelope = z.strictObject({ body: z.unknown(), signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/) });

/** Only pinned Ed25519 public keys. Neither a JWK nor an algorithm in a
 * submitted payload can redirect verification. Verify before projecting. */
export function verified<T>(source: unknown, schema: z.ZodType<T>, pem: string | undefined): T | null {
  if (!pem?.startsWith("-----BEGIN PUBLIC KEY-----")) return null;
  const record = Envelope.safeParse(source);
  if (!record.success) return null;
  try {
    const key = createPublicKey(pem);
    const bytes = Buffer.from(canonicalJson(record.data.body));
    if (bytes.length > 131072 || key.asymmetricKeyType !== "ed25519" ||
        !verify(null, bytes, key, Buffer.from(record.data.signature,"base64url"))) return null;
    return schema.safeParse(record.data.body).data ?? null;
  } catch { return null; }
}

export function pricesAt(now: number) {
  const raw = process.env.FINNOR_MISSION_PRICEBOOK;
  if (!raw || raw.length > 65536) return null;
  try {
    const book = Pricebook.parse(JSON.parse(raw));
    const identifiers = book.models.map(m => JSON.stringify([m.provider, m.model]));
    if (new Set(identifiers).size !== identifiers.length || book.validFrom > now || now >= book.expiresAt) return null;
    return book;
  } catch { return null; }
}

export const policyKeys = ({ provider, model }: { provider: string; model: string }) =>
  ["model:global","model-provider:" + provider,"model:" + provider + ":" + model];

function price(m: Prices["models"][number], d: Demand) {
  const raw = BigInt(d.inputTokens) * BigInt(m.inputRate) + BigInt(d.outputTokens) * BigInt(m.outputRate);
  const micros = (raw + 999999n) / 1000000n + BigInt(m.fixedMicros);
  return micros <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(micros) : Infinity;
}
export function priceActual(m: Prices["models"][number], inputTokens: number, outputTokens: number) {
  return price(m, { inputTokens, outputTokens, capability: "usage" });
}

/** Service-authored forecasts, independently priced by server configuration
 * and intersected with enabled DB policies. Resolve ties by stable identity.
 * The optimizer still recomputes every branch including the no-purchase option. */
export function project(source: AssessmentInput, book: Prices | null, enabled: ReadonlySet<string>,
  now: number, remainingMicros: number, tokens: number, observationOnly = false) {
  const routes: InspectionRoute[] = [], models = new Map<string, ModelOption>();
  const rejected: string[] = [];
  const ids = new Set<string>();
  for (const raw of source.measurements) {
    const result = measurement.safeParse(raw);
    if (!result.success) { rejected.push("invalid_measurement"); continue; }
    const { demand, ...r } = result.data;
    if (ids.has(r.id)) return null;
    ids.add(r.id);
    if (new Set(r.outcomes.map(o => o.id)).size !== r.outcomes.length) { rejected.push("ambiguous_outcomes"); continue; }
    const duration = Object.values(r.elapsedMs).reduce((a,b) => a + b,0);
    if (!Number.isSafeInteger(now + duration)) { rejected.push("invalid_timing"); continue; }
    const independentRead = (r.kind === "exact_read" || r.kind === "wait" || r.kind === "query") &&
      !demand && R.decimal(r.costs.fee).n === 0n;
    if (observationOnly && !independentRead) { rejected.push("policy_restricted"); continue; }
    if (r.kind === "stronger_model" && !demand) { rejected.push("missing_demand"); continue; }
    const route: InspectionRoute = { ...r, upperTokens: 0 };
    // No contact or execution right can be minted by a forecast.
    if (r.kind === "buyer_test") route.requiredRight = "external_contact";
    if (demand) {
      const bound = demand.inputTokens + demand.outputTokens;
      if (!book || source.unit !== "USD" || !Number.isSafeInteger(bound) || bound > tokens ||
        now + duration >= book.expiresAt) { rejected.push("model_unavailable"); continue; }
      const options = book.models.filter(m => m.capabilities.includes(demand.capability) &&
        m.readyUntil > now + duration && m.maxInput >= demand.inputTokens && m.maxOutput >= demand.outputTokens &&
        policyKeys(m).every(k => enabled.has(k))).map(m => ({
          ...demand, provider: m.provider, model: m.model, readyUntil: m.readyUntil,
          upperMicros: price(m,demand), routeId: r.id,
        })).filter(m => m.upperMicros <= remainingMicros)
        .sort((a,b) => a.upperMicros - b.upperMicros || (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 :
          a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
      const best = options[0];
      if (!best) { rejected.push("no_qualified_model"); continue; }
      const allIn = R.decimal(r.costs.fee).add(new R(BigInt(best.upperMicros),1000000n)).decimalString();
      if (allIn.length > 32) { rejected.push("cost_overflow"); continue; }
      route.costs = { ...r.costs, fee: allIn };
      route.upperTokens = bound;
      route.usableUntil = Math.min(book.expiresAt,best.readyUntil);
      models.set(r.id,best);
    }
    routes.push(route);
  }
  if (!routes.length) return null;
  const frontier: MissionFrontier = { unit: source.unit, observedKeys: source.observedKeys,
    knownFacts: source.knownFacts, currentRights: [], capacity: source.capacity,
    opportunities: source.opportunities, routes };
  return { frontier, models, rejected, digest: sha256({ prices: book, models: [...models], rejected }) };
}

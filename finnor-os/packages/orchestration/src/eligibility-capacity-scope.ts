import { z } from "zod";

// Disposable adapter configuration only. The S5 owner still validates the
// selected reservation against this Work and exact approved effect at egress.
export const eligibilityCapacityRef = z.object({
  owner: z.literal("S5"), id: z.string(), version: z.string(), contentDigest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const workKey = z.uuid().refine(id => id === id.toLowerCase());
const capacityMap = z.record(workKey, eligibilityCapacityRef).refine(map => Object.keys(map).length <= 64);
const profile = z.object({ testCapacity: eligibilityCapacityRef.optional(), testCapacityByWork: capacityMap.optional() })
  .refine(input => !input.testCapacity || !Object.keys(input.testCapacityByWork ?? {}).length);

/** A missing exact Work key is not a global capacity grant. Legacy-only
 * integrations retain their original profile; mixing modes must not guess. */
export function eligibilityCapacityForWork(config: unknown, workId: string) {
  const parsed = profile.safeParse(config);
  if (!parsed.success) return { ok: false } as const;
  const mapped = parsed.data.testCapacityByWork;
  const ref = mapped && Object.hasOwn(mapped, workId) ? mapped[workId] : parsed.data.testCapacity;
  return { ok: true, ref } as const;
}

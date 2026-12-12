import { epistemicHash } from "../../source-precedence";
import { z } from "zod";

/**
 * A private, finite two-decision profile. A local lane has one slot and cannot
 * be transferred. The ONLY crossing resource is interchangeable relief on a
 * single date. A later operator observes their own nomination and the earlier
 * assignment. No precommitment to a particular hidden nomination is allowed.
 * The caller supplies an independently admitted roster, never a solver sample.
 */
const id = z.string().regex(/^[a-zA-Z0-9_.:-]{1,96}$/);
const vector = z.string().regex(/^[AB]{3,255}$/);
const tick = z.number().int().nonnegative();
export const originalReliefBook = z.object({
  revision: id,
  decideAt: tick, deliverAt: tick, deadline: tick,
  programmes: z.array(z.object({
    id, earlyActor: id, deliveryActor: id,
    sites: z.array(id).min(3).max(255),
    pattern: vector, exceptions: z.union([z.literal(1), z.literal(2)]),
    nominations: z.array(vector).min(2).max(4096),
    release: z.object({
      kind: z.enum(["none", "raw", "pattern", "detail"]),
      recipient: id, rawSite: id.optional(), availableAt: tick, expiresAt: tick,
      disposition: z.enum(["guaranteed", "may_be_silent", "denied"]),
    }).strict(),
    delivery: z.literal("OBSERVES_OWN_NOMINATION_AND_PLACEMENT"),
  }).strict()).min(1).max(128),
  // An explicit relation is authoritative only as an independent original
  // input. It cannot be inferred from the one-dimensional marginals.
  joint: z.union([z.literal("CARTESIAN"), z.object({
    tuples: z.array(z.array(z.number().int().nonnegative()).min(1).max(128)).min(1).max(65536),
  }).strict()]),
}).strict();

export type ReliefBook = z.infer<typeof originalReliefBook>;
export type Programme = ReliefBook["programmes"][number];
export const reliefPolicy = z.object({
  revision: id, sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  assignments: z.array(z.object({
    programme: id, actor: id,
    // No scenario identifier, time override or hidden action channel.
    freeByMessage: z.array(z.object({ message: z.string().min(1).max(255), free: vector }).strict()).min(1).max(4097),
    later: z.literal("USE_NOMINATED_LANE_OR_RELIEF"),
  }).strict()).min(1).max(128),
}).strict();
export type ReliefPolicy = z.infer<typeof reliefPolicy>;

const complement = (s: string) => s.replace(/[AB]/g, c => c === "A" ? "B" : "A");
function placement(p: Programme, answer: "none" | "raw", value = "") {
  const index = answer === "raw" ? p.sites.indexOf(p.release.rawSite!) : -1;
  const width = p.sites.length - Number(index >= 0);
  // For a raw observation leave that slot free. Relative to the matching
  // centre, the other ball has spent one exception on this observation.
  const centre = index < 0 || p.pattern[index] === value ? p.pattern : complement(p.pattern);
  const flip = Math.floor(width / 2);
  let remaining = index < 0 ? flip : Math.floor((width - 1) / 2);
  return Array.from(centre, (c, i) => i !== index && remaining-- > 0 ? complement(c) : c).join("");
}

/** Constructive proposal. Only the original-domain verifier can certify it. */
export function proposeReliefPolicy(book: ReliefBook): ReliefPolicy {
  return {
    revision: book.revision, sourceDigest: epistemicHash(book),
    assignments: book.programmes.map(p => {
      const r = p.release;
      const visible = r.kind !== "none" && r.recipient === p.earlyActor &&
        r.availableAt <= book.decideAt && r.expiresAt > book.decideAt && r.disposition !== "denied";
      const freeByMessage: { message: string; free: string }[] = [];
      if (!visible || r.disposition === "may_be_silent")
        freeByMessage.push({ message: "silent", free: placement(p, "none") });
      if (visible) {
        if (r.kind === "detail") {
          for (const x of p.nominations) freeByMessage.push({ message: x, free: x });
        } else if (r.kind === "pattern") {
          freeByMessage.push({ message: "first", free: p.pattern }, { message: "second", free: complement(p.pattern) });
        } else {
          for (const value of ["A", "B"]) freeByMessage.push({ message: value, free: placement(p, "raw", value) });
        }
      }
      return { programme: p.id, actor: p.earlyActor, freeByMessage, later: "USE_NOMINATED_LANE_OR_RELIEF" };
    }),
  };
}

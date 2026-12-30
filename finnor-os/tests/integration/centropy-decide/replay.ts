import { readFileSync } from "node:fs";
import { expect } from "vitest";
import type { EvidenceDuty, MandateRevision } from "../../../packages/shared-types/src/mission-ports";
import { chooseEvidenceRequest } from "../../../packages/orchestration/src/mandate-strategy";

// Replay the independent model on copies of the actual committed challenge.
// No modeled step makes a database write, submits evidence or grants a read.
export function replayCuts(filename: string, review: MandateRevision, duty: EvidenceDuty, now: Date) {
  const paths = readFileSync(filename,"utf8").trim().split("\n");
  expect(new Set(paths).size).toBe(129);
  expect(paths).toHaveLength(129);
  for (const path of paths) {
    const [allowed, start, ...steps] = path.trim().split(" ");
    expect(start).toBe("start");
    expect(["true","false"]).toContain(allowed);
    const r = structuredClone(review);
    let at = now;
    for (const step of steps) {
      switch (step) {
        case "promote":
          r.pending = r.pending.filter(d => d.proposalKey !== duty.proposalKey);
          r.next = structuredClone(duty);
          break;
        case "duplicate": r.pending.push(structuredClone(duty)); break;
        case "expire": at = new Date(duty.expiresAt!); break;
        case "revoke": r.authorityRevision = (r.authorityRevision ?? 0) + 1; break;
        case "advance": r.generation++; break;
        case "exhaust": r.mandate.grant.maxEstimatedCostMicros = 0; break;
        case "limit": r.fieldEvidence!.limited = true; break;
        case "read": r.event = "read"; break;
        default: throw Error("Unknown event in evidence model");
      }
    }
    const actual = chooseEvidenceRequest(r,at);
    expect(actual, path).toEqual(allowed === "true" ? { ...duty, dueAt:at.toISOString() } : null);
  }
  process.stdout.write("Evidence eligibility states checked "+paths.length+"\n");
}

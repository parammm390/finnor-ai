import { randomUUID as uuid } from "node:crypto";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { buildDealBrief, renderDealBrief } from "@finnor/artifacts/src/deal-brief";
import { ClosingEvidenceSchema } from "@finnor/shared-types/src/closing-evidence";
import { closingReview } from "@finnor/shared-types/src/closing-review";
import { operationalQueryPresentation } from "@finnor/shared-types/src/operational-query-presentation";
import type { ClosingReadinessResult } from "@finnor/shared-types/src/operational-queries";

function snapshot(): ClosingReadinessResult {
  const asOf = "2026-07-01T15:15:00.000Z";
  const source = { kind: "canonical_postgres" as const, tables: ["pe_deals"] };
  return {
    kind: "operational_query_result", intent: "closing_readiness", status: "ok", data: {}, version: 1, source, asOf,
    meta: { version: 1, asOf, source }, execution: { id: uuid(), workId: uuid(), workInputId: uuid(), executionKey: "hidden", status: "succeeded" },
    dealId: uuid(), dealName: "Harbour Foods", eligible: true, eligibility: { graphVersion: 2 },
    count: 1, page: { returned: 1, hasMore: false, truncated: false, nextCursor: null, limit: 1, totalCount: 1, totalCountExact: true },
    coverage: { limited: false, conditions: 0, items: 0, risks: 0, findings: 0, dependencies: 0, warnings: 0 },
    verifiedClosing: { status: "READY_FOR_PUBLICATION", reasons: [], programme: null, specDigest: "private" },
    truncated: false, failedConditions: [], blockingConditions: [], invalidWaivers: [], integrityErrors: [],
    unverifiedClosingItems: [], blockingDependencies: [], criticalDependencies: [], relevantFindings: [],
    relevantDealRisks: [], epistemicWarnings: [], decisionReadiness: [], queryTrace: ["closing_readiness"],
  };
}

function challenged() {
  const r = snapshot();
  r.eligible = false;
  r.verifiedClosing.status = "BLOCKED";
  r.blockingConditions = Array.from({ length: 9 }, (_, i) =>
    ({ id: uuid(), condition: "Lender consent " + (i + 1), state: "open" }));
  r.failedConditions.push({ id: uuid(), state: "failed", condition: "Property transfer", reason: "Consent expired" });
  r.invalidWaivers.push({ id: uuid(), condition: "State licence", authorityDecisionId: uuid() });
  const evidence = uuid(), finding = uuid(), risk = uuid();
  r.relevantDealRisks = Array.from({ length: 8 }, (_, i) => ({
    id: i === 7 ? risk : uuid(), dealId: r.dealId, severity: i === 7 ? "medium" : "critical",
    state: "open", statement: i === 7 ? "Facility could lapse" : "Unrelated exposure " + i,
    response: i === 7 ? "Obtain a signed extension" : "Review internally", evidenceRefs: [],
    findingRefs: i === 7 ? [finding] : [], epistemicWarnings: [],
  }));
  r.relevantFindings.push({ id: finding, dealId: r.dealId, statement: "Funding ends on 7 July", state: "open",
    evidenceRefs: [evidence], riskRefs: [risk], epistemicWarnings: [] });
  const edge = { dependencyId: uuid(), blocker: { entityType: "pe_deal_risk", entityId: risk },
    blocked: { entityType: "pe_closing_condition", entityId: String(r.blockingConditions[8]!.id) } };
  r.blockingDependencies.push(edge);
  r.criticalDependencies.push({ ...edge, resolved: false, ownerRefs: [], paths: [], workRefs: [],
    blockerState: "open", blockedState: "open", blockerDueAt: null, blockedDueAt: null });
  Object.assign(r.coverage!, { risks: 8, findings: 1, conditions: 11, dependencies: 1 });
  return { r, evidence };
}

describe("one closing decision across the answer, evidence and editable exports", () => {
  it("never turns a failed gate, an incomplete cut or missing independent verification into readiness", () => {
    const baseline = snapshot();
    expect(closingReview(baseline).ready).toBe(true);
    for (const input of [
      { truncated: true }, { page: { ...baseline.page, truncated: true } }, { count: 0, page: { ...baseline.page, returned: 0 } },
      { coverage: undefined }, { coverage: { ...baseline.coverage!, limited: true } },
      { coverage: { ...baseline.coverage!, warnings: 1 } }, { integrityErrors: ["Conflict"] },
      { invalidWaivers: [{ id: uuid(), condition: "Consent" }] }, { eligible: false },
      ...(["WAITING", "NOT_REGISTERED", "UNAVAILABLE", "BLOCKED", "CLOSED", "REOPENED"] as const)
        .map(status => ({ verifiedClosing: { ...baseline.verifiedClosing, status } })),
    ]) {
      const r = { ...baseline, ...input };
      const review = closingReview(r);
      expect(review.ready).toBe(false);
      expect(buildDealBrief(r).verdict).toBe(review.verdict);
      expect(operationalQueryPresentation(r).summary).toContain(review.verdict);
      expect(closingReview(ClosingEvidenceSchema.parse(r))).toEqual(review);
    }
  });
  it("attributes the actual blocker, preserves the waiver subject and strips private records", () => {
    const { r } = challenged();
    const text = operationalQueryPresentation(r).summary;
    expect(text).toContain("Funding ends on 7 July");
    expect(text).toContain("Obtain a signed extension");
    expect(text).not.toContain("Unrelated exposure");
    const view = ClosingEvidenceSchema.parse(r);
    expect(view.invalidWaivers).toEqual([{ id: r.invalidWaivers[0]!.id, condition: "State licence" }]);
    expect(JSON.stringify(view)).not.toMatch(/authorityDecisionId|specDigest|executionKey/);
    r.blockingDependencies = [];
    expect(operationalQueryPresentation(r).summary).not.toContain("Funding ends on 7 July");
  });
  it("retains every row in the actual Office files, including later rows and finding-level evidence", async () => {
    const { r, evidence } = challenged();
    // Parse the saved containers independently. Notes cannot rescue a missing visible row.
    for (const format of ["memo", "deck"] as const) {
      const archive = await renderDealBrief(r, format);
      const decoded = execFileSync("python3", ["-c", `import io,json,sys,zipfile,xml.etree.ElementTree as ET
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
 def read(prefix):
  return " ".join(t.text or "" for n in z.namelist() if n.startswith(prefix) and n.endswith(".xml") for t in ET.fromstring(z.read(n)).iter() if t.tag.endswith("}t"))
 print(json.dumps([read("word/document") or read("ppt/slides/slide"),read("ppt/notesSlides/notesSlide")]))`], { input: archive });
      const [body, notes] = JSON.parse(decoded.toString()) as [string, string];
      for (const value of ["Not ready to close", "State licence", "Consent expired", "Funding ends on 7 July", "Obtain a signed extension",
        ...r.blockingConditions.map(c => c.condition), ...r.relevantDealRisks.map(c => c.statement)])
        expect(body).toContain(value);
      for (const ref of [r.dealId, r.execution!.id, evidence, ...r.blockingConditions.map(c => c.id)])
        expect(body + notes).toContain(ref);
    }
  }, 20_000);
});
